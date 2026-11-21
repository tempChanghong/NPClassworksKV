import {normalizeAssignmentEmail} from "../domain/workspaceAssignmentImport.js";
import {prisma} from "../utils/prisma.js";

const verifiedProviders = new Set(["zerocat", "stcn", "hly", "dlass"]);
export const oauthAllowedForSchool = school => school.teacherAuthMode === "OAUTH_EMAIL" || school.allowOAuthTeacherLogin === true;

export function trustedWorkspaceEmail(account) {
    const email = normalizeAssignmentEmail(account?.email);
    if (!email) return null;
    const profile = account.providerData;
    if (account.provider === "github")
        return normalizeAssignmentEmail(profile?.npVerifiedEmail) === email ? email : null;
    return verifiedProviders.has(account.provider) && profile?.email_verified === true &&
        normalizeAssignmentEmail(profile.email) === email ? email : null;
}

export async function lockWorkspaceEmails(tx, emails) {
    const ordered = [...new Set(emails.map(normalizeAssignmentEmail).filter(Boolean))].sort();
    for (const email of ordered)
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${"workspace-email:" + email}, 0))`;
}

export async function findWorkspaceEmailAccounts(tx, emails) {
    const accounts = emails.length ? await tx.account.findMany({where: {email: {in: emails, mode: "insensitive"}},
        select: {id: true, provider: true, providerId: true, name: true, email: true, providerData: true,
            localUsername: true, localDisabled: true, tokenVersion: true,
            schoolMemberships: {select: {schoolId: true, role: true}}}, orderBy: {id: "asc"}}) : [];
    const result = new Map();
    for (const account of accounts) {
        const email = normalizeAssignmentEmail(account.email);
        if (!result.has(email)) result.set(email, []);
        result.get(email).push(account);
    }
    return result;
}

export async function claimWorkspaceInvitations({accountId, email}) {
    const normalizedEmail = normalizeAssignmentEmail(email);
    if (!normalizedEmail) return {claimed: 0};
    const candidates = await prisma.workspaceMemberInvite.findMany({where: {normalizedEmail, claimedAt: null},
        select: {workspace: {select: {term: {select: {schoolId: true}}}}}});
    const schools = [...new Set(candidates.map(row => row.workspace.term.schoolId))].sort();
    let claimed = 0;
    for (const schoolId of schools) {
        claimed += await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "School" WHERE id = ${schoolId} FOR UPDATE`;
            const school = await tx.school.findUnique({where: {id: schoolId}, select: {teacherAuthMode: true, allowOAuthTeacherLogin: true}});
            if (!school || !oauthAllowedForSchool(school)) return 0;
            await lockWorkspaceEmails(tx, [normalizedEmail]);
            const matches = (await findWorkspaceEmailAccounts(tx, [normalizedEmail])).get(normalizedEmail) ?? [];
            if (matches.length !== 1 || matches[0].id !== accountId || matches[0].localDisabled ||
                trustedWorkspaceEmail(matches[0]) !== normalizedEmail) return 0;
            const pending = await tx.workspaceMemberInvite.findMany({where: {normalizedEmail, claimedAt: null,
                workspace: {isActive: true, term: {schoolId, status: {in: ["ACTIVE", "DRAFT"]}}}}, orderBy: {id: "asc"}});
            let count = 0;
            for (const invitation of pending) {
                // A claimed invitation acknowledges access. Existing direct roles, including OWNER, stay authoritative.
                const changed = await tx.workspaceMemberInvite.updateMany({where: {id: invitation.id, claimedAt: null},
                    data: {claimedAt: new Date(), claimedByAccountId: accountId}});
                if (!changed.count) continue;
                await tx.workspaceMember.createMany({data: {workspaceId: invitation.workspaceId, accountId, role: invitation.role},
                    skipDuplicates: true});
                count++;
            }
            return count;
        });
    }
    return {claimed};
}
