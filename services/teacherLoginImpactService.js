import {oauthProviders} from "../config/oauth.js";
import {localProviderId} from "../domain/localAccount.js";
import {normalizeAssignmentEmail} from "../domain/workspaceAssignmentImport.js";
import {isSchoolLocalAccount, schoolAccountDirectoryScope} from "./schoolAccountPolicy.js";
import {teacherScope} from "./schoolTeacherAccountsService.js";
import {findWorkspaceEmailAccounts, lockWorkspaceEmails, oauthAllowedForSchool, trustedWorkspaceEmail} from "./workspaceInvitationClaimService.js";

const availableProvider = provider => Boolean(provider?.clientId && (provider.clientSecret || provider.pkce));
const workspaceScope = schoolId => ({isActive: true, term: {schoolId, status: {in: ["ACTIVE", "DRAFT"]}}});
const hasLocalAccess = policy => policy.teacherAuthMode !== "OAUTH_EMAIL";

function accountRow(account, school, proposed, editableLocal) {
    const local = isSchoolLocalAccount(account, school);
    const verifiedEmail = !local && trustedWorkspaceEmail(account);
    const oauthAllowed = oauthAllowedForSchool(proposed);
    const passwordConfigured = proposed.hasSharedTeacherPassword;
    const wasPermitted = local ? hasLocalAccess(school) : oauthAllowedForSchool(school);
    const willBePermitted = local ? hasLocalAccess(proposed) : oauthAllowed;
    const hasRelations = account.workspaceMemberships.length || account.teachingAssignments.length ||
        account.gradeLeaderships.length || account.administrativeClassLeaderships.length;
    const pin = Boolean(account.localPasswordHash);
    const evidence = local && pin ? "已有个人 PIN" : local && school.hasSharedTeacherPassword && school.teacherAuthMode === "SHARED_PASSWORD" ? "仅有学校通用口令" :
        local ? "暂无个人 PIN" : verifiedEmail ? "已验证 OAuth 邮箱" : "邮箱验证情况待核对";
    let nextLogin, ready;
    if (local) {
        if (!willBePermitted) [nextLogin, ready] = ["本地短账号下次无法登录本校。请核对另行授权的 OAuth 身份。", false];
        else if (proposed.teacherAuthMode === "SHARED_PASSWORD") [nextLogin, ready] = passwordConfigured
            ? ["使用短账号和当前学校通用口令。", true] : ["尚未设置通用口令。", false];
        else [nextLogin, ready] = pin ? ["可继续使用原个人 PIN。", true] : ["需要为此账号设置个人 PIN。", false];
    } else if (!willBePermitted) [nextLogin, ready] = ["本校不再接受普通教师通过 OAuth 办理。", false];
    else if (!verifiedEmail) [nextLogin, ready] = ["请核对同一 OAuth 身份及已验证邮箱。", false];
    else if (!availableProvider(oauthProviders[account.provider])) [nextLogin, ready] = ["该账号的身份提供方暂未配置，请核对。", false];
    else [nextLogin, ready] = ["使用此账号对应的 OAuth 身份。", true];

    const currentAccess = !hasRelations ? "未核对到本校有效教学关系。" : !willBePermitted
        ? "会话保留，本校班级直接访问和作业权限会按登录方式重新核对。教学关系保留。"
        : !wasPermitted ? "本校允许此身份方式，已有关系可按现行权限重新核对。"
            : "会话与已有教学关系保留，当前访问仍按既有权限核对。";
    return {row: {kind: "ACCOUNT", id: account.id, name: account.name || account.localUsername || account.email || account.id,
        identity: local ? account.localUsername : account.email, evidence, nextLogin, currentAccess, workspaceName: null,
        action: editableLocal && local ? "TEACHER_ACCOUNT" : null}, ready, observation: [account.id, account.provider,
        account.localUsername, account.email, pin, Boolean(verifiedEmail), wasPermitted, willBePermitted, ready,
        account.workspaceMemberships, account.teachingAssignments, account.gradeLeaderships, account.administrativeClassLeaderships]};
}

function invitationRow(invitation, candidates, proposed) {
    const email = normalizeAssignmentEmail(invitation.normalizedEmail);
    const matches = candidates.get(email) ?? [];
    const enabled = oauthAllowedForSchool(proposed);
    const candidate = matches.length === 1 ? matches[0] : null;
    const provider = candidate ? oauthProviders[candidate.provider] : null;
    const configured = candidate ? availableProvider(provider) : Object.values(oauthProviders).some(availableProvider);
    const verified = candidate && !candidate.localDisabled && trustedWorkspaceEmail(candidate) === email;
    const ready = enabled && configured && (matches.length === 0 || Boolean(verified));
    let nextLogin;
    if (!enabled) nextLogin = "暂不能认领。开启学校 OAuth 后可继续。";
    else if (matches.length > 1) nextLogin = "邮箱匹配多个账号，请核对身份。";
    else if (candidate && !verified) nextLogin = "现有匹配身份不可确认，请核对账号状态及已验证邮箱。";
    else if (candidate && !configured)
        nextLogin = `此邮箱对应账号的身份提供方${provider?.displayName ? `（${provider.displayName}）` : ""}暂未配置，请核对。`;
    else if (!configured) nextLogin = "服务器暂未配置可用的 OAuth 提供方。";
    else if (candidate) nextLogin = "使用此账号对应的 OAuth 身份登录后可认领。";
    else nextLogin = "首次登录的身份须提供相同的已验证邮箱，且能唯一匹配，方可认领。";
    return {row: {kind: "INVITATION", id: invitation.id, name: invitation.email, identity: invitation.email, evidence: "待认领邮箱邀请",
        nextLogin, currentAccess: "邀请记录保留。认领前不会据此新增班级访问。", workspaceName: invitation.workspace.name,
        action: "WORKSPACE_INVITATION", termId: invitation.workspace.termId, workspaceId: invitation.workspace.id}, ready,
    observation: [invitation.id, invitation.workspace.id, invitation.workspace.name, email, invitation.role, enabled, configured,
        matches.map(match => [match.id, match.provider, match.localDisabled, trustedWorkspaceEmail(match) === email])]};
}

export async function readTeacherLoginImpact(tx, school, proposed, {lock = false} = {}) {
    const workspace = workspaceScope(school.id);
    const scope = {
        ...schoolAccountDirectoryScope(school.id, school.code),
        localDisabled: false,
        schoolMemberships: {none: {schoolId: school.id, role: {in: ["OWNER", "ADMIN"]}}},
    };
    const invitations = await tx.workspaceMemberInvite.findMany({where: {claimedAt: null, workspace},
        select: {id: true, email: true, normalizedEmail: true, role: true,
            workspace: {select: {id: true, termId: true, name: true}}}, orderBy: {id: "asc"}});
    const emails = [...new Set(invitations.map(item => item.normalizedEmail))];
    if (lock) {
        await lockWorkspaceEmails(tx, emails);
        const candidates = await tx.account.findMany({where: scope, select: {id: true}});
        const ids = candidates.map(item => item.id);
        if (ids.length) await tx.$queryRaw`SELECT id FROM "Account" WHERE id=ANY(${ids}::varchar[]) ORDER BY id FOR SHARE`;
    }
    const [accounts, matchingEmails, editable] = await Promise.all([
        tx.account.findMany({where: scope, select: {
            id: true, name: true, email: true, provider: true, providerId: true, providerData: true,
            localUsername: true, localPasswordHash: true,
            workspaceMemberships: {where: {workspace}, orderBy: {workspaceId: "asc"}, select: {workspaceId: true, role: true}},
            teachingAssignments: {where: {isActive: true, workspace}, orderBy: {id: "asc"}, select: {id: true, workspaceId: true}},
            gradeLeaderships: {where: {isActive: true, grade: {term: workspace.term}}, orderBy: {id: "asc"}, select: {id: true}},
            administrativeClassLeaderships: {where: {isActive: true, administrativeClass: workspace}, orderBy: {id: "asc"}, select: {id: true}},
        }, orderBy: {id: "asc"}}),
        findWorkspaceEmailAccounts(tx, emails),
        tx.account.findMany({where: teacherScope(school), select: {id: true, providerId: true, localUsername: true}}),
    ]);
    const editableIds = new Set(editable.filter(item => item.providerId === localProviderId(school.code, item.localUsername)).map(item => item.id));
    const teachers = accounts.filter(item => item.provider !== "school-local" || isSchoolLocalAccount(item, school) &&
        item.localUsername && item.providerId === localProviderId(school.code, item.localUsername));
    const people = teachers.map(account => accountRow(account, school, proposed, editableIds.has(account.id)));
    const invitationsWithEvidence = invitations.map(invitation => invitationRow(invitation, matchingEmails, proposed));
    const all = [...people, ...invitationsWithEvidence];
    return {impact: {accountCount: people.length, invitationCount: invitations.length,
        needsAttentionCount: all.filter(item => !item.ready).length,
        rows: [...all].sort((a, b) => Number(a.ready) - Number(b.ready)).map(item => ({...item.row, needsAttention: !item.ready}))},
    observations: all.map(item => [item.observation, item.row])};
}
