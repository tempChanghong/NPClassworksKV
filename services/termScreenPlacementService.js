import {prisma} from "../utils/prisma.js";
import {readDeployment} from "../domain/npep/deployment.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {activationHash, lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {rotateClassroomScreenCredential} from "./classroomScreenService.js";
import {nativeObservation, verifiedDeployment} from "./schoolManagementOverviewService.js";
import {currentTermActivation, isUnmatchedActivationScreen, listTermScreenPlacements, recordedTermActivation} from "./termActivationReceipts.js";

const readOptions = {isolationLevel: "RepeatableRead", timeout: 15000};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const version = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const id = value => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 191;
const fail = (message, code, status = 409, details) => authorizationError(message, code, status, details);
const changed = (reason, message) => fail(message, "TERM_SCREEN_PLACEMENT_CHANGED", 409, {reason});
const notFound = () => fail("这台屏没有本次启用保留的安排记录", "TERM_SCREEN_PLACEMENT_NOT_AVAILABLE", 404);
const receiptNotFound = () => fail("未找到本次安排回执", "TERM_SCREEN_PLACEMENT_RECEIPT_NOT_FOUND", 404);
const termSelect = {id: true, name: true, academicYear: true, semester: true, status: true, startsAt: true, endsAt: true};
const classSelect = {id: true, name: true, code: true, termId: true, isActive: true, type: true, grade: {select: {name: true}},
    term: {select: {schoolId: true, name: true}}};
export const placementBindingSelect = {
    id: true, name: true, administrativeClassId: true, isActive: true, npepBindingRevision: true, credentialVersion: true,
    npepPairingEnabled: true, npepPrepared: true, administrativeClass: {select: classSelect},
};
const devicesSelect = {screenBindingId: true, administrativeClassId: true, serverInstanceId: true, deploymentEpoch: true,
    state: true, bindingRevision: true, credentialExpiresAt: true, reportHistoryComplete: true,
    lastSequence: true, lastSeenAt: true, lastReportedAt: true, status: true};

const label = room => ({id: room.id, name: room.name, code: room.code, gradeName: room.grade?.name ?? null});

export function describeTermScreenPlacement(binding, originalClassId, termId, record, config, devices, now) {
    const room = binding?.administrativeClass;
    if (!binding?.isActive || !room?.isActive || room.type !== "ADMIN_CLASS" || room.termId !== termId || room.id === originalClassId) {
        return record ? {targetClass: record.targetClass, source: "CONSOLE", status: "VERIFY",
            arrangedAt: record.createdAt, lastReportedAt: null, bindingConfirmed: false} : null;
    }
    const known = record?.targetClassId === room.id;
    const prior = record && !known ? {recordedTargetClass: record.targetClass, recordedAt: record.createdAt} : {};
    const observation = nativeObservation(binding, devices, config, now);
    const status = {
        REPAIR_REQUIRED: "AWAITING_PAIRING", AWAITING_PAIRING: "AWAITING_PAIRING",
        AWAITING_REPORT: "AWAITING_REPORT", REPORTED: "REPORTED",
    }[observation.state] ?? "VERIFY";
    return {targetClass: label(room), source: known ? "CONSOLE" : "OBSERVED", status,
        arrangedAt: known ? record.createdAt : null, lastReportedAt: status === "REPORTED" ? observation.lastReportedAt : null,
        bindingConfirmed: true, ...prior};
}

async function observePlacement(tx, schoolId, term, binding, fromClassId, record, deployment) {
    const [config, devices] = binding && term?.status === "ACTIVE" && binding.administrativeClassId !== fromClassId ? await Promise.all([
        verifiedDeployment(tx, deployment),
        tx.npepDevice.findMany({where: {schoolId, screenBindingId: binding.id}, select: devicesSelect,
            orderBy: [{createdAt: "desc"}, {id: "desc"}]}),
    ]) : [null, []];
    return describeTermScreenPlacement(binding, fromClassId, term?.status === "ACTIVE" ? term.id : null, record, config, devices, new Date());
}

async function candidatesFor(tx, schoolId, termId) {
    const [rooms, activeScreens] = await Promise.all([
        tx.workspace.findMany({where: {termId, type: "ADMIN_CLASS", isActive: true}, select: classSelect,
            orderBy: [{grade: {sortOrder: "asc"}}, {code: "asc"}, {id: "asc"}]}),
        tx.classroomScreenBinding.findMany({where: {schoolId, isActive: true, administrativeClass: {termId}},
            orderBy: [{name: "asc"}, {id: "asc"}], select: {id: true, name: true, administrativeClassId: true}}),
    ]);
    const byClass = Map.groupBy(activeScreens, row => row.administrativeClassId);
    return rooms.map(room => {
        const screens = (byClass.get(room.id) ?? []).map(({id, name}) => ({id, name}));
        const target = label(room);
        return {...target, screens, version: activationHash([termId, target, screens])};
    });
}

async function placementContext(tx, {schoolId, termId, bindingId, activationRequestId}, deployment) {
    const [term, activeCount, current, binding] = await Promise.all([
        tx.academicTerm.findFirst({where: {id: termId, schoolId}, select: termSelect}),
        tx.academicTerm.count({where: {schoolId, status: "ACTIVE"}}),
        currentTermActivation(tx, schoolId, termId),
        tx.classroomScreenBinding.findFirst({where: {id: bindingId, schoolId}, select: placementBindingSelect}),
    ]);
    if (!term) throw notFound();
    const activated = activationRequestId || term.status !== "ACTIVE" ?
        await recordedTermActivation(tx, schoolId, termId, bindingId, activationRequestId) : current;
    const source = activated?.result.screens.find(row => row.bindingId === bindingId && isUnmatchedActivationScreen(row));
    if (!source) throw notFound();
    const placements = await listTermScreenPlacements(tx, schoolId, activated.requestId);
    const record = placements.find(row => row.bindingId === bindingId);
    const isCurrentTerm = term.status === "ACTIVE" && activeCount === 1 && current?.requestId === activated.requestId;
    const canArrange = isCurrentTerm && !record && binding?.isActive && binding.administrativeClassId === source.fromClass.id;
    const [candidates, placement] = await Promise.all([
        canArrange ? candidatesFor(tx, schoolId, termId) : [],
        observePlacement(tx, schoolId, isCurrentTerm ? term : null, binding, source.fromClass.id, record, deployment),
    ]);
    return {schoolId, term, bindingId, activationRequestId: activated.requestId, name: binding?.name ?? source.name, fromClass: source.fromClass,
        version: activationHash([schoolId, term, activated.requestId, isCurrentTerm, source.fromClass, binding?.name, binding?.administrativeClassId,
            binding?.isActive, binding?.npepBindingRevision, binding?.credentialVersion, record?.targetClassId]),
        canArrange: Boolean(canArrange), isCurrentTerm, candidates, placement};
}

export function getTermScreenPlacement(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.accountId, args.schoolId, tx);
        if (!id(args.termId) || args.activationRequestId != null && !uuid.test(args.activationRequestId)) throw notFound();
        return placementContext(tx, args, args.deployment ?? readDeployment);
    }, readOptions);
}

async function findReceipt(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "requestId", "actorId", "termId", "activationRequestId", "bindingId", "fromClassId", "targetClassId", "targetClass",
        to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt", digest
        FROM "TermScreenPlacement" WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

async function receiptResult(tx, schoolId, row, deployment) {
    const {requestId, termId, activationRequestId, bindingId, fromClassId, targetClassId, createdAt} = row;
    const [term, current, activeCount, binding] = await Promise.all([
        tx.academicTerm.findFirst({where: {id: termId, schoolId}, select: termSelect}),
        currentTermActivation(tx, schoolId, termId),
        tx.academicTerm.count({where: {schoolId, status: "ACTIVE"}}),
        tx.classroomScreenBinding.findFirst({where: {id: bindingId, schoolId}, select: placementBindingSelect}),
    ]);
    const isCurrentRound = Boolean(activationRequestId && current?.requestId === activationRequestId && activeCount === 1);
    return {receipt: {requestId, termId, activationRequestId, bindingId, fromClassId, targetClassId, arrangedAt: createdAt},
        placement: await observePlacement(tx, schoolId, isCurrentRound ? term : null, binding, fromClassId, row, deployment), isCurrentRound};
}

export function getTermScreenPlacementReceipt({accountId, schoolId, requestId, deployment = readDeployment}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(accountId, schoolId, tx);
        if (!uuid.test(requestId ?? "")) throw receiptNotFound();
        const row = await findReceipt(tx, schoolId, requestId);
        if (row?.actorId !== accountId) throw receiptNotFound();
        return receiptResult(tx, schoolId, row, deployment);
    }, readOptions);
}

export async function commitTermScreenPlacement({accountId, schoolId, bindingId, actorToken, input, deployment = readDeployment}) {
    const {termId, requestId, targetClassId, version: expected, targetVersion, activationRequestId} = input ?? {};
    if (!id(termId) || !id(targetClassId) || typeof requestId !== "string" || !uuid.test(requestId) || !version(expected) || !version(targetVersion) ||
        activationRequestId != null && !uuid.test(activationRequestId))
        throw fail("请重新选择目标班级并核对安排", "TERM_SCREEN_PLACEMENT_INVALID", 422);
    const key = requestId.toLowerCase();
    const digest = activationHash([termId, bindingId, targetClassId, expected, targetVersion, ...(activationRequestId ? [activationRequestId] : [])]);
    return prisma.$transaction(async tx => {
        await lockTermActivation(tx, accountId, schoolId, actorToken);
        const previous = await findReceipt(tx, schoolId, key);
        if (previous) {
            if (previous.actorId !== accountId || previous.digest !== digest)
                throw fail("该安排编号已用于其他操作", "TERM_SCREEN_PLACEMENT_REQUEST_CONFLICT");
            return receiptResult(tx, schoolId, previous, deployment);
        }
        const check = await placementContext(tx, {schoolId, termId, bindingId, activationRequestId}, deployment);
        if (!check.isCurrentTerm) throw changed("TERM_CHANGED", "启用学期已变化，请返回总览重新核对。");
        if (!check.canArrange || check.version !== expected)
            throw changed("BINDING_CHANGED", "这台屏的归属或办理状态已变化，请核对最新绑定。");
        const target = check.candidates.find(row => row.id === targetClassId);
        if (!target || target.version !== targetVersion)
            throw changed("TARGET_CHANGED", "目标班级或该班已有大屏已变化，请重新核对。");

        await tx.classroomScreenBinding.update({where: {id: bindingId, schoolId},
            data: {administrativeClassId: target.id, ...rotateClassroomScreenCredential()}});
        const targetClass = {id: target.id, name: target.name, code: target.code, gradeName: target.gradeName};
        const [saved] = await tx.$queryRaw`INSERT INTO "TermScreenPlacement"
            ("schoolId", "requestId", "actorId", "termId", "activationRequestId", "bindingId", "fromClassId", "targetClassId", "targetClass", digest)
            VALUES (${schoolId}, ${key}::uuid, ${accountId}, ${termId}, ${check.activationRequestId}::uuid, ${bindingId}, ${check.fromClass.id}, ${target.id},
                ${JSON.stringify(targetClass)}::jsonb, ${digest})
            RETURNING "requestId", "termId", "activationRequestId", "bindingId", "fromClassId", "targetClassId", "targetClass",
                to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"`;
        return receiptResult(tx, schoolId, saved, deployment);
    }, termActivationTransaction);
}
