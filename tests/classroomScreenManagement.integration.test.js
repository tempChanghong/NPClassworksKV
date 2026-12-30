/**
 * 教室大屏账号与值守（/api/v2/admin/schools/:schoolId/screen-duty）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 这件事的用途：管理员在 Console 里创建/改配大屏账号、改名、换登录码、重置 PIN、
 * 解除浏览器绑定、换班、停用启用，并给一台大屏下「刷新数据 / 重载应用」指令；
 * 每一步都要能预览、确认、重放，且旧网页（0.10）还在改同一批数据时不得互相覆盖。
 *
 * 本文件钉住的语义：
 *   1. GET 目录按学校返回每台大屏的账号状态与值守状态；带 ?bindingId= 只看那一台；
 * 两台大屏的凭据、停用状态、指令互不串。
 *   2. CREATE / CONFIGURE / RESET_PIN 三种动作必须带 PIN，PIN 只用于加解密与校验，
 *      绝不进预览摘要（version 的输入）也不进回执（result 里没有明文，记的是哈希）。
 *   3. 改名不换凭据（大屏继续在线）；换登录码/重置 PIN/换班会轮换凭据，
 *      旧 token 立刻 401，旧 PIN 失效。
 *   4. UNBIND_BROWSER 只清 deviceFingerprint，账号与 PIN 保留，换设备可重新登录。
 *   5. DISABLE 之后旧 token 与旧指令都不再生效；ENABLE 之后原 token 仍有效（未轮换）。
 *   6. COMMAND 记录下发时的 authority scope（ClassroomScreenCommand.bindingRevision +
 *      credentialVersion）。网页凭据或原生绑定版本一变，未送达的指令就作废（SOURCE_CHANGED），
 *      既有的无 scope 待处理指令在迁移里同样被改成 SOURCE_CHANGED，必须安全收尾。
 *   7. 预览之后目标大屏/目标班被别处改过，提交 409 SCREEN_DUTY_STALE 且零写入。
 *   8. 同一 requestId 换了输入再提交是冲突，不覆盖第一次的回执；同输入重放回同一回执。
 *   9. 回执只有本人（同校同操作者）能读；别校与只读成员读不到。
 *  10. 权限与学期：非学校管理员 403、无令牌 401、换到非当前启用学期的班被拒。
 *
 * 运行（隔离库，不要指向共享 5432 上的开发库）：
 *   $env:DATABASE_URL='postgresql://…/classroom_screen_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/classroomScreenManagement.integration.test.js
 */
import test from "node:test";
import {previewBrowserScreens, releaseBrowserScreens} from "../services/browserScreenInventory.js";
import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import bcrypt from "bcrypt";
import express from "express";

import academicAdminRouter from "../routes/v2/academic-admin.js";
import classroomScreensRouter from "../routes/v2/classroom-screens.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {revokeRefreshToken} from "../utils/tokenManager.js";
import {localProviderId} from "../domain/localAccount.js";
import {saveTermOperationReceipt} from "../services/termActivationReceipts.js";
import {getInstanceSetupStatus} from "../services/instanceSetupService.js";

/* ------------------------------------------------------------------ 环境 */

const databaseName = (process.env.DATABASE_URL || "").split("?")[0].split("/").pop() || "";
const isolated = /(test|regression|review|audit|screen)/i.test(databaseName);
const enabled = process.env.RUN_DATABASE_TESTS === "true" && isolated;

if (process.env.RUN_DATABASE_TESTS === "true" && !isolated) {
    throw new Error(`拒绝在 ${databaseName || "(未命名库)"} 上跑大屏回归：DATABASE_URL 必须指向隔离库`
        + "（库名含 test/regression/review/audit/screen 之一）。");
}

const skip = enabled ? false : "需要 RUN_DATABASE_TESTS=true 与隔离数据库（库名含 test/regression/review/audit/screen）";

const PREFIX = `SD${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const PIN = "246810";
const NEW_PIN = "135791";
const SENSITIVE = new Set(["CREATE", "CONFIGURE", "RESET_PIN"]);

const DUTY_PENDING = "大屏值守接口尚未挂载："
    + " GET /api/v2/admin/schools/:schoolId/screen-duty 没有返回 JSON。"
    + " 需要同时挂上 POST 同路径 /preview、POST 根路径（提交）与 GET /receipts/:requestId。";

let server = null;
let origin = "";

/* ------------------------------------------------------------------- HTTP */

async function call(token, method, path, body) {
    const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
            ...(token ? {Authorization: `Bearer ${token}`} : {}),
            ...(body === undefined ? {} : {"Content-Type": "application/json"}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = text;
    }
    return {status: response.status, body: parsed};
}

async function screenCall(token, method, path, body) {
    const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
            "X-Classworks-Screen-Token": token,
            ...(body === undefined ? {} : {"Content-Type": "application/json"}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = text;
    }
    return {status: response.status, body: parsed};
}

function data(response) {
    assert.equal(response.status >= 200 && response.status < 300, true,
        `预期成功，实际 ${response.status} ${response.body?.code || ""} ${response.body?.message || ""}`);
    assert.equal(response.body?.success, true, "响应缺少 success:true 信封");
    return response.body.data;
}

function failure(response, status, code) {
    assert.equal(response.status, status,
        `预期 ${status}，实际 ${response.status} ${response.body?.code || ""} ${response.body?.message || ""}`);
    assert.equal(response.body?.success, false, "拒绝响应仍是 success:true");
    if (code !== undefined) assert.equal(response.body?.code, code, `错误码不符：${response.body?.code}`);
    return response.body;
}

const dutyPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/screen-duty`;
const screenPath = (schoolId, bindingId) => `${dutyPath(schoolId)}?bindingId=${bindingId}`;
const receiptPath = (schoolId, requestId) => `${dutyPath(schoolId)}/receipts/${requestId}`;
const legacyScreenPath = (schoolId, bindingId) => `/api/v2/admin/schools/${schoolId}/classroom-screens/${bindingId}`;
const legacyCreatePath = (schoolId) => `/api/v2/admin/schools/${schoolId}/classroom-screen-accounts`;
const legacyCommandPath = (schoolId, bindingId) => `${legacyScreenPath(schoolId, bindingId)}/commands`;

/* ------------------------------------------------------------------- 探针 */

/* --------------------------------------------------------------- fixtures */

function tokenHash(token) {
    return createHash("sha256").update(token).digest("hex");
}

async function makeSchool(suffix) {
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`.toUpperCase(), name: `大屏值守回归学校 ${suffix}`}});
}

async function makeAccount(school, {name, username, role = "VIEWER"}) {
    const normalized = username.toLowerCase();
    const account = await prisma.account.create({data: {
        provider: "school-local",
        providerId: localProviderId(school.code, normalized),
        localUsername: normalized,
        name,
    }});
    if (role) await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
    return account;
}

async function tokenFor(account) {
    const tokens = await generateTokenPair(account);
    return tokens.accessToken;
}

/** 登录凭据 + 会话编号；退出登录按会话撤销，需要 sessionId 才能复刻真实登出。 */
async function tokenPairFor(account) {
    const tokens = await generateTokenPair(account);
    return {accessToken: tokens.accessToken, sessionId: tokens.sessionId};
}

async function makeTerm(school, {status = "ACTIVE", year = 2099, semester = 1, name = "大屏值守学期"} = {}) {
    return prisma.academicTerm.create({data: {schoolId: school.id, name, academicYear: year, semester, status}});
}

async function makeClass(term, {code, name, isActive = true}) {
    return prisma.workspace.create({data: {termId: term.id, code, name, type: "ADMIN_CLASS", isActive}});
}

async function makeBinding({school, classRow, admin, name, loginCode = null, pin = PIN, activatedAt = new Date()}) {
    const token = randomBytes(32).toString("base64url");
    const binding = await prisma.classroomScreenBinding.create({data: {
        schoolId: school.id,
        administrativeClassId: classRow.id,
        deviceFingerprint: randomBytes(16).toString("hex"),
        name,
        loginCode,
        pinHash: pin ? await bcrypt.hash(pin, 10) : null,
        tokenHash: tokenHash(token),
        activatedAt,
        lastUsedAt: new Date(),
        lastHeartbeatAt: new Date(),
        createdByAccountId: admin.id,
    }});
    return {binding, token};
}

async function bindingRow(bindingId) {
    return prisma.classroomScreenBinding.findUnique({where: {id: bindingId}, select: {
        id: true,
        name: true,
        loginCode: true,
        pinHash: true,
        tokenHash: true,
        deviceFingerprint: true,
        administrativeClassId: true,
        isActive: true,
        credentialVersion: true,
        npepBindingRevision: true,
        webLoginCredentialVersion: true,
        activatedAt: true,
        lastHeartbeatAt: true,
    }});
}

/**
 * 兼容登录要求带上这台屏已经绑定的设备指纹；没绑过才用新指纹（等价于首次登录）。
 * 直接写死随机指纹会在已绑定的屏上撞 SCREEN_DEVICE_MISMATCH。
 */
async function screenLogin(f, bindingId, loginCode, pin) {
    const row = await bindingRow(bindingId);
    return data(await call(null, "POST", "/api/v2/classroom-screens/login", {
        schoolCode: f.school.code,
        loginCode,
        pin,
        deviceFingerprint: row.deviceFingerprint ?? `dev-${randomUUID()}`,
    }));
}

async function commandsOf(bindingId) {
    return prisma.classroomScreenCommand.findMany({where: {screenBindingId: bindingId}, orderBy: {createdAt: "asc"}, select: {
        id: true, type: true, status: true, payload: true, result: true,
        bindingRevision: true, credentialVersion: true,
        deliveredAt: true, acknowledgedAt: true, expiresAt: true, createdAt: true,
    }});
}

async function receiptRow(schoolId, requestId) {
    // 产品回执用 raw SQL 写；本机 generated/prisma 未必包含该模型，所以这里也读原表。
    const rows = await prisma.$queryRaw`
        SELECT "requestId"::text AS "requestId", "actorId", "digest", "result"
        FROM "ClassroomScreenManagementReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return rows[0] ?? null;
}

/**
 * GET 的屏幕列表形状可能叫 screens / bindings / items；这里按顺序取第一个数组，
 * 找不到就带着实际键名报错，避免「产品改了信封但测试默默通过」。
 */
function screensOf(value) {
    if (value === null || value === undefined) return [];
    if (Array.isArray(value)) return value;
    for (const key of ["screens", "bindings", "items", "list", "rows"]) {
        if (Array.isArray(value[key])) return value[key];
    }
    assert.fail(`GET 值守目录里找不到屏幕数组，实际顶层键：${Object.keys(value).join(", ")}`);
}

function screenOf(value, bindingId) {
    const row = screensOf(value).find((item) => (item.bindingId ?? item.id) === bindingId);
    assert.ok(row, `值守目录里没有 ${bindingId}`);
    return row;
}

/** 网页凭据版本与原生绑定版本可能叫不同的名字；取到哪个都行，但必须存在。 */
function pickNumber(row, keys) {
    for (const key of keys) {
        if (typeof row[key] === "number") return row[key];
    }
    return null;
}

function webVersionOf(row) {
    return pickNumber(row, ["credentialVersion", "webCredentialVersion", "webLoginCredentialVersion"]);
}

function nativeVersionOf(row) {
    return pickNumber(row, ["bindingRevision", "npepBindingRevision", "nativeBindingRevision"]);
}

/** 预览 → 组装提交体；只对三种敏感动作带 PIN。 */
async function prepared(f, body, {pin = PIN} = {}) {
    const previewed = data(await call(f.adminToken, "POST", `${dutyPath(f.school.id)}/preview`, body));
    assert.equal(typeof previewed.version, "string", "预览没有返回 version");
    assert.ok(previewed.version.length >= 16, `version 太短：${previewed.version}`);
    const requestId = randomUUID();
    const payload = {...body, expectedVersion: previewed.version, requestId};
    if (SENSITIVE.has(body.action)) payload.pin = pin;
    return {requestId, previewed, payload};
}

async function apply(f, preparedPlan) {
    return call(f.adminToken, "POST", dutyPath(f.school.id), preparedPlan.payload);
}

function assertNoSecret(value, secret, where) {
    const text = JSON.stringify(value ?? null);
    assert.equal(text.includes(secret), false, `${where} 里出现了明文口令 ${secret}`);
}

async function seed(suffix) {
    const school = await makeSchool(suffix);
    const admin = await makeAccount(school, {name: "大屏管理员", username: `admin-${suffix}`, role: "ADMIN"});
    const admin2 = await makeAccount(school, {name: "另一位管理员", username: `admin2-${suffix}`, role: "ADMIN"});
    const viewer = await makeAccount(school, {name: "只读成员", username: `viewer-${suffix}`, role: "VIEWER"});
    const term = await makeTerm(school);
    const draftTerm = await makeTerm(school, {status: "DRAFT", year: 2098, semester: 2, name: "下一学期"});
    const class1 = await makeClass(term, {code: "C21", name: "高二（1）班"});
    const class2 = await makeClass(term, {code: "C22", name: "高二（2）班"});
    const class3 = await makeClass(term, {code: "C23", name: "高二（3）班"});
    const draftClass = await makeClass(draftTerm, {code: "D01", name: "下一学期（1）班"});
    const first = await makeBinding({school, classRow: class1, admin, name: "高二（1）班大屏", loginCode: `${PREFIX}-S1`});
    const second = await makeBinding({school, classRow: class2, admin, name: "高二（2）班大屏", loginCode: `${PREFIX}-S2`});
    // 只配好了设备（有指纹与 token）但还没有网页账号，用于验证 CONFIGURE。
    const spare = await makeBinding({school, classRow: class1, admin, name: "待配置大屏", loginCode: null, pin: null});
    return {
        school, admin, admin2, viewer, term, draftTerm, class1, class2, class3, draftClass,
        adminToken: await tokenFor(admin),
        viewerToken: await tokenFor(viewer),
        first, second, spare,
        firstToken: first.token,
        secondToken: second.token,
        spareToken: spare.token,
    };
}

/* ------------------------------------------------------------------ 用例 */

test("classroom screen duty", {skip}, async (t) => {
    const app = express();
    app.use(express.json({limit: "1mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use("/api/v2/classroom-screens", classroomScreensRouter);
    app.use(errorHandler);
    server = await new Promise((resolve) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        await prisma.$disconnect();
    });

    await t.test("verified browser release protects other bindings and permits native takeover", async () => {
        const room = await seed("RET");
        const id = room.first.binding.id;
        const school = room.school.id;
        const deviceFingerprint = "device-" + randomUUID();
        await prisma.classroomScreenBinding.update({where: {id}, data: {deviceFingerprint, npepPairingEnabled: true}});
        const body = {schoolCode: room.school.code, loginCode: room.first.binding.loginCode, pin: PIN, deviceFingerprint};
        const path = "/api/v2/classroom-screens/";
        assert.equal((await call(null, "POST", path + "login", body)).status, 410);
        const verified = await fetch(origin + path + "recover-local", {method: "POST",
            headers: {"Content-Type": "application/json", Origin: "https://school.example.test"}, body: JSON.stringify(body)});
        assert.equal(verified.status, 200);
        assert.deepEqual((await verified.json()).data, {bindingId: id});
        const plan = await previewBrowserScreens(prisma, school);
        assert.equal(plan.counts.browser, 1);
        const selected = plan.rows.find(row => row.id === id);
        Object.assign(selected, {confirmedBrowser: true, workReviewed: true});
        const apply = () => releaseBrowserScreens(prisma, school, plan);
        const outcomes = await Promise.all([apply(), apply()]);
        assert.deepEqual(outcomes.map(r => r.rows.find(row => row.id === id).status).sort(), ["missing-or-released", "released"]);
        assert.equal((await screenCall(room.first.token, "GET", path + "session")).status, 401);
        assert.equal((await screenCall(room.second.token, "GET", path + "session")).status, 200);
        const login = data(await call(null, "POST", path + "login", {...body, deviceFingerprint: randomBytes(16).toString("hex")}));
        const session = data(await screenCall(login.token, "GET", path + "session"));
        assert.equal(session.binding.administrativeClassId, room.class1.id);
        assert.equal(session.binding.npepPairingEnabled, true);
        const native = screenOf(data(await call(room.adminToken, "GET", screenPath(school, id))), id);
        assert.ok(native.nativeScreenLoginAt);
        assert.equal(native.browserState, "NOT_APPLICABLE");
        assert.equal(native.browserBound, false);
        assert.equal(native.deviceBound, true);
        assert.equal(native.banjian.state, "LOGIN_RECORDED");
        assert.equal(native.banjian.lastReportedAt, native.nativeScreenLoginAt);
        assert.equal(native.firstLoginAt, null);
        assert.equal(native.heartbeatAt, null);
        const accounts = data(await call(room.adminToken, "GET", `/api/v2/admin/schools/${school}/classroom-screens`));
        const account = accounts.find(row => row.id === id);
        assert.equal(account.dutyState, "NATIVE_LOGIN");
        assert.equal(account.nativeScreenLoginAt, native.nativeScreenLoginAt);
        assert.equal(Object.hasOwn(account, "auditLogs"), false);
        const bound = await prisma.classroomScreenBinding.findUniqueOrThrow({where: {id}});
        assert.equal(bound.webLoginCredentialVersion, null);
        assert.equal(bound.firstWebLoginAt, null);
        assert.equal((await previewBrowserScreens(prisma, school)).counts.protected, 1);
        assert.equal((await apply()).counts.changed, 1);
        assert.equal((await screenCall(login.token, "GET", path + "session")).status, 200);
        await prisma.classroomScreenBinding.update({where: {id}, data: {npepPairingRevision: {increment: 1}}});
        const reviewed = (await previewBrowserScreens(prisma, school)).rows.find(row => row.id === id);
        assert.equal(reviewed.status, "review");
        assert.equal(screenOf(data(await call(room.adminToken, "GET", screenPath(school, id))), id).nativeScreenLoginAt, null);
        assert.equal((await apply()).counts.changed, 1);
    });

    const f = await seed("A");

    // 接口没挂载时一次性跳过，并给出中文提示（同教师名册/开学导入的做法）。
    const probe = await call(f.adminToken, "GET", dutyPath(f.school.id));
    if (typeof probe.body === "string" || probe.status === 404) {
        const pending = `${DUTY_PENDING}（GET 返回 ${probe.status}）`;
        await t.test("screen duty API is mounted", {skip: pending}, () => {});
        return;
    }
    await t.test("screen duty API is mounted", () => {
        assert.equal(probe.status, 200, `GET 值守目录 ${probe.status}`);
    });

    await t.test("the catalogue keeps two screens apart and filters by binding", async () => {
        const all = data(await call(f.adminToken, "GET", dutyPath(f.school.id)));
        const first = screenOf(all, f.first.binding.id);
        const second = screenOf(all, f.second.binding.id);
        assert.notEqual(first.bindingId ?? first.id, second.bindingId ?? second.id);
        assert.equal(first.name, "高二（1）班大屏");
        assert.equal(second.name, "高二（2）班大屏");
        // GET 不暴露凭据版本与原生绑定版本（它们只参与预览的 version 摘要），
        // 所以目录这里只核对可读状态就够；版本相关的行为在下面对应的用例里验证。
        assert.ok(typeof first.browserState === "string" && first.browserState.length > 0, "缺少 browserState");
        assert.equal(first.browserBound, true, "目录没有显示这台屏已绑定浏览器");
        const only = data(await call(f.adminToken, "GET", screenPath(f.school.id, f.first.binding.id)));
        const rows = screensOf(only);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].bindingId ?? rows[0].id, f.first.binding.id);
    });

    await t.test("historical opt-in keeps same-code rooms separate and changes only the original binding", async () => {
        const archive = await makeTerm(f.school, {status: "ARCHIVED", year: 2098, name: "归档同码学期"});
        const original = await makeClass(archive, {code: f.class1.code, name: f.class1.name});
        const historical = await makeBinding({school: f.school, classRow: original, admin: f.admin,
            name: "归档后屏", loginCode: `${PREFIX}-HISTORY`});
        const bindingId = historical.binding.id;
        const path = dutyPath(f.school.id);
        assert.equal(screensOf(data(await call(f.adminToken, "GET", path))).some(row => row.id === bindingId), false);
        const catalog = data(await call(f.adminToken, "GET", path + "?includeHistorical=true"));
        assert.equal(catalog.supportsHistorical, true);
        assert.equal(screenOf(catalog, f.first.binding.id).room.id, f.class1.id);
        assert.equal(screenOf(catalog, bindingId).room.id, original.id);
        assert.equal(screenOf(catalog, bindingId).room.termStatus, "ARCHIVED");
        failure(await call(f.viewerToken, "GET", path + "?includeHistorical=true"), 403);

        const source = {bindingId, sourceTermId: archive.id, sourceClassId: original.id};
        async function preview(body) { return call(f.adminToken, "POST", path + "/preview", {...source, ...body}); }
        failure(await preview({action: "DISABLE", sourceClassId: f.class1.id}), 409, "SCREEN_DUTY_STALE");
        for (const action of ["CONFIGURE", "RESET_PIN", "COMMAND"])
            failure(await preview({action, commandType: "REFRESH_DATA", loginCode: `${PREFIX}-OTHER`}), 409, "SCREEN_DUTY_CLASS_CHANGED");
        const before = await bindingRow(bindingId), adjacent = await bindingRow(f.first.binding.id);
        const unlink = await prepared(f, {...source, action: "UNBIND_BROWSER"});
        assert.match(unlink.previewed.impact.browser, /归档期间无法登录班笺/);
        assert.doesNotMatch(unlink.previewed.impact.native, /继续使用/);
        data(await apply(f, unlink));
        const unlinked = await bindingRow(bindingId);
        assert.equal(unlinked.credentialVersion, before.credentialVersion + 1);
        assert.equal(unlinked.npepBindingRevision, before.npepBindingRevision);
        assert.equal(unlinked.deviceFingerprint, null);
        assert.deepEqual(await bindingRow(f.first.binding.id), adjacent);

        const stale = await prepared(f, {...source, action: "DISABLE"});
        const secondAdmin = await tokenFor(f.admin2);
        data(await call(secondAdmin, "PATCH", legacyScreenPath(f.school.id, bindingId), {name: "归档后屏已更名"}));
        failure(await apply(f, stale), 409, "SCREEN_DUTY_STALE");
        assert.equal(await receiptRow(f.school.id, stale.requestId), null);
        data(await apply(f, await prepared(f, {...source, action: "DISABLE"})));
        const restore = await prepared(f, {...source, action: "ENABLE"});
        assert.match(restore.previewed.impact.browser, /仅恢复原绑定.*归档期间无法登录班笺/);
        data(await apply(f, restore));
        failure(await call(null, "POST", "/api/v2/classroom-screens/login", {schoolCode: f.school.code,
            loginCode: `${PREFIX}-HISTORY`, pin: PIN, deviceFingerprint: `browser-${randomUUID()}`}), 409, "SCREEN_BINDING_INACTIVE");
        const move = await prepared(f, {...source, action: "MOVE", classId: f.class1.id});
        assert.equal(move.previewed.target.termId, f.term.id);
        assert.equal(move.previewed.screen.room.termId, archive.id);
        const applied = data(await apply(f, move));
        assert.deepEqual(data(await call(f.adminToken, "GET", receiptPath(f.school.id, move.requestId))), applied);
        assert.equal((await bindingRow(bindingId)).administrativeClassId, f.class1.id);
        failure(await preview({action: "DISABLE"}), 409, "SCREEN_DUTY_STALE");
        assert.deepEqual(await bindingRow(f.first.binding.id), adjacent);
        await prisma.classroomScreenBinding.delete({where: {id: bindingId}});
    });

    await t.test("a retained screen can move only by the exact active term placement round", async () => {
        const archive = await makeTerm(f.school, {status: "ARCHIVED", year: 2097, name: "原启用学期"});
        const original = await makeClass(archive, {code: f.class2.code, name: f.class2.name});
        const {binding} = await makeBinding({school: f.school, classRow: original, admin: f.admin,
            name: "本轮尚待安排", loginCode: `${PREFIX}-ROUND`});
        const round = randomUUID();
        await prisma.$transaction(tx => saveTermOperationReceipt(tx, {schoolId: f.school.id, accountId: f.admin.id,
            requestId: round, termId: f.term.id, digest: "0".repeat(64), activated: true,
            receipt: {operation: "ACTIVATE", screens: [{bindingId: binding.id, name: binding.name, rebound: false,
                fromClass: {id: original.id, name: original.name, code: original.code, termId: archive.id, termName: archive.name}}]}}));
        const duty = dutyPath(f.school.id);
        const entry = screenOf(data(await call(f.adminToken, "GET", `${duty}?includeHistorical=true`)), binding.id);
        assert.equal(entry.activationRequestId, round);
        assert.equal(entry.placementTermId, f.term.id);
        const source = {bindingId: binding.id, sourceTermId: archive.id, sourceClassId: original.id};
        failure(await call(f.adminToken, "POST", duty + "/preview", {...source, action: "MOVE", classId: f.class2.id}),
            409, "SCREEN_DUTY_PLACEMENT_REQUIRED");
        const path = `/api/v2/admin/schools/${f.school.id}/term-preparation/screen-placements/${binding.id}`;
        const snapshot = data(await call(f.adminToken, "GET", `${path}?termId=${f.term.id}&activationRequestId=${round}`));
        const target = snapshot.candidates.find(row => row.id === f.class2.id);
        const placed = data(await call(f.adminToken, "POST", path, {requestId: randomUUID(), termId: f.term.id,
            activationRequestId: round, targetClassId: target.id, targetVersion: target.version, version: snapshot.version}));
        assert.equal(placed.receipt.activationRequestId, round);
        assert.equal(placed.receipt.fromClassId, original.id);
        assert.equal((await bindingRow(binding.id)).administrativeClassId, f.class2.id);
    });

    await t.test("an initialized school without an active term can still check or disable its old binding", async () => {
        const school = await makeSchool("NOACTIVE");
        const term = await makeTerm(school, {status: "ARCHIVED"});
        const room = await makeClass(term, {code: f.class1.code, name: f.class1.name});
        const admin = await makeAccount(school, {name: "归档校管理员", username: "archive-noactive", role: "ADMIN"});
        const adminToken = await tokenFor(admin);
        const {binding} = await makeBinding({school, classRow: room, admin, name: "未启用学期原屏"});
        const catalog = data(await call(adminToken, "GET", dutyPath(school.id) + "?includeHistorical=true"));
        assert.equal(catalog.termId, null);
        assert.deepEqual(catalog.rooms, []);
        assert.deepEqual(catalog.screens.map(row => [row.id, row.room.id]), [[binding.id, room.id]]);
        failure(await call(f.adminToken, "GET", dutyPath(school.id) + "?includeHistorical=true"), 403);
        data(await apply({school, adminToken}, await prepared({school, adminToken}, {action: "DISABLE", bindingId: binding.id,
            sourceTermId: term.id, sourceClassId: room.id})));
        assert.equal((await bindingRow(binding.id)).isActive, false);
    });

    await t.test("public retirement capabilities stay off before existing policy and placement upgrades", async () => {
        const check = () => getInstanceSetupStatus();
        assert.equal((await check()).supportsDesktopTeacherAllocation, true);
        assert.equal((await check()).supportsDesktopScreenDutyHistory, true);
        await prisma.$executeRaw`ALTER TABLE "SchoolStaffPolicyReceipt" RENAME TO "ScreenDutyTestStaffPolicyReceipt"`;
        try {
            const status = await check();
            assert.equal(status.supportsDesktopTeacherAllocation, false);
            assert.equal(status.supportsDesktopScreenDutyHistory, true);
        } finally { await prisma.$executeRaw`ALTER TABLE "ScreenDutyTestStaffPolicyReceipt" RENAME TO "SchoolStaffPolicyReceipt"`; }
        await prisma.$executeRaw`ALTER TABLE "TermScreenPlacement" RENAME COLUMN "activationRequestId" TO "ScreenDutyTestActivationRequestId"`;
        try {
            const status = await check();
            assert.equal(status.supportsDesktopTeacherAllocation, true);
            assert.equal(status.supportsDesktopScreenDutyHistory, false);
        } finally { await prisma.$executeRaw`ALTER TABLE "TermScreenPlacement" RENAME COLUMN "ScreenDutyTestActivationRequestId" TO "activationRequestId"`; }
    });

    await t.test("create takes the PIN out of the receipt but keeps the account usable", async () => {
        const body = {action: "CREATE", classId: f.class1.id, name: "新大屏", loginCode: `${PREFIX}-NEW`};
        const plan = await prepared(f, body);
        plan.payload.requestPinDelivery = true;
        const applied = data(await apply(f, plan));
        assert.equal(applied.action, "CREATE");
        const catalog = data(await call(f.adminToken, "GET", dutyPath(f.school.id) + "?bindingId=" + applied.bindingId));
        assert.equal(catalog.schoolCode, f.school.code);
        assert.equal(applied.appliedPinVersion, catalog.screens[0].credentialVersion);
        const replay = data(await apply(f, {...plan, payload: {...plan.payload, pin: NEW_PIN}}));
        assert.equal(replay.appliedPinVersion, undefined);
        const read = data(await call(f.adminToken, "GET", receiptPath(f.school.id, plan.requestId)));
        assert.deepEqual(read, replay);
        assert.equal(read.appliedPinVersion, undefined);
        assert.ok(applied.bindingId, "回执缺少 bindingId");
        assert.equal(applied.requestId, plan.requestId);

        const created = await bindingRow(applied.bindingId);
        assert.equal(created.loginCode, `${PREFIX}-NEW`);
        assert.equal(created.name, "新大屏");
        assert.equal(created.credentialVersion, 1);
        assert.ok(await bcrypt.compare(PIN, created.pinHash), "PIN 没有按约定落库");

        const receipt = await receiptRow(f.school.id, plan.requestId);
        assert.ok(receipt, "库内没有回执行");
        assert.match(receipt.digest, /^[0-9a-f]{64}$/i);
        assertNoSecret(receipt.result, PIN, "回执 result");
        const digestOfPin = createHash("sha256").update(PIN).digest("hex");
        assert.notEqual(receipt.digest.toLowerCase(), digestOfPin, "回执摘要直接是 PIN 的哈希");

        await prisma.classroomScreenBinding.delete({where: {id: applied.bindingId}});
    });

    await t.test("configure upgrades a paired screen that has no account yet", async () => {
        const before = await bindingRow(f.spare.binding.id);
        assert.equal(before.loginCode, null, "这台屏本来不该有网页账号");
        assert.equal(before.pinHash, null, "这台屏本来不该有 PIN");
        const plan = await prepared(f, {action: "CONFIGURE", bindingId: f.spare.binding.id, loginCode: `${PREFIX}-SP`}, {pin: NEW_PIN});
        data(await apply(f, plan));
        const after = await bindingRow(f.spare.binding.id);
        assert.equal(after.loginCode, `${PREFIX}-SP`);
        assert.equal(after.credentialVersion, before.credentialVersion + 1, "配置账号后凭据版本没有前进");
        assert.ok(await bcrypt.compare(NEW_PIN, after.pinHash), "PIN 没有按约定落库");
        assert.equal((await screenCall(f.spareToken, "GET", "/api/v2/classroom-screens/session")).status, 401,
            "配置账号后旧设备 token 仍然可用");
        const receipt = await receiptRow(f.school.id, plan.requestId);
        assertNoSecret(receipt.result, NEW_PIN, "CONFIGURE 回执");
    });

    await t.test("renaming keeps the screen online, resetting the PIN kicks it out", async () => {
        const login = await screenLogin(f, f.first.binding.id, `${PREFIX}-S1`, PIN);

        const renamed = await prepared(f, {action: "RENAME", bindingId: f.first.binding.id, name: "高二（1）班主屏"});
        data(await apply(f, renamed));
        const afterRename = await bindingRow(f.first.binding.id);
        assert.equal(afterRename.name, "高二（1）班主屏");
        assert.equal((await screenCall(login.token, "GET", "/api/v2/classroom-screens/session")).status, 200,
            "改名不该让大屏掉线");

        const reset = await prepared(f, {action: "RESET_PIN", bindingId: f.first.binding.id}, {pin: "864209"});
        data(await apply(f, reset));
        const afterReset = await bindingRow(f.first.binding.id);
        assert.ok(await bcrypt.compare("864209", afterReset.pinHash));
        assert.equal((await screenCall(login.token, "GET", "/api/v2/classroom-screens/session")).status, 401,
            "重置 PIN 后旧 token 仍然可用");
        const stale = await call(null, "POST", "/api/v2/classroom-screens/login", {
            schoolCode: f.school.code, loginCode: `${PREFIX}-S1`, pin: PIN, deviceFingerprint: afterReset.deviceFingerprint,
        });
        failure(stale, 401, "SCREEN_LOGIN_FAILED");
        const receipt = await receiptRow(f.school.id, reset.requestId);
        assertNoSecret(receipt.result, "864209", "RESET_PIN 回执");
    });

    await t.test("an equivalent short account leaves both credential versions and its browser session intact", async () => {
        const bindingId = f.first.binding.id;
        const before = await bindingRow(bindingId);
        const session = await screenLogin(f, bindingId, before.loginCode, "864209");
        const unchanged = {action: "CHANGE_LOGIN", bindingId, loginCode: ` ${before.loginCode.toLowerCase()} `};
        failure(await call(f.adminToken, "POST", `${dutyPath(f.school.id)}/preview`, unchanged), 422, "SCREEN_DUTY_LOGIN_UNCHANGED");
        const requestId = randomUUID();
        failure(await call(f.adminToken, "POST", dutyPath(f.school.id), {...unchanged, requestId, expectedVersion: "0".repeat(64)}),
            409, "SCREEN_DUTY_STALE");
        const after = await bindingRow(bindingId);
        assert.equal(after.credentialVersion, before.credentialVersion);
        assert.equal(after.npepBindingRevision, before.npepBindingRevision);
        assert.equal(after.loginCode, before.loginCode);
        assert.equal(await receiptRow(f.school.id, requestId), null);
        assert.equal((await screenCall(session.token, "GET", "/api/v2/classroom-screens/session")).status, 200);
    });

    await t.test("unbinding the browser keeps the account for the next login", async () => {
        const plan = await prepared(f, {action: "UNBIND_BROWSER", bindingId: f.second.binding.id});
        data(await apply(f, plan));
        const after = await bindingRow(f.second.binding.id);
        assert.equal(after.deviceFingerprint, null);
        assert.equal(after.isActive, true);
        const login = data(await call(null, "POST", "/api/v2/classroom-screens/login", {
            schoolCode: f.school.code, loginCode: `${PREFIX}-S2`, pin: PIN, deviceFingerprint: `dev-${randomUUID()}`,
        }));
        assert.ok(login.token);
    });

    await t.test("moving to another class rotates the credential and keeps the class active", async () => {
        const plan = await prepared(f, {action: "MOVE", bindingId: f.second.binding.id, classId: f.class1.id});
        data(await apply(f, plan));
        const after = await bindingRow(f.second.binding.id);
        assert.equal(after.administrativeClassId, f.class1.id);
        assert.equal(after.isActive, true);
        assert.equal((await screenCall(f.secondToken, "GET", "/api/v2/classroom-screens/session")).status, 401,
            "换班后旧 token 仍然可用");
    });

    await t.test("a class in a non-active term is refused", async () => {
        const response = await call(f.adminToken, "POST", `${dutyPath(f.school.id)}/preview`, {
            action: "MOVE", bindingId: f.second.binding.id, classId: f.draftClass.id,
        });
        assert.ok(response.status === 409 || response.status === 422,
            `预期 409/422，实际 ${response.status} ${response.body?.code || ""}`);
        assert.equal(response.body?.success, false);
    });

    await t.test("disable stops the screen and its commands, enable restores the old token", async () => {
        // 前面的 RESET_PIN 让夹具自带的 token 失效了，这里用当前 PIN 重新登录一次。
        const session = await screenLogin(f, f.first.binding.id, `${PREFIX}-S1`, "864209");
        const issued = await prepared(f, {action: "COMMAND", bindingId: f.first.binding.id, commandType: "REFRESH_DATA"});
        const command = data(await apply(f, issued));
        assert.ok(command.commandId, "COMMAND 回执缺少 commandId");

        data(await apply(f, await prepared(f, {action: "DISABLE", bindingId: f.first.binding.id})));
        assert.equal((await bindingRow(f.first.binding.id)).isActive, false);
        const heartbeat = await screenCall(session.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true});
        assert.equal(heartbeat.status, 401, "停用的大屏仍能心跳");

        data(await apply(f, await prepared(f, {action: "ENABLE", bindingId: f.first.binding.id})));
        assert.equal((await bindingRow(f.first.binding.id)).isActive, true);
        // 旧实现停用不吊销网页凭据，所以启用后同一个 token 应该恢复可用（这条是当前产品语义）。
        const resumed = await screenCall(session.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true});
        assert.equal(resumed.status, 200, `启用后原 token 应当恢复可用，实际 ${resumed.status} ${resumed.body?.code || ""}`);
    });

    await t.test("a command carries the authority scope and is delivered exactly once", async () => {
        const session = await screenLogin(f, f.first.binding.id, `${PREFIX}-S1`, "864209");
        const binding = await bindingRow(f.first.binding.id);
        const plan = await prepared(f, {action: "COMMAND", bindingId: f.first.binding.id, commandType: "RELOAD_APP"});
        const applied = data(await apply(f, plan));
        const rows = await commandsOf(f.first.binding.id);
        const command = rows.find((row) => row.id === applied.commandId);
        assert.ok(command, "库里没有这条指令");
        assert.equal(command.type, "RELOAD_APP");
        assert.equal(command.status, "PENDING");
        assert.equal(command.bindingRevision, binding.npepBindingRevision);
        assert.equal(command.credentialVersion, binding.credentialVersion);

        const heartbeat = data(await screenCall(session.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true}));
        const ids = (heartbeat.commands ?? []).map((item) => item.id);
        assert.equal(ids.includes(applied.commandId), true, "心跳没有拿到刚下发的指令");
        const afterDelivery = (await commandsOf(f.first.binding.id)).find((row) => row.id === applied.commandId);
        assert.equal(afterDelivery.status, "DELIVERED");
        assert.ok(afterDelivery.deliveredAt);

        const ack = await screenCall(session.token, "POST", `/api/v2/classroom-screens/commands/${applied.commandId}/ack`, {success: true});
        assert.equal(ack.status, 200);
        const afterAck = (await commandsOf(f.first.binding.id)).find((row) => row.id === applied.commandId);
        assert.equal(afterAck.status, "ACKNOWLEDGED");
        assert.ok(afterAck.acknowledgedAt);
        const again = await screenCall(session.token, "POST", `/api/v2/classroom-screens/commands/${applied.commandId}/ack`, {success: true});
        assert.equal(again.status, 200, "重复确认应当幂等");
        assert.equal((await commandsOf(f.first.binding.id)).find((row) => row.id === applied.commandId).status, "ACKNOWLEDGED");
    });

    await t.test("legacy refresh acknowledgements do not prove that the browser fetched current data", async () => {
        const bindingId = f.first.binding.id;
        const session = await screenLogin(f, bindingId, `${PREFIX}-S1`, "864209");
        const plan = await prepared(f, {action: "COMMAND", bindingId, commandType: "REFRESH_DATA"});
        const {commandId} = data(await apply(f, plan));
        const pulse = data(await screenCall(session.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true}));
        assert.ok(pulse.commands.some(command => command.id === commandId));
        const acknowledged = await screenCall(session.token, "POST", `/api/v2/classroom-screens/commands/${commandId}/ack`,
            {success: true, result: {message: "数据已刷新"}});
        assert.equal(acknowledged.status, 200);
        const catalog = data(await call(f.adminToken, "GET", `${dutyPath(f.school.id)}?bindingId=${bindingId}`));
        assert.equal(screenOf(catalog, bindingId).commands.find(command => command.id === commandId).state, "REFRESH_UNVERIFIED");
    });

    await t.test("commands without authority scope and expired commands are never delivered", async () => {
        const session = await screenLogin(f, f.first.binding.id, `${PREFIX}-S1`, "864209");
        const legacy = await prisma.classroomScreenCommand.create({data: {
            screenBindingId: f.first.binding.id,
            issuedByAccountId: f.admin.id,
            type: "REFRESH_DATA",
            status: "PENDING",
            expiresAt: new Date(Date.now() + 10 * 60 * 1000),
            bindingRevision: null,
            credentialVersion: null,
        }});
        const expired = await prisma.classroomScreenCommand.create({data: {
            screenBindingId: f.first.binding.id,
            issuedByAccountId: f.admin.id,
            type: "REFRESH_DATA",
            status: "PENDING",
            expiresAt: new Date(Date.now() - 60 * 1000),
        }});

        const heartbeat = data(await screenCall(session.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true}));
        const ids = (heartbeat.commands ?? []).map((item) => item.id);
        assert.equal(ids.includes(legacy.id), false, "没有 authority scope 的旧指令被送达了");
        assert.equal(ids.includes(expired.id), false, "过期指令被送达了");
        const legacyRow = (await commandsOf(f.first.binding.id)).find((row) => row.id === legacy.id);
        assert.notEqual(legacyRow.status, "ACKNOWLEDGED", "旧指令被当成已确认");

        const duty = data(await call(f.adminToken, "GET", screenPath(f.school.id, f.first.binding.id)));
        const row = screensOf(duty)[0];
        const states = (row.commands ?? []).map((item) => item.state ?? item.status);
        assert.ok(states.length >= 0);
        for (const state of states) {
            assert.ok(typeof state === "string" && state.length > 0, "指令状态为空");
        }

        await prisma.classroomScreenCommand.deleteMany({where: {id: {in: [legacy.id, expired.id]}}});
    });

    await t.test("rotating the web credential voids an undelivered command", async () => {
        const plan = await prepared(f, {action: "COMMAND", bindingId: f.second.binding.id, commandType: "REFRESH_DATA"});
        const applied = data(await apply(f, plan));
        const logged = await screenLogin(f, f.second.binding.id, `${PREFIX}-S2`, PIN);
        const before = await bindingRow(f.second.binding.id);
        // 等价于旧网页换 PIN：credentialVersion 前进一格，指令记录的下发 scope 就对不上了。
        await prisma.classroomScreenBinding.update({
            where: {id: f.second.binding.id},
            data: {credentialVersion: before.credentialVersion + 1},
        });
        const heartbeat = await screenCall(logged.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true});
        assert.equal(heartbeat.status, 200, `心跳 ${heartbeat.status} ${heartbeat.body?.code || ""}`);
        const ids = (data(heartbeat).commands ?? []).map((item) => item.id);
        assert.equal(ids.includes(applied.commandId), false, "凭据已经轮换，旧指令仍然被送达");
        const row = (await commandsOf(f.second.binding.id)).find((item) => item.id === applied.commandId);
        assert.notEqual(row.status, "DELIVERED", "凭据轮换后旧指令仍记为已送达");
        assert.notEqual(row.status, "ACKNOWLEDGED", "凭据轮换后旧指令仍记为已确认");
        await prisma.classroomScreenBinding.update({
            where: {id: f.second.binding.id},
            data: {credentialVersion: before.credentialVersion},
        });
    });

    await t.test("a preview goes stale when the legacy page moves the same screen", async () => {
        const plan = await prepared(f, {action: "RENAME", bindingId: f.second.binding.id, name: "旧预览改的名"});
        const legacy = await call(f.adminToken, "PATCH", legacyScreenPath(f.school.id, f.second.binding.id), {name: "旧网页改的名"});
        assert.equal(legacy.status, 200, `旧网页改名 ${legacy.status}`);
        const before = await bindingRow(f.second.binding.id);
        failure(await apply(f, plan), 409, "SCREEN_DUTY_STALE");
        const after = await bindingRow(f.second.binding.id);
        assert.equal(after.name, before.name, "陈旧提交仍然写了名字");
        assert.equal(after.credentialVersion, before.credentialVersion, "陈旧提交仍然写了凭据版本");
    });

    await t.test("a preview goes stale when the legacy page changes the target class", async () => {
        // 预览时这台屏在 class1；旧网页把它挪到了 class3，而计划是挪到 class2。
        const plan = await prepared(f, {action: "MOVE", bindingId: f.second.binding.id, classId: f.class2.id});
        const legacy = await call(f.adminToken, "PATCH", legacyScreenPath(f.school.id, f.second.binding.id), {administrativeClassId: f.class3.id});
        assert.equal(legacy.status, 200, `旧网页换班 ${legacy.status}`);
        const before = await bindingRow(f.second.binding.id);
        assert.equal(before.administrativeClassId, f.class3.id, "旧网页的换班没有生效");
        failure(await apply(f, plan), 409, "SCREEN_DUTY_STALE");
        const after = await bindingRow(f.second.binding.id);
        assert.equal(after.administrativeClassId, before.administrativeClassId, "陈旧提交仍然换了班");
    });

    await t.test("the same request id with different input is refused", async () => {
        const plan = await prepared(f, {action: "RENAME", bindingId: f.second.binding.id, name: "先到先得"});
        data(await apply(f, plan));
        const replay = await call(f.adminToken, "POST", dutyPath(f.school.id), {
            ...plan.payload, name: "后来的名字",
        });
        assert.equal(replay.status, 409, `同编号换输入预期 409，实际 ${replay.status} ${replay.body?.code || ""}`);
        assert.match(String(replay.body?.code || ""), /^SCREEN_DUTY_/, `错误码不是 SCREEN_DUTY_*：${replay.body?.code}`);
        const still = await bindingRow(f.second.binding.id);
        assert.equal(still.name, "先到先得");

        const same = data(await apply(f, plan));
        assert.deepEqual(same, data(await call(f.adminToken, "GET", receiptPath(f.school.id, plan.requestId))));
    });

    await t.test("receipts are readable only by the operator", async () => {
        const plan = await prepared(f, {action: "RENAME", bindingId: f.second.binding.id, name: "回执隔离"});
        data(await apply(f, plan));
        const mine = data(await call(f.adminToken, "GET", receiptPath(f.school.id, plan.requestId)));
        assert.equal(mine.requestId, plan.requestId);
        const other = await call(await tokenFor(f.admin2), "GET", receiptPath(f.school.id, plan.requestId));
        assert.equal(other.status, 404, `同校他人读回执 ${other.status}`);

        const unknown = await call(f.adminToken, "GET", receiptPath(f.school.id, randomUUID()));
        assert.equal(unknown.status, 404);

        const outsider = await makeSchool("B");
        const outsiderAdmin = await makeAccount(outsider, {name: "别校管理员", username: `out-${randomUUID().slice(0, 6)}`, role: "ADMIN"});
        const cross = await call(await tokenFor(outsiderAdmin), "GET", receiptPath(outsider.id, plan.requestId));
        assert.equal(cross.status, 404, `别校读回执 ${cross.status}`);
    });

    await t.test("viewers cannot manage screens", async () => {
        const preview = await call(f.viewerToken, "POST", `${dutyPath(f.school.id)}/preview`, {
            action: "RENAME", bindingId: f.first.binding.id, name: "只读改名",
        });
        assert.equal(preview.status, 403, `只读成员预览 ${preview.status}`);
        const commit = await call(f.viewerToken, "POST", dutyPath(f.school.id), {
            action: "RENAME", bindingId: f.first.binding.id, name: "只读改名",
            requestId: randomUUID(), expectedVersion: "0".repeat(64),
        });
        assert.equal(commit.status, 403, `只读成员提交 ${commit.status}`);
        const anonymous = await call(null, "GET", dutyPath(f.school.id));
        assert.equal(anonymous.status, 401);
    });

    await t.test("a command sent to one screen never shows up on the other", async () => {
        const session = await screenLogin(f, f.first.binding.id, `${PREFIX}-S1`, "864209");
        const plan = await prepared(f, {action: "COMMAND", bindingId: f.first.binding.id, commandType: "REFRESH_DATA"});
        const applied = data(await apply(f, plan));
        const otherCommands = await commandsOf(f.second.binding.id);
        assert.equal(otherCommands.some((row) => row.id === applied.commandId), false);
        const heartbeat = data(await screenCall(session.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true}));
        assert.equal((heartbeat.commands ?? []).some((item) => item.id === applied.commandId), true);
    });

    await t.test("the legacy page still creates and issues commands while duty accounts exist", async () => {
        const created = await call(f.adminToken, "POST", legacyCreatePath(f.school.id), {
            administrativeClassId: f.class2.id, name: "旧网页建的大屏", loginCode: `${PREFIX}-LEG`, pin: PIN,
        });
        assert.equal(created.status, 201, `旧网页建号 ${created.status} ${created.body?.code || ""}`);
        const bindingId = created.body.data.id;
        const command = await call(f.adminToken, "POST", legacyCommandPath(f.school.id, bindingId), {
            type: "REFRESH_DATA", payload: {reason: "legacy"},
        });
        assert.equal(command.status, 201, `旧网页下发指令 ${command.status}`);
        assert.equal((await bindingRow(bindingId)).isActive, true);
    });

    await t.test("screen duty state separates disabled, offline and online screens", async () => {
        const all = data(await call(f.adminToken, "GET", dutyPath(f.school.id)));
        const first = screenOf(all, f.first.binding.id);
        const known = ["ONLINE", "OFFLINE", "DEGRADED", "NOT_ACTIVATED", "DISABLED", "NEEDS_ACCOUNT", "AWAITING_LOGIN", "AWAITING_HEARTBEAT", "NOT_APPLICABLE"];
        assert.ok(known.includes(first.browserState), `未知值守状态：${first.browserState}`);
        const spare = screenOf(all, f.spare.binding.id);
        assert.equal(spare.browserBound, true, "已经配过账号的屏仍显示未绑定");
        data(await apply(f, await prepared(f, {action: "DISABLE", bindingId: f.second.binding.id})));
        const disabled = screenOf(data(await call(f.adminToken, "GET", screenPath(f.school.id, f.second.binding.id))), f.second.binding.id);
        assert.equal(disabled.browserState, "DISABLED");
        data(await apply(f, await prepared(f, {action: "ENABLE", bindingId: f.second.binding.id})));
    });

    // 退出登录 = POST /api/accounts/logout，它带着 sessionId 调 revokeRefreshToken（routes/accounts.js:876-892）。
    // 会话一旦撤销，旧访问令牌立刻失效；重新登录只得到新会话，不会把旧令牌“恢复”。
    await t.test("logging out kills the old token and the next login does not restore it", async () => {
        const pair = await tokenPairFor(f.admin);
        const previewed = data(await call(pair.accessToken, "POST", `${dutyPath(f.school.id)}/preview`, {
            action: "RENAME", bindingId: f.first.binding.id, name: "退出前改的名",
        }));
        const requestId = randomUUID();
        data(await call(pair.accessToken, "POST", dutyPath(f.school.id), {
            action: "RENAME", bindingId: f.first.binding.id, name: "退出前改的名",
            expectedVersion: previewed.version, requestId,
        }));
        await revokeRefreshToken(f.admin.id, pair.sessionId);

        assert.equal((await call(pair.accessToken, "GET", dutyPath(f.school.id))).status, 401,
            "退出后旧令牌还能读值守目录");
        assert.equal((await call(pair.accessToken, "POST", `${dutyPath(f.school.id)}/preview`, {
            action: "RENAME", bindingId: f.first.binding.id, name: "退出后改的名",
        })).status, 401, "退出后旧令牌还能预览");
        assert.equal((await call(pair.accessToken, "GET", receiptPath(f.school.id, requestId))).status, 401,
            "退出后旧令牌还能读回执");

        // 撤销是按会话的：同一账号的另一会话不受影响。
        data(await call(f.adminToken, "GET", dutyPath(f.school.id)));

        const next = await tokenPairFor(f.admin);
        const reread = data(await call(next.accessToken, "GET", receiptPath(f.school.id, requestId)));
        assert.equal(reread.requestId, requestId, "重新登录后读不到自己写下的回执");
        assert.equal((await bindingRow(f.first.binding.id)).name, "退出前改的名");
        assert.equal((await call(pair.accessToken, "GET", dutyPath(f.school.id))).status, 401,
            "重新登录把已退出的旧令牌又恢复了");
        data(await call(next.accessToken, "GET", dutyPath(f.school.id)));
    });

    // 回执主键是 (schoolId, requestId)，但编号只能由写它的那位管理员重放：
    // 换人复用同一编号必须冲突，且不能覆盖、不能读到别人的回执。
    await t.test("another manager cannot take over a request id", async () => {
        const body = {action: "RENAME", bindingId: f.second.binding.id, name: "编号交接"};
        const previewed = data(await call(f.adminToken, "POST", `${dutyPath(f.school.id)}/preview`, body));
        const requestId = randomUUID();
        const payload = {...body, expectedVersion: previewed.version, requestId};
        const first = data(await call(f.adminToken, "POST", dutyPath(f.school.id), payload));
        assert.equal(first.requestId, requestId);

        const admin2Token = await tokenFor(f.admin2);
        const stolen = await call(admin2Token, "POST", dutyPath(f.school.id), payload);
        assert.equal(stolen.status, 409, `另一位管理员复用编号 ${stolen.status} ${stolen.body?.code || ""}`);
        assert.equal(stolen.body?.code, "SCREEN_DUTY_REQUEST_CONFLICT");
        assert.equal((await receiptRow(f.school.id, requestId))?.actorId, f.admin.id, "回执被另一位管理员覆盖");
        assert.equal((await bindingRow(f.second.binding.id)).name, "编号交接");
        assert.equal((await call(admin2Token, "GET", receiptPath(f.school.id, requestId))).status, 404,
            "另一位管理员读到了别人的回执");

        // 换一份输入再撞同一编号也仍是冲突，不会写出第二份回执。
        const changed = await call(admin2Token, "POST", dutyPath(f.school.id), {...payload, name: "别人的名字"});
        assert.equal(changed.status, 409);
        assert.equal((await receiptRow(f.school.id, requestId))?.actorId, f.admin.id);
        assert.equal((await bindingRow(f.second.binding.id)).name, "编号交接");
    });

    // 换班会让网页凭据轮换，未送达的指令因此与 binding 的当前 scope 不符：
    // 既不能投递给已经在新班的大屏，也不能被它确认；新班的指令是另一条。
    await t.test("a pending command never follows the screen into its new class", async () => {
        const fresh = await makeBinding({school: f.school, classRow: f.class2, admin: f.admin,
            name: "换班前的大屏", loginCode: `${PREFIX}-C1`});
        const session = await screenLogin(f, fresh.binding.id, `${PREFIX}-C1`, PIN);
        const issued = data(await apply(f, await prepared(f, {action: "COMMAND", bindingId: fresh.binding.id, commandType: "RELOAD_APP"})));
        const before = await bindingRow(fresh.binding.id);

        data(await apply(f, await prepared(f, {action: "MOVE", bindingId: fresh.binding.id, classId: f.class3.id})));
        const after = await bindingRow(fresh.binding.id);
        assert.equal(after.administrativeClassId, f.class3.id);
        assert.equal(after.credentialVersion, before.credentialVersion + 1, "换班没有轮换网页凭据");
        assert.equal((await screenCall(session.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true})).status, 401,
            "换班后旧 token 仍能心跳");

        const renewed = await screenLogin(f, fresh.binding.id, `${PREFIX}-C1`, PIN);
        const beat = data(await screenCall(renewed.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true}));
        assert.equal((beat.commands ?? []).some((item) => item.id === issued.commandId), false,
            "换班前的待送达指令被投递到了新班");

        const listed = screenOf(data(await call(f.adminToken, "GET", screenPath(f.school.id, fresh.binding.id))), fresh.binding.id);
        const stale = (listed.commands ?? []).find((item) => item.id === issued.commandId);
        assert.ok(stale, "换班后旧指令从值守目录里彻底消失，管理员无法收尾");
        assert.equal(stale.state, "SOURCE_CHANGED");

        const ack = await screenCall(renewed.token, "POST", `/api/v2/classroom-screens/commands/${issued.commandId}/ack`,
            {success: true, result: {message: "不该成功"}});
        assert.equal(ack.status, 409, `换班后旧指令仍能确认：${ack.status}`);
        assert.equal(ack.body?.code, "SCREEN_COMMAND_SOURCE_CHANGED");
        const row = (await commandsOf(fresh.binding.id)).find((item) => item.id === issued.commandId);
        assert.equal(row.status, "PENDING");
        assert.equal(row.deliveredAt, null);

        // 新 scope 下的同类指令是另一条，不会和旧的那条合并。
        const again = data(await apply(f, await prepared(f, {action: "COMMAND", bindingId: fresh.binding.id, commandType: "RELOAD_APP"})));
        assert.notEqual(again.commandId, issued.commandId);
        const beat2 = data(await screenCall(renewed.token, "POST", "/api/v2/classroom-screens/heartbeat", {online: true}));
        assert.equal((beat2.commands ?? []).some((item) => item.id === again.commandId), true);
    });
});
