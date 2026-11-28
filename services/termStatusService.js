import {createHmac, randomBytes} from "node:crypto";
import {readDeployment} from "../domain/npep/deployment.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {activationDifferences, activationHash, applyAcademicTermActivation, getAcademicTermReadiness,
    lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {findTermActivationReceipt, saveTermOperationReceipt} from "./termActivationReceipts.js";
import {presentTerm, readActivationOutcome} from "./termPreparationService.js";
import {nativeObservation, verifiedDeployment} from "./schoolManagementOverviewService.js";

const statuses = {ACTIVATE: "ACTIVE", ARCHIVE: "ARCHIVED", DRAFT: "DRAFT"};
const secret = process.env.ACCESS_TOKEN_PRIVATE_KEY || process.env.JWT_SECRET || randomBytes(32);
const minutesToReview = 15 * 60_000;
const snapshot = {isolationLevel: "RepeatableRead", timeout: 15000};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const version = /^[a-f0-9]{64}$/;
const fail = (message, code, status = 409, details) => authorizationError(message, code, status, details);

function options(input) {
    const {action, rebindScreens, force} = input ?? {};
    if (!Object.hasOwn(statuses, action) || typeof rebindScreens !== "boolean" ||
        (force !== undefined && typeof force !== "boolean") || (action !== "ACTIVATE" && (rebindScreens || force)))
        throw fail("请重新选择本次学期操作与大屏选项", "TERM_STATUS_REQUEST_INVALID", 422);
    return {action, rebindScreens};
}

async function consequences(tx, issues) {
    const conflict = issues.filter(row => row.code === "WALKING_SUBJECT_WITHOUT_GROUP");
    const rules = conflict.length ? await tx.administrativeClassSubject.findMany({where: {OR: conflict.map(row => ({
        administrativeClassId: row.administrativeClassId, subjectId: row.subjectId,
    }))}, select: {administrativeClassId: true, subjectId: true, isCompulsory: true}}) : [];
    const required = new Map(rules.map(rule => [`${rule.administrativeClassId}:${rule.subjectId}`, rule.isCompulsory]));
    return issues.map(row => {
        const compulsory = required.get(`${row.administrativeClassId}:${row.subjectId}`);
        let consequence = null;
        if (row.code === "WALKING_SUBJECT_WITHOUT_GROUP" && compulsory !== undefined)
            consequence = compulsory ? "该班学生无法提交完整选课，直到此必修科目有可选教学班。" :
                "该班学生可选「不修读」；补齐教学班后才有可选班。";
        if (row.code === "COURSE_GROUP_WITHOUT_SOURCE") consequence = "该教学班不会开放给学生选报，请补上来源班。";
        if (row.code === "TERM_WITHOUT_ADMIN_CLASS" || row.code === "TERM_WITHOUT_GRADE")
            consequence = "学生暂时没有可用的班级选项；请先准备年级和行政班。";
        if (row.code === "DISABLED_GRADE_LEADER" || row.code === "DISABLED_HOMEROOM")
            consequence = "岗位仍由停用账号占用。请另行补人；本次不会恢复账号或访问权限。";
        if (row.code === "DISABLED_ACCOUNT_HAS_ASSIGNMENT")
            consequence = "相关任课需要补人；本次不会恢复该账号或访问权限。";
        return {...row, consequence};
    });
}

function sign(args, selection, basis, expiresAt) {
    return createHmac("sha256", secret).update(JSON.stringify(["term-status", args.schoolId, args.termId,
        args.accountId, args.actorToken?.sessionId ?? null, selection, basis, expiresAt])).digest("hex");
}

async function statusPlan(tx, args, selection, expiresAt = Date.now() + minutesToReview) {
    const {accountId, schoolId, termId, deployment = readDeployment} = args;
    const {action, rebindScreens} = selection;
    const target = await tx.academicTerm.findFirst({where: {id: termId, schoolId}});
    if (!target) throw fail("目标学期不存在或不属于本校", "TERM_NOT_FOUND", 404);
    const ready = await getAcademicTermReadiness({accountId, termId, deployment}, tx);
    const term = presentTerm(ready.term), activeTerm = presentTerm(ready.scopeActiveTerm);
    const leavesActive = term.id === activeTerm?.id && action !== "ACTIVATE";
    const nextActiveTerm = action === "ACTIVATE" ? {...term, status: "ACTIVE"} : leavesActive ? null : activeTerm;
    const archivesCurrent = action === "ACTIVATE" && Boolean(activeTerm && term.id !== activeTerm.id);
    const screens = ready.screenMappings.filter(row => action === "ACTIVATE" || row.originalClass?.termId === term.id)
        .map(row => {
            const fromClass = row.originalClass;
            const targetClass = action === "ACTIVATE" && rebindScreens ? row.targetClass : null;
            const rebound = Boolean(targetClass && fromClass?.id !== targetClass.id);
            const bindingFenced = Boolean(fromClass && (leavesActive || archivesCurrent && fromClass.termId === activeTerm.id));
            const previouslyPairedInTarget = action === "ACTIVATE" && term.status !== "ACTIVE" && row.previouslyPaired && fromClass?.termId === term.id;
            const nativeImpact = !fromClass || row.nativeUnknown ? "VERIFY" :
                previouslyPairedInTarget || row.previouslyPaired && rebound || row.paired && bindingFenced ? "REPAIR_REQUIRED" :
                    rebound ? "AWAITING_PAIRING" : "UNCHANGED";
            return {bindingId: row.screenId, name: row.screenName, fromClass, targetClass, rebound, nativeImpact,
                archiveInvalidatesNative: bindingFenced, placementNeeded: action === "ACTIVATE" && fromClass?.termId !== term.id &&
                    !targetClass && rebindScreens, intentionallyRetained: action === "ACTIVATE" && !rebindScreens};
        });
    const evidenceComplete = !ready.missingScreenEvidence || action !== "ACTIVATE" && !leavesActive;
    const blockingDiagnostics = action === "ACTIVATE" ? await consequences(tx, ready.blockingDiagnostics) : [];
    const reminders = action === "ACTIVATE" ? ready.overview.diagnostics.filter(row => row.severity !== "ERROR" && row.source !== "SCREEN") : [];
    const changesStatus = term.status !== statuses[action];
    const {termVersion, screens: screenProof} = ready.activationProof;
    const diagnosticsVersion = activationHash(blockingDiagnostics.map(row => JSON.stringify(row)).sort());
    const basis = [termVersion, diagnosticsVersion, screenProof, evidenceComplete];
    const proof = {termVersion, diagnosticsVersion, screens: screenProof, expiresAt,
        version: sign(args, selection, basis, expiresAt)};
    const preview = {schoolId, term, activeTerm, nextActiveTerm, action, rebindScreens, proof, screens,
        blockingDiagnostics, reminders, evidenceComplete, changesStatus,
        canForce: changesStatus && evidenceComplete && action === "ACTIVATE" && ready.canForce,
        canApply: changesStatus && evidenceComplete && (!blockingDiagnostics.length || ready.canForce),
        migrationEligible: nextActiveTerm !== null};
    return {ready, preview, basis};
}

export function previewTermStatus(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.accountId, args.schoolId, tx);
        return (await statusPlan(tx, args, options(args.input))).preview;
    }, snapshot);
}

async function statusOutcome(tx, args, receipt) {
    const {schoolId, deployment = readDeployment} = args;
    if (receipt.operation === "ACTIVATE") return readActivationOutcome(tx, schoolId, receipt, deployment);
    const activeTerm = presentTerm(await tx.academicTerm.findFirst({where: {schoolId, status: "ACTIVE"}}));
    const byId = new Map((await tx.classroomScreenBinding.findMany({
        where: {schoolId, id: {in: receipt.screens.map(row => row.bindingId)}}, include: {administrativeClass: {include: {term: true}}},
    })).map(row => [row.id, row]));
    const config = byId.size ? await verifiedDeployment(tx, deployment) : null;
    const devices = byId.size ? await tx.npepDevice.findMany({where: {schoolId, screenBindingId: {in: [...byId.keys()]}},
        orderBy: [{createdAt: "desc"}, {id: "desc"}]}) : [];
    const byBinding = Map.groupBy(devices, row => row.screenBindingId);
    const screens = receipt.screens.map(row => {
        const binding = byId.get(row.bindingId), room = binding?.administrativeClass;
        if (!binding?.isActive || room?.term?.schoolId !== schoolId)
            return {...row, status: "VERIFY", lastReportedAt: null};
        if (room.termId !== activeTerm?.id)
            return {...row, status: "TERM_INACTIVE", lastReportedAt: null};
        const native = nativeObservation(binding, byBinding.get(binding.id) ?? [], config, new Date());
        return {...row, status: native.state, lastReportedAt: native.lastReportedAt};
    });
    return {receipt, activeTerm, screens};
}

function request(args) {
    const {requestId, proof} = args.input ?? {};
    if (typeof requestId !== "string" || !uuid.test(requestId) || !version.test(proof?.version) ||
        !version.test(proof.termVersion) || !version.test(proof.diagnosticsVersion) || !Number.isSafeInteger(proof.expiresAt) ||
        !Array.isArray(proof.screens) || proof.screens.some(row => typeof row?.bindingId !== "string" ||
            !row.bindingId.length || row.bindingId.length > 191 || !version.test(row.version)) ||
        new Set(proof.screens.map(row => row.bindingId)).size !== proof.screens.length)
        throw fail("请先读取这次学期操作的影响", "TERM_STATUS_REQUEST_INVALID", 422);
    const selection = options(args.input), force = args.input.force === true;
    return {requestId: requestId.toLowerCase(), proof, selection, force,
        digest: activationHash([args.termId, selection, force, proof.version])};
}

export async function commitTermStatus(args) {
    const {schoolId, termId, accountId, actorToken} = args;
    const {requestId, proof, selection, force, digest} = request(args);
    return prisma.$transaction(async tx => {
        await lockTermActivation(tx, accountId, schoolId, actorToken);
        const known = await findTermActivationReceipt(tx, schoolId, requestId);
        if (known) {
            if (known.actorId !== accountId || known.termId !== termId || known.digest !== digest ||
                known.result.operation !== selection.action)
                throw fail("此编号已有另一笔学期操作，请查询原回执", "TERM_STATUS_REQUEST_CONFLICT");
            return {state: "APPLIED", ...await statusOutcome(tx, args, known.result)};
        }
        const {ready, preview, basis} = await statusPlan(tx, args, selection);
        if (proof.expiresAt <= Date.now() || proof.version !== sign(args, selection, basis, proof.expiresAt)) {
            const changes = proof.expiresAt <= Date.now() ? ["本次确认已过期，请重新核对。"] :
                activationDifferences(proof, preview.proof, new Map(ready.screenMappings.map(row => [row.screenId, row.screenName])));
            return {state: "STALE", changes, preview};
        }
        if (!preview.changesStatus) throw fail("该学期已经处于所选状态，请核对其他操作", "TERM_STATUS_UNCHANGED");
        if (!preview.evidenceComplete) throw fail("未能核对全部大屏归属或原生授权，请先补齐依据", "TERM_SCREEN_EVIDENCE_UNAVAILABLE");

        const applied = selection.action === "ACTIVATE" ? await applyAcademicTermActivation(tx, ready, {force, rebindScreens: selection.rebindScreens}) :
            {term: await tx.academicTerm.update({where: {id: termId}, data: {status: statuses[selection.action]}}), archivedTerm: null, reboundScreens: 0};
        const receipt = {requestId, operation: selection.action, rebindScreens: selection.rebindScreens, forced: force && !ready.ready,
            term: presentTerm(applied.term), previousTerm: preview.term, previousActiveTerm: preview.activeTerm,
            activeTermAfterWrite: preview.nextActiveTerm, archivedTerm: presentTerm(applied.archivedTerm),
            archiveInvalidatesNative: preview.screens.some(row => row.archiveInvalidatesNative), reboundScreens: applied.reboundScreens,
            screens: preview.screens.map(row => ({...row, targetClass: row.rebound ? row.targetClass : null}))};
        await saveTermOperationReceipt(tx, {schoolId, requestId, accountId, termId, receipt, digest,
            activated: selection.action === "ACTIVATE"});
        return {state: "APPLIED", ...await statusOutcome(tx, args, receipt)};
    }, termActivationTransaction);
}

export function getTermStatusReceipt(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.accountId, args.schoolId, tx);
        const key = args.requestId;
        const known = typeof key === "string" && uuid.test(key) ? await findTermActivationReceipt(tx, args.schoolId, key) : null;
        if (known?.actorId !== args.accountId || !known.result.operation)
            throw fail("未找到本次学期操作的本人回执", "TERM_STATUS_RECEIPT_NOT_FOUND", 404);
        return statusOutcome(tx, args, known.result);
    }, snapshot);
}

// A cached web page may reread an unchanged status. A real transition requires
// the version of the impact shown to the operator, not a preview made on submit.
export async function legacyTermStatus({termId, accountId, actorToken, input}) {
    const term = await prisma.academicTerm.findUnique({where: {id: termId}, select: {schoolId: true, status: true}});
    if (!term) throw fail("学期不存在", "TERM_NOT_FOUND", 404);
    const action = input?.status === "ARCHIVED" ? "ARCHIVE" : input?.status;
    const args = {termId, accountId, actorToken, schoolId: term.schoolId, input: {action, rebindScreens: false}};
    const preview = await previewTermStatus(args);
    if (!preview.changesStatus && !input?.proof) return preview.term;
    if (!input?.proof) throw fail("请刷新学校管理网页，重新核对学生与大屏影响后再提交", "TERM_STATUS_PREVIEW_REQUIRED", 428);
    const result = await commitTermStatus({...args, input: {...args.input,
        requestId: input.requestId, proof: input.proof}});
    if (result.state === "STALE") throw fail("学期或逐屏依据已改变，请重新核对", "TERM_STATUS_CHANGED", 409, {changes: result.changes});
    return result.receipt.term;
}
