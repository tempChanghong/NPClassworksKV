import {prisma} from "../utils/prisma.js";
import {organizationRequestId, organizationTermStatuses, organizationVersion, normalizeSchoolOrganization,
    pendingOrganizationSubject} from "../domain/schoolOrganizationImport.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {activationHash, lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {historicalPublicationTargets} from "./courseGroupPublicationHistory.js";
import {organizationDeclarationChanges, planSchoolOrganization} from "./schoolOrganizationImportPlan.js";

const failure = (name, message, status = 409) => authorizationError(message, "ORG_IMPORT_" + name, status);
const termSelect = {id: true, name: true, status: true, academicYear: true, semester: true};
const catalogSelect = {id: true, code: true, name: true, sortOrder: true};
const reads = {isolationLevel: "RepeatableRead", timeout: 20000};
const schoolLookup = (tx, id) => tx.school.findUnique({where: {id}, select: {id: true, code: true, name: true}});

async function termsFor(tx, schoolId, archivedCorrection = false) {
    const statuses = archivedCorrection ? [...organizationTermStatuses, "ARCHIVED"] : organizationTermStatuses;
    return tx.academicTerm.findMany({where: {schoolId, status: {in: statuses}},
        select: archivedCorrection ? {...termSelect, updatedAt: true} : termSelect,
        orderBy: [{status: "asc"}, {academicYear: "desc"}, {semester: "desc"}]});
}

export function getSchoolOrganizationImport({managerAccountId, schoolId, termId, archivedCorrection = false}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const school = await schoolLookup(tx, schoolId);
        const terms = await termsFor(tx, schoolId, archivedCorrection);
        if (archivedCorrection && !terms.some(term => term.id === termId && term.status === "ARCHIVED"))
            throw failure("TERM_CHANGED", "目标已不再是本校归档学期。请返回学期目录核对。");
        if (termId && !terms.some(term => term.id === termId))
            throw failure("TERM_CHANGED", "该学期已不可用于导入，请重新选择当前学期或草稿。");
        const selected = termId || terms.find(term => term.status === "ACTIVE")?.id || terms[0]?.id || null;
        const [grades, subjects, administrativeClasses] = await Promise.all([
            selected ? tx.grade.findMany({where: {termId: selected}, select: catalogSelect, orderBy: [{sortOrder: "asc"}, {code: "asc"}]}) : [],
            tx.subject.findMany({where: {schoolId}, select: {...catalogSelect, category: true}, orderBy: [{sortOrder: "asc"}, {code: "asc"}]}),
            selected ? tx.workspace.findMany({where: {termId: selected, type: "ADMIN_CLASS", isActive: true},
                select: {id: true, code: true, name: true, gradeId: true}, orderBy: {code: "asc"}}) : [],
        ]);
        const knownTerms = archivedCorrection ? terms : await termsFor(tx, schoolId, true);
        return {school, terms, knownTerms, termId: selected, grades, subjects, administrativeClasses};
    }, reads);
}

async function observe(tx, schoolId, parsed, lock = false) {
    const {draft, issues} = parsed;
    if (!draft.termId || draft.termId.length > 191 || (draft.archivedCorrection ? draft.termStatus !== "ARCHIVED" :
        !organizationTermStatuses.includes(draft.termStatus)))
        throw failure("TARGET_INVALID", "请选择目标学期。", 422);
    const terms = await termsFor(tx, schoolId, draft.archivedCorrection);
    const term = terms.find(row => row.id === draft.termId);
    if (!term || term.status !== draft.termStatus || term.status === "ACTIVE" && terms.filter(row => row.status === "ACTIVE").length !== 1)
        throw failure("TERM_CHANGED", "目标学期已启用、归档或切换，请重新核对目标。");
    const school = await schoolLookup(tx, schoolId);
    const grade = await tx.grade.findUnique({where: {termId_code: {termId: term.id, code: draft.grade.code}}, select: catalogSelect});
    if (draft.targetGradeId && grade?.id !== draft.targetGradeId)
        throw failure("GRADE_CHANGED", "所选年级与年级代码现已不一致。请重新核对原年级。");
    if (draft.archivedCorrection && grade && !draft.targetGradeId)
        throw failure("GRADE_CHANGED", "此代码已属于本学期的年级，请选择该年级后再预览。");
    // Resolve file scope before reading or planning any of its proposed objects.
    if (issues.length || organizationDeclarationChanges(school, term, draft.grade, draft.declaration).length)
        return planSchoolOrganization({school, term, grade, subjects: [], workspaces: [],
            historicalTargets: new Set(), changedSubjectAccess: new Map()}, draft, issues);
    const codes = [...new Set([...draft.administrativeClasses.map(row => row.code),
        ...draft.courseGroups.flatMap(row => [row.code, ...row.sourceClassCodes])])];
    // Public publishing takes a SHARE lock on target workspaces before writing either current or
    // historical targets. Serialize here before looking for history or changing a teaching subject.
    if (lock) {
        await tx.$queryRaw`SELECT id FROM "Workspace" WHERE "termId" = ${term.id}
            AND (code = ANY(${codes}::varchar[]) OR "gradeId" = ${grade?.id ?? null}) ORDER BY id FOR UPDATE`;
    }
    const [subjects, workspaces] = await Promise.all([
        tx.subject.findMany({where: {schoolId}, select: {...catalogSelect, category: true}}),
        tx.workspace.findMany({where: {termId: term.id, OR: [{code: {in: codes}}, ...(grade ? [{gradeId: grade.id}] : [])]},
            orderBy: {code: "asc"}, select: {id: true, code: true, name: true, type: true, gradeId: true, subjectId: true,
                isActive: true, isStudentSelectable: true,
                subjectRules: {select: {subjectId: true, deliveryMode: true, isCompulsory: true}, orderBy: {subjectId: "asc"}},
                sourceClasses: {select: {administrativeClass: {select: {id: true, code: true, termId: true, gradeId: true, type: true}}}, orderBy: {administrativeClassId: "asc"}},
                teachingAssignments: {select: {id: true, accountId: true, subjectId: true, isActive: true, position: true}, orderBy: {id: "asc"}},
                _count: {select: {publicationTargets: true, teachingAssignments: true, members: true, pendingInvitations: true}}}}),
    ]);
    const listedGroups = new Map(draft.courseGroups.map(row => [row.code, row.subjectCode]));
    const subjectIds = new Map(subjects.map(row => [row.code, row.id]));
    const changingIds = workspaces.filter(row => row.type === "COURSE_GROUP" && listedGroups.has(row.code) &&
        row.subjectId !== (subjectIds.get(listedGroups.get(row.code)) ?? pendingOrganizationSubject)).map(row => row.id);
    const historicalTargets = new Set((await historicalPublicationTargets(tx, changingIds)).map(row => row.workspaceId));
    const changedSubjectAccess = new Map();
    if (changingIds.length) {
        const [members, invitations] = await Promise.all([
            tx.workspaceMember.findMany({where: {workspaceId: {in: changingIds}},
                select: {workspaceId: true, accountId: true, role: true}, orderBy: {accountId: "asc"}}),
            tx.workspaceMemberInvite.findMany({where: {workspaceId: {in: changingIds}},
                select: {id: true, workspaceId: true, role: true, claimedAt: true}, orderBy: {id: "asc"}}),
        ]);
        for (const id of changingIds) changedSubjectAccess.set(id,
            [members.filter(row => row.workspaceId === id), invitations.filter(row => row.workspaceId === id)]);
    }
    const changedSources = new Set(draft.archivedCorrection ? workspaces.filter(row => row.gradeId === grade?.id && row.type === "ADMIN_CLASS")
        .map(row => row.id) : []);
    const sourceDuties = changedSources.size && draft.courseGroups.length ? await tx.administrativeClassLeadership.findMany({
        where: {administrativeClassId: {in: [...changedSources]}, isActive: true},
        select: {id: true, administrativeClassId: true, position: true, account: {select: {id: true, name: true, localUsername: true}}},
        orderBy: {id: "asc"},
    }) : [];
    return planSchoolOrganization({school, term, grade, subjects, workspaces, historicalTargets, changedSubjectAccess, sourceDuties}, draft, issues);
}

export function previewSchoolOrganizationImport({managerAccountId, schoolId, input}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        return (await observe(tx, schoolId, normalizeSchoolOrganization(input))).preview;
    }, reads);
}

async function receiptOf(tx, schoolId, requestId) {
    const [record] = await tx.$queryRaw`SELECT "actorId", digest, result FROM "SchoolOrganizationImportReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return record;
}

export function getSchoolOrganizationImportReceipt({managerAccountId, schoolId, requestId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const prior = organizationRequestId(requestId) ? await receiptOf(tx, schoolId, requestId) : null;
        if (prior?.actorId !== managerAccountId) throw failure("RECEIPT_NOT_FOUND", "暂未找到本次导入回执。", 404);
        return prior.result;
    }, reads);
}

async function writeWorkspace(tx, current, item, selectable, target) {
    const data = {name: item.name, isStudentSelectable: selectable, ...target};
    if (!current) return (await tx.workspace.create({data: {...data, code: item.code}})).id;
    if (current.name !== data.name || current.isStudentSelectable !== data.isStudentSelectable || current.subjectId !== (data.subjectId ?? null))
        await tx.workspace.update({where: {id: current.id}, data: {name: item.name, isStudentSelectable: selectable, subjectId: data.subjectId}});
    return current.id;
}

async function apply(tx, schoolId, draft, plan) {
    const gradeId = plan.grade?.id ?? (await tx.grade.create({data: {termId: draft.termId, ...draft.grade}})).id;
    if (draft.archivedCorrection && plan.grade && (plan.grade.name !== draft.grade.name || plan.grade.sortOrder !== draft.grade.sortOrder))
        await tx.grade.update({where: {id: gradeId}, data: {name: draft.grade.name, sortOrder: draft.grade.sortOrder}});
    const subjectIds = new Map((await tx.subject.findMany({where: {schoolId}, select: {code: true, id: true}}))
        .map(row => [row.code, row.id]));
    for (const {item, current} of plan.subjectPlans.values()) {
        if (!current) subjectIds.set(item.code, (await tx.subject.create({data: {schoolId, ...item}})).id);
    }
    const classIds = new Map((await tx.workspace.findMany({where: {termId: draft.termId, gradeId, type: "ADMIN_CLASS"},
        select: {id: true, code: true}})).map(row => [row.code, row.id]));
    for (const {item, current, selectable, rules, beforeRules} of plan.classPlans.values()) {
        const administrativeClassId = await writeWorkspace(tx, current, item, selectable, {termId: draft.termId, gradeId, type: "ADMIN_CLASS"});
        classIds.set(item.code, administrativeClassId);
        for (const [code, before] of beforeRules)
            if (!rules.has(code)) await tx.administrativeClassSubject.delete({where: {administrativeClassId_subjectId:
                {administrativeClassId, subjectId: before.subjectId}}});
        for (const [code, after] of rules) {
            const before = beforeRules.get(code);
            if (before?.deliveryMode === after.deliveryMode && before.isCompulsory === after.isCompulsory) continue;
            const key = {administrativeClassId, subjectId: subjectIds.get(code)};
            const fields = {deliveryMode: after.deliveryMode, isCompulsory: after.isCompulsory};
            await tx.administrativeClassSubject.upsert({where: {administrativeClassId_subjectId: key}, create: {...key, ...fields}, update: fields});
        }
    }
    const courseGroups = [];
    for (const {item, current, selectable, sourceCodes, beforeSources} of plan.groupPlans.values()) {
        const id = await writeWorkspace(tx, current, item, selectable,
            {termId: draft.termId, gradeId, type: "COURSE_GROUP", subjectId: subjectIds.get(item.subjectCode)});
        const removed = (current?.sourceClasses ?? []).filter(row => !sourceCodes.has(row.administrativeClass.code))
            .map(row => row.administrativeClass.id);
        const added = [...sourceCodes].filter(code => !beforeSources.has(code)).map(code => ({workspaceId: id, administrativeClassId: classIds.get(code)}));
        if (removed.length) await tx.workspaceSourceClass.deleteMany({where: {workspaceId: id, administrativeClassId: {in: removed}}});
        if (added.length) await tx.workspaceSourceClass.createMany({data: added});
        courseGroups.push({code: item.code, id});
    }
    const usedSubjects = new Set([...plan.subjectPlans.keys(), ...draft.courseGroups.map(row => row.subjectCode),
        ...draft.administrativeClasses.flatMap(row => row.subjectRules.map(rule => rule.subjectCode))]);
    return {gradeId, subjects: [...usedSubjects].map(code => ({code, id: subjectIds.get(code)})),
        administrativeClasses: [...plan.classPlans.keys()].map(code => ({code, id: classIds.get(code)})), courseGroups};
}

export async function commitSchoolOrganizationImport({managerAccountId, schoolId, actorToken, input}) {
    if (!organizationRequestId(input?.requestId) || !organizationVersion(input?.expectedVersion) ||
        !Array.isArray(input?.expectedEvidence) || input.expectedEvidence.length > 10000 ||
        !input.expectedEvidence.every(row => typeof row?.key === "string" && row.key.length <= 256 && organizationVersion(row.version)))
        throw failure("PREVIEW_REQUIRED", "请先预览并核对本次导入。", 422);
    const parsed = normalizeSchoolOrganization(input);
    const {draft} = parsed, requestId = input.requestId.toLowerCase();
    const digest = activationHash([draft, input.expectedVersion]);
    try {
        return await prisma.$transaction(async tx => {
            await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
            const prior = await receiptOf(tx, schoolId, requestId);
            if (prior) {
                if (prior.actorId !== managerAccountId || prior.digest !== digest)
                    throw failure("REQUEST_CONFLICT", "此请求编号已用于其他导入。");
                return {state: "APPLIED", receipt: prior.result};
            }
            const plan = await observe(tx, schoolId, parsed, true);
            const {preview} = plan;
            if (preview.version !== input.expectedVersion) {
                const old = new Map(input.expectedEvidence.map(row => [row.key, row.version]));
                const changedKeys = preview.evidence.filter(row => old.get(row.key) !== row.version).map(row => row.key);
                const seen = new Set(preview.evidence.map(row => row.key));
                for (const key of old.keys()) if (!seen.has(key)) changedKeys.push(key);
                return {state: "STALE", preview, changedKeys};
            }
            if (!preview.canApply) return {state: "BLOCKED", preview};
            const receipt = {requestId, termId: draft.termId, termStatus: draft.termStatus, ...(await apply(tx, schoolId, draft, plan))};
            await tx.$executeRaw`INSERT INTO "SchoolOrganizationImportReceipt" ("schoolId","requestId","actorId",result,digest)
                VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${JSON.stringify(receipt)}::jsonb, ${digest})`;
            return {state: "APPLIED", receipt};
        }, termActivationTransaction);
    } catch (error) {
        if (error.code === "P2002")
            throw failure("CONCURRENT_CODE", "代码刚被其他操作占用。本次零写入，请刷新预览。");
        throw error;
    }
}
