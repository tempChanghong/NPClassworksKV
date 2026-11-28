import {createHash, randomUUID} from "node:crypto";
import {readDeployment} from "../domain/npep/deployment.js";
import {prisma} from "../utils/prisma.js";
import {validateAccountToken} from "../utils/tokenManager.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {cloneAcademicTerm} from "./organizationAdminService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {getSchoolManagementOverview, verifiedDeployment} from "./schoolManagementOverviewService.js";
import {assertTermCloneTargetAvailable, readTermClonePlan} from "./termClonePlan.js";
import {saveTermOperationReceipt} from "./termActivationReceipts.js";

// Read after acquiring the school write lock, including if a prior editor
// committed while this transaction was waiting for that lock.
export const termActivationTransaction = {isolationLevel: "ReadCommitted", timeout: 30000};
export const activationHash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const forceableDiagnostics = new Set([
    "TERM_WITHOUT_GRADE", "TERM_WITHOUT_ADMIN_CLASS", "WALKING_SUBJECT_WITHOUT_GROUP",
    "COURSE_GROUP_WITHOUT_SOURCE", "DISABLED_ACCOUNT_HAS_ASSIGNMENT", "DISABLED_GRADE_LEADER", "DISABLED_HOMEROOM",
]);

export async function lockTermActivation(tx, accountId, schoolId, actorToken) {
    await lockSchoolManagement(tx, accountId, schoolId);
    if (actorToken) {
        await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${accountId} FOR SHARE`;
        if (actorToken.sessionId)
            await tx.$queryRaw`SELECT id FROM "AccountSession" WHERE id = ${actorToken.sessionId} FOR SHARE`;
        try {
            if (typeof actorToken.exp === "number" && actorToken.exp * 1000 <= Date.now())
                throw new Error("Access token expired while awaiting the school lock");
            await validateAccountToken(actorToken, tx);
        }
        catch (error) {
            if (error.code) throw error;
            throw authorizationError("登录已失效，请重新登录后核对启用计划", "AUTH_JWT_EXPIRED", 401);
        }
    }
}

async function requireManagedTerm(accountId, termId, client) {
    const term = await client.academicTerm.findUnique({where: {id: termId}});
    if (!term) throw authorizationError("学期不存在", "TERM_NOT_FOUND", 404);
    await assertSchoolManager(accountId, term.schoolId, client);
    return term;
}

export async function previewAcademicTermTransition({accountId, sourceTermId, target}) {
    return prisma.$transaction(async tx => {
        const source = await requireManagedTerm(accountId, sourceTermId, tx);
        const plan = await readTermClonePlan(tx, sourceTermId, target, {transitionMode: true, validateRange: true});
        await assertTermCloneTargetAvailable(tx, plan);
        const screens = await tx.classroomScreenBinding.count({where: {schoolId: source.schoolId, isActive: true}});
        const {name, academicYear, semester} = plan.settings;
        return {source: {id: source.id, name: source.name, status: source.status}, target: {name, academicYear, semester},
            counts: {...plan.counts, screens},
            warnings: screens ? ["大屏不会在创建草稿时立即切换；正式启用学期时按行政班代码迁移绑定。"] : []};
    }, {isolationLevel: "RepeatableRead", timeout: 15000});
}

export async function createAcademicTermTransition({accountId, sourceTermId, target}) {
    await previewAcademicTermTransition({accountId, sourceTermId, target});
    return cloneAcademicTerm({accountId, sourceTermId, target: {...target, transitionMode: true}});
}

export async function getAcademicTermReadiness({accountId, termId, deployment = readDeployment}, existingClient = null) {
    const read = async client => {
        const term = await requireManagedTerm(accountId, termId, client);
        const [overview, activeTerms, targetClasses, screens] = await Promise.all([
            getSchoolManagementOverview({managerAccountId: accountId, schoolId: term.schoolId, termId: term.id, deployment}, client),
            client.academicTerm.findMany({where: {schoolId: term.schoolId, status: "ACTIVE"}, take: 2}),
            client.workspace.findMany({where: {termId: term.id, type: "ADMIN_CLASS", isActive: true}, select: {id: true, code: true, name: true}, orderBy: {id: "asc"}}),
            client.classroomScreenBinding.findMany({where: {schoolId: term.schoolId, isActive: true},
                select: {id: true, name: true, administrativeClassId: true, npepBindingRevision: true},
                orderBy: [{name: "asc"}, {id: "asc"}]}),
        ]);
        if (activeTerms.length > 1) throw activationChanged();
        const originals = await client.workspace.findMany({
            where: {id: {in: screens.map(screen => screen.administrativeClassId)}, term: {schoolId: term.schoolId}, type: "ADMIN_CLASS"},
            select: {id: true, code: true, name: true, termId: true, term: {select: {name: true}}},
        });
        const originalsById = new Map(originals.map(({term: originalTerm, ...row}) => [row.id, {...row, termName: originalTerm.name}]));
        const targetByCode = new Map(targetClasses.map(row => [row.code, row]));
        const scopeActiveTerm = activeTerms[0] ?? null;
        const affected = screens.filter(screen => {
            const original = originalsById.get(screen.administrativeClassId);
            return original && (targetByCode.has(original.code) || original.termId === scopeActiveTerm?.id);
        });
        const config = affected.length ? await verifiedDeployment(client, deployment) : null;
        const now = new Date();
        const devices = affected.length ? await client.npepDevice.findMany({
            where: {schoolId: term.schoolId, screenBindingId: {in: affected.map(row => row.id)}},
            select: {id: true, screenBindingId: true, bindingRevision: true, administrativeClassId: true,
                serverInstanceId: true, deploymentEpoch: true, state: true, credentialExpiresAt: true},
        }) : [];
        const withHistory = new Set(devices.map(row => row.screenBindingId));
        const byBinding = new Map(devices.filter(device => device.state === "ACTIVE" && device.credentialExpiresAt > now &&
            (!config || device.serverInstanceId === config.serverInstanceId && device.deploymentEpoch === config.deploymentEpoch))
            .map(device => [device.screenBindingId, device]));
        const versions = [];
        const screenMappings = screens.map(screen => {
            const originalClass = originalsById.get(screen.administrativeClassId) ?? null;
            const targetClass = originalClass ? targetByCode.get(originalClass.code) ?? null : null;
            const device = byBinding.get(screen.id);
            const matchesBinding = device?.bindingRevision === screen.npepBindingRevision &&
                device.administrativeClassId === originalClass?.id;
            const paired = Boolean(config && matchesBinding);
            const nativeUnknown = Boolean(!config && matchesBinding);
            const previouslyPaired = withHistory.has(screen.id);
            versions.push({bindingId: screen.id, version: activationHash([screen.administrativeClassId, screen.npepBindingRevision,
                screen.name, originalClass, targetClass, paired ? device.id : null, nativeUnknown, previouslyPaired])});
            return {screenId: screen.id, screenName: screen.name, fromClass: originalClass?.name ?? null, classCode: originalClass?.code ?? null,
                targetClass, originalClass, paired, nativeUnknown, previouslyPaired};
        });
        const blockingDiagnostics = overview.diagnostics.filter(item => item.severity === "ERROR");
        const current = scopeActiveTerm?.id === term.id ? null : scopeActiveTerm;
        const termVersion = activationHash([term, scopeActiveTerm, targetClasses]);
        const diagnosticsVersion = activationHash(blockingDiagnostics.map(row => JSON.stringify(row)).sort());
        const activationVersion = activationHash([accountId, termVersion, diagnosticsVersion, versions]);
        const activationProof = {version: activationVersion, termVersion, diagnosticsVersion, screens: versions};
        const missingScreenEvidence = screens.some(screen => !originalsById.has(screen.administrativeClassId)) ||
            (!config && screenMappings.some(row => row.nativeUnknown));
        return {term, currentActiveTerm: current, overview, screenMappings, missingScreenEvidence,
            mappedScreens: screenMappings.filter(row => row.targetClass).length,
            unmappedScreens: screenMappings.filter(row => !row.targetClass),
            blockingDiagnostics, ready: !missingScreenEvidence && blockingDiagnostics.length === 0,
            canForce: !missingScreenEvidence && blockingDiagnostics.length > 0 &&
                blockingDiagnostics.every(row => forceableDiagnostics.has(row.code)), activationVersion, activationProof,
            ...(existingClient ? {scopeActiveTerm} : {})};
    };
    return existingClient ? read(existingClient) : prisma.$transaction(read, {isolationLevel: "RepeatableRead", timeout: 15000});
}

export async function applyAcademicTermActivation(tx, readiness, {force = false, rebindScreens = true} = {}) {
    if (readiness.missingScreenEvidence) {
        throw authorizationError("大屏归属或原生授权依据不足，请核对后重新预览", "TERM_SCREEN_EVIDENCE_UNAVAILABLE", 409);
    }
    if (!readiness.ready && (!force || !readiness.canForce)) {
        throw authorizationError("学期仍有阻断项，请修复后重试或明确强制启用", "TERM_NOT_READY", 409, {
            diagnostics: readiness.blockingDiagnostics,
        });
    }
    const {term: target, scopeActiveTerm: previous} = readiness;
    let archivedTerm = null;
    if (previous && previous.id !== target.id) {
        archivedTerm = await tx.academicTerm.update({where: {id: previous.id}, data: {status: "ARCHIVED"}});
    }
    const term = target.status === "ACTIVE" ? target :
        await tx.academicTerm.update({where: {id: target.id}, data: {status: "ACTIVE"}});
    let reboundScreens = 0;
    if (rebindScreens) {
        for (const row of readiness.screenMappings) {
            if (!row.targetClass || row.targetClass.id === row.originalClass?.id) continue;
            await tx.classroomScreenBinding.update({where: {id: row.screenId}, data: {administrativeClassId: row.targetClass.id}});
            reboundScreens += 1;
        }
    }
    return {term, archivedTerm, reboundScreens, unmappedScreens: readiness.unmappedScreens.map(
        ({originalClass, paired, ...row}) => row)};
}

export const activationChanged = (changes = undefined) => authorizationError(
    "启用依据已变化。请刷新并重新核对当前学期、教务事项与大屏绑定", "TERM_ACTIVATION_CHANGED", 409,
    changes ? {changes} : undefined);

export function activationDifferences(expected, proof, labels) {
    const changes = [];
    if (expected.termVersion !== proof.termVersion) changes.push("当前学期、目标学期或目标行政班已变化。");
    if (expected.diagnosticsVersion !== proof.diagnosticsVersion) changes.push("教务阻断项已变化，请核对最新检查。");
    const prior = new Map(expected.screens.map(row => [row.bindingId, row.version]));
    for (const row of proof.screens) {
        if (prior.get(row.bindingId) !== row.version)
            changes.push(`大屏「${labels.get(row.bindingId)}」（${row.bindingId}）的绑定、匹配或配对依据已变化。`);
        prior.delete(row.bindingId);
    }
    for (const id of prior.keys()) changes.push(`绑定编号 ${id} 已离开本次启用范围。`);
    return changes.length ? changes : ["启用检查依据已变化，请重新核对。"];
}

export async function activateAcademicTermTransition({accountId, termId, force = false, rebindScreens = true, expectedVersion, expectedProof, actorToken}) {
    // Older web clients do not send their displayed version. Still fence their
    // submitted plan against changes between the first read and the write.
    const {term, activationVersion, activationProof} = await getAcademicTermReadiness({accountId, termId});
    if (force) {
        throw authorizationError("请刷新学校管理网页，再核对具体教务影响和迁屏选项后强制启用",
            "TERM_STATUS_PREVIEW_REQUIRED", 428);
    }
    const expected = expectedVersion ?? activationVersion;
    try {
        return await prisma.$transaction(async tx => {
            await lockTermActivation(tx, accountId, term.schoolId, actorToken);
            const fresh = await getAcademicTermReadiness({accountId, termId}, tx);
            if (fresh.term.schoolId !== term.schoolId || fresh.activationVersion !== expected) {
                const prior = expectedProof?.version === expected && Array.isArray(expectedProof.screens) &&
                    expectedProof.screens.every(row => typeof row?.bindingId === "string" && typeof row.version === "string")
                    ? expectedProof : activationProof;
                throw activationChanged(activationDifferences(prior, fresh.activationProof,
                    new Map(fresh.screenMappings.map(row => [row.screenId, row.screenName]))));
            }
            if (fresh.term.status === "ACTIVE") return {term: fresh.term, reboundScreens: 0, unmappedScreens: fresh.unmappedScreens};
            const {archivedTerm, ...legacyResult} = await applyAcademicTermActivation(tx, fresh, {force, rebindScreens});
            const requestId = randomUUID();
            const screens = fresh.screenMappings.map(row => {
                const rebound = Boolean(rebindScreens && row.targetClass && row.targetClass.id !== row.originalClass?.id);
                const archiveInvalidatesNative = Boolean(archivedTerm && archivedTerm.id === row.originalClass?.termId);
                return {bindingId: row.screenId, name: row.screenName, fromClass: row.originalClass,
                    targetClass: rebound ? row.targetClass : null, rebound, intentionallyRetained: !rebindScreens,
                    placementNeeded: rebindScreens && !row.targetClass && row.originalClass?.termId !== termId,
                    nativeImpact: row.paired && (rebound || archiveInvalidatesNative) ? "REPAIR_REQUIRED" : rebound ? "VERIFY" : "UNCHANGED",
                    archiveInvalidatesNative};
            });
            const receipt = {requestId, operation: "ACTIVATE", term: legacyResult.term, previousTerm: fresh.term,
                previousActiveTerm: fresh.scopeActiveTerm, activeTermAfterWrite: legacyResult.term, rebindScreens,
                forced: force && !fresh.ready, archivedTerm, archiveInvalidatesNative: Boolean(archivedTerm),
                reboundScreens: legacyResult.reboundScreens, screens};
            await saveTermOperationReceipt(tx, {schoolId: term.schoolId, requestId, accountId, termId, receipt,
                digest: activationHash([termId, expected, force, rebindScreens]), activated: true});
            return legacyResult;
        }, termActivationTransaction);
    } catch (error) {
        if (error.code === "P2034") throw activationChanged();
        throw error;
    }
}
