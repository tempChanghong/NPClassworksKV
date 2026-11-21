import {createHash} from "node:crypto";
import {readDeployment} from "../domain/npep/deployment.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {getAcademicTermReadiness} from "./academicTermTransitionService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {schoolManagementAdminUrl, verifiedDeployment} from "./schoolManagementOverviewService.js";
import {applyTermClonePlan, assertTermCloneTargetAvailable, readTermClonePlan} from "./termClonePlan.js";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const publicTerm = {id: true, name: true, academicYear: true, semester: true, status: true, startsAt: true, endsAt: true};
const readOptions = {isolationLevel: "RepeatableRead", timeout: 15000};
const fail = (message, code, status = 409, details) => authorizationError(message, code, status, details);
const changed = () => fail("当前启用学期或来源配置已变化，请重新核对", "TERM_DRAFT_SOURCE_CHANGED");

function presentTerm(term) {
    if (!term) return null;
    return Object.fromEntries(Object.keys(publicTerm).map(key => [key, term[key]]));
}

async function readActiveTerm(client, schoolId, lock = false) {
    const terms = lock
        ? await client.$queryRaw`SELECT id, name, "academicYear", semester, status, "startsAt", "endsAt"
            FROM "AcademicTerm" WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`
        : await client.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: publicTerm, take: 2});
    return terms.length === 1 ? terms[0] : null;
}

export function getTermPreparation({accountId, schoolId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(accountId, schoolId, tx);
        const [activeTerm, drafts, count] = await Promise.all([
            readActiveTerm(tx, schoolId),
            tx.academicTerm.findMany({where: {schoolId, status: "DRAFT"}, select: publicTerm,
                orderBy: [{academicYear: "desc"}, {semester: "desc"}, {id: "asc"}]}),
            tx.academicTerm.count({where: {schoolId}}),
        ]);
        const adminUrl = schoolManagementAdminUrl();
        return {schoolId, activeTerm, drafts, hasAnyTerm: count > 0, adminUrl, setupUrl: adminUrl ? new URL("setup", adminUrl).href : null};
    }, readOptions);
}

function validateDraft(input) {
    const {sourceTermId, target} = input ?? {};
    if (typeof sourceTermId !== "string" || sourceTermId.length < 1 || sourceTermId.length > 191 ||
        typeof target?.name !== "string" || !target.name.trim() || target.name.trim().length > 191 ||
        !Number.isInteger(target.academicYear) || !Number.isInteger(target.semester) ||
        ["startsAt", "endsAt"].some(key => target[key] != null && (typeof target[key] !== "string" || !target[key].trim())) ||
        ["carryWorkspaceMembers", "carryTeachingAssignments", "carryLeaderships", "carryPendingInvitations"]
            .some(key => target[key] !== undefined && typeof target[key] !== "boolean")) {
        throw fail("请核对源学期、目标名称和继承选项", "INVALID_TARGET_TERM", 400);
    }
    return {sourceTermId, target};
}

function requestIdOf(request) {
    if (typeof request !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request))
        throw fail("草稿请求编号无效", "TERM_DRAFT_REQUEST_INVALID", 422);
    return request.toLowerCase();
}

function person(row) {
    const {name, localUsername, email} = row.account;
    return {accountId: row.accountId, name: name || localUsername || email || "教师", position: row.position};
}

function previewOf(plan, accountId) {
    const {term, settings, carry, counts, grades, workspaces} = plan;
    const byId = new Map(workspaces.map(row => [row.id, row]));
    const classLabel = ({id, name, code}) => ({id, name, code});
    return {
        source: presentTerm(term), target: settings, carry, counts,
        workspaces: workspaces.map(row => ({...classLabel(row), type: row.type, isActive: row.isActive, subjectName: row.subject?.name ?? null,
            sourceClasses: row.sourceClasses.map(link => classLabel(byId.get(link.administrativeClassId))),
            assignments: row.teachingAssignments.map(person), duties: row.leaderships.map(person),
            workspaceMembers: row.members.length, pendingInvitations: row.pendingInvitations.length,
        })),
        gradeDuties: grades.filter(row => row.leaderships.length).map(row => ({...classLabel(row), duties: row.leaderships.map(person)})),
        version: hash([accountId, plan]),
    };
}

async function observe(tx, {accountId, schoolId}, {sourceTermId, target}, lock = false) {
    if ((await readActiveTerm(tx, schoolId, lock))?.id !== sourceTermId) throw changed();
    const plan = await readTermClonePlan(tx, sourceTermId, target, {transitionMode: true, validateRange: true});
    await assertTermCloneTargetAvailable(tx, plan);
    return {plan, preview: previewOf(plan, accountId)};
}

export function previewTermDraft(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.accountId, args.schoolId, tx);
        return (await observe(tx, args, validateDraft(args.input))).preview;
    }, readOptions);
}

async function findReceipt(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", "termId", counts, digest FROM "TermPreparationReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}
const receiptOf = (requestId, {termId, counts}) => ({requestId, termId, counts});

export function getTermDraftReceipt({accountId, schoolId, requestId: value}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(accountId, schoolId, tx);
        const requestId = requestIdOf(value);
        const known = await findReceipt(tx, schoolId, requestId);
        if (known?.actorId !== accountId) throw fail("暂未找到本次草稿回执", "TERM_DRAFT_RECEIPT_NOT_FOUND", 404);
        return receiptOf(requestId, known);
    }, readOptions);
}

export async function commitTermDraft(args) {
    const {accountId, schoolId, input} = args;
    try {
        return await prisma.$transaction(async tx => {
            await lockSchoolManagement(tx, accountId, schoolId);
            const draft = validateDraft(input);
            const requestId = requestIdOf(input?.requestId);
            const {expectedVersion} = input;
            if (typeof expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedVersion))
                throw fail("请先预览草稿继承内容", "TERM_DRAFT_REQUEST_INVALID", 422);
            const digest = hash([draft.sourceTermId, draft.target.academicYear, draft.target.semester, draft.target.name.trim(),
                draft.target.startsAt || null, draft.target.endsAt || null, draft.target.carryWorkspaceMembers !== false,
                draft.target.carryTeachingAssignments !== false, draft.target.carryLeaderships !== false,
                draft.target.carryPendingInvitations === true, expectedVersion]);
            const known = await findReceipt(tx, schoolId, requestId);
            if (known) {
                if (known.actorId !== accountId || known.digest !== digest) throw fail("请求编号已用于其他草稿操作", "TERM_DRAFT_REQUEST_CONFLICT");
                return {state: "APPLIED", receipt: receiptOf(requestId, known)};
            }
            const {plan, preview} = await observe(tx, args, draft, true);
            if (preview.version !== expectedVersion) return {state: "STALE", preview};
            const created = await applyTermClonePlan(tx, plan);
            const counts = JSON.stringify(plan.counts);
            await tx.$executeRaw`INSERT INTO "TermPreparationReceipt" ("schoolId", "requestId", "actorId", "termId", counts, digest)
                VALUES (${schoolId}, ${requestId}::uuid, ${accountId}, ${created.id}, ${counts}::jsonb, ${digest})`;
            return {state: "APPLIED", receipt: {requestId, termId: created.id, counts: plan.counts}};
        }, {isolationLevel: "Serializable", timeout: 30000});
    } catch (error) {
        if (error.code === "P2034") throw changed();
        if (error.code === "P2002" && input?.target) {
            const existing = await prisma.academicTerm.findUnique({where: {schoolId_academicYear_semester: {schoolId,
                academicYear: input.target.academicYear, semester: input.target.semester}}, select: {id: true, status: true}});
            if (existing) throw fail("目标学年和学期已存在，可查看该学期", "TARGET_TERM_EXISTS", 409, {termId: existing.id, status: existing.status});
        }
        throw error;
    }
}

export function getTermPreparationCheck({accountId, schoolId, termId, deployment = readDeployment}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(accountId, schoolId, tx);
        const term = await tx.academicTerm.findFirst({where: {id: termId, schoolId}});
        if (!term) throw fail("草稿不存在或不属于本校", "TERM_NOT_FOUND", 404);
        if (term.status !== "DRAFT") throw fail("该学期已不再处于准备中，请刷新列表", "TERM_DRAFT_CHANGED");
        const [ready, activeTerm] = await Promise.all([
            getAcademicTermReadiness({accountId, termId}, tx),
            readActiveTerm(tx, schoolId),
        ]);
        const mapped = ready.screenMappings.filter(row => row.targetClass);
        const config = mapped.length ? await verifiedDeployment(tx, deployment) : null;
        const now = new Date();
        const devices = config ? await tx.npepDevice.findMany({
            where: {schoolId, screenBindingId: {in: mapped.map(row => row.screenId)}, state: "ACTIVE",
                serverInstanceId: config.serverInstanceId, deploymentEpoch: config.deploymentEpoch, credentialExpiresAt: {gt: now}},
            select: {screenBindingId: true, bindingRevision: true, administrativeClassId: true},
        }) : [];
        const byBinding = Map.groupBy(devices, row => row.screenBindingId);
        const screens = ready.screenMappings.map(row => ({
            bindingId: row.screenId, name: row.screenName, fromClass: row.originalClass, targetClass: row.targetClass,
            nativeImpact: !row.targetClass ? "NO_REBIND" : (byBinding.get(row.screenId) ?? []).some(device =>
                device.bindingRevision === row.bindingRevision && device.administrativeClassId === row.originalClass?.id)
                ? "REPAIR_REQUIRED" : "VERIFY",
        }));
        return {schoolId, term: presentTerm(term), activeTerm,
            blockingDiagnostics: ready.blockingDiagnostics,
            reminders: ready.overview.diagnostics.filter(row => row.severity !== "ERROR" && row.source !== "SCREEN"), screens};
    }, readOptions);
}
