import {Router, urlencoded} from "express";
import crypto from "crypto";
import {isIP} from "node:net";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import {OAuthStateStore} from "../domain/oauthState.js";
import {DesktopOAuthRequests, isDesktopOAuthKey} from "../domain/desktopOAuthRequests.js";
import {generateState, getCallbackURL, oauthProviders} from "../config/oauth.js";
import {generateTokenPair, refreshAccessToken, revokeAllTokens, revokeRefreshToken} from "../utils/jwt.js";
import {prepareTokenPair, verifyAccessToken} from "../utils/tokenManager.js";
import {jwtAuth} from "../middleware/jwt-auth.js";
import {captureManagementGrantSnapshot, recheckDesktopManagementGrants, recordManagementLogin} from "../services/schoolManagementAuthority.js";
import {acceptExportReauthentication, beginExportReauthentication, declineExportReauthentication} from "../services/schoolMigrationReauthentication.js";
import errors from "../utils/errors.js";
import { prisma } from "../utils/prisma.js";
import {claimWorkspaceInvitations, lockWorkspaceEmails, trustedWorkspaceEmail} from "../services/workspaceInvitationClaimService.js";
import {normalizeAssignmentEmail} from "../domain/workspaceAssignmentImport.js";
import {
    bootstrapLocalAdministrator,
    changeOwnLocalPin,
    getLocalAuthStatus,
    loginLocalAccount,
    recoverLocalOwner,
} from "../services/localAccountService.js";
import {localAuthLimiter, localLoginSourceLimiter} from "../middleware/rateLimiter.js";
import {listHomeworkTemplates, createHomeworkTemplate, changeHomeworkTemplate} from "../services/homeworkTemplateService.js";
import {
    getTeacherTargetPreferences,
    saveTeacherTargetPreferences,
} from "../services/accountPreferenceService.js";

const router = Router();
router.use(cookieParser());

// UUID device-account binding belonged to Classworks 1. Keep the historical
// database relation for migration compatibility, but make its HTTP surface
// unreachable while the shared C2 account router is retained.
router.use((req, res, next) => {
    if (req.path === "/devices" || req.path.startsWith("/devices/") || req.path.startsWith("/device/")) {
        return res.status(410).json({success: false, message: "Classworks 1 device API has been retired"});
    }
    next();
});

// 存储OAuth state，防止CSRF攻击（生产环境应使用Redis等）
const oauthStates = new OAuthStateStore();
const oauthHandoffs = new OAuthStateStore({ttlMs: 60000});
const desktopOAuth = new DesktopOAuthRequests();
const oauthInitiationLimiter = rateLimit({windowMs: 300000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false});
const desktopBrowserLimiter = rateLimit({windowMs: 300000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false});
const desktopOAuthLimiter = rateLimit({windowMs: 300000, limit: 1200, standardHeaders: "draft-7", legacyHeaders: false});
const stateCookie = state => `np-oauth-${state}`;
const stateCookieOptions = {httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/accounts/oauth"};
const desktopConsentCookie = id => `np-desktop-oauth-${id}`;
const desktopConsentOptions = {...stateCookieOptions, sameSite: "strict", path: "/"};

function configuredProvider(provider) {
    if (typeof provider !== "string" || !Object.hasOwn(oauthProviders, provider)) return null;
    const config = oauthProviders[provider];
    return config.clientId && (config.clientSecret || config.pkce) ? config : null;
}

function configuredDesktopProvider(provider) {
    const config = configuredProvider(provider);
    if (!config) return null;
    let callback;
    try { callback = new URL(getCallbackURL(provider)); }
    catch { return null; }
    const loopback = callback.hostname === "localhost" || callback.hostname === "[::1]" ||
        (isIP(callback.hostname) === 4 && callback.hostname.startsWith("127."));
    return (callback.protocol === "https:" || (callback.protocol === "http:" && loopback)) &&
        !callback.username && !callback.password && !callback.search && !callback.hash ? config : null;
}

function sendLocalTokenPair(res, result, message) {
    return res.json({
        success: true,
        message,
        data: {
            account: result.account,
            access_token: result.accessToken,
            refresh_token: result.refreshToken,
            expires_in: result.accessTokenExpiresIn,
            refresh_expires_in: result.refreshTokenExpiresIn,
        },
    });
}

router.get("/local/status", async (req, res, next) => {
    try {
        res.json({success: true, data: await getLocalAuthStatus()});
    } catch (error) {
        next(error);
    }
});

router.post("/local/bootstrap", localAuthLimiter, async (req, res, next) => {
    try {
        const result = await bootstrapLocalAdministrator({
            setupKey: req.body?.setupKey,
            schoolCode: req.body?.schoolCode,
            username: req.body?.username,
            name: req.body?.name,
            pin: req.body?.pin,
        });
        return sendLocalTokenPair(res, result, "首位本地管理员已创建");
    } catch (error) {
        next(error);
    }
});

router.post("/local/login", localAuthLimiter, localLoginSourceLimiter, async (req, res, next) => {
    try {
        const result = await loginLocalAccount({
            schoolCode: req.body?.schoolCode,
            username: req.body?.username,
            password: req.body?.password,
        });
        return sendLocalTokenPair(res, result, "登录成功");
    } catch (error) {
        next(error);
    }
});

router.post("/local/recover-owner", localAuthLimiter, async (req, res, next) => {
    try {
        await recoverLocalOwner({
            setupKey: req.body?.setupKey,
            schoolCode: req.body?.schoolCode,
            username: req.body?.username,
            newPin: req.body?.newPin,
        });
        return res.json({success: true, message: "学校 OWNER PIN 已恢复，请重新登录"});
    } catch (error) {
        next(error);
    }
});

router.post("/local/change-pin", jwtAuth, async (req, res, next) => {
    try {
        await changeOwnLocalPin({
            accountId: res.locals.account.id,
            currentPin: req.body?.currentPin,
            newPin: req.body?.newPin,
        });
        return res.json({success: true, message: "PIN 已修改，请重新登录"});
    } catch (error) {
        next(error);
    }
});

router.get("/preferences/homework-templates", jwtAuth, async (req, res, next) => {
    try { res.json({success: true, data: await listHomeworkTemplates(res.locals.account.id)}); } catch (error) { next(error); }
});
router.post("/preferences/homework-templates", jwtAuth, async (req, res, next) => {
    try { res.status(201).json({success: true, data: await createHomeworkTemplate(res.locals.account.id, req.body)}); } catch (error) { next(error); }
});
router.put("/preferences/homework-templates/:id", jwtAuth, async (req, res, next) => {
    try { res.json({success: true, data: await changeHomeworkTemplate(res.locals.account.id, req.params.id, req.body)}); } catch (error) { next(error); }
});
router.delete("/preferences/homework-templates/:id", jwtAuth, async (req, res, next) => {
    try { res.json({success: true, data: await changeHomeworkTemplate(res.locals.account.id, req.params.id, req.body, true)}); } catch (error) { next(error); }
});

router.get("/preferences/teacher-targets", jwtAuth, async (req, res, next) => {
    try {
        const data = await getTeacherTargetPreferences(res.locals.account.id);
        return res.json({success: true, data});
    } catch (error) {
        next(error);
    }
});

router.put("/preferences/teacher-targets", jwtAuth, async (req, res, next) => {
    try {
        const data = await saveTeacherTargetPreferences(
            res.locals.account.id,
            req.body?.preferences || {},
            {expectedRevision: req.body?.expectedRevision},
        );
        return res.json({success: true, message: "教师偏好已同步", data});
    } catch (error) {
        if (error?.status === 409 && error?.code === "TEACHER_TARGET_PREFERENCES_CONFLICT") {
            return res.status(409).json({
                success: false,
                code: error.code,
                message: error.message,
                data: error.data,
            });
        }
        if ((error?.status === 400 && error?.code === "INVALID_PREFERENCE_REVISION")
            || (error?.status === 428 && error?.code === "TEACHER_TARGET_PREFERENCES_VERSION_REQUIRED")) {
            return res.status(error.status).json({
                success: false,
                code: error.code,
                message: error.message,
            });
        }
        next(error);
    }
});

// 生成PKCE code_verifier 和 code_challenge
function generatePkcePair() {
    const codeVerifier = crypto
        .randomBytes(32)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    const challenge = crypto
        .createHash("sha256")
        .update(codeVerifier)
        .digest("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    return {codeVerifier, codeChallenge: challenge};
}

/**
 * 生成安全的访问令牌
 */
function generateAccessToken() {
    return crypto.randomBytes(32).toString("hex");
}

async function verifiedGitHubEmail(providerConfig, accessToken, preferredEmail) {
    try {
        const response = await fetch(new URL("/user/emails", providerConfig.userInfoURL), {
            headers: {Authorization: "Bearer " + accessToken, Accept: "application/json"},
            redirect: "error", signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) return null;
        const addresses = await response.json();
        if (!Array.isArray(addresses)) return null;
        const verified = addresses.filter(row => row?.verified === true && typeof row.email === "string");
        return verified.find(row => normalizeAssignmentEmail(row.email) === normalizeAssignmentEmail(preferredEmail))?.email ??
            verified.find(row => row.primary === true)?.email ?? null;
    } catch { return null; }
}

function saveOAuthAccount(provider, user, profile) {
    return prisma.$transaction(async tx => {
        const key = "oauth-account:" + provider + ":" + user.providerId;
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
        const where = {provider_providerId: {provider, providerId: user.providerId}};
        const previous = await tx.account.findUnique({where, select: {email: true}});
        await lockWorkspaceEmails(tx, [previous?.email, user.email]);
        const data = {email: user.email || null, name: user.name || undefined, avatarUrl: user.avatarUrl || undefined, providerData: profile};
        return tx.account.upsert({where, create: {...data, provider, providerId: user.providerId, accessToken: generateAccessToken()}, update: data});
    });
}

/**
 * 获取支持的OAuth提供者列表
 * GET /accounts/oauth/providers
 */
router.get("/oauth/providers", (req, res) => {
    let providers = [];

    for (const [key, config] of Object.entries(oauthProviders)) {
        // 只返回已配置的提供者
        const pkceAllowed = !!config.pkce;
        if (config.clientId && (config.clientSecret || pkceAllowed)) {
            providers.push({
                id: key,
                name: config.name,
                displayName: config.displayName || config.name,
                icon: config.icon,
                color: config.color,               // 向后兼容
                brandColor: config.brandColor || config.color,
                textColor: config.textColor || "#ffffff",
                description: config.description,
                order: typeof config.order === 'number' ? config.order : 9999,
                authUrl: `/accounts/oauth/${key}`, // 前端用于发起认证的URL
                website: config.website,
            });
        }
    }

    // 按 order 排序（从小到大）
    providers = providers.sort((a, b) => a.order - b.order);

    res.json({
        success: true,
        data: providers,
    });
});

/**
 * 发起OAuth认证
 * GET /accounts/oauth/:provider
 *
 * Query参数:
 * - redirect_uri: 前端回调地址（可选）
 */
async function redeemOAuthHandoff(handoff) {
    const account = await prisma.account.findUnique({where: {id: handoff.accountId}});
    if (!account || account.localDisabled || account.tokenVersion !== handoff.tokenVersion) return null;
    const verifiedEmail = trustedWorkspaceEmail(account);
    if (verifiedEmail) await claimWorkspaceInvitations({accountId: account.id, email: verifiedEmail});
    return prisma.$transaction(async tx => {
        const verified = await tx.account.update({
            where: {id: account.id, localDisabled: false, tokenVersion: handoff.tokenVersion},
            data: {lastLoginAt: new Date()},
        });
        const pair = await generateTokenPair(verified, tx);
        await recordManagementLogin(tx, verified, pair.sessionId, {method: "OAUTH", grants: handoff.managementGrants ?? {}});
        return {access_token: pair.accessToken, refresh_token: pair.refreshToken, expires_in: pair.accessTokenExpiresIn};
    });
}

router.post("/oauth/exchange", oauthInitiationLimiter, async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const {code, verifier} = req.body || {};
    if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code)
        || typeof verifier !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(verifier)) {
        return res.status(401).json({code: "OAUTH_HANDOFF_INVALID"});
    }
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const handoff = oauthHandoffs.consume(code, "handoff", challenge);
    if (!handoff) return res.status(401).json({code: "OAUTH_HANDOFF_INVALID"});
    try {
        const tokens = await redeemOAuthHandoff(handoff);
        return tokens ? res.json(tokens) : res.status(401).json({code: "OAUTH_HANDOFF_INVALID"});
    } catch (error) {next(error);}
});

router.use("/oauth/desktop", (req, res, next) => {
    res.set({"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"});
    next();
});

function desktopUnavailable(res) {
    return res.status(410).json({success: false, code: "OAUTH_DESKTOP_UNAVAILABLE", message: "此桌面登录请求已结束，请重新发起"});
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[char]));
function desktopPage(res, title, content, status = 200, formAction = "'none'") {
    return res.status(status).set({"Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`})
        .type("html").send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · NPEduConsole</title><style>body{background:#eef4fa;color:#173550;font:16px system-ui,sans-serif;margin:0;padding:12vh 24px}main{max-width:36rem;margin:auto;background:#fff;border:1px solid #bcd0e2;border-radius:16px;padding:28px}h1{font-size:1.6rem}dt{margin-top:1rem;color:#486780}dd{margin:4px 0;overflow-wrap:anywhere}button{background:#2668b2;color:white;font:inherit;border:0;border-radius:7px;padding:10px 16px;cursor:pointer}code{font-size:1.1rem}</style>
<main><h1>${title}</h1>${content}</main></html>`);
}

const endedDesktopPage = res => desktopPage(res, "桌面请求已结束", "<p>请回到 NPEduConsole，核对状态或重新发起登录。</p>", 410);

router.get("/oauth/desktop/providers", (req, res) => {
    const data = Object.keys(oauthProviders).filter(configuredDesktopProvider)
        .sort((a, b) => (oauthProviders[a].order ?? 9999) - (oauthProviders[b].order ?? 9999))
        .map(id => ({id, name: oauthProviders[id].displayName || oauthProviders[id].name}));
    res.json({success: true, data});
});

router.post("/oauth/desktop/begin", desktopBrowserLimiter, (req, res) => {
    const {provider, challenge} = req.body ?? {};
    if (!configuredDesktopProvider(provider) || !isDesktopOAuthKey(challenge))
        return res.status(400).json({success: false, code: "OAUTH_DESKTOP_INVALID", message: "请重新选择有效的登录方式"});
    const data = desktopOAuth.begin(provider, challenge);
    if (!data) return res.status(503).json({success: false, code: "OAUTH_BUSY", message: "登录请求繁忙，请稍后重试"});
    return res.json({success: true, data});
});

router.get("/oauth/desktop/:requestId/browser", desktopBrowserLimiter, (req, res) => {
    const {requestId} = req.params;
    const browser = desktopOAuth.open(requestId);
    const config = browser && configuredDesktopProvider(browser.provider);
    if (!config) return endedDesktopPage(res);
    res.cookie(desktopConsentCookie(requestId), browser.attempt, {...desktopConsentOptions, maxAge: 300000});
    const name = escapeHtml(config.displayName || config.name);
    const host = escapeHtml(new URL(getCallbackURL(browser.provider)).origin);
    return desktopPage(res, "核对桌面登录", `<p>确认这次登录由你在 NPEduConsole 发起，再继续。</p>
<dl><dt>服务器</dt><dd>${host}</dd><dt>身份提供方</dt><dd>${name}</dd><dt>请求核对码</dt><dd><code>${escapeHtml(requestId.slice(0, 8))}</code></dd></dl>
<form method="post"><input type="hidden" name="confirm" value="${browser.attempt}"><button type="submit">继续前往 ${name}</button></form>`,
        200, `'self' ${new URL(config.authorizationURL).origin}`);
});

router.post("/oauth/desktop/:requestId/browser", desktopBrowserLimiter, urlencoded({extended: false, limit: "1kb"}), (req, res) => {
    const {requestId} = req.params;
    const nonce = req.body?.confirm;
    const cookie = desktopConsentCookie(requestId);
    if (!isDesktopOAuthKey(requestId) || !isDesktopOAuthKey(nonce) || req.cookies?.[cookie] !== nonce) return endedDesktopPage(res);
    const browser = desktopOAuth.confirmBrowser(requestId, nonce);
    if (!browser || !configuredDesktopProvider(browser.provider)) return endedDesktopPage(res);
    res.clearCookie(cookie, desktopConsentOptions);
    return beginOAuthBrowser(res, browser.provider, {desktopRequestId: requestId, attempt: browser.attempt});
});

router.post("/oauth/desktop/:requestId/claim", desktopOAuthLimiter, async (req, res, next) => {
    const {requestId} = req.params;
    const verifier = req.body?.verifier;
    const claim = desktopOAuth.claim(requestId, verifier);
    if (claim.state === "UNAVAILABLE") return desktopUnavailable(res);
    if (claim.state === "DECLINED") return res.status(409).json({success: false, code: "OAUTH_DESKTOP_DECLINED", message: "浏览器认证未完成，请重新发起登录"});
    if (claim.state === "PENDING") return res.json({success: true, data: {state: "PENDING"}});
    try {
        const account = await prisma.account.findUnique({where: {id: claim.handoff.accountId}});
        if (!account || account.localDisabled || account.tokenVersion !== claim.handoff.tokenVersion) return desktopUnavailable(res);
        // The JWTs are unusable until the originating window proves it received them. Keep only the session row to insert.
        const pair = prepareTokenPair(account);
        if (!desktopOAuth.deliver(requestId, verifier, pair.sessionId, pair.session)) return desktopUnavailable(res);
        return res.json({success: true, data: {state: "COMPLETE", access_token: pair.accessToken,
            refresh_token: pair.refreshToken, expires_in: pair.accessTokenExpiresIn}});
    } catch (error) { next(error); }
});

router.post("/oauth/desktop/:requestId/acknowledge", desktopOAuthLimiter, async (req, res, next) => {
    const bearer = req.get("Authorization");
    let claims;
    try { if (bearer?.startsWith("Bearer ")) claims = verifyAccessToken(bearer.slice(7)); }
    catch { return desktopUnavailable(res); }
    if (!claims?.sessionId) return desktopUnavailable(res);
    const delivery = desktopOAuth.takeDelivery(req.params.requestId, req.body?.verifier, claims.sessionId);
    if (!delivery || delivery.handoff.accountId !== claims.accountId || delivery.handoff.tokenVersion !== claims.tokenVersion)
        return desktopUnavailable(res);
    try {
        const verified = await prisma.$transaction(async tx => {
            const grants = await recheckDesktopManagementGrants(tx, claims.accountId, delivery.handoff.managementGrants);
            const account = await tx.account.update({where: {id: claims.accountId, localDisabled: false, tokenVersion: claims.tokenVersion},
                data: {lastLoginAt: new Date()}});
            await tx.accountSession.create({data: delivery.session});
            await recordManagementLogin(tx, account, claims.sessionId, {method: "OAUTH", grants});
            return account;
        });
        const verifiedEmail = trustedWorkspaceEmail(verified);
        if (verifiedEmail) await claimWorkspaceInvitations({accountId: verified.id, email: verifiedEmail});
        return res.json({success: true, data: {confirmed: true}});
    } catch (error) {
        if (error.code === "P2025") return desktopUnavailable(res);
        next(error);
    }
});

router.post("/oauth/desktop/:requestId/cancel", desktopOAuthLimiter, (req, res) =>
    desktopOAuth.cancel(req.params.requestId, req.body?.verifier) ? res.sendStatus(204) : desktopUnavailable(res));

router.get("/oauth/:provider", oauthInitiationLimiter, (req, res) => {
    const {provider} = req.params;
    const {redirect_uri} = req.query;
    const handoffChallenge = req.query.handoff_challenge;
    if (typeof handoffChallenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(handoffChallenge)) {
        return res.status(400).json({code: "OAUTH_HANDOFF_CHALLENGE_REQUIRED", message: "请更新客户端后重新登录"});
    }

    if (!Object.hasOwn(oauthProviders, provider)) {
        return res.status(400).json({
            success: false,
            message: `不支持的OAuth提供者: ${provider}`,
        });
    }

    if (!configuredProvider(provider)) {
        return res.status(500).json({
            success: false,
            message: `OAuth提供者 ${provider} 未配置`,
        });
    }
    return beginOAuthBrowser(res, provider, {redirect_uri, handoffChallenge});
});

function browserStateCookieOptions(provider, desktop) {
    return desktop ? {...stateCookieOptions, path: new URL(getCallbackURL(provider)).pathname} : stateCookieOptions;
}

router.get("/oauth/migration/:reauthId", oauthInitiationLimiter, (req, res) => {
    const reauthId = req.params.reauthId;
    const attempt = beginExportReauthentication(reauthId);
    if (!attempt) return desktopPage(res, "迁移导出验证已过期", "<p>请在原管理窗口重新发起本次导出验证。</p>", 410);
    return beginOAuthBrowser(res, attempt.provider, {migrationReauthId: reauthId, migrationNonce: attempt.nonce});
});

function beginOAuthBrowser(res, provider, handoff) {
    const providerConfig = configuredProvider(provider);
    const pkceAllowed = !!providerConfig.pkce;
    // 生成state参数
    const state = handoff.desktopRequestId ? `d-${generateState()}` : handoff.migrationReauthId ? `m-${generateState()}` : generateState();

    // PKCE: 若启用，为此次会话生成code_verifier/challenge
    let codeChallenge, codeVerifier;
    if (pkceAllowed) {
        const pair = generatePkcePair();
        codeVerifier = pair.codeVerifier;
        codeChallenge = pair.codeChallenge;
    }

    // 保存state和redirect_uri（5分钟过期）
    const browserBinding = crypto.randomBytes(32).toString("base64url");
    if (!oauthStates.set(state, {
        provider,
        codeVerifier,
        browserBinding,
        ...handoff,
    })) return res.status(503).json({success: false, code: "OAUTH_BUSY", message: "登录请求繁忙，请稍后重试"});
    res.cookie(stateCookie(state), browserBinding, {...browserStateCookieOptions(provider, handoff.desktopRequestId || handoff.migrationReauthId), maxAge: 300000});

    // 构建授权URL
    const params = new URLSearchParams({
        client_id: providerConfig.clientId,
        redirect_uri: getCallbackURL(provider),
        scope: providerConfig.scope,
        state: state,
        response_type: "code",
    });

    // Google需要额外的参数
    if (provider === "google") {
        params.append("access_type", "offline");
        params.append("prompt", "consent");
    }
    if (handoff.migrationReauthId) {
        if (!params.get("scope")?.split(/\s+/).includes("openid")) params.set("scope", `openid ${params.get("scope") ?? ""}`.trim());
        params.set("prompt", "login");
        params.set("max_age", "0");
        params.set("nonce", handoff.migrationNonce);
        res.set({"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"});
    }

    if (pkceAllowed && codeChallenge) {
        params.append("code_challenge", codeChallenge);
        params.append("code_challenge_method", "S256");
    }

    const authUrl = `${providerConfig.authorizationURL}?${params.toString()}`;

    // 重定向到OAuth提供者
    res.redirect(authUrl);
}

/**
 * OAuth回调处理
 * GET /accounts/oauth/:provider/callback
 */
router.get("/oauth/:provider/callback", async (req, res) => {
    const {provider} = req.params;
    const {code, state, error} = req.query;
    const desktopState = typeof state === "string" && /^d-[A-Za-z0-9_-]{43}$/.test(state);
    const migrationState = typeof state === "string" && /^m-[A-Za-z0-9_-]{43}$/.test(state);
    const stateData = typeof state === "string" ? oauthStates.consume(state, provider, req.cookies?.[stateCookie(state)]) : null;
    const desktop = stateData?.desktopRequestId;
    const migration = stateData?.migrationReauthId;
    const migrationDenied = () => desktopPage(res, "未完成迁移导出验证",
        "<p>无法核实同一身份的本次重新认证，请回到原管理窗口核对。</p>", 400);
    if (migrationState) {
        if (!migration) return migrationDenied();
        res.clearCookie(stateCookie(state), browserStateCookieOptions(provider, true));
        if (error || typeof code !== "string" || !code) {
            declineExportReauthentication(migration);
            return migrationDenied();
        }
    }
    if (desktopState) {
        if (!desktop || !desktopOAuth.isCurrent(desktop, provider, stateData.attempt)) return endedDesktopPage(res);
        res.clearCookie(stateCookie(state), browserStateCookieOptions(provider, true));
        if (error || typeof code !== "string" || !code) {
            desktopOAuth.decline(desktop, provider, stateData.attempt);
            return desktopPage(res, "浏览器认证未完成", "<p>请回到 NPEduConsole，重新发起登录。</p>", 400);
        }
    }

    // 如果OAuth提供者返回错误
    if (error) {
        const frontendBaseUrl = process.env.FRONTEND_URL || "http://localhost:5173";
        const errorUrl = new URL(frontendBaseUrl);
        errorUrl.searchParams.append("error", error);
        errorUrl.searchParams.append("provider", provider);
        errorUrl.searchParams.append("success", "false");
        return res.redirect(errorUrl.toString());
    }

    // 验证state
    if (!stateData) {
        const frontendBaseUrl = process.env.FRONTEND_URL || "http://localhost:5173";
        const errorUrl = new URL(frontendBaseUrl);
        errorUrl.searchParams.append("error", "invalid_state");
        errorUrl.searchParams.append("provider", provider);
        errorUrl.searchParams.append("success", "false");
        return res.redirect(errorUrl.toString());
    }

    // 删除已使用的state
    if (!desktop && !migration) res.clearCookie(stateCookie(state), stateCookieOptions);

    const providerConfig = oauthProviders[provider];

    try {
        // 1. 使用授权码换取访问令牌
        let tokenResponse;
        if (providerConfig.tokenRequestFormat === 'json') {
            tokenResponse = await fetch(providerConfig.tokenURL, {
                method: "POST",
                headers: {
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    client_id: providerConfig.clientId,
                    ...(providerConfig.clientSecret ? {client_secret: providerConfig.clientSecret} : {}),
                    code: code,
                    grant_type: "authorization_code",
                    redirect_uri: getCallbackURL(provider),
                    // PKCE: 携带code_verifier
                    ...(stateData?.codeVerifier ? {code_verifier: stateData.codeVerifier} : {}),
                }),
            });
        } else {
            tokenResponse = await fetch(providerConfig.tokenURL, {
                method: "POST",
                headers: {
                    "Accept": "application/json",
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({
                    client_id: providerConfig.clientId,
                    ...(providerConfig.clientSecret ? {client_secret: providerConfig.clientSecret} : {}),
                    code: code,
                    grant_type: "authorization_code",
                    redirect_uri: getCallbackURL(provider),
                    // PKCE: 携带code_verifier
                    ...(stateData?.codeVerifier ? {code_verifier: stateData.codeVerifier} : {}),
                }),
            });
        }

        const tokenData = await tokenResponse.json();
        if (migration) {
            const verified = tokenResponse.ok && await acceptExportReauthentication(migration, provider, tokenData.id_token);
            if (!verified) {
                declineExportReauthentication(migration);
                return migrationDenied();
            }
            return desktopPage(res, "已重新核实所有者身份", "<p>回到原管理窗口可继续本次迁移导出。</p>");
        }

        if (!tokenData.access_token) {
            throw new Error("获取访问令牌失败");
        }

        // 2. 使用访问令牌获取用户信息
        let userResponse;
        // Casdoor 支持两种方式：Authorization Bearer 或 accessToken 查询参数
        userResponse = await fetch(providerConfig.userInfoURL, {
            headers: {"Authorization": `Bearer ${tokenData.access_token}`, "Accept": "application/json"},
        });

        if (!userResponse.ok) throw new Error("OAuth 用户身份核对失败");
        const userData = await userResponse.json();

        // 3. 标准化用户数据（不同提供者返回的字段不同）
        let normalizedUser = {};
        let profile = userData;

        if (provider === "github") {
            const verifiedEmail = await verifiedGitHubEmail(providerConfig, tokenData.access_token, userData.email);
            normalizedUser = {
                providerId: userData.id == null ? null : String(userData.id),
                email: verifiedEmail ?? userData.email,
                name: userData.name || userData.login,
                avatarUrl: userData.avatar_url,
            };
            profile = {...userData, npVerifiedEmail: verifiedEmail};
        } else if (provider === "zerocat") {
            normalizedUser = {
                providerId: userData.openid,
                email: userData.email_verified === true ? userData.email : null,
                name: userData.nickname || userData.username,
                avatarUrl: userData.avatar,
            };
        } else if (provider === "hly") {
            // 厚浪云（Logto）标准OIDC用户信息
            normalizedUser = {
                providerId: userData.sub,
                email: userData.email_verified === true ? userData.email : null,
                name: userData.name || userData.preferred_username || userData.nickname,
                avatarUrl: userData.picture,
            };
        } else if (provider === "stcn") {
            // STCN（Casdoor）标准OIDC用户信息
            normalizedUser = {
                providerId: userData.sub,
                email: userData.email_verified === true ? userData.email : null,
                name: userData.name || userData.preferred_username || userData.nickname,
                avatarUrl: userData.picture,
            };
        } else if (provider === "dlass") {
            // Dlass（Casdoor）标准OIDC用户信息
            normalizedUser = {
                providerId: userData.sub,
                email: userData.email_verified === true ? userData.email : null,
                name: userData.name || userData.preferred_username || userData.nickname,
                avatarUrl: userData.picture,
            };
        }

        // 名称为空时，用邮箱@前部分回填（若邮箱可用）
        if ((!normalizedUser.name || normalizedUser.name.trim() === "") && normalizedUser.email) {
            const at = normalizedUser.email.indexOf("@");
            if (at > 0) {
                normalizedUser.name = normalizedUser.email.substring(0, at);
            }
        }

        if (typeof normalizedUser.providerId !== "string" || !normalizedUser.providerId.trim())
            throw new Error("OAuth 提供方未返回有效身份");
        if (desktop && !desktopOAuth.isCurrent(desktop, provider, stateData.attempt)) return endedDesktopPage(res);
        const account = await saveOAuthAccount(provider, normalizedUser, profile);

        // Only the initiating browser can redeem this short-lived, single-use code.
        // Do not create a session or put bearer credentials in a redirect URL.
        const managementGrants = await captureManagementGrantSnapshot(prisma, account.id);
        const handoff = {accountId: account.id, tokenVersion: account.tokenVersion, managementGrants};
        if (desktop) {
            if (!desktopOAuth.complete(desktop, provider, stateData.attempt, handoff)) return endedDesktopPage(res);
            return desktopPage(res, "浏览器认证已完成", "<p>请返回 NPEduConsole。本次登录由发起请求的桌面窗口领取并核对学校权限。</p>");
        }
        const handoffCode = crypto.randomBytes(32).toString("base64url");
        if (!oauthHandoffs.set(handoffCode, {provider: "handoff", browserBinding: stateData.handoffChallenge,
            ...handoff})) throw new Error("登录请求繁忙，请稍后重试");

        // 7. 重定向到前端根路径，携带JWT token
        const frontendBaseUrl = process.env.FRONTEND_URL || "http://localhost:5173";
        const callbackUrl = new URL(frontendBaseUrl);
        callbackUrl.searchParams.append("oauth_code", handoffCode);
        callbackUrl.searchParams.append("provider", provider);
        // 附带展示信息，便于前端显示品牌与名称
        const pconf = oauthProviders[provider] || {};
        callbackUrl.searchParams.append("providerName", pconf.displayName || pconf.name || provider);
        if (pconf.brandColor || pconf.color) {
            callbackUrl.searchParams.append("providerColor", pconf.brandColor || pconf.color);
        }
        callbackUrl.searchParams.append("success", "true");

        res.set("Cache-Control", "no-store");
        res.redirect(callbackUrl.toString());

    } catch (error) {
        if (migration) {
            declineExportReauthentication(migration);
            return migrationDenied();
        }
        if (desktop) {
            desktopOAuth.decline(desktop, provider, stateData.attempt);
            console.error("Desktop OAuth browser verification failed", {provider, name: error.name});
            return desktopPage(res, "浏览器认证未完成", "<p>暂时无法完成身份验证。请回到 NPEduConsole 重试。</p>", 502);
        }
        console.error(`OAuth回调处理失败 [${provider}]:`, error);

        // 重定向到前端根路径，携带错误信息
        const frontendBaseUrl = process.env.FRONTEND_URL || "http://localhost:5173";
        const errorUrl = new URL(frontendBaseUrl);
        errorUrl.searchParams.append("error", error.message);
        errorUrl.searchParams.append("provider", provider);
        errorUrl.searchParams.append("success", "false");

        res.redirect(errorUrl.toString());
    }
});

/**
 * 获取账户信息
 * GET /api/accounts/profile
 *
 * Headers:
 * Authorization: Bearer <JWT Token>
 */
router.get("/profile", jwtAuth, async (req, res, next) => {
    try {
        const accountContext = res.locals.account;

        const account = await prisma.account.findUnique({where: {id: accountContext.id}});

        // 组装 provider 展示信息
        const pconf = (account?.provider && oauthProviders[account.provider]) || {};
        const providerInfo = {
            id: account?.provider || undefined,
            name: pconf.name,
            displayName: pconf.displayName || pconf.name || account?.provider,
            icon: pconf.icon,
            color: pconf.color, // 兼容字段
            brandColor: pconf.brandColor || pconf.color,
            textColor: pconf.textColor || "#ffffff",
            description: pconf.description,
            order: typeof pconf.order === 'number' ? pconf.order : undefined,
            website: pconf.website,
        };

        res.json({
            success: true,
            data: {
                id: account.id,
                provider: account.provider,
                providerInfo,
                email: account.email,
                username: account.localUsername,
                name: account.name,
                avatarUrl: account.avatarUrl,
                createdAt: account.createdAt,
            },
        });
    } catch (error) {
        next(error);
    }
});

/**
 * 绑定设备到账户
 * POST /api/accounts/devices/bind
 *
 * Headers:
 * Authorization: Bearer <JWT Token>
 *
 * Body:
 * {
 *   uuid: string  // 设备UUID
 * }
 */
router.post("/devices/bind", jwtAuth, async (req, res, next) => {
    try {
        const accountContext = res.locals.account;
        const {uuid} = req.body;

        if (!uuid) {
            return res.status(400).json({
                success: false,
                message: "缺少设备UUID",
            });
        }

        // 查找设备
        const device = await prisma.device.findUnique({
            where: {uuid},
        });

        if (!device) {
            return res.status(404).json({
                success: false,
                message: "设备不存在 #1",
            });
        }

        // 检查设备是否已绑定其他账户
        if (device.accountId && device.accountId !== accountContext.id) {
            return res.status(400).json({
                success: false,
                message: "设备已绑定其他账户",
            });
        }

        // 绑定设备到账户
        const updatedDevice = await prisma.device.update({
            where: {uuid},
            data: {
                accountId: accountContext.id,
            },
        });

        res.json({
            success: true,
            message: "设备绑定成功",
            data: {
                deviceId: updatedDevice.id,
                uuid: updatedDevice.uuid,
                name: updatedDevice.name,
            },
        });
    } catch (error) {
        next(error);
    }
});

/**
 * 解绑设备
 * POST /api/accounts/devices/unbind
 *
 * Headers:
 * Authorization: Bearer <JWT Token>
 *
 * Body:
 * {
 *   uuid: string  // 设备UUID（单个解绑）
 *   uuids: string[]  // 设备UUID数组（批量解绑）
 * }
 */
router.post("/devices/unbind", jwtAuth, async (req, res, next) => {
    try {
        const accountContext = res.locals.account;
        const {uuid, uuids} = req.body;

        // 支持单个解绑或批量解绑
        const uuidsToUnbind = uuids || (uuid ? [uuid] : []);

        if (uuidsToUnbind.length === 0) {
            return res.status(400).json({
                success: false,
                message: "请提供要解绑的设备UUID",
            });
        }

        // 查找所有设备并验证所有权
        const devices = await prisma.device.findMany({
            where: {
                uuid: {in: uuidsToUnbind},
            },
        });

        // 检查是否有不存在的设备
        if (devices.length !== uuidsToUnbind.length) {
            const foundUuids = devices.map(d => d.uuid);
            const notFoundUuids = uuidsToUnbind.filter(u => !foundUuids.includes(u));
            return res.status(404).json({
                success: false,
                message: `以下设备不存在: ${notFoundUuids.join(', ')}`,
            });
        }

        // 检查所有权
        const unauthorizedDevices = devices.filter(d => d.accountId !== accountContext.id);
        if (unauthorizedDevices.length > 0) {
            return res.status(403).json({
                success: false,
                message: `您没有权限解绑以下设备: ${unauthorizedDevices.map(d => d.uuid).join(', ')}`,
            });
        }

        // 批量解绑设备
        await prisma.device.updateMany({
            where: {
                uuid: {in: uuidsToUnbind},
                accountId: accountContext.id,
            },
            data: {
                accountId: null,
            },
        });

        res.json({
            success: true,
            message: uuidsToUnbind.length === 1 ? "设备解绑成功" : `成功解绑 ${uuidsToUnbind.length} 个设备`,
            unboundCount: uuidsToUnbind.length,
        });
    } catch (error) {
        next(error);
    }
});

/**
 * 获取账户绑定的设备列表
 * GET /api/accounts/devices
 *
 * Headers:
 * Authorization: Bearer <JWT Token>
 */
router.get("/devices", jwtAuth, async (req, res, next) => {
    try {
        const accountContext = res.locals.account;
        // 获取账户的设备列表
        const account = await prisma.account.findUnique({
            where: {id: accountContext.id},
            include: {
                devices: {
                    select: {
                        id: true,
                        uuid: true,
                        name: true,
                        namespace: true,
                        createdAt: true,
                        updatedAt: true,
                    },
                },
            },
        });

        res.json({
            success: true,
            data: account.devices,
        });
    } catch (error) {
        next(error);
    }
});

/**
 * 根据设备UUID获取账户公开信息
 * GET /accounts/device/:uuid/account
 *
 * 无需认证，返回公开信息
 */
router.get("/device/:uuid/account", async (req, res, next) => {
    try {
        const {uuid} = req.params;

        // 查找设备及其关联的账户
        const device = await prisma.device.findUnique({
            where: {uuid},
            include: {
                account: {
                    select: {
                        id: true,
                        provider: true,
                        name: true,
                        avatarUrl: true,
                        createdAt: true,
                    },
                },
            },
        });

        if (!device) {
            return res.status(404).json({
                success: false,
                message: "设备不存在 #2",
            });
        }

        if (!device.account) {
            return res.json({
                success: true,
                data: null, // 设备未绑定账户
            });
        }

        res.json({
            success: true,
            data: {
                id: device.account.id,
                provider: device.account.provider,
                name: device.account.name,
                avatarUrl: device.account.avatarUrl,
                bindTime: device.updatedAt, // 绑定时间
            },
        });
    } catch (error) {
        next(error);
    }
});

/**
 * 刷新访问令牌
 * POST /api/accounts/refresh
 *
 * Body:
 * {
 *   refresh_token: string  // 刷新令牌
 * }
 */
router.post("/refresh", async (req, res, next) => {
    try {
        const {refresh_token} = req.body;

        if (!refresh_token) {
            return res.status(400).json({
                success: false,
                message: "缺少刷新令牌",
            });
        }

        // 刷新访问令牌
        const result = await refreshAccessToken(refresh_token);

        res.json({
            success: true,
            message: "令牌刷新成功",
            data: {
                access_token: result.accessToken,
                expires_in: result.accessTokenExpiresIn,
                account: result.account,
            },
        });
    } catch (error) {
        if (error.message === 'Account not found') {
            return next(errors.createError(401, "账户不存在"));
        }
        if (error.message === 'Invalid refresh token') {
            return next(errors.createError(401, "无效的刷新令牌"));
        }
        if (error.message === 'Refresh token expired') {
            return next(errors.createError(401, "刷新令牌已过期"));
        }
        if (error.message === 'Token version mismatch') {
            return next(errors.createError(401, "令牌版本不匹配，请重新登录"));
        }

        next(error);
    }
});

/**
 * 登出（撤销当前设备的刷新令牌）
 * POST /api/accounts/logout
 *
 * Headers:
 * Authorization: Bearer <JWT Token>
 */
router.post("/logout", jwtAuth, async (req, res, next) => {
    try {
        const accountContext = res.locals.account;

        // 撤销当前设备的刷新令牌
        await revokeRefreshToken(accountContext.id, res.locals.tokenDecoded?.sessionId || null);

        res.json({
            success: true,
            message: "登出成功",
        });
    } catch (error) {
        next(error);
    }
});

/**
 * 登出所有设备（撤销所有令牌）
 * POST /api/accounts/logout-all
 *
 * Headers:
 * Authorization: Bearer <JWT Token>
 */
router.post("/logout-all", jwtAuth, async (req, res, next) => {
    try {
        const accountContext = res.locals.account;

        // 撤销所有令牌
        await revokeAllTokens(accountContext.id);

        res.json({
            success: true,
            message: "已从所有设备登出",
        });
    } catch (error) {
        next(error);
    }
});

/**
 * 获取令牌信息
 * GET /api/accounts/token-info
 *
 * Headers:
 * Authorization: Bearer <JWT Token>
 */
router.get("/token-info", jwtAuth, async (req, res, next) => {
    try {
        const decoded = res.locals.tokenDecoded;
        const account = res.locals.account;

        // 计算token剩余有效时间
        const now = Math.floor(Date.now() / 1000);
        const expiresIn = decoded.exp - now;

        res.json({
            success: true,
            data: {
                accountId: account.id,
                tokenType: decoded.type || 'legacy',
                tokenVersion: decoded.tokenVersion || account.tokenVersion,
                issuedAt: new Date(decoded.iat * 1000),
                expiresAt: new Date(decoded.exp * 1000),
                expiresIn: expiresIn,
                isExpired: expiresIn <= 0,
                isLegacyToken: res.locals.isLegacyToken || false,
                hasRefreshToken: !!account.refreshToken,
                refreshTokenExpiry: account.refreshTokenExpiry,
            },
        });
    } catch (error) {
        next(error);
    }
});

export default router;
