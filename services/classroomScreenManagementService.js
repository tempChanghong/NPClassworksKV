import {prisma} from "../utils/prisma.js";
import {readDeployment} from "../domain/npep/deployment.js";
import {normalizeScreenLoginCode, validateScreenLoginCode, validateScreenPin} from "../domain/classroomScreenAccount.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {activationHash, lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {createClassroomScreenAccount, configureClassroomScreenAccount, resetClassroomScreenDevice,
    updateClassroomScreenAccount} from "./classroomScreenService.js";
import {classroomScreenCommandTypes, enqueueClassroomScreenCommand, observeClassroomScreenCommand} from "./classroomScreenDutyService.js";
import {browserObservation, nativeObservation, verifiedDeployment} from "./schoolManagementOverviewService.js";

const actions = new Set(["CREATE", "CONFIGURE", "RENAME", "CHANGE_LOGIN", "RESET_PIN", "UNBIND_BROWSER", "MOVE", "DISABLE", "ENABLE", "COMMAND"]);
const pinActions = new Set(["CREATE", "CONFIGURE", "RESET_PIN"]);
const requestIdValid = value => typeof value === "string" && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value);
const idValid = value => typeof value === "string" && value.length > 0 && value.length <= 191 && value.trim() === value;
const fail = (message, code, status = 409) => authorizationError(message, code, status);
const stale = () => fail("大屏、网页凭据或目标班级已有变化，请重新核对。本次未写入。", "SCREEN_DUTY_STALE");
const unchangedLoginCode = "SCREEN_DUTY_LOGIN_UNCHANGED";
const missing = () => fail("未找到该大屏绑定。", "SCREEN_BINDING_NOT_FOUND", 404);
const readOptions = {isolationLevel: "RepeatableRead", timeout: 20000};
const roomInclude = {grade: {select: {name: true}}, term: {select: {id: true, name: true, status: true}}};
const roomLabel = room => ({id: room.id, name: room.name, code: room.code, gradeName: room.grade?.name ?? null,
    termId: room.termId, termName: room.term.name, active: room.isActive && room.term.status === "ACTIVE"});
const basic = row => ({id: row.id, name: row.name, loginCode: row.loginCode, hasPin: Boolean(row.pinHash),
    active: row.isActive, browserBound: Boolean(row.deviceFingerprint), room: roomLabel(row.administrativeClass)});

function parse(input, commit) {
    const action = input?.action;
    if (!actions.has(action)) throw fail("请选择有效的大屏操作。", "SCREEN_DUTY_ACTION_INVALID", 422);
    const bindingId = action === "CREATE" ? null : input.bindingId;
    const classId = ["CREATE", "MOVE"].includes(action) ? input.classId : null;
    if (action !== "CREATE" && !idValid(bindingId) || ["CREATE", "MOVE"].includes(action) && !idValid(classId))
        throw fail("请选择准确的大屏和目标班级。", "SCREEN_DUTY_TARGET_INVALID", 422);
    const name = ["CREATE", "RENAME"].includes(action) && typeof input.name === "string" ? input.name.trim() : null;
    if (["CREATE", "RENAME"].includes(action) && (!name || name.length > 191))
        throw fail("大屏名称需为 1 至 191 个字符。", "SCREEN_NAME_INVALID", 422);
    const loginCode = ["CREATE", "CONFIGURE", "CHANGE_LOGIN"].includes(action) ? normalizeScreenLoginCode(input.loginCode) : null;
    if (["CREATE", "CONFIGURE", "CHANGE_LOGIN"].includes(action) && !validateScreenLoginCode(loginCode))
        throw fail("大屏账号需为 3 至 32 位字母、数字、点、横线或下划线。", "SCREEN_LOGIN_CODE_INVALID", 422);
    const commandType = action === "COMMAND" ? input.commandType : null;
    if (action === "COMMAND" && !classroomScreenCommandTypes.has(commandType))
        throw fail("不支持的网页值守指令。", "SCREEN_COMMAND_INVALID", 422);
    if (commit && pinActions.has(action) && !validateScreenPin(input.pin))
        throw fail("大屏 PIN 需为 4 至 8 位数字。", "SCREEN_PIN_INVALID", 422);
    return {action, bindingId, classId, name, loginCode, commandType};
}

async function currentTerm(tx, schoolId) {
    const rows = await tx.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: {id: true, name: true}, take: 2});
    return rows.length === 1 ? rows[0] : null;
}

const bindingQuery = (schoolId, id) => ({where: {id, schoolId}, include: {administrativeClass: {include: roomInclude}}});
const versionFields = row => [basic(row), row.credentialVersion, row.npepBindingRevision, row.npepPairingRevision, row.npepPairingEnabled];

function describeImpact(plan) {
    const credentialImpact = "已配对的 NPEduTools 可继续使用。尚未完成的配对、换机或受保护操作可能需要重新发起。";
    switch (plan.action) {
    case "CREATE": return {browser: "为目标班新建一台屏及网页账号，第一次登录时绑定浏览器。", native: "这台新屏可按既有流程在现场接入。"};
    case "CONFIGURE": case "CHANGE_LOGIN": case "RESET_PIN":
        return {browser: "网页会话立即失效，原浏览器绑定保留。请用保存后的账号和 PIN 重新登录。",
            native: credentialImpact};
    case "UNBIND_BROWSER":
        return {browser: "原网页会话失效，浏览器占用解除。可用原账号与 PIN 在目标浏览器重新登录。",
            native: credentialImpact};
    case "MOVE":
        return {browser: "旧网页会话立即失效。账号、PIN 与浏览器绑定保留，请重新登录后核对新班。",
            native: "若已有原生配对，授权会失效。请在教室按新班和同一大屏编号重新配对。"};
    case "DISABLE":
        return {browser: "停用期间网页不能值守。账号、PIN 和浏览器绑定保留，恢复后原网页凭据仍可用。",
            native: "若已有原生配对，授权会失效。恢复后需到教室重新配对。"};
    case "ENABLE":
        return {browser: "按原账号与浏览器绑定恢复网页值守。若网页已退出，请重新登录。",
            native: "先前已失效的原生授权需按原流程现场重新配对。"};
    case "RENAME": return {browser: "网页账号、PIN、浏览器绑定和会话继续有效。", native: "原有 NPEduTools 配对可继续使用。"};
    default: return {browser: plan.commandType === "REFRESH_DATA" ? "收到网页实际刷新数据的回执后才显示已刷新。" :
        "网页空闲时接收重载指令。接收回执不证明页面已重载。", native: "此指令只发给该屏的网页值守。"};
    }
}

async function buildPreview(tx, schoolId, plan) {
    const term = await currentTerm(tx, schoolId);
    const binding = plan.bindingId ? await tx.classroomScreenBinding.findFirst(bindingQuery(schoolId, plan.bindingId)) : null;
    if (plan.bindingId && !binding) throw missing();
    const target = plan.classId && term ? await tx.workspace.findFirst({where: {id: plan.classId, termId: term.id,
        isActive: true, type: "ADMIN_CLASS"}, include: roomInclude}) : null;
    if (plan.classId && !target)
        throw fail("目标班级不属于本校启用学期，或已停用。", "SCREEN_DUTY_CLASS_CHANGED");
    if (binding && (!term || binding.administrativeClass.termId !== term.id || !binding.administrativeClass.isActive))
        throw fail("原大屏不在当前启用班级。学期启用后的待安排大屏请走原安排入口。", "SCREEN_DUTY_CLASS_CHANGED");
    if (binding && !binding.isActive && !["ENABLE", "RENAME"].includes(plan.action))
        throw fail("大屏已停用，请先核对是否恢复。", "SCREEN_DUTY_INACTIVE");
    if (plan.action === "CONFIGURE" && binding.loginCode && binding.pinHash)
        throw fail("网页账号已配置，可修改账号或单独重置 PIN。", "SCREEN_DUTY_ACCOUNT_EXISTS");
    if (["CHANGE_LOGIN", "RESET_PIN", "UNBIND_BROWSER", "COMMAND"].includes(plan.action) && (!binding.loginCode || !binding.pinHash)
        && !(plan.action === "COMMAND" && binding.deviceFingerprint))
        throw fail("请先为这台屏配置网页账号。", "SCREEN_DUTY_ACCOUNT_REQUIRED");
    if (plan.action === "CHANGE_LOGIN" && plan.loginCode === normalizeScreenLoginCode(binding.loginCode))
        throw fail("短账号未变，无需保存。", unchangedLoginCode, 422);
    if (plan.action === "MOVE" && binding.administrativeClassId === target.id)
        throw fail("请选择与原班不同的目标班。", "SCREEN_DUTY_TARGET_INVALID", 422);
    if (plan.action === "ENABLE" && binding.isActive)
        throw fail("大屏已处于启用状态，请刷新核对。", "SCREEN_DUTY_ALREADY_ACTIVE");
    if (plan.loginCode) {
        const duplicate = await tx.classroomScreenBinding.findFirst({where: {schoolId, loginCode: plan.loginCode,
            ...(binding ? {NOT: {id: binding.id}} : {})}, select: {id: true}});
        if (duplicate) throw fail("本校已使用该网页账号，请换一个短账号。", "SCREEN_LOGIN_CODE_EXISTS");
    }
    const otherScreens = target ? await tx.classroomScreenBinding.findMany({where: {schoolId, administrativeClassId: target.id},
        select: {id: true, name: true, isActive: true}, orderBy: {id: "asc"}}) : [];
    const pairedDevices = binding && ["MOVE", "DISABLE", "ENABLE"].includes(plan.action) ? await tx.npepDevice.findMany({
        where: {schoolId, screenBindingId: binding.id, state: "ACTIVE"},
        select: {id: true, bindingRevision: true}, orderBy: {id: "asc"},
    }) : [];
    const version = activationHash([plan, term, binding ? versionFields(binding) : null, target ? roomLabel(target) : null,
        otherScreens, pairedDevices]);
    return {binding, preview: {version, action: plan.action, screen: binding ? basic(binding) : null,
        target: target ? roomLabel(target) : null,
        targetScreens: otherScreens.map(row => ({id: row.id, name: row.name, active: row.isActive})),
        impact: describeImpact(plan)}};
}

export function previewScreenDuty({managerAccountId, schoolId, input}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        return (await buildPreview(tx, schoolId, parse(input, false))).preview;
    }, readOptions);
}

function findReceipt(tx, schoolId, requestId) {
    return tx.$queryRaw`SELECT "actorId", digest, result FROM "ClassroomScreenManagementReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`.then(rows => rows[0]);
}

export function getScreenDutyReceipt({managerAccountId, schoolId, requestId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const found = requestIdValid(requestId) ? await findReceipt(tx, schoolId, requestId) : null;
        if (found?.actorId !== managerAccountId)
            throw fail("暂未找到本次大屏操作回执。", "SCREEN_DUTY_RECEIPT_NOT_FOUND", 404);
        return found.result;
    }, readOptions);
}

async function apply(tx, args, plan, binding, pin) {
    const scope = {managerAccountId: args.managerAccountId, schoolId: args.schoolId, bindingId: plan.bindingId};
    switch (plan.action) {
    case "CREATE":
        return {bindingId: (await createClassroomScreenAccount({...scope, administrativeClassId: plan.classId,
            name: plan.name, loginCode: plan.loginCode, pin}, tx)).id, commandId: null};
    case "CONFIGURE":
        await configureClassroomScreenAccount({...scope, loginCode: plan.loginCode, pin}, tx);
        break;
    case "UNBIND_BROWSER":
        await resetClassroomScreenDevice(scope, tx);
        break;
    case "COMMAND":
        return {bindingId: binding.id, commandId: (await enqueueClassroomScreenCommand(tx,
            {managerAccountId: args.managerAccountId, binding, type: plan.commandType})).id};
    default:
        await updateClassroomScreenAccount({...scope, ...({
            RENAME: {name: plan.name}, CHANGE_LOGIN: {loginCode: plan.loginCode}, RESET_PIN: {pin},
            MOVE: {administrativeClassId: plan.classId}, DISABLE: {isActive: false}, ENABLE: {isActive: true},
        }[plan.action])}, tx);
    }
    return {bindingId: binding.id, commandId: null};
}

export async function commitScreenDuty(args) {
    const {managerAccountId, schoolId, actorToken, input} = args;
    if (!requestIdValid(input?.requestId) || typeof input?.expectedVersion !== "string" || !/^[\da-f]{64}$/.test(input.expectedVersion))
        throw fail("请先完成核对再确认。", "SCREEN_DUTY_PREVIEW_REQUIRED", 422);
    // A successful request is identified by the confirmed action and scope. PINs are never hashed into receipts.
    const plan = parse(input, true);
    const requestId = input.requestId.toLowerCase();
    const digest = activationHash([plan, input.expectedVersion]);
    try {
        return await prisma.$transaction(async tx => {
            await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
            const prior = await findReceipt(tx, schoolId, requestId);
            if (prior) {
                if (prior.actorId !== managerAccountId || prior.digest !== digest)
                    throw fail("本请求编号已用于其他大屏操作。", "SCREEN_DUTY_REQUEST_CONFLICT");
                return prior.result;
            }
            if (plan.classId) {
                await tx.$queryRaw`SELECT t.id FROM "AcademicTerm" t JOIN "Workspace" w ON w."termId" = t.id
                    WHERE w.id = ${plan.classId} AND t."schoolId" = ${schoolId} FOR SHARE OF t`;
                await tx.$queryRaw`SELECT w.id FROM "Workspace" w JOIN "AcademicTerm" t ON w."termId" = t.id
                    WHERE w.id = ${plan.classId} AND t."schoolId" = ${schoolId} FOR UPDATE OF w`;
            }
            if (plan.bindingId)
                await tx.$queryRaw`SELECT id FROM "ClassroomScreenBinding" WHERE id = ${plan.bindingId} AND "schoolId" = ${schoolId} FOR UPDATE`;
            let observed;
            try { observed = await buildPreview(tx, schoolId, plan); }
            catch (error) {
                if (error.statusCode === 409 || error.statusCode === 404 || error.code === unchangedLoginCode) throw stale();
                throw error;
            }
            if (observed.preview.version !== input.expectedVersion) throw stale();
            const result = {requestId, action: plan.action, ...await apply(tx, args, plan, observed.binding, input.pin)};
            await tx.$executeRaw`INSERT INTO "ClassroomScreenManagementReceipt" ("schoolId", "requestId", "actorId", digest, result)
                VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${digest}, ${JSON.stringify(result)}::jsonb)`;
            if (input.requestPinDelivery === true && pinActions.has(plan.action)) {
                const saved = await tx.classroomScreenBinding.findUniqueOrThrow({where: {id: result.bindingId},
                    select: {credentialVersion: true}});
                return {...result, appliedPinVersion: saved.credentialVersion};
            }
            return result;
        }, termActivationTransaction);
    } catch (error) {
        if (error.code === "P2002") throw stale();
        throw error;
    }
}

const deviceSelect = {screenBindingId: true, administrativeClassId: true, serverInstanceId: true, deploymentEpoch: true,
    state: true, bindingRevision: true, credentialExpiresAt: true, reportHistoryComplete: true, createdAt: true,
    lastSequence: true, lastSeenAt: true, lastReportedAt: true, status: true};
const commandSelect = {id: true, type: true, status: true, deliveredAt: true, acknowledgedAt: true,
    expiresAt: true, createdAt: true, bindingRevision: true, credentialVersion: true, result: true};

export function getScreenDuty({managerAccountId, schoolId, bindingId, deployment = readDeployment}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const term = await currentTerm(tx, schoolId), now = new Date();
        const [rooms, bindings] = await Promise.all([
            term ? tx.workspace.findMany({where: {termId: term.id, type: "ADMIN_CLASS", isActive: true},
                include: roomInclude, orderBy: [{code: "asc"}, {id: "asc"}]}) : [],
            tx.classroomScreenBinding.findMany({where: {schoolId, ...(bindingId ? {id: bindingId} :
                {administrativeClass: {termId: term?.id ?? "", type: "ADMIN_CLASS", isActive: true}})},
                include: {administrativeClass: {include: roomInclude}, commands: {select: commandSelect, take: 8,
                    orderBy: [{createdAt: "desc"}, {id: "desc"}]}}, orderBy: [{name: "asc"}, {id: "asc"}]}),
        ]);
        if (bindingId && !bindings.length) throw missing();
        const devices = bindings.length ? await tx.npepDevice.findMany({where: {schoolId, screenBindingId: {in: bindings.map(row => row.id)}},
            select: deviceSelect, orderBy: [{createdAt: "desc"}, {id: "desc"}]}) : [];
        const config = devices.length || bindings.some(row => row.npepPrepared || row.npepPairingEnabled) ?
            await verifiedDeployment(tx, deployment) : null;
        const byScreen = Map.groupBy(devices, row => row.screenBindingId);
        const screens = bindings.map(row => {
            const browser = browserObservation(row, now);
            const heartbeatAt = browser.lastReportedAt;
            const browserState = !row.isActive || !roomLabel(row.administrativeClass).active ? "DISABLED" :
                browser.state === "NOT_APPLICABLE" ? "NEEDS_ACCOUNT" : browser.state;
            const nativeDevices = byScreen.get(row.id) ?? [];
            const native = nativeObservation(row, nativeDevices, config, now);
            const current = config && nativeDevices.find(device => device.state === "ACTIVE" && device.bindingRevision === row.npepBindingRevision &&
                device.administrativeClassId === row.administrativeClassId && device.deploymentEpoch === config.deploymentEpoch &&
                device.serverInstanceId === config.serverInstanceId && device.credentialExpiresAt > now);
            return {...basic(row), credentialVersion: row.credentialVersion, browserState, firstLoginAt: row.firstWebLoginAt,
                heartbeatAt, previousHeartbeatAt: heartbeatAt === null && row.lastHeartbeatAt <= now ? row.lastHeartbeatAt : null,
                pendingUploads: heartbeatAt && Number.isInteger(row.runtimeStatus?.pendingUploads) ? row.runtimeStatus.pendingUploads : null,
                syncProblem: heartbeatAt && (row.runtimeStatus?.lastError || row.runtimeStatus?.online === false ||
                    row.runtimeStatus?.realtimeConnected === false) ? true : false,
                nativeState: native.state, nativeReportedAt: native.lastReportedAt, nativePairedAt: current?.createdAt ?? null,
                commands: row.commands.map(command => ({id: command.id, type: command.type,
                    state: observeClassroomScreenCommand(command, row, now), createdAt: command.createdAt,
                    deliveredAt: command.deliveredAt, acknowledgedAt: command.acknowledgedAt, expiresAt: command.expiresAt}))};
        });
        const school = await tx.school.findUniqueOrThrow({where: {id: schoolId}, select: {code: true}});
        return {schoolId, schoolCode: school.code, termId: term?.id ?? null, rooms: rooms.map(roomLabel), screens};
    }, readOptions);
}
