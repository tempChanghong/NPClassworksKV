import {randomUUID} from "node:crypto";
import {accountRequestClaims} from "../utils/accountRequestContext.js";

export const isSchoolManagementRole = role => role === "ADMIN" || role === "OWNER";

export async function captureManagementGrantSnapshot(client, accountId, schoolId = null) {
    const grants = await client.$queryRaw`SELECT "schoolId", "adminEpoch", "ownerEpoch" FROM "SchoolManagementAuthority"
        WHERE "accountId"=${accountId} AND (${schoolId}::text IS NULL OR "schoolId"=${schoolId})`;
    return Object.fromEntries(grants.map(row => [row.schoolId, {admin: row.adminEpoch, owner: row.ownerEpoch}]));
}

export async function recordManagementLogin(client, account, sessionId, {method, schoolId = null, grants}) {
    await client.$executeRaw`INSERT INTO "SchoolManagementLogin" ("sessionId","accountId","schoolId","method","tokenVersion","grants")
        VALUES (${sessionId},${account.id},${schoolId},${method},${account.tokenVersion},${JSON.stringify(grants)}::jsonb)`;
}

export async function recheckDesktopManagementGrants(client, accountId, browserGrants) {
    const schoolIds = Object.keys(browserGrants);
    if (!schoolIds.length) return {};
    // Role changes lock these rows before changing the account or its school membership.
    await client.$queryRaw`SELECT id FROM "School" WHERE id=ANY(${schoolIds}::varchar[]) ORDER BY id FOR SHARE`;
    const current = await captureManagementGrantSnapshot(client, accountId);
    return Object.fromEntries(schoolIds.flatMap(schoolId => {
        const before = browserGrants[schoolId], after = current[schoolId];
        if (!after) return [];
        const admin = before.admin === after.admin ? after.admin : null;
        const owner = before.owner === after.owner ? after.owner : null;
        return admin || owner ? [[schoolId, {admin, owner}]] : [];
    }));
}

export async function authorizedSchoolMemberships(client, accountId, memberships, claims = accountRequestClaims(accountId)) {
    if (!memberships.some(row => isSchoolManagementRole(row.role))) return memberships;
    const grants = await captureManagementGrantSnapshot(client, accountId);
    if (!Object.keys(grants).length) return memberships;
    const login = claims?.accountId === accountId && claims.sessionId ? (await client.$queryRaw`
        SELECT l."grants",l."method",l."schoolId" FROM "SchoolManagementLogin" l JOIN "AccountSession" s ON s.id=l."sessionId"
        JOIN "Account" a ON a.id=l."accountId"
        WHERE l."sessionId"=${claims.sessionId} AND l."accountId"=${accountId}
        AND l."tokenVersion"=a."tokenVersion" AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp()
    `)[0] : null;
    return memberships.map(member => {
        if (!isSchoolManagementRole(member.role) || !Object.hasOwn(grants, member.schoolId)) return member;
        const authority = grants[member.schoolId];
        const proved = login && (login.method === "OAUTH" || login.schoolId === member.schoolId) ? login.grants[member.schoolId] : null;
        const admin = authority.admin === null || proved?.admin === authority.admin;
        const owner = member.role === "OWNER" && (authority.owner === null || proved?.owner === authority.owner);
        return {...member, role: owner ? "OWNER" : admin ? "ADMIN" : "VIEWER"};
    });
}

export async function setManagementAuthority(client, schoolId, accountId, previous, role) {
    if (!isSchoolManagementRole(role)) {
        await client.$executeRaw`DELETE FROM "SchoolManagementAuthority" WHERE "schoolId"=${schoolId} AND "accountId"=${accountId}`;
        return;
    }
    if (role === previous) return;
    const [current] = await client.$queryRaw`SELECT "adminEpoch" FROM "SchoolManagementAuthority"
        WHERE "schoolId"=${schoolId} AND "accountId"=${accountId}`;
    const admin = isSchoolManagementRole(previous) ? current?.adminEpoch ?? null : randomUUID();
    const owner = role === "OWNER" ? randomUUID() : null;
    await client.$executeRaw`INSERT INTO "SchoolManagementAuthority" ("schoolId","accountId","adminEpoch","ownerEpoch")
        VALUES (${schoolId},${accountId},${admin}::uuid,${owner}::uuid)
        ON CONFLICT ("schoolId","accountId") DO UPDATE SET "adminEpoch"=EXCLUDED."adminEpoch","ownerEpoch"=EXCLUDED."ownerEpoch"`;
}

export async function managementLoginEvidence(client, schoolId) {
    return client.$queryRaw`SELECT m."accountId", m."updatedAt", a."localDisabled",
        (a."provider"<>'school-local' OR a."localPasswordHash" IS NOT NULL) AS "hasCredentials",
        to_char(proof."verifiedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt",
        proof."method", g."ownerEpoch", g."adminEpoch", m.role::text
        FROM "SchoolMember" m JOIN "Account" a ON a.id=m."accountId"
        LEFT JOIN "SchoolManagementAuthority" g ON g."schoolId"=m."schoolId" AND g."accountId"=m."accountId"
        LEFT JOIN LATERAL (
            SELECT l."verifiedAt",l."method" FROM "SchoolManagementLogin" l
            WHERE l."accountId"=m."accountId" AND l."tokenVersion"=a."tokenVersion"
              AND (l.method='OAUTH' OR l."schoolId"=m."schoolId")
              AND (CASE WHEN m.role='OWNER' THEN
                  g."ownerEpoch" IS NULL OR (l.grants->m."schoolId"->>'owner')=g."ownerEpoch"::text
                ELSE g."adminEpoch" IS NULL OR (l.grants->m."schoolId"->>'admin')=g."adminEpoch"::text END)
            ORDER BY l."verifiedAt" DESC LIMIT 1
        ) proof ON true
        WHERE m."schoolId"=${schoolId} AND m.role IN ('OWNER','ADMIN') ORDER BY m."accountId"`;
}

export async function ownerLoginEvidence(client, schoolId) {
    return (await managementLoginEvidence(client, schoolId)).filter(row => row.role === "OWNER");
}
