import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {isSchoolManagementRole, ownerLoginEvidence} from "./schoolManagementAuthority.js";
import {accountRequestClaims} from "../utils/accountRequestContext.js";
import {validateAccountToken} from "../utils/tokenManager.js";

// All school role/provisioning mutations take the same row lock. This keeps
// concurrent demotion/removal from independently observing two remaining owners.
export async function lockSchoolManagement(tx, managerAccountId, schoolId) {
    await tx.$queryRaw`SELECT "id" FROM "School" WHERE "id" = ${schoolId} FOR UPDATE`;
    return assertSchoolManager(managerAccountId, schoolId, tx);
}

export async function assertManagementWriteSession(tx, accountId) {
    const claims = accountRequestClaims(accountId);
    if (!claims?.sessionId || claims.exp * 1000 <= Date.now())
        throw authorizationError("请重新登录后办理学校管理权", "MANAGEMENT_LOGIN_REQUIRED", 401);
    await tx.$queryRaw`SELECT id FROM "Account" WHERE id=${accountId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "AccountSession" WHERE id=${claims.sessionId} FOR SHARE`;
    try { await validateAccountToken(claims, tx); }
    catch { throw authorizationError("请重新登录后办理学校管理权", "MANAGEMENT_LOGIN_REQUIRED", 401); }
}

export async function assertOwnerTargetChange(tx, {manager, schoolId, accountId, nextRole, unavailable = false}) {
    const target = accountId ? await tx.schoolMember.findUnique({
        where: {schoolId_accountId: {schoolId, accountId}},
    }) : null;
    if (isSchoolManagementRole(target?.role) || isSchoolManagementRole(nextRole)) {
        if (manager.role !== "OWNER")
            throw authorizationError("只有学校所有者可以管理学校管理账号与权限", "SCHOOL_OWNER_REQUIRED");
        if (accountRequestClaims(manager.accountId)) await assertManagementWriteSession(tx, manager.accountId);
    }
    if (target?.role === "OWNER" && (unavailable || nextRole !== undefined && nextRole !== "OWNER")) {
        const others = (await ownerLoginEvidence(tx, schoolId)).filter(row => row.accountId !== accountId);
        if (!others.length) throw authorizationError("请先增加接任所有者并让其重新登录", "LAST_SCHOOL_OWNER", 409);
        if (!others.some(row => !row.localDisabled && row.hasCredentials && (row.verifiedAt || row.accountId === manager.accountId)))
            throw authorizationError("请先让已启用的接任所有者在获得权限后重新登录", "OWNER_SUCCESSOR_NOT_READY", 409);
    }
    return target;
}
