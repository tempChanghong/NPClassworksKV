import {createHash} from "node:crypto";
import {readDeployment} from "../domain/npep/deployment.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {activationChanged, activationDifferences, applyAcademicTermActivation, getAcademicTermReadiness, lockTermActivation, termActivationTransaction}
    from "./academicTermTransitionService.js";
import {currentTermActivation, findTermActivationReceipt, isUnmatchedActivationScreen, latestTermActivation, listTermScreenPlacements,
    saveTermOperationReceipt} from "./termActivationReceipts.js";
import {describeTermScreenPlacement, placementBindingSelect} from "./termScreenPlacementService.js";
import {nativeObservation, schoolManagementAdminUrl, verifiedDeployment} from "./schoolManagementOverviewService.js";
import {applyTermClonePlan, assertTermCloneTargetAvailable, readTermClonePlan} from "./termClonePlan.js";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const publicTerm = {id: true, name: true, academicYear: true, semester: true, status: true, startsAt: true, endsAt: true};
const readOptions = {isolationLevel: "RepeatableRead", timeout: 15000};
const fail = (message, code, status = 409, details) => authorizationError(message, code, status, details);
const changed = () => fail("当前启用学期或来源配置已变化，请重新核对", "TERM_DRAFT_SOURCE_CHANGED");

export function presentTerm(term) {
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
        const [activeTerm, terms, latestActivation, statusHistory] = await Promise.all([
            readActiveTerm(tx, schoolId),
            tx.academicTerm.findMany({where: {schoolId}, select: publicTerm,
                orderBy: [{academicYear: "desc"}, {semester: "desc"}, {id: "asc"}]}),
            latestTermActivation(tx, schoolId, {accountId}),
            tx.$queryRaw`SELECT "requestId", "termId", coalesce(result->>'operation', 'ACTIVATE') AS operation,
                     result->'term'->>'name' AS "termName", "createdAt"
                FROM "TermActivationReceipt" WHERE "schoolId" = ${schoolId}
                AND "actorId" = ${accountId} AND result->>'operation' IS NOT NULL
                ORDER BY "createdAt" DESC, "requestId" DESC`,
        ]);
        const adminUrl = schoolManagementAdminUrl();
        return {schoolId, activeTerm, terms, detailsSupported: true, drafts: terms.filter(term => term.status === "DRAFT"),
            hasAnyTerm: terms.length > 0, latestActivationRequestId: latestActivation?.requestId ?? null,
            latestStatusRequestId: statusHistory[0]?.requestId ?? null, statusHistory,
            adminUrl, setupUrl: adminUrl ? new URL("setup", adminUrl).href : null};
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

function previewOf(plan, accountId, activeTerm) {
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
        version: hash([accountId, plan, activeTerm]),
    };
}

async function observe(tx, {accountId, schoolId}, {sourceTermId, target}, lock = false) {
    const source = await tx.academicTerm.findFirst({where: {id: sourceTermId, schoolId}, select: {id: true}});
    if (!source) throw changed();
    const activeTerm = await readActiveTerm(tx, schoolId, lock);
    const plan = await readTermClonePlan(tx, sourceTermId, target, {transitionMode: true, validateRange: true});
    await assertTermCloneTargetAvailable(tx, plan);
    return {plan, preview: previewOf(plan, accountId, activeTerm)};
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
            await lockTermActivation(tx, accountId, schoolId, args.actorToken);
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

async function readPreparationCheck(tx, {accountId, schoolId, termId}, deployment) {
    const term = await tx.academicTerm.findFirst({where: {id: termId, schoolId}});
    if (!term) throw fail("草稿不存在或不属于本校", "TERM_NOT_FOUND", 404);
    if (term.status !== "DRAFT") throw fail("该学期已不再处于准备中，请刷新列表", "TERM_DRAFT_CHANGED");
    const ready = await getAcademicTermReadiness({accountId, termId, deployment}, tx);
    const activeTerm = presentTerm(ready.scopeActiveTerm);
    const screens = ready.screenMappings.map(row => {
        const needsRePair = row.paired && (row.targetClass !== null || activeTerm?.id === row.originalClass?.termId);
        return {
            bindingId: row.screenId, name: row.screenName, fromClass: row.originalClass, targetClass: row.targetClass,
            nativeImpact: !row.targetClass ? "NO_REBIND" : needsRePair ? "REPAIR_REQUIRED" : "VERIFY",
            archiveInvalidatesNative: needsRePair && !row.targetClass,
        };
    });
    return {ready, check: {schoolId, term: presentTerm(term), activeTerm, activationProof: ready.activationProof, archiveInvalidatesNative: activeTerm !== null,
        evidenceComplete: !ready.missingScreenEvidence,
        blockingDiagnostics: ready.blockingDiagnostics,
        reminders: ready.overview.diagnostics.filter(row => row.severity !== "ERROR" && row.source !== "SCREEN"), screens}};
}

export function getTermPreparationCheck(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.accountId, args.schoolId, tx);
        return (await readPreparationCheck(tx, args, args.deployment ?? readDeployment)).check;
    }, readOptions);
}

const versionHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function validateActivation(input) {
    const {requestId, proof} = input ?? {};
    if (typeof requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId) ||
        !versionHash(proof?.version) || !versionHash(proof.termVersion) || !versionHash(proof.diagnosticsVersion) ||
        !Array.isArray(proof.screens) || proof.screens.some(row => typeof row?.bindingId !== "string" ||
            !row.bindingId.length || row.bindingId.length > 191 || !versionHash(row.version)) ||
        new Set(proof.screens.map(row => row.bindingId)).size !== proof.screens.length)
        throw fail("请重新读取启用检查后再确认", "TERM_ACTIVATION_REQUEST_INVALID", 422);
    return {requestId: requestId.toLowerCase(), proof};
}

export async function readActivationOutcome(tx, schoolId, receipt, deployment) {
    const activeTerm = await readActiveTerm(tx, schoolId);
    const current = await currentTermActivation(tx, schoolId, activeTerm?.id);
    const isCurrentRound = current?.requestId === receipt.requestId;
    const ids = receipt.screens.map(row => row.bindingId);
    const [bindings, config, devices] = ids.length ? await Promise.all([
        tx.classroomScreenBinding.findMany({where: {schoolId, id: {in: ids}}, select: placementBindingSelect}),
        verifiedDeployment(tx, deployment),
        tx.npepDevice.findMany({
            where: {schoolId, screenBindingId: {in: ids}}, orderBy: [{createdAt: "desc"}, {id: "desc"}],
            select: {id: true, screenBindingId: true, administrativeClassId: true, serverInstanceId: true, deploymentEpoch: true,
                state: true, bindingRevision: true, credentialExpiresAt: true, reportHistoryComplete: true,
                lastSequence: true, lastSeenAt: true, lastReportedAt: true, status: true},
        }),
    ]) : [[], null, []];
    const byBinding = new Map(bindings.map(row => [row.id, row]));
    const deviceGroups = Map.groupBy(devices, row => row.screenBindingId);
    const placements = receipt.screens.some(isUnmatchedActivationScreen)
        ? new Map((await listTermScreenPlacements(tx, schoolId, receipt.requestId)).map(row => [row.bindingId, row])) : new Map();
    const now = new Date();
    const screens = receipt.screens.map(row => {
        const binding = byBinding.get(row.bindingId);
        const room = binding?.administrativeClass;
        const live = room?.term?.schoolId === schoolId ? {
            classId: room.id, className: room.name, termId: room.termId, termName: room.term?.name ?? null,
            ...(binding.isActive && room.termId === activeTerm?.id ? nativeObservation(binding, deviceGroups.get(row.bindingId) ?? [], config, now) :
                {state: "TERM_INACTIVE", lastReportedAt: null}),
        } : null;
        const rowState = {...row, live};
        if (isUnmatchedActivationScreen(row)) {
            const placement = describeTermScreenPlacement(binding, row.fromClass.id,
                isCurrentRound ? activeTerm?.id : null, placements.get(row.bindingId),
                config, deviceGroups.get(row.bindingId) ?? [], now);
            if (placement) return {...rowState, status: "VERIFY", lastReportedAt: null, placement};
        }
        const destination = row.rebound ? row.targetClass : row.fromClass;
        if (!binding?.isActive || !destination || binding.administrativeClassId !== destination.id || !isCurrentRound)
            return {...rowState, status: "VERIFY", lastReportedAt: null};
        if (!row.rebound && (!receipt.operation || row.fromClass?.termId !== receipt.term.id))
            return {...rowState, status: "RETAINED_ORIGINAL", lastReportedAt: null};
        const native = nativeObservation(binding, deviceGroups.get(row.bindingId) ?? [], config, now);
        const status = native.state === "REPAIR_REQUIRED" || native.state === "AWAITING_REPORT" || native.state === "REPORTED" ||
            native.state === "AWAITING_PAIRING" ? native.state : "VERIFY";
        return {...rowState, status, lastReportedAt: native.lastReportedAt};
    });
    return {receipt, activeTerm, screens, placementSupported: true, isCurrentRound};
}

export function getTermActivationReceipt({accountId, schoolId, requestId, deployment = readDeployment}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(accountId, schoolId, tx);
        if (typeof requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId))
            throw fail("未找到本次启用回执", "TERM_ACTIVATION_RECEIPT_NOT_FOUND", 404);
        const known = await findTermActivationReceipt(tx, schoolId, requestId);
        if (known?.actorId !== accountId || (known.result.operation && known.result.operation !== "ACTIVATE"))
            throw fail("未找到本次启用回执", "TERM_ACTIVATION_RECEIPT_NOT_FOUND", 404);
        return readActivationOutcome(tx, schoolId, known.result, deployment);
    }, readOptions);
}

export async function commitTermActivation({accountId, schoolId, termId, input, actorToken, deployment = readDeployment}) {
    try {
        return await prisma.$transaction(async tx => {
            await lockTermActivation(tx, accountId, schoolId, actorToken);
            const {requestId, proof} = validateActivation(input);
            const digest = hash([termId, proof.version]);
            const known = await findTermActivationReceipt(tx, schoolId, requestId);
            if (known) {
                if (known.actorId !== accountId || known.termId !== termId || known.digest !== digest)
                    throw fail("启用请求编号已用于其他操作", "TERM_ACTIVATION_REQUEST_CONFLICT");
                return {state: "APPLIED", ...await readActivationOutcome(tx, schoolId, known.result, deployment)};
            }
            const {ready, check} = await readPreparationCheck(tx, {accountId, schoolId, termId}, deployment);
            if (check.activationProof.version !== proof.version)
                return {state: "STALE", changes: activationDifferences(proof, check.activationProof,
                    new Map(check.screens.map(row => [row.bindingId, row.name]))), check};
            const applied = await applyAcademicTermActivation(tx, ready);
            const receipt = {requestId, term: presentTerm(applied.term), archivedTerm: presentTerm(applied.archivedTerm),
                archiveInvalidatesNative: applied.archivedTerm !== null,
                reboundScreens: applied.reboundScreens, screens: check.screens.map(row => ({...row,
                    rebound: Boolean(row.targetClass && row.targetClass.id !== row.fromClass?.id)}))};
            await saveTermOperationReceipt(tx, {schoolId, requestId, accountId, termId, receipt, digest, activated: true});
            return {state: "APPLIED", ...await readActivationOutcome(tx, schoolId, receipt, deployment)};
        }, termActivationTransaction);
    } catch (error) {
        if (error.code === "P2034" || error.code === "TERM_DRAFT_CHANGED") throw activationChanged();
        throw error;
    }
}
