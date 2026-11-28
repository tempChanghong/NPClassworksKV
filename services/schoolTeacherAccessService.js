import {prisma} from "../utils/prisma.js";
import {allocationRoles} from "../domain/schoolTeacherAllocation.js";
import {organizationRequestId, organizationVersion} from "../domain/schoolOrganizationImport.js";
import {authorizationError, assertSchoolManager} from "./academicAuthorizationService.js";
import {activationHash, lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {allocationAccountSelect, allocationDutyImpact, archivedAllocationAccount, readAllocationRelations} from "./schoolTeacherAllocationRead.js";
import {findWorkspaceEmailAccounts, lockWorkspaceEmails, oauthAllowedForSchool, trustedWorkspaceEmail} from "./workspaceInvitationClaimService.js";

const fail = (code, message, status = 409) => authorizationError(message, "TEACHER_ACCESS_" + code, status);
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,191}$/.test(value);
const readOptions = {isolationLevel: "RepeatableRead", timeout: 20000};

function targetOf(input) {
    const {action, termId, workspaceId, accountId = null, invitationId = null, subjectId = null} = input ?? {};
    if (!["REMOVE", "REVOKE", "REPAIR"].includes(action) || !id(termId) || !id(workspaceId) ||
        (action === "REVOKE" ? !id(invitationId) || accountId !== null : !id(accountId) || invitationId !== null) ||
        (action === "REPAIR" ? !id(subjectId) : subjectId !== null))
        throw fail("BAD_TARGET", "请按原学期、教学空间和账号或邀请编号选择。", 422);
    return {action, termId, workspaceId, accountId, invitationId, subjectId};
}

async function observe(tx, schoolId, target, lock = false) {
    const {action, accountId, invitationId, workspaceId, termId, subjectId} = target;
    const school = await tx.school.findUniqueOrThrow({where: {id: schoolId},
        select: {id: true, name: true, code: true, teacherAuthMode: true, allowOAuthTeacherLogin: true}});
    if (lock) await tx.$queryRaw`SELECT id FROM "AcademicTerm" WHERE id = ${termId} AND "schoolId" = ${schoolId} FOR SHARE`;
    const room = await tx.workspace.findFirst({where: {id: workspaceId, termId, term: {schoolId}, type: {in: ["ADMIN_CLASS", "COURSE_GROUP"]}},
        select: {id: true, name: true, code: true, type: true, isActive: true, termId: true, gradeId: true,
            updatedAt: true, sourceClasses: {select: {administrativeClassId: true}, orderBy: {administrativeClassId: "asc"}},
            term: {select: {id: true, name: true, status: true, updatedAt: true}}}});
    if (!room) throw fail("TARGET_CHANGED", "原学期或原教学空间已不可用。", 404);
    if (lock && accountId) await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${accountId} FOR SHARE`;
    const [account, relations] = await Promise.all([
        accountId && tx.account.findFirst({where: {id: accountId, OR: [
            {schoolMemberships: {some: {schoolId}}}, {workspaceMemberships: {some: {workspaceId}}},
            {teachingAssignments: {some: {workspaceId, isActive: true}}},
        ]}, select: {...allocationAccountSelect, workspaceMemberships: {
            where: {workspace: {term: {schoolId}}}, take: 1, select: {workspaceId: true}}}}),
        readAllocationRelations(tx, {workspaces: [room]}, accountId ? [accountId] : []),
    ]);
    const member = relations.members[0] ?? null;
    const candidate = invitationId ? relations.invitations.find(row => row.id === invitationId) : null;
    const email = trustedWorkspaceEmail(account);
    const pending = email ? relations.invitations.find(row => row.normalizedEmail === email && !row.claimedAt) : null;
    if (lock && (candidate || email)) await lockWorkspaceEmails(tx, [candidate?.normalizedEmail ?? email]);
    const matches = pending && !account.localDisabled ? (await findWorkspaceEmailAccounts(tx, [email])).get(email) : null;
    const couldClaim = matches?.length === 1 && matches[0].id === accountId && trustedWorkspaceEmail(matches[0]) === email;
    const duty = account ? allocationDutyImpact(relations.duties, room, accountId) : null;
    const assigned = relations.teaching.filter(row => row.accountId === accountId);
    const displayName = action === "REVOKE" ? candidate?.normalizedEmail :
        account?.name || account?.localUsername || account?.email;
    let reason = null, currentRole = null, newRole = null;
    if (action === "REVOKE") {
        currentRole = candidate?.role ?? null;
        if (!candidate || candidate.claimedAt || !allocationRoles.includes(currentRole))
            reason = "这条邀请已认领、已撤回，或属于原有管理权限。";
    } else if (!account || !archivedAllocationAccount(account, school)) {
        reason = "该账号不属于本校普通教师，或需要按原管理权限处理。";
    } else if (action === "REMOVE") {
        currentRole = member?.role ?? null;
        if (!allocationRoles.includes(currentRole)) reason = "原直接访问已变化，或属于原有管理权限。";
        else if (couldClaim && room.term.status !== "ARCHIVED")
            reason = "同一空间仍有该账号可信邮箱的待认领邀请。请先明确撤回该邀请，再移除直接访问。";
    } else {
        currentRole = member?.role ?? null;
        if (member) reason = "这位教师已有直接访问。请返回刷新待办。";
        else if (!room.isActive || room.term.status !== "ACTIVE" || account.localDisabled ||
            account.provider !== "school-local" && !oauthAllowedForSchool(school))
            reason = "这位教师或原教学空间当前无法补办访问。请先核对账号或学期状态。";
        else if (!assigned.some(row => row.subject.id === subjectId))
            reason = "原科目的有效任课已变化。请返回刷新待办。";
        else newRole = assigned.some(row => row.position === "PRIMARY") ? "TEACHER" : "ASSISTANT";
    }
    const version = activationHash([school, room, target, account ? [account.id, displayName, account.localUsername, email,
        account.localDisabled, account.tokenVersion, account.schoolMemberships] : null, member, candidate, pending, couldClaim, assigned, duty]);
    return {schoolId, ...target, roomName: room.name, roomCode: room.code, termName: room.term.name, termStatus: room.term.status,
        displayName: displayName ?? null, identity: account?.localUsername || email || null, currentRole, newRole,
        subjects: [...new Set(assigned.map(row => row.subject.name))],
        duties: duty?.sources.map(row => `${row.targetName} · ${row.type === "GRADE" ?
            (row.position === "PRIMARY" ? "年级组长" : "年级副组长") :
            (row.position === "HEAD_TEACHER" ? "班主任" : "协同班主任")}`) ?? [],
        dutyRole: duty?.level ?? null, futureInvitation: Boolean(couldClaim && room.term.status === "ARCHIVED"),
        canApply: reason === null, reason, version};
}

export function previewSchoolTeacherAccess({managerAccountId, schoolId, input}) {
    const target = targetOf(input);
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        return observe(tx, schoolId, target);
    }, readOptions);
}

async function findReceipt(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", digest, result FROM "SchoolTeacherAllocationReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

export function getSchoolTeacherAccessReceipt({managerAccountId, schoolId, requestId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const row = organizationRequestId(requestId) ? await findReceipt(tx, schoolId, requestId) : null;
        if (row?.actorId !== managerAccountId || row.result?.kind !== "TARGETED_ACCESS")
            throw fail("RECEIPT_NOT_FOUND", "暂未找到本次办理的本人回执。", 404);
        return row.result;
    }, readOptions);
}

export async function commitSchoolTeacherAccess({managerAccountId, actorToken, schoolId, input}) {
    const target = targetOf(input);
    if (!organizationRequestId(input?.requestId) || !organizationVersion(input?.expectedVersion))
        throw fail("PREVIEW_REQUIRED", "请先核对原教学空间和影响。", 422);
    const requestId = input.requestId.toLowerCase();
    const digest = activationHash(["TARGETED_ACCESS", target, input.expectedVersion]);
    return prisma.$transaction(async tx => {
        await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
        const prior = await findReceipt(tx, schoolId, requestId);
        if (prior) {
            if (prior.actorId !== managerAccountId || prior.digest !== digest || prior.result?.kind !== "TARGETED_ACCESS")
                throw fail("REQUEST_CONFLICT", "此编号已用于另一项操作。");
            return {state: "APPLIED", receipt: prior.result};
        }
        const preview = await observe(tx, schoolId, target, true);
        if (preview.version !== input.expectedVersion || !preview.canApply) return {state: "STALE", preview};
        const {workspaceId, accountId, invitationId, action} = target;
        if (action === "REVOKE") {
            const removed = await tx.workspaceMemberInvite.deleteMany({where: {id: invitationId, workspaceId, claimedAt: null}});
            if (removed.count !== 1) throw fail("INVITATION_CHANGED", "原邀请已变化，请重新核对。");
        } else if (action === "REMOVE") {
            const removed = await tx.workspaceMember.deleteMany({where: {workspaceId, accountId, role: preview.currentRole}});
            if (removed.count !== 1) throw fail("MEMBER_CHANGED", "原成员已变化，请重新核对。");
        } else {
            await tx.workspaceMember.create({data: {workspaceId, accountId, role: preview.newRole}});
        }
        const receipt = {kind: "TARGETED_ACCESS", requestId, schoolId, ...target, currentRole: preview.currentRole, newRole: preview.newRole};
        await tx.$executeRaw`INSERT INTO "SchoolTeacherAllocationReceipt" ("schoolId","requestId","actorId",result,digest)
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${JSON.stringify(receipt)}::jsonb, ${digest})`;
        return {state: "APPLIED", receipt};
    }, termActivationTransaction);
}
