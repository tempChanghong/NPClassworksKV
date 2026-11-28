import {createHash} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {courseGroupSourceScope} from "../domain/academicStructureManagement.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {readScopedTerm} from "./scopedTermStructure.js";

const modes = new Set(["ADMIN_CLASS", "COURSE_GROUP", "NOT_OFFERED"]);
const version = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const readTransaction = {isolationLevel: "RepeatableRead", timeout: 15000};
const label = {id: true, name: true, code: true};
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = value => typeof value === "string" && value.length > 0 && value.length <= 191;
const proof = value => typeof value === "string" && version.test(value);
const problem = (message, code, status = 422) => authorizationError(message, code, status);
const invalid = () => problem("请核对完整的科目表、授课方式与必修设置。", "CLASS_RULE_INVALID");
const reviewRequired = () => problem("此页面缺少完整预览。请刷新或重新打开页面，核对整班授课安排后再提交。",
    "CLASS_RULE_REVIEW_REQUIRED", 409);
const missingReceipt = () => problem("暂未找到本账号这次保存的回执。", "CLASS_RULE_RECEIPT_NOT_FOUND", 404);

function readDraft(input, saving = false) {
    if (!proof(input?.baselineVersion) || saving && !proof(input.previewVersion)) throw reviewRequired();
    if (!id(input.termId) || typeof input.editArchived !== "boolean" || !Array.isArray(input.rows) ||
        input.rows.some(row => !id(row?.subjectId) || !modes.has(row.mode) ||
            typeof row.compulsory !== "boolean" || row.mode === "NOT_OFFERED" && row.compulsory) ||
        new Set(input.rows.map(row => row.subjectId)).size !== input.rows.length) throw invalid();
    const rows = input.rows.map(({subjectId, mode, compulsory}) => ({subjectId, mode, compulsory}))
        .sort((left, right) => left.subjectId.localeCompare(right.subjectId));
    const draft = {termId: input.termId, baselineVersion: input.baselineVersion, rows, editArchived: input.editArchived};
    if (!saving) return draft;
    if (typeof input.requestId !== "string" || !uuid.test(input.requestId) || !Array.isArray(input.confirmedSourceIds) ||
        input.confirmedSourceIds.some(value => !id(value)) || new Set(input.confirmedSourceIds).size !== input.confirmedSourceIds.length ||
        typeof input.confirmClear !== "boolean") throw invalid();
    return {...draft, previewVersion: input.previewVersion, requestId: input.requestId.toLowerCase(),
        confirmedSourceIds: [...input.confirmedSourceIds].sort(), confirmClear: input.confirmClear};
}

async function snapshot(tx, {schoolId, classId}, requestedTerm) {
    const room = await tx.workspace.findFirst({where: {id: classId, type: "ADMIN_CLASS", term: {schoolId}},
        select: {...label, gradeId: true, termId: true, isActive: true, updatedAt: true}});
    if (!room) throw problem("行政班不存在或不属于本校。", "CLASS_RULE_ROOM_NOT_FOUND", 404);
    if (requestedTerm !== undefined && requestedTerm !== room.termId)
        throw problem("行政班不属于所选学期。请按当前班级地址重新选择。", "CLASS_RULE_TERM_CHANGED", 409);
    const scope = await readScopedTerm(tx, schoolId, room.termId);
    if (requestedTerm === undefined && scope.term.status !== "ACTIVE")
        throw problem("此班不在当前启用学期。请先选择它所属的学期。", "CLASS_RULE_TERM_CHANGED", 409);
    const [subjects, rules, groups, assignments] = await Promise.all([
        tx.subject.findMany({where: {schoolId}, select: {...label, category: true, sortOrder: true, updatedAt: true},
            orderBy: [{sortOrder: "asc"}, {code: "asc"}, {id: "asc"}]}),
        tx.administrativeClassSubject.findMany({where: {administrativeClassId: classId}, orderBy: {subjectId: "asc"}}),
        tx.workspace.findMany({where: {sourceClasses: {some: {administrativeClassId: classId}}},
            orderBy: {id: "asc"}, select: {...label, type: true, termId: true, gradeId: true, subjectId: true,
                isActive: true, isStudentSelectable: true, updatedAt: true,
                sourceClasses: {orderBy: {administrativeClassId: "asc"}, include: {
                    administrativeClass: {select: {...label, termId: true, gradeId: true, type: true, isActive: true}},
                }}}}),
        tx.teachingAssignment.findMany({where: {workspaceId: classId}, orderBy: {id: "asc"},
            select: {id: true, accountId: true, subjectId: true, position: true, isActive: true, updatedAt: true,
                account: {select: {name: true, localUsername: true, localDisabled: true}}}}),
    ]);
    const knownSubjects = new Set(subjects.map(subject => subject.id));
    if (rules.some(row => !knownSubjects.has(row.subjectId)) || assignments.some(row => !knownSubjects.has(row.subjectId)) ||
        groups.some(group => group.termId !== room.termId || group.type !== "COURSE_GROUP" || !knownSubjects.has(group.subjectId) ||
            group.sourceClasses.some(row => row.administrativeClass.termId !== room.termId || row.administrativeClass.type !== "ADMIN_CLASS")))
        throw problem("班级有无法按本学期和学科目录核对的已有关系。请先核对原安排。", "CLASS_RULE_EXISTING_SCOPE_INVALID", 409);
    const ruleBySubject = new Map(rules.map(rule => [rule.subjectId, rule]));
    const groupsBySubject = Map.groupBy(groups, row => row.subjectId);
    const assignmentsBySubject = Map.groupBy(assignments, row => row.subjectId);
    const rows = subjects.map(subject => {
        const rule = ruleBySubject.get(subject.id);
        return {subjectId: subject.id, code: subject.code, name: subject.name, category: subject.category,
            mode: rule?.deliveryMode ?? "NOT_OFFERED", compulsory: rule?.isCompulsory ?? false,
            groups: (groupsBySubject.get(subject.id) ?? []).map(group => ({
                id: group.id, name: group.name, code: group.code, isActive: group.isActive,
                scopeValid: group.sourceClasses.every(({administrativeClass}) =>
                    Object.entries(courseGroupSourceScope(group)).every(([key, value]) => administrativeClass[key] === value)),
                isStudentSelectable: group.isStudentSelectable, sources: group.sourceClasses.map(({administrativeClass}) => ({
                    id: administrativeClass.id, name: administrativeClass.name, code: administrativeClass.code,
                })),
            })), assignments: (assignmentsBySubject.get(subject.id) ?? []).map(row => ({
                id: row.id, accountId: row.accountId, teacherName: row.account.name || row.account.localUsername || "教师",
                position: row.position, isActive: row.isActive,
            }))};
    });
    const term = {id: scope.term.id, name: scope.term.name, status: scope.term.status};
    const classroom = {id: room.id, name: room.name, code: room.code, gradeId: room.gradeId, isActive: room.isActive};
    return {schoolId, term, classroom, version: hash([scope.scopeVersion, room, subjects, rules, groups, assignments]), rows};
}

function review(current, draft) {
    const blank = {current, version: null, changes: [], removals: [], issues: [], notices: [], clearsClass: false, canApply: false};
    if (current.version !== draft.baselineVersion) return {state: "STALE", ...blank};
    const submitted = new Map(draft.rows.map(row => [row.subjectId, row]));
    if (submitted.size !== current.rows.length || current.rows.some(row => !submitted.has(row.subjectId))) throw invalid();

    const changes = [], removals = [], issues = [], notices = [];
    const add = (list, subjectId, code, message, action) => list.push({subjectId, code, message, action});
    if (!current.classroom.isActive)
        throw problem("该班已停用，暂时只能查看原安排。", "CLASS_RULE_ROOM_INACTIVE", 409);
    if (current.term.status === "ARCHIVED" && !draft.editArchived)
        throw problem("请先明确更正这个归档学期的整班规则。", "CLASS_RULE_ARCHIVE_CONFIRM_REQUIRED", 409);
    for (const original of current.rows) {
        const next = submitted.get(original.subjectId);
        if (next.mode === original.mode && next.compulsory === original.compulsory) continue;
        const {subjectId} = next;
        changes.push(next);
        const invalidGroups = original.groups.filter(group => !group.scopeValid);
        for (const group of invalidGroups)
            add(issues, subjectId, "CLASS_RULE_SOURCE_SCOPE_INVALID",
                `${group.name}（${group.code}）的来源与教学班年级不一致。请先核对原关联。`, "COURSE_GROUPS");
        if (original.assignments.some(row => row.isActive) && next.mode !== "ADMIN_CLASS")
            add(issues, subjectId, "CLASS_RULE_ACTIVE_TEACHING", "仍有有效随班任课，请先处理该科任课。", "TEACHING");
        if (next.mode === "COURSE_GROUP" && !original.groups.some(group => group.scopeValid && group.isActive && group.isStudentSelectable)) {
            if (next.compulsory)
                add(issues, subjectId, "CLASS_RULE_REQUIRED_WITHOUT_GROUP", "必修走班缺少可自选的教学班，学生无法完成选课。", "COURSE_GROUPS");
            else add(notices, subjectId, "CLASS_RULE_OPTIONAL_WITHOUT_GROUP", "暂无可自选的教学班，学生可选择不修读。", "COURSE_GROUPS");
        }
        if (next.mode !== "COURSE_GROUP" && next.mode !== original.mode) {
            for (const group of original.groups.filter(group => group.scopeValid)) removals.push({subjectId, groupId: group.id, groupName: group.name, groupCode: group.code,
                isActive: group.isActive, remainingSources: group.sources.filter(row => row.id !== current.classroom.id)});
        }
    }
    const clearsClass = changes.length > 0 && draft.rows.every(row => row.mode === "NOT_OFFERED");
    return {state: "READY", current, version: hash([current.version, draft.rows, draft.editArchived]), changes, removals, issues, notices,
        clearsClass, canApply: changes.length > 0 && issues.length === 0};
}

export function getClassSubjectRules(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        return snapshot(tx, args, args.termId);
    }, readTransaction);
}

export function previewClassSubjectRules(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        const draft = readDraft(args.input);
        return review(await snapshot(tx, args, draft.termId), draft);
    }, readTransaction);
}

async function findReceipt(tx, schoolId, requestId) {
    const [record] = await tx.$queryRaw`SELECT "actorId", digest, result FROM "ClassSubjectRuleReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return record;
}

export function getClassSubjectRuleReceipt({managerAccountId, schoolId, classId, requestId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        if (!uuid.test(requestId ?? "")) throw missingReceipt();
        const found = await findReceipt(tx, schoolId, requestId);
        if (found?.actorId !== managerAccountId || found.result.classId !== classId) throw missingReceipt();
        return found.result;
    }, readTransaction);
}

export function saveClassSubjectRules(args) {
    const {schoolId, classId, managerAccountId, actorToken} = args;
    return prisma.$transaction(async tx => {
        await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
        const draft = readDraft(args.input, true);
        const {requestId} = draft;
        const digest = hash([classId, draft]);
        const previous = await findReceipt(tx, schoolId, requestId);
        if (previous && (previous.actorId !== managerAccountId || previous.digest !== digest))
            throw problem("此编号已用于另一项操作。请重新核对。", "CLASS_RULE_REQUEST_CONFLICT", 409);
        const current = await snapshot(tx, args, draft.termId);
        if (previous) return {state: "APPLIED", current, receipt: previous.result, preview: null};
        const plan = review(current, draft);
        if (plan.state === "STALE" || plan.version !== draft.previewVersion)
            return {state: "STALE", current, receipt: null, preview: plan};
        const removedSourceIds = plan.removals.map(row => row.groupId).sort();
        if (!plan.canApply || plan.clearsClass && !draft.confirmClear ||
            removedSourceIds.length !== draft.confirmedSourceIds.length ||
            removedSourceIds.some((value, index) => value !== draft.confirmedSourceIds[index])) {
            return {state: "BLOCKED", current, receipt: null, preview: plan};
        }

        if (removedSourceIds.length)
            await tx.workspaceSourceClass.deleteMany({where: {administrativeClassId: classId, workspaceId: {in: removedSourceIds}}});
        for (const row of plan.changes) {
            const key = {administrativeClassId: classId, subjectId: row.subjectId};
            if (row.mode === "NOT_OFFERED") await tx.administrativeClassSubject.delete({where: {administrativeClassId_subjectId: key}});
            else {
                const values = {deliveryMode: row.mode, isCompulsory: row.compulsory};
                await tx.administrativeClassSubject.upsert({where: {administrativeClassId_subjectId: key}, create: {...key, ...values}, update: values});
            }
        }
        const savedAt = new Date();
        await tx.workspace.update({where: {id: classId}, data: {updatedAt: savedAt}});
        const receipt = {schoolId, termId: draft.termId, classId, requestId, savedAt: savedAt.toISOString(), changes: plan.changes, removedSourceIds};
        await tx.$executeRaw`INSERT INTO "ClassSubjectRuleReceipt" ("schoolId", "requestId", "actorId", digest, result)
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${digest}, ${JSON.stringify(receipt)}::jsonb)`;
        return {state: "APPLIED", current: await snapshot(tx, args, draft.termId), receipt, preview: null};
    }, termActivationTransaction);
}
