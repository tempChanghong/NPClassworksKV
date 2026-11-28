import {prisma} from "../utils/prisma.js";
import {authorizationError} from "./academicAuthorizationService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {withCurrentClassroomScreen} from "./classroomScreenService.js";
import {classroomScreenDutyState, normalizeScreenRuntimeStatus} from "../domain/classroomScreenDuty.js";

export const classroomScreenCommandTypes = new Set(["REFRESH_DATA", "RELOAD_APP"]);
const outstanding = ["PENDING", "DELIVERED"];

const fail = (message, code, status = 400) => authorizationError(message, code, status);
const commandScope = binding => ({bindingRevision: binding.npepBindingRevision, credentialVersion: binding.credentialVersion});
const currentScope = (command, binding) => command.bindingRevision === binding.npepBindingRevision &&
    command.credentialVersion === binding.credentialVersion;

export function observeClassroomScreenCommand(command, binding, now) {
    if (outstanding.includes(command.status)) {
        if (!currentScope(command, binding) || !binding.isActive || !binding.administrativeClass.isActive ||
            binding.administrativeClass.term.status !== "ACTIVE") return "SOURCE_CHANGED";
        if (command.expiresAt <= now) return "EXPIRED";
    }
    if (command.status === "ACKNOWLEDGED") {
        if (command.type === "RELOAD_APP") return "RELOAD_ACCEPTED";
        return command.result?.serverDataRead === true ? "REFRESHED" : "REFRESH_UNVERIFIED";
    }
    return command.status;
}

export async function reportClassroomScreenHeartbeat({screenBinding, status}) {
    const runtimeStatus = normalizeScreenRuntimeStatus(status);
    return withCurrentClassroomScreen(screenBinding, async (tx, current) => {
        const now = new Date();
        await tx.classroomScreenBinding.update({
            where: {id: current.id},
            data: {lastHeartbeatAt: now, lastUsedAt: now, runtimeStatus,
                heartbeatBindingRevision: current.npepBindingRevision, heartbeatCredentialVersion: current.credentialVersion},
        });
        const pending = await tx.classroomScreenCommand.findMany({
            where: {screenBindingId: current.id, ...commandScope(current), status: {in: outstanding}, expiresAt: {gt: now}},
            orderBy: [{createdAt: "asc"}, {id: "asc"}],
            take: 10,
        });
        if (pending.length) {
            await tx.classroomScreenCommand.updateMany({
                where: {id: {in: pending.map(item => item.id)}, status: "PENDING"},
                data: {status: "DELIVERED", deliveredAt: now},
            });
        }
        return {receivedAt: now, commands: pending.map(({id, type, payload, createdAt, expiresAt, bindingRevision, credentialVersion}) =>
            ({id, type, payload, createdAt, expiresAt, bindingRevision, credentialVersion}))};
    });
}

export async function acknowledgeClassroomScreenCommand({screenBinding, commandId, success, result}) {
    return withCurrentClassroomScreen(screenBinding, async (tx, current) => {
        const command = await tx.classroomScreenCommand.findFirst({where: {id: commandId, screenBindingId: current.id}});
        if (!command) throw fail("值守指令不存在", "SCREEN_COMMAND_NOT_FOUND", 404);
        const now = new Date();
        if (!currentScope(command, current)) {
            // Preserve old terminal acknowledgements on retry. Never accept a new acknowledgement from another scope.
            if (command.bindingRevision == null && ["ACKNOWLEDGED", "FAILED"].includes(command.status)) return command;
            throw fail("值守指令的原大屏授权已变化", "SCREEN_COMMAND_SOURCE_CHANGED", 409);
        }
        if (["ACKNOWLEDGED", "FAILED"].includes(command.status)) return command;
        if (command.expiresAt <= now) throw fail("值守指令已过期", "SCREEN_COMMAND_EXPIRED", 409);
        if (command.status !== "DELIVERED") throw fail("当前网页尚未接收该指令", "SCREEN_COMMAND_NOT_DELIVERED", 409);
        const serverDataRead = success !== false && command.type === "REFRESH_DATA" && result?.serverDataRead === true;
        return tx.classroomScreenCommand.update({where: {id: command.id}, data: {
            status: success === false ? "FAILED" : "ACKNOWLEDGED",
            result: result ? {message: String(result.message || "").slice(0, 500), ...(serverDataRead && {serverDataRead})} : undefined,
            acknowledgedAt: now,
        }});
    });
}

export async function enqueueClassroomScreenCommand(tx, {managerAccountId, binding, type, payload}) {
    if (!classroomScreenCommandTypes.has(type)) throw fail("不支持的值守指令", "SCREEN_COMMAND_INVALID", 422);
    if (!binding.isActive || !binding.administrativeClass.isActive || binding.administrativeClass.term.status !== "ACTIVE")
        throw fail("大屏或所绑定的班级已停用", "SCREEN_BINDING_NOT_FOUND", 404);
    const now = new Date();
    const existing = await tx.classroomScreenCommand.findFirst({where: {
        screenBindingId: binding.id, type, ...commandScope(binding), status: {in: outstanding}, expiresAt: {gt: now},
    }, orderBy: {createdAt: "desc"}});
    if (existing) return existing;
    return tx.classroomScreenCommand.create({data: {
        screenBindingId: binding.id, issuedByAccountId: managerAccountId, type, ...commandScope(binding),
        payload: payload || undefined, expiresAt: new Date(now.getTime() + 15 * 60 * 1000),
    }});
}

export function issueClassroomScreenCommand({managerAccountId, schoolId, bindingId, type, payload}) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        await tx.$queryRaw`SELECT id FROM "ClassroomScreenBinding" WHERE id = ${bindingId} AND "schoolId" = ${schoolId} FOR UPDATE`;
        const binding = await tx.classroomScreenBinding.findFirst({where: {id: bindingId, schoolId},
            include: {administrativeClass: {include: {term: true}}}});
        if (!binding) throw fail("大屏不存在或已停用", "SCREEN_BINDING_NOT_FOUND", 404);
        return enqueueClassroomScreenCommand(tx, {managerAccountId, binding, type, payload});
    });
}

export {classroomScreenDutyState};
