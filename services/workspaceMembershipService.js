import {prisma} from "../utils/prisma.js";
import {authorizationError} from "./academicAuthorizationService.js";
import {getResponsibilityWorkspaceIds} from "./staffAuthorizationService.js";
import {assertAccountSchoolScope} from "./schoolAccountPolicy.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {authorizedSchoolMemberships, isSchoolManagementRole} from "./schoolManagementAuthority.js";
import {normalizeAssignmentEmail} from "../domain/workspaceAssignmentImport.js";
import {findWorkspaceEmailAccounts, lockWorkspaceEmails, trustedWorkspaceEmail} from "./workspaceInvitationClaimService.js";

const WORKSPACE_ROLES = new Set(["OWNER", "TEACHER", "ASSISTANT", "VIEWER"]);

const myWorkspaceInclude = {
    subject: {select: {id: true, code: true, name: true, category: true}},
    subjectRules: {
        include: {
            subject: {select: {id: true, code: true, name: true, category: true}},
        },
    },
    grade: {select: {id: true, code: true, name: true}},
    term: {
        include: {school: {select: {
            id: true,
            code: true,
            name: true,
            teacherAuthMode: true,
            allowOAuthTeacherLogin: true,
        }}},
    },
    sourceClasses: {
        include: {
            administrativeClass: {select: {id: true, code: true, name: true}},
        },
    },
};

async function getManagedWorkspace(tx, accountId, workspaceId) {
    const workspace = await tx.workspace.findUnique({
        where: {id: workspaceId},
        include: {term: {select: {schoolId: true}}},
    });
    if (!workspace) throw authorizationError("教学空间不存在", "WORKSPACE_NOT_FOUND", 404);
    await lockSchoolManagement(tx, accountId, workspace.term.schoolId);
    return workspace;
}

async function resolveAccount(tx, {accountId, email}) {
    if (accountId) return tx.account.findUnique({where: {id: accountId}});
    if (email) {
        await lockWorkspaceEmails(tx, [email]);
        return tx.account.findFirst({where: {email: {equals: email.trim(), mode: "insensitive"}}});
    }
    return null;
}

/**
 * 旧网页直接加/删成员时要联动的邮箱：先用账号快照里的邮箱拿锁，再在锁内重读唯一身份，
 * 不拿锁前看到的候选下结论（按 accountId 操作的窗口里登录资料可能并发变更）。
 * 学校当前是否允许 OAuth 认领不参与判断：这里只负责把已成历史的邀请收口。
 */
async function trustedInvitationEmail(tx, account) {
    const candidate = normalizeAssignmentEmail(account?.email);
    if (!candidate) return null;
    await lockWorkspaceEmails(tx, [candidate]);
    const matches = (await findWorkspaceEmailAccounts(tx, [candidate])).get(candidate) ?? [];
    if (matches.length !== 1 || matches[0].id !== account.id || matches[0].localDisabled) return null;
    return trustedWorkspaceEmail(matches[0]) === candidate ? candidate : null;
}

/**
 * 保留邀请历史：只把同班、同邮箱、尚未认领的那张标记成已由该账号认领，
 * 这样他重新登录认领时不会再把刚被移除的访问还回来。
 */
async function consumePendingInvitation(tx, workspaceId, accountId, email) {
    await tx.workspaceMemberInvite.updateMany({
        where: {workspaceId, normalizedEmail: email, claimedAt: null},
        data: {claimedAt: new Date(), claimedByAccountId: accountId},
    });
}

export function upsertWorkspaceMember({managerAccountId, workspaceId, accountId, email, role}) {
    if (!WORKSPACE_ROLES.has(role)) {
        throw authorizationError("无效的教学空间角色", "INVALID_WORKSPACE_ROLE", 400, {role});
    }
    return prisma.$transaction(async tx => {
        const workspace = await getManagedWorkspace(tx, managerAccountId, workspaceId);
        const account = await resolveAccount(tx, {accountId, email});
        if (!account) throw authorizationError("未找到需要添加的教师账户", "ACCOUNT_NOT_FOUND", 404);
        await assertAccountSchoolScope(account, workspace.term.schoolId, tx);
        const invitationEmail = await trustedInvitationEmail(tx, account);
        if (invitationEmail) await consumePendingInvitation(tx, workspaceId, account.id, invitationEmail);
        return tx.workspaceMember.upsert({where: {workspaceId_accountId: {workspaceId, accountId: account.id}},
            update: {role}, create: {workspaceId, accountId: account.id, role},
            include: {account: {select: {id: true, name: true, email: true, avatarUrl: true}}}});
    });
}

export function removeWorkspaceMember({managerAccountId, workspaceId, accountId}) {
    return prisma.$transaction(async tx => {
        await getManagedWorkspace(tx, managerAccountId, workspaceId);
        const account = await tx.account.findUnique({
            where: {id: accountId},
            select: {id: true, provider: true, email: true, providerData: true, localDisabled: true},
        });
        if (!account) throw authorizationError("教学空间成员不存在", "WORKSPACE_MEMBER_NOT_FOUND", 404);
        // 先把同班待认领的邀请收口，再删直接成员：撤销要留得住，重新登录不能复活。
        const invitationEmail = await trustedInvitationEmail(tx, account);
        if (invitationEmail) await consumePendingInvitation(tx, workspaceId, accountId, invitationEmail);
        const removed = await tx.workspaceMember.deleteMany({where: {workspaceId, accountId}});
        if (removed.count !== 1) throw authorizationError("教学空间成员不存在", "WORKSPACE_MEMBER_NOT_FOUND", 404);
    });
}

export async function listMyWorkspaces({accountId, termId}) {
    const workspaceScope = {isActive: true, ...(termId ? {termId} : {term: {status: "ACTIVE"}})};
    const [account, schoolManagerMemberships, memberships, responsibilityAccess] = await Promise.all([
        prisma.account.findUnique({where: {id: accountId}, select: {provider: true}}),
        prisma.schoolMember.findMany({
            where: {accountId, role: {in: ["OWNER", "ADMIN"]}},
            select: {schoolId: true, role: true},
        }),
        prisma.workspaceMember.findMany({
        where: {
            accountId,
            workspace: workspaceScope,
        },
        orderBy: {workspace: {name: "asc"}},
        include: {workspace: {include: myWorkspaceInclude}},
        }),
        getResponsibilityWorkspaceIds(accountId, {termId}),
    ]);

    const managedSchoolIds = new Set((await authorizedSchoolMemberships(prisma, accountId, schoolManagerMemberships))
        .filter(row => isSchoolManagementRole(row.role)).map(row => row.schoolId));
    const managedWorkspaces = managedSchoolIds.size ? await prisma.workspace.findMany({
        where: {
            isActive: true,
            term: {
                schoolId: {in: [...managedSchoolIds]},
                ...(termId ? {id: termId} : {status: "ACTIVE"}),
            },
        },
        include: myWorkspaceInclude,
        orderBy: {name: "asc"},
    }) : [];
    const permittedMemberships = memberships.filter((membership) => {
        const school = membership.workspace.term.school;
        if (managedSchoolIds.has(school.id)) return true;
        if (account?.provider === "school-local") return school.teacherAuthMode !== "OAUTH_EMAIL";
        return school.teacherAuthMode === "OAUTH_EMAIL" || school.allowOAuthTeacherLogin;
    });

    const writableSet = new Set(responsibilityAccess.writableIds);
    const readableSet = new Set(responsibilityAccess.readableIds);
    const membershipResults = permittedMemberships.map((membership) => {
        const schoolManagerDerived = managedSchoolIds.has(membership.workspace.term.school.id);
        return {
            role: schoolManagerDerived
                ? "OWNER"
                : (writableSet.has(membership.workspace.id) && membership.role === "VIEWER"
                    ? "TEACHER"
                    : membership.role),
            joinedAt: membership.createdAt,
            ...(schoolManagerDerived ? {schoolManagerDerived: true} : {}),
            ...(readableSet.has(membership.workspace.id) ? {responsibilityDerived: true} : {}),
            workspace: membership.workspace,
        };
    });
    const existingIds = new Set(membershipResults.map((item) => item.workspace.id));
    const managedResults = managedWorkspaces
        .filter((workspace) => !existingIds.has(workspace.id))
        .map((workspace) => ({
            role: "OWNER",
            joinedAt: null,
            schoolManagerDerived: true,
            workspace,
        }));
    for (const item of managedResults) existingIds.add(item.workspace.id);
    const responsibilityIds = responsibilityAccess.readableIds.filter((id) => !existingIds.has(id));
    const responsibilityWorkspaces = responsibilityIds.length ? await prisma.workspace.findMany({
        where: {...workspaceScope, id: {in: responsibilityIds}},
        include: myWorkspaceInclude,
        orderBy: {name: "asc"},
    }) : [];
    return [
        ...membershipResults,
        ...managedResults,
        ...responsibilityWorkspaces.map((workspace) => ({
            role: writableSet.has(workspace.id) ? "TEACHER" : "VIEWER",
            joinedAt: null,
            responsibilityDerived: true,
            workspace,
        })),
    ].sort((left, right) => left.workspace.name.localeCompare(right.workspace.name, "zh-CN"));
}
