import {prisma} from "../utils/prisma.js";
import {validateWorkspaceAssignmentImport} from "../domain/workspaceAssignmentImport.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {assertAccountSchoolScope} from "./schoolAccountPolicy.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {lockTermActivation} from "./academicTermTransitionService.js";
import {findWorkspaceEmailAccounts, lockWorkspaceEmails} from "./workspaceInvitationClaimService.js";
export {claimWorkspaceInvitations} from "./workspaceInvitationClaimService.js";

async function resolveManagedTerm({managerAccountId, schoolId, termId}, client = prisma) {
    if (!schoolId) throw authorizationError("需要提供学校", "SCHOOL_REQUIRED", 400);
    await assertSchoolManager(managerAccountId, schoolId, client);
    const term = termId
        ? await client.academicTerm.findFirst({where: {id: termId, schoolId}})
        : await client.academicTerm.findFirst({
            where: {schoolId, status: "ACTIVE"},
            orderBy: [{academicYear: "desc"}, {semester: "desc"}],
        });
    if (!term) throw authorizationError("未找到需要分配教师的学期", "TERM_NOT_FOUND", 404);
    return term;
}

export function importWorkspaceAssignments(args) {
    if (args.dryRun || !args.schoolId) return runWorkspaceAssignmentImport(prisma, args);
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, args.managerAccountId, args.schoolId);
        return runWorkspaceAssignmentImport(tx, args);
    }, {timeout: 30000});
}

async function runWorkspaceAssignmentImport(tx, {
    managerAccountId,
    schoolId,
    termId,
    document,
    dryRun = false,
}) {
    const validation = validateWorkspaceAssignmentImport(document);
    if (!validation.valid) return {...validation, imported: false, dryRun};

    const term = await resolveManagedTerm({managerAccountId, schoolId, termId}, tx);
    if (term.status === "ARCHIVED") throw authorizationError(
        "归档学期的批量访问请从 Console「批量更正」核对指定教师和班级后办理。", "ARCHIVED_TEACHER_ACCESS_REVIEW_REQUIRED", 428);
    const codes = [...new Set(validation.normalized.assignments.flatMap((item) => item.workspaceCodes))];
    const workspaces = await tx.workspace.findMany({
        where: {termId: term.id, code: {in: codes}, isActive: true},
        select: {id: true, code: true, name: true, type: true},
    });
    const workspaceByCode = new Map(workspaces.map((workspace) => [workspace.code, workspace]));
    const unknownCodes = codes.filter((code) => !workspaceByCode.has(code));
    if (unknownCodes.length > 0) {
        return {
            ...validation,
            valid: false,
            imported: false,
            dryRun,
            errors: [
                ...validation.errors,
                ...unknownCodes.map((code) => ({
                    path: "assignments.workspaceCodes",
                    code: "UNKNOWN_WORKSPACE",
                    message: `当前学期不存在教学空间：${code}`,
                })),
            ],
        };
    }

    const emails = [...new Set(validation.normalized.assignments.map((item) => item.email))];
    if (!dryRun) await lockWorkspaceEmails(tx, emails);
    const accountsByEmail = await findWorkspaceEmailAccounts(tx, emails);
    const ambiguousEmails = [...accountsByEmail]
        .filter(([, accounts]) => accounts.length > 1)
        .map(([email]) => email);
    if (ambiguousEmails.length > 0) {
        return {
            ...validation,
            valid: false,
            imported: false,
            dryRun,
            errors: ambiguousEmails.map((email) => ({
                path: "assignments.email",
                code: "AMBIGUOUS_ACCOUNT_EMAIL",
                message: `${email} 对应多个登录账户，请先统一教师登录方式`,
            })),
        };
    }

    const resolvedTeachers = emails.filter((email) => accountsByEmail.get(email)?.length === 1).length;
    const pendingTeachers = emails.length - resolvedTeachers;
    const preview = {
        ...validation,
        normalized: undefined,
        imported: false,
        dryRun: true,
        term: {id: term.id, name: term.name},
        summary: {...validation.summary, resolvedTeachers, pendingTeachers},
    };
    if (dryRun) return preview;

    const counters = await applyWorkspaceAssignments();
    return {...preview, imported: true, dryRun: false, result: counters};

    async function applyWorkspaceAssignments() {
        for (const accounts of accountsByEmail.values()) {
            for (const account of accounts) await assertAccountSchoolScope(account, schoolId, tx);
        }
        let memberships = 0;
        let invitations = 0;
        for (const assignment of validation.normalized.assignments) {
            const account = accountsByEmail.get(assignment.email)?.[0] || null;
            for (const code of assignment.workspaceCodes) {
                const workspaceId = workspaceByCode.get(code).id;
                if (account) {
                    await tx.workspaceMember.upsert({
                        where: {workspaceId_accountId: {workspaceId, accountId: account.id}},
                        update: {role: assignment.role},
                        create: {workspaceId, accountId: account.id, role: assignment.role},
                    });
                    await tx.workspaceMemberInvite.updateMany({
                        where: {workspaceId, normalizedEmail: assignment.email, claimedAt: null},
                        data: {claimedAt: new Date(), claimedByAccountId: account.id},
                    });
                    memberships += 1;
                } else {
                    await tx.workspaceMemberInvite.upsert({
                        where: {workspaceId_normalizedEmail: {workspaceId, normalizedEmail: assignment.email}},
                        update: {
                            email: assignment.email,
                            role: assignment.role,
                            invitedByAccountId: managerAccountId,
                            claimedAt: null,
                            claimedByAccountId: null,
                        },
                        create: {
                            workspaceId,
                            email: assignment.email,
                            normalizedEmail: assignment.email,
                            role: assignment.role,
                            invitedByAccountId: managerAccountId,
                        },
                    });
                    invitations += 1;
                }
            }
        }
        return {memberships, invitations};
    }
}

export async function listWorkspaceAssignments({managerAccountId, schoolId, termId}) {
    const term = await resolveManagedTerm({managerAccountId, schoolId, termId});
    const workspaces = await prisma.workspace.findMany({
        where: {termId: term.id, isActive: true},
        orderBy: [{type: "asc"}, {code: "asc"}],
        include: {
            subject: {select: {id: true, code: true, name: true}},
            members: {
                orderBy: {createdAt: "asc"},
                include: {account: {select: {id: true, email: true, localUsername: true, provider: true, name: true, avatarUrl: true}}},
            },
            pendingInvitations: {
                where: {claimedAt: null},
                orderBy: {createdAt: "asc"},
                select: {id: true, email: true, role: true, createdAt: true},
            },
        },
    });
    return {term: {id: term.id, name: term.name, status: term.status}, workspaces};
}

export function removeWorkspaceInvitation({managerAccountId, workspaceId, invitationId, archive = null, actorToken = null}) {
    const missing = () => authorizationError("待认领教师分配不存在", "WORKSPACE_INVITATION_NOT_FOUND", 404);
    return prisma.$transaction(async tx => {
        if (archive) {
            await lockTermActivation(tx, managerAccountId, archive.schoolId, actorToken);
            const term = await tx.academicTerm.findFirst({where: {schoolId: archive.schoolId, id: archive.termId},
                select: {status: true, updatedAt: true}});
            if (term?.status !== "ARCHIVED" || term.updatedAt.toISOString() !== archive.termUpdatedAt)
                throw authorizationError("归档学期状态或版本已变化，请重新核对。", "ARCHIVED_INVITATION_TERM_CHANGED", 409);
            const invitation = await tx.workspaceMemberInvite.findFirst({where: {id: invitationId, workspaceId,
                workspace: {termId: archive.termId, gradeId: archive.gradeId, isActive: true, type: {in: ["ADMIN_CLASS", "COURSE_GROUP"]}}},
                select: {claimedAt: true, updatedAt: true, normalizedEmail: true, role: true}});
            if (!invitation) throw missing();
            if (invitation.claimedAt)
                throw authorizationError("邀请已被认领，直接成员权限需要另行核对。", "ARCHIVED_INVITATION_CLAIMED", 409);
            if (invitation.updatedAt.toISOString() !== archive.invitationUpdatedAt ||
                invitation.normalizedEmail !== archive.normalizedEmail || invitation.role !== archive.role)
                throw authorizationError("邀请已变化，请核对最新邮箱和角色。", "ARCHIVED_INVITATION_CHANGED", 409);
        } else {
            const workspace = await tx.workspace.findUnique({where: {id: workspaceId}, select: {term: {select: {schoolId: true}}}});
            if (!workspace) throw missing();
            await lockSchoolManagement(tx, managerAccountId, workspace.term.schoolId);
        }
        const removed = await tx.workspaceMemberInvite.deleteMany({where: {id: invitationId, workspaceId, claimedAt: null}});
        if (removed.count !== 1) throw missing();
    });
}
