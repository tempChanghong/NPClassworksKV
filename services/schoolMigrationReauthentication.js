import {createPublicKey, randomBytes} from "node:crypto";
import jwt from "jsonwebtoken";
import {oauthProviders} from "../config/oauth.js";
import {accountRequestClaims} from "../utils/accountRequestContext.js";
import {prisma} from "../utils/prisma.js";
import {authorizationError} from "./academicAuthorizationService.js";
import {assertManagementWriteSession, lockSchoolManagement} from "./schoolOwnerPolicy.js";

const supportedSubjects = new Set(["hly", "stcn", "dlass"]);
const lifetimeMs = 5 * 60_000;
const requests = new Map();
const random = () => randomBytes(32).toString("base64url");
const requestIdValid = id => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const fail = (message, code, status = 422) => authorizationError(message, code, status);

function providerSettings(provider) {
    if (!supportedSubjects.has(provider)) return null;
    const cfg = oauthProviders[provider];
    if (!cfg?.clientId || !(cfg.clientSecret || cfg.pkce)) return null;
    const prefix = "MIGRATION_REAUTH_" + provider.toUpperCase();
    try {
        const issuer = new URL(process.env[prefix + "_ISSUER"]);
        const jwks = new URL(process.env[prefix + "_JWKS_URL"]);
        const providerOrigin = new URL(cfg.tokenURL).origin;
        const secure = url => !url.username && !url.password && !url.hash && !url.search &&
            (url.protocol === "https:" || process.env.NODE_ENV !== "production" && url.protocol === "http:" &&
                ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
        if (!secure(issuer) || !secure(jwks) || issuer.origin !== providerOrigin || jwks.origin !== providerOrigin) return null;
        return {issuer: process.env[prefix + "_ISSUER"], jwks, clientId: cfg.clientId};
    } catch {
        return null;
    }
}

export const supportsExportReauthentication = provider => Boolean(providerSettings(provider));
const unsupported = () => fail("此身份提供方未配置可核实的新鲜认证，暂时不能用它导出迁移包。普通登录照常。",
    "MIGRATION_REAUTH_UNSUPPORTED", 409);

function active(id) {
    const row = requests.get(id);
    if (!row || row.expiresAt <= Date.now()) {
        requests.delete(id);
        return null;
    }
    return row;
}

export async function startExportReauthentication({managerAccountId, schoolId, requestId}) {
    if (!requestIdValid(requestId)) throw fail("本次导出编号无效", "MIGRATION_REQUEST_INVALID");
    const account = await prisma.$transaction(async tx => {
        const membership = await lockSchoolManagement(tx, managerAccountId, schoolId);
        if (membership.role !== "OWNER") throw fail("只有学校所有者可以导出", "SCHOOL_OWNER_REQUIRED", 403);
        await assertManagementWriteSession(tx, managerAccountId);
        return tx.account.findUniqueOrThrow({where: {id: managerAccountId}, select: {provider: true, providerId: true}});
    });
    if (!supportsExportReauthentication(account.provider)) throw unsupported();
    const sessionId = accountRequestClaims(managerAccountId).sessionId;
    for (const [id, row] of requests) if (row.expiresAt <= Date.now() ||
        row.managerAccountId === managerAccountId && row.schoolId === schoolId && row.sessionId === sessionId &&
            row.requestId === requestId) requests.delete(id);
    if (requests.size >= 256) throw fail("认证请求过多，请稍后重试", "MIGRATION_REAUTH_BUSY", 429);
    const id = random();
    requests.set(id, {managerAccountId, schoolId, sessionId, requestId, provider: account.provider, subject: account.providerId,
        nonce: random(), expiresAt: Date.now() + lifetimeMs, state: "PENDING"});
    return {reauthId: id, browserPath: `accounts/oauth/migration/${id}`, expiresIn: lifetimeMs / 1000};
}

export async function readExportReauthentication({managerAccountId, schoolId, reauthId}) {
    const member = await prisma.$transaction(tx => lockSchoolManagement(tx, managerAccountId, schoolId));
    if (member.role !== "OWNER") throw fail("只有学校所有者可以导出", "SCHOOL_OWNER_REQUIRED", 403);
    const row = active(reauthId);
    const authorized = row && row.managerAccountId === managerAccountId && row.schoolId === schoolId &&
        row.sessionId === accountRequestClaims(managerAccountId)?.sessionId;
    return {state: authorized ? row.state : "EXPIRED"};
}

export function beginExportReauthentication(reauthId) {
    const row = active(reauthId);
    if (!row || row.state !== "PENDING" || !supportsExportReauthentication(row.provider)) return null;
    row.state = "AUTHENTICATING";
    row.startedAt = Math.floor(Date.now() / 1000);
    return {provider: row.provider, nonce: row.nonce};
}

export async function acceptExportReauthentication(reauthId, provider, idToken) {
    const row = active(reauthId);
    if (!row || row.state !== "AUTHENTICATING" || row.provider !== provider) return false;
    row.state = "VERIFYING";
    try {
        const config = providerSettings(provider);
        if (!config || typeof idToken !== "string" || idToken.length > 16384) throw new Error();
        const header = jwt.decode(idToken, {complete: true})?.header;
        if (!header || header.alg !== "RS256" || typeof header.kid !== "string") throw new Error();
        const reply = await fetch(config.jwks, {redirect: "error", signal: AbortSignal.timeout(8000)});
        if (!reply.ok) throw new Error();
        const {keys} = await reply.json();
        const matching = Array.isArray(keys) && keys.filter(key => key.kid === header.kid && key.kty === "RSA" &&
            (key.use === undefined || key.use === "sig") && (key.alg === undefined || key.alg === "RS256"));
        if (matching?.length !== 1) throw new Error();
        const claims = jwt.verify(idToken, createPublicKey({key: matching[0], format: "jwk"}), {
            algorithms: ["RS256"], issuer: config.issuer, audience: config.clientId, clockTolerance: 5,
        });
        const now = Math.floor(Date.now() / 1000);
        if (typeof claims !== "object" || claims.sub !== row.subject || claims.nonce !== row.nonce ||
            !Number.isSafeInteger(claims.auth_time) || claims.auth_time < row.startedAt || claims.auth_time > now + 5 ||
            !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) || claims.iat < claims.auth_time ||
            (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== config.clientId) ||
            (claims.azp !== undefined && claims.azp !== config.clientId) || active(reauthId) !== row) throw new Error();
        row.state = "VERIFIED";
        return true;
    } catch {
        row.state = "DECLINED";
        return false;
    }
}

export function declineExportReauthentication(id) {
    const row = active(id);
    if (row && row.state !== "VERIFIED") row.state = "DECLINED";
}

export function consumeExportReauthentication({managerAccountId, schoolId, provider, subject, requestId, reauthId}) {
    if (!supportsExportReauthentication(provider)) throw unsupported();
    const row = active(reauthId);
    if (row?.state !== "VERIFIED" || row.managerAccountId !== managerAccountId || row.schoolId !== schoolId ||
        row.sessionId !== accountRequestClaims(managerAccountId)?.sessionId || row.requestId !== requestId ||
        row.provider !== provider || row.subject !== subject)
        throw fail("请让本校所有者重新通过原身份提供方核验这次导出", "MIGRATION_REAUTH_REQUIRED", 428);
    requests.delete(reauthId);
}
