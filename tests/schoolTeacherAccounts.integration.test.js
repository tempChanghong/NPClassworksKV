/**
 * 本校教师账号（/api/v2/admin/schools/:schoolId/teacher-accounts）真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「谁能办、能办到什么程度、办完以后旧凭据是否真的失效、回执归谁」钉在数据库上，
 * 而不是只对服务函数做单元测试。所有断言都走真实 HTTP，登录/刷新令牌也走真实路由。
 *
 * 运行（隔离库）：
 *   $env:DATABASE_URL='postgresql://…/teacher_accounts_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   node tests/schoolTeacherAccounts.integration.test.js
 *
 * 约定：本文件不输出、不截图任何 PIN；断言只比较「成功/失败」与结构，不打印请求体。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import bcrypt from "bcrypt";
import express from "express";

import academicAdminRouter from "../routes/v2/academic-admin.js";
import academicMeRouter from "../routes/v2/academic-me.js";
import accountsRouter from "../routes/accounts.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {
    localProviderId,
    normalizeLocalUsername,
    normalizeSchoolCode,
} from "../domain/localAccount.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const skip = enabled ? false : "需要 RUN_DATABASE_TESTS=true 与隔离数据库";

const PREFIX = `TA${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const PIN = "482915";
const NEW_PIN = "739164";
const SHARED_PASSWORD = "shared-classroom-password";

let server = null;
let origin = "";

/* ------------------------------------------------------------------ HTTP */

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

function data(response) {
    assert.equal(response.status >= 200 && response.status < 300, true,
        `预期成功，实际 ${response.status} ${response.body?.code || ""} ${response.body?.message || ""}`);
    assert.equal(response.body?.success, true, "响应缺少 success:true 信封");
    return response.body.data;
}

function failure(response, status, code) {
    assert.equal(response.status, status,
        `预期 ${status}，实际 ${response.status} ${response.body?.code || ""} ${response.body?.message || ""}`);
    assert.equal(response.body?.success, false, "失败响应缺少 success:false 信封");
    if (code) assert.equal(response.body?.code, code, `错误码不符：${response.body?.code}`);
    return response.body;
}

const accountPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/teacher-accounts`;
const receiptPath = (schoolId, requestId) =>
    `/api/v2/admin/schools/${schoolId}/teacher-accounts/receipts/${requestId}`;

/** 递归检查回执/账号回包：不得出现任何 PIN、哈希或凭据派生值。 */
function assertNoSecrets(value, where = "payload") {
    const seen = new Set();
    const walk = (node, path) => {
        if (node === null || node === undefined) return;
        if (typeof node === "string") {
            assert.notEqual(node, PIN, `${path} 泄露了 PIN`);
            assert.notEqual(node, NEW_PIN, `${path} 泄露了新 PIN`);
            assert.notEqual(node, SHARED_PASSWORD, `${path} 泄露了共享口令`);
            assert.equal(/^\$2[aby]\$/.test(node), false, `${path} 泄露了 bcrypt 哈希`);
            return;
        }
        if (typeof node !== "object") return;
        if (seen.has(node)) return;
        seen.add(node);
        for (const [key, child] of Object.entries(node)) {
            assert.equal(/pin|password|hash|secret|verifier/i.test(key), false,
                `${path}.${key} 不应出现在回执里`);
            walk(child, `${path}.${key}`);
        }
    };
    walk(value, `${where}`);
}

/* --------------------------------------------------------------- fixtures */

async function makeSchool({suffix, mode = "LOCAL_PIN", sharedPassword = null, allowOAuth = false}) {
    const code = `${PREFIX}${suffix}`;
    const school = await prisma.school.create({
        data: {
            code,
            name: `教师账号测试学校 ${suffix}`,
            teacherAuthMode: mode,
            allowOAuthTeacherLogin: allowOAuth,
            ...(sharedPassword ? {teacherSharedPasswordHash: await bcrypt.hash(sharedPassword, 10)} : {}),
        },
    });
    return school;
}

async function makeTerm(school, {status = "ACTIVE", year = 2099, semester = 1} = {}) {
    return prisma.academicTerm.create({
        data: {schoolId: school.id, name: `${school.code} 学期`, academicYear: year, semester, status},
    });
}

async function makeAdmin(school) {
    const account = await prisma.account.create({
        data: {provider: "school-local", providerId: localProviderId(school.code, `admin-${randomUUID().slice(0, 6)}`),
            name: "学校管理员", localUsername: `admin-${randomUUID().slice(0, 6)}`},
    });
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "ADMIN"}});
    const tokens = await generateTokenPair(account);
    return {account, token: tokens.accessToken, refresh: tokens.refreshToken};
}

async function makeTeacher(school, {username, name = "测试教师", disabled = false, login = false, pin = PIN} = {}) {
    const normalized = normalizeLocalUsername(username);
    const account = await prisma.account.create({
        data: {
            provider: "school-local",
            providerId: localProviderId(school.code, normalized),
            localUsername: normalized,
            name,
            localPasswordHash: await bcrypt.hash(pin, 10),
            localDisabled: disabled,
        },
    });
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "VIEWER"}});
    if (!login) return {account, token: null, refresh: null, username: normalized};
    const tokens = await generateTokenPair(account);
    return {account, token: tokens.accessToken, refresh: tokens.refreshToken, username: normalized};
}

/** 给教师挂一条真实任课，用来验证「有任课的账号不能随便消失」与总览待办。 */
async function attachTeaching(school, teacher, suffix = "A") {
    const term = await makeTerm(school, {year: 2098, semester: suffix.charCodeAt(0) - 64});
    const grade = await prisma.grade.create({
        data: {termId: term.id, code: `G${suffix}`, name: `高一（${suffix}）`, sortOrder: 1},
    });
    const subject = await prisma.subject.create({
        data: {schoolId: school.id, code: `SUB${suffix}`, name: `科目${suffix}`, category: "CORE"},
    });
    const workspace = await prisma.workspace.create({
        data: {termId: term.id, gradeId: grade.id, code: `C${suffix}`, name: `高一（${suffix}）班`,
            type: "ADMIN_CLASS", isStudentSelectable: true},
    });
    const assignment = await prisma.teachingAssignment.create({
        data: {workspaceId: workspace.id, subjectId: subject.id, accountId: teacher.account.id, position: "PRIMARY"},
    });
    // 旧网页给教师派课时同时建立空间成员关系，这里照抄，才能验证「停用不动成员关系」。
    const membership = await prisma.workspaceMember.upsert({
        where: {workspaceId_accountId: {workspaceId: workspace.id, accountId: teacher.account.id}},
        update: {},
        create: {workspaceId: workspace.id, accountId: teacher.account.id, role: "TEACHER"},
    });
    return {term, grade, subject, workspace, assignment, membership};
}

async function makeDuty(school, teacher, term) {
    const grade = await prisma.grade.create({
        data: {termId: term.id, code: `DG${randomUUID().slice(0, 4)}`, name: "职责年级", sortOrder: 2},
    });
    return prisma.gradeLeadership.create({
        data: {gradeId: grade.id, accountId: teacher.account.id, position: "PRIMARY"},
    });
}

async function login(school, username, password) {
    return call(null, "POST", "/api/accounts/local/login", {
        schoolCode: school.code, username, password,
    });
}

/** 探针：产品未接入时给出可执行的中文提示，而不是一堆 404 断言噪音。 */
async function requireApi(schoolId, token) {
    const probe = await call(token, "GET", accountPath(schoolId));
    if (probe.status === 404) {
        throw new Error(
            "teacher-accounts 接口尚未接入：GET 返回 404。"
            + "请在 routes/v2/academic-admin.js 挂载 /schools/:schoolId/teacher-accounts（GET/POST、PATCH /:accountId、GET /receipts/:requestId）后重跑本文件。",
        );
    }
    assert.equal(probe.status, 200, `教师账号目录不可用：${probe.status} ${probe.body?.code || ""}`);
}

/* ---------------------------------------------------------------- 全局钩子 */

test.before(async () => {
    const app = express();
    app.use(express.json({limit: "2mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use("/api/v2/me", academicMeRouter);
    app.use("/api/accounts", accountsRouter);
    app.use(errorHandler);
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    // 目录回执里的 adminUrl 来自 FRONTEND_URL；给它一个确定的 https 站点，才能钉住宿主与路径契约。
    process.env.FRONTEND_URL = "https://school.example.test/";
    if (!enabled) return;
    const probeSchool = await makeSchool({suffix: "PROBE"});
    const probeAdmin = await makeAdmin(probeSchool);
    await requireApi(probeSchool.id, probeAdmin.token);
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (!enabled) return;
    const schools = await prisma.school.findMany({
        where: {code: {startsWith: PREFIX}}, select: {id: true},
    });
    if (schools.length) {
        // 新表随产品落地，名字可能不同；探不到就跳过（隔离库随后整体删除）。
        for (const table of ["SchoolTeacherAccountReceipt"]) {
            try {
                await prisma.$executeRawUnsafe(
                    `DELETE FROM "${table}" WHERE "schoolId" IN (SELECT id FROM "School" WHERE code LIKE $1)`,
                    `${PREFIX}%`,
                );
            } catch {
                // ignore missing table
            }
        }
        await prisma.auditLog.deleteMany({where: {schoolId: {in: schools.map((row) => row.id)}}});
        await prisma.school.deleteMany({where: {id: {in: schools.map((row) => row.id)}}});
    }
    await prisma.account.deleteMany({
        where: {provider: "school-local", providerId: {startsWith: `${PREFIX}`}},
    });
});

/* ------------------------------------------------------------------- 用例 */

test("the catalog reports the school auth mode, active term and its teachers", {skip}, async () => {
    const school = await makeSchool({suffix: "CAT"});
    const term = await makeTerm(school);
    const admin = await makeAdmin(school);
    const teacher = await makeTeacher(school, {username: "cat-teacher", name: "目录教师"});

    const catalog = data(await call(admin.token, "GET", accountPath(school.id)));

    assert.equal(catalog.schoolId, school.id);
    assert.equal(catalog.mode, "LOCAL_PIN");
    assert.equal(catalog.activeTermId, term.id);
    assert.equal(typeof catalog.adminUrl, "string", `adminUrl 应为字符串，实际 ${JSON.stringify(catalog.adminUrl)}`);
    assert.ok(catalog.adminUrl.endsWith("/classworks-admin"), `adminUrl 应指向网页学校管理，实际 ${catalog.adminUrl}`);
    const entry = catalog.accounts.find((row) => row.id === teacher.account.id);
    assert.ok(entry, "目录里应出现本校教师");
    assert.equal(entry.username, "cat-teacher");
    assert.equal(entry.disabled, false);
    assert.equal(entry.lastLoginAt, null);
    assert.equal(typeof entry.version, "string");
    assert.deepEqual(entry.assignments, []);
    assert.deepEqual(entry.duties, []);
    assertNoSecrets(catalog, "catalog");
});

test("creating a teacher returns a receipt, a VIEWER membership and no credential material", {skip}, async () => {
    const school = await makeSchool({suffix: "CREATE"});
    const admin = await makeAdmin(school);
    const requestId = randomUUID();

    const response = await call(admin.token, "POST", accountPath(school.id), {
        requestId, expectedMode: "LOCAL_PIN", name: " 新来教师 ", username: "New.Teacher", pin: PIN,
    });
    assert.equal(response.status, 201, `创建应返回 201，实际 ${response.status}`);
    const receipt = data(response);
    assert.equal(receipt.requestId, requestId);
    assert.equal(receipt.action, "CREATE");
    assert.equal(receipt.account.username, "new.teacher", "短账号应小写归一");
    assert.equal(receipt.account.name, "新来教师");
    assertNoSecrets(receipt, "createReceipt");

    const stored = await prisma.account.findUnique({where: {id: receipt.account.id}});
    assert.equal(stored.provider, "school-local");
    assert.equal(stored.providerId, localProviderId(school.code, "new.teacher"));
    assert.ok(stored.localPasswordHash, "本校 PIN 模式下必须落 PIN 哈希");
    const membership = await prisma.schoolMember.findUnique({
        where: {schoolId_accountId: {schoolId: school.id, accountId: stored.id}},
    });
    assert.equal(membership.role, "VIEWER", "建号只能建普通 VIEWER 成员");

    const replay = await call(admin.token, "GET", receiptPath(school.id, requestId));
    const replayed = data(replay);
    assert.equal(replayed.requestId, requestId);
    assert.equal(replayed.action, "CREATE");
    assert.equal(replayed.account.id, receipt.account.id);
    assertNoSecrets(replayed, "replayedReceipt");
});

test("a duplicate username is refused and never overwrites the existing account", {skip}, async () => {
    const school = await makeSchool({suffix: "DUP"});
    const admin = await makeAdmin(school);
    const first = await makeTeacher(school, {username: "dup-teacher", name: "原教师"});
    const before = await prisma.account.findUnique({where: {id: first.account.id}});

    const response = await call(admin.token, "POST", accountPath(school.id), {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", name: "冒名教师", username: "DUP-TEACHER", pin: PIN,
    });
    failure(response, 409, "TEACHER_USERNAME_EXISTS");

    const after = await prisma.account.findUnique({where: {id: first.account.id}});
    assert.equal(after.name, before.name);
    assert.equal(after.localPasswordHash, before.localPasswordHash);
    assert.equal(after.localUsername, before.localUsername);
    const count = await prisma.account.count({
        where: {provider: "school-local", providerId: localProviderId(school.code, "dup-teacher")},
    });
    assert.equal(count, 1);
});

test("a disabled account still owns its username", {skip}, async () => {
    const school = await makeSchool({suffix: "DUPDIS"});
    const admin = await makeAdmin(school);
    const teacher = await makeTeacher(school, {username: "gone-teacher", disabled: true});

    const response = await call(admin.token, "POST", accountPath(school.id), {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", name: "重名新教师", username: "gone-teacher", pin: PIN,
    });
    failure(response, 409, "TEACHER_USERNAME_EXISTS");
    const stored = await prisma.account.findUnique({where: {id: teacher.account.id}});
    assert.equal(stored.localDisabled, true, "旧账号保持停用，不能被新账号顶替");
    assert.equal(stored.name, teacher.account.name);
});

test("the same request id replays the original result for the same operator", {skip}, async () => {
    const school = await makeSchool({suffix: "REPLAY"});
    const admin = await makeAdmin(school);
    const requestId = randomUUID();
    const body = {requestId, expectedMode: "LOCAL_PIN", name: "重放教师", username: "replay-teacher", pin: PIN, requestPinDelivery: true};

    const first = await call(admin.token, "POST", accountPath(school.id), body);
    const created = data(first);
    assert.equal(created.pinApplied, true);
    const second = await call(admin.token, "POST", accountPath(school.id), {...body, pin: "046258"});
    const replayed = data(second);
    assert.equal(replayed.account.id, created.account.id);
    assert.equal(replayed.pinApplied, undefined);
    assert.equal(data(await call(admin.token, "GET", receiptPath(school.id, requestId))).pinApplied, undefined);
    assert.equal(replayed.requestId, requestId);
    const count = await prisma.account.count({
        where: {providerId: localProviderId(school.code, "replay-teacher")},
    });
    assert.equal(count, 1);
});

test("the same request id cannot be used to change the intent", {skip}, async () => {
    const school = await makeSchool({suffix: "INTENT"});
    const admin = await makeAdmin(school);
    const requestId = randomUUID();
    data(await call(admin.token, "POST", accountPath(school.id), {
        requestId, expectedMode: "LOCAL_PIN", name: "第一位", username: "intent-one", pin: PIN,
    }));

    const conflict = await call(admin.token, "POST", accountPath(school.id), {
        requestId, expectedMode: "LOCAL_PIN", name: "第二位", username: "intent-two", pin: PIN,
    });
    failure(conflict, 409, "TEACHER_REQUEST_CONFLICT");
    const count = await prisma.account.count({
        where: {providerId: localProviderId(school.code, "intent-two")},
    });
    assert.equal(count, 0, "冲突请求不得落库");
});

test("two administrators racing the same username end with one account and one conflict", {skip}, async () => {
    const school = await makeSchool({suffix: "RACE"});
    const first = await makeAdmin(school);
    const second = await makeAdmin(school);
    const body = {expectedMode: "LOCAL_PIN", name: "竞争教师", username: "race-teacher", pin: PIN};

    const [a, b] = await Promise.all([
        call(first.token, "POST", accountPath(school.id), {...body, requestId: randomUUID()}),
        call(second.token, "POST", accountPath(school.id), {...body, requestId: randomUUID()}),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409], `两管理员竞争应一成一败，实际 ${statuses.join("/")}`);
    const conflict = a.status === 409 ? a : b;
    failure(conflict, 409, "TEACHER_USERNAME_EXISTS");
    const count = await prisma.account.count({
        where: {providerId: localProviderId(school.code, "race-teacher")},
    });
    assert.equal(count, 1);
});

test("a receipt is only visible to the operator who created it, never across schools", {skip}, async () => {
    const school = await makeSchool({suffix: "OWN"});
    const other = await makeSchool({suffix: "OWN2"});
    const owner = await makeAdmin(school);
    const colleague = await makeAdmin(school);
    const stranger = await makeAdmin(other);
    const requestId = randomUUID();
    data(await call(owner.token, "POST", accountPath(school.id), {
        requestId, expectedMode: "LOCAL_PIN", name: "归属教师", username: "own-teacher", pin: PIN,
    }));

    failure(await call(colleague.token, "GET", receiptPath(school.id, requestId)), 404, "TEACHER_RECEIPT_NOT_FOUND");
    failure(await call(stranger.token, "GET", receiptPath(other.id, requestId)), 404, "TEACHER_RECEIPT_NOT_FOUND");
    failure(await call(stranger.token, "GET", receiptPath(school.id, requestId)), 403, "SCHOOL_ADMIN_REQUIRED");
    const own = data(await call(owner.token, "GET", receiptPath(school.id, requestId)));
    assert.equal(own.action, "CREATE");
    assert.equal(own.account.username, "own-teacher");
    assertNoSecrets(own, "回执");
});

test("the same username may exist in two schools without leaking between them", {skip}, async () => {
    const left = await makeSchool({suffix: "L"});
    const right = await makeSchool({suffix: "R"});
    const leftAdmin = await makeAdmin(left);
    const rightAdmin = await makeAdmin(right);
    const username = "shared-name";

    const createdLeft = data(await call(leftAdmin.token, "POST", accountPath(left.id), {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", name: "左校教师", username, pin: PIN,
    }));
    const createdRight = data(await call(rightAdmin.token, "POST", accountPath(right.id), {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", name: "右校教师", username, pin: PIN,
    }));
    assert.notEqual(createdLeft.account.id, createdRight.account.id);

    const leftCatalog = data(await call(leftAdmin.token, "GET", accountPath(left.id)));
    assert.deepEqual(leftCatalog.accounts.map((row) => row.id), [createdLeft.account.id]);
    const rightCatalog = data(await call(rightAdmin.token, "GET", accountPath(right.id)));
    assert.deepEqual(rightCatalog.accounts.map((row) => row.id), [createdRight.account.id]);
});

test("a school without an active term can still create a teacher", {skip}, async () => {
    const school = await makeSchool({suffix: "NOTERM"});
    const admin = await makeAdmin(school);
    await makeTerm(school, {status: "ARCHIVED", year: 2097});

    const catalog = data(await call(admin.token, "GET", accountPath(school.id)));
    assert.equal(catalog.activeTermId, null);
    const created = data(await call(admin.token, "POST", accountPath(school.id), {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", name: "无学期教师", username: "noterm-teacher", pin: PIN,
    }));
    assert.equal(created.account.disabled, false);
    const loginResult = await login(school, "noterm-teacher", PIN);
    assert.equal(loginResult.status, 200, "建号不依赖当前学期，登录也不应依赖");
});

test("a stale account version is refused and every credential change moves it", {skip}, async () => {
    const school = await makeSchool({suffix: "VERSION"});
    const admin = await makeAdmin(school);
    const teacher = await makeTeacher(school, {username: "version-teacher"});

    const catalog = data(await call(admin.token, "GET", accountPath(school.id)));
    const row = catalog.accounts.find((item) => item.id === teacher.account.id);
    assert.ok(row, "刚建的教师应出现在目录里");

    failure(await call(admin.token, "PATCH", `${accountPath(school.id)}/${teacher.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: "0".repeat(64), action: "DISABLE",
    }), 409, "TEACHER_VERSION_CHANGED");
    assert.equal((await prisma.account.findUnique({where: {id: teacher.account.id}})).localDisabled, false,
        "版本不符时不得写入");

    const disabled = data(await call(admin.token, "PATCH", `${accountPath(school.id)}/${teacher.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: row.version, action: "DISABLE",
    }));
    assert.equal(disabled.account.disabled, true);
    assert.notEqual(disabled.account.version, row.version, "停用后版本必须变化（tokenVersion 递增）");

    failure(await call(admin.token, "PATCH", `${accountPath(school.id)}/${teacher.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: row.version, action: "RESTORE",
    }), 409, "TEACHER_VERSION_CHANGED");

    const restored = data(await call(admin.token, "PATCH", `${accountPath(school.id)}/${teacher.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: disabled.account.version, action: "RESTORE",
    }));
    assert.equal(restored.account.disabled, false);
    assert.notEqual(restored.account.version, disabled.account.version);
});

test("a stale expected mode is refused before anything is written", {skip}, async () => {
    const school = await makeSchool({suffix: "MODE"});
    const admin = await makeAdmin(school);

    failure(await call(admin.token, "POST", accountPath(school.id), {
        requestId: randomUUID(), expectedMode: "OAUTH_EMAIL", name: "模式教师", username: "mode-teacher", pin: PIN,
    }), 409, "TEACHER_MODE_CHANGED");
    const count = await prisma.account.count({
        where: {providerId: localProviderId(school.code, "mode-teacher")},
    });
    assert.equal(count, 0);
});

test("an OAuth-only school refuses local writes and personal PINs", {skip}, async () => {
    const school = await makeSchool({suffix: "OAUTH", mode: "OAUTH_EMAIL", allowOAuth: true});
    const admin = await makeAdmin(school);

    const created = await call(admin.token, "POST", accountPath(school.id), {
        requestId: randomUUID(), expectedMode: "OAUTH_EMAIL", name: "OAuth 教师", username: "oauth-teacher", pin: PIN,
    });
    failure(created, 409, "TEACHER_MODE_UNSUPPORTED");
    const count = await prisma.account.count({
        where: {providerId: localProviderId(school.code, "oauth-teacher")},
    });
    assert.equal(count, 0);
});

test("a shared-password school refuses a personal PIN but still accepts the account", {skip}, async () => {
    const school = await makeSchool({suffix: "SHARED", mode: "SHARED_PASSWORD", sharedPassword: SHARED_PASSWORD});
    const admin = await makeAdmin(school);

    const withPin = await call(admin.token, "POST", accountPath(school.id), {
        requestId: randomUUID(), expectedMode: "SHARED_PASSWORD", name: "共享教师", username: "shared-pin", pin: PIN,
    });
    failure(withPin, 422, "TEACHER_PIN_NOT_ALLOWED");

    const created = data(await call(admin.token, "POST", accountPath(school.id), {
        requestId: randomUUID(), expectedMode: "SHARED_PASSWORD", name: "共享教师", username: "shared-pin",
    }));
    const stored = await prisma.account.findUnique({where: {id: created.account.id}});
    assert.equal(stored.localPasswordHash, null, "共享口令模式不应落个人 PIN");

    const reset = await call(admin.token, "PATCH", `${accountPath(school.id)}/${stored.id}`, {
        requestId: randomUUID(), expectedMode: "SHARED_PASSWORD",
        expectedVersion: created.account.version, action: "RESET_PIN", pin: NEW_PIN,
    });
    failure(reset, 409, "TEACHER_MODE_UNSUPPORTED");
});

test("disabling a teacher kills its access token, refresh token and login, but keeps its identity", {skip}, async () => {
    const school = await makeSchool({suffix: "DIS"});
    const admin = await makeAdmin(school);
    const teacher = await makeTeacher(school, {username: "dis-teacher", login: true});
    const teaching = await attachTeaching(school, teacher, "D");

    const before = await call(teacher.token, "GET", "/api/v2/me/workspaces");
    assert.equal(before.status, 200, "停用前访问令牌应可用");

    const catalog = data(await call(admin.token, "GET", accountPath(school.id)));
    const entry = catalog.accounts.find((row) => row.id === teacher.account.id);
    const disabled = data(await call(admin.token, "PATCH", `${accountPath(school.id)}/${teacher.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: entry.version, action: "DISABLE",
    }));
    assert.equal(disabled.action, "DISABLE");
    assert.equal(disabled.account.disabled, true);
    assertNoSecrets(disabled, "disableReceipt");

    const afterAccess = await call(teacher.token, "GET", "/api/v2/me/workspaces");
    assert.equal(afterAccess.status, 401, "停用后旧访问令牌必须立即失效");
    const refreshed = await call(null, "POST", "/api/accounts/refresh", {refresh_token: teacher.refresh});
    assert.equal(refreshed.status, 401, "停用后刷新令牌必须失效");

    const denied = await login(school, "dis-teacher", PIN);
    assert.equal(denied.status, 403);
    assert.equal(denied.body?.code, "LOCAL_ACCOUNT_DISABLED");

    const stored = await prisma.account.findUnique({where: {id: teacher.account.id}});
    assert.equal(stored.id, teacher.account.id, "账号 ID 必须保持不变");
    assert.equal(stored.localDisabled, true);
    const membership = await prisma.workspaceMember.findUnique({
        where: {workspaceId_accountId: {workspaceId: teaching.workspace.id, accountId: stored.id}},
    });
    assert.ok(membership, "停用不得移除任课/成员关系");
    const assignment = await prisma.teachingAssignment.findUnique({where: {id: teaching.assignment.id}});
    assert.ok(assignment);
    const schoolMember = await prisma.schoolMember.findUnique({
        where: {schoolId_accountId: {schoolId: school.id, accountId: stored.id}},
    });
    assert.equal(schoolMember.role, "VIEWER");
});

test("resetting a PIN drops the old PIN and every session issued for it", {skip}, async () => {
    const school = await makeSchool({suffix: "PIN"});
    const admin = await makeAdmin(school);
    const teacher = await makeTeacher(school, {username: "pin-teacher", login: true});
    const duty = await makeDuty(school, teacher, await makeTerm(school, {year: 2096, semester: 3}));

    const catalog = data(await call(admin.token, "GET", accountPath(school.id)));
    const entry = catalog.accounts.find((row) => row.id === teacher.account.id);

    const reset = data(await call(admin.token, "PATCH", `${accountPath(school.id)}/${teacher.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: entry.version,
        action: "RESET_PIN", pin: NEW_PIN,
    }));
    assert.equal(reset.action, "RESET_PIN");
    assertNoSecrets(reset, "resetReceipt");

    assert.equal((await login(school, "pin-teacher", PIN)).status, 401, "旧 PIN 必须立即失效");
    const fresh = await login(school, "pin-teacher", NEW_PIN);
    assert.equal(fresh.status, 200, "新 PIN 应可登录");
    assert.equal((await call(teacher.token, "GET", "/api/v2/me/workspaces")).status, 401,
        "重置后旧访问令牌必须失效");

    const stored = await prisma.account.findUnique({where: {id: teacher.account.id}});
    assert.equal(stored.id, teacher.account.id);
    const dutyRow = await prisma.gradeLeadership.findUnique({where: {id: duty.id}});
    assert.ok(dutyRow, "重置 PIN 不得影响职责");
});

test("restoring a disabled teacher does not revive the old sessions", {skip}, async () => {
    const school = await makeSchool({suffix: "RESTORE"});
    const admin = await makeAdmin(school);
    const teacher = await makeTeacher(school, {username: "restore-teacher", login: true});

    const catalog = data(await call(admin.token, "GET", accountPath(school.id)));
    const entry = catalog.accounts.find((row) => row.id === teacher.account.id);
    data(await call(admin.token, "PATCH", `${accountPath(school.id)}/${teacher.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: entry.version, action: "DISABLE",
    }));

    const disabledCatalog = data(await call(admin.token, "GET", accountPath(school.id)));
    const disabledEntry = disabledCatalog.accounts.find((row) => row.id === teacher.account.id);
    assert.equal(disabledEntry.disabled, true);
    const restored = data(await call(admin.token, "PATCH", `${accountPath(school.id)}/${teacher.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: disabledEntry.version, action: "RESTORE",
    }));
    assert.equal(restored.account.disabled, false);

    assert.equal((await call(teacher.token, "GET", "/api/v2/me/workspaces")).status, 401,
        "恢复不得复活停用前的会话");
    assert.equal((await call(null, "POST", "/api/accounts/refresh", {refresh_token: teacher.refresh})).status, 401);
    const relogin = await login(school, "restore-teacher", PIN);
    assert.equal(relogin.status, 200, "恢复后应能用原 PIN 重新登录");
});

test("school administrators and owners are never reachable through this entry", {skip}, async () => {
    const school = await makeSchool({suffix: "ADMIN"});
    const admin = await makeAdmin(school);
    const owner = await prisma.account.create({
        data: {provider: "school-local", providerId: localProviderId(school.code, "owner-target"),
            localUsername: "owner-target", name: "学校所有者", localPasswordHash: await bcrypt.hash(PIN, 10)},
    });
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: owner.id, role: "OWNER"}});

    const catalog = data(await call(admin.token, "GET", accountPath(school.id)));
    const versions = new Map(catalog.accounts.map((row) => [row.id, row.version]));
    const ownerRow = catalog.accounts.find((row) => row.id === owner.id);
    const expectedVersion = ownerRow?.version || "0".repeat(64);

    for (const target of [owner.id, admin.account.id]) {
        failure(await call(admin.token, "PATCH", `${accountPath(school.id)}/${target}`, {
            requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion, action: "DISABLE",
        }), 404, "TEACHER_ACCOUNT_NOT_FOUND");
    }
    const ownerAfter = await prisma.account.findUnique({where: {id: owner.id}});
    assert.equal(ownerAfter.localDisabled, false, "不得停用学校所有者");
});

test("a teacher who left the school cannot be managed through this entry", {skip}, async () => {
    const school = await makeSchool({suffix: "LEFT"});
    const other = await makeSchool({suffix: "LEFT2"});
    const admin = await makeAdmin(school);
    const foreign = await makeTeacher(other, {username: "foreign-teacher"});

    failure(await call(admin.token, "PATCH", `${accountPath(school.id)}/${foreign.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: "0".repeat(64), action: "DISABLE",
    }), 404, "TEACHER_ACCOUNT_NOT_FOUND");
    const stored = await prisma.account.findUnique({where: {id: foreign.account.id}});
    assert.equal(stored.localDisabled, false);
});

test("only a real login clears the first-login duty, and only with the negotiated action", {skip}, async () => {
    const school = await makeSchool({suffix: "FIRST"});
    const admin = await makeAdmin(school);
    const teacher = await makeTeacher(school, {username: "first-teacher"});
    await attachTeaching(school, teacher, "F");

    // 只有 ACCOUNT 来源的待办属于这个入口；TEACHING/师生权限类诊断带同一个 accountId 时仍归网页。
    const accountTasks = (payload) => (payload.body?.data?.tasks || [])
        .filter((task) => task.source === "ACCOUNT" && task.accountId === teacher.account.id);

    const plain = await call(admin.token, "GET",
        `/api/v2/admin/schools/${school.id}/management-overview/current?staffActions=1`);
    const plainTasks = accountTasks(plain);
    assert.ok(plainTasks.length > 0, "从未登录且有任课的教师应出现在待办里");
    assert.equal(plainTasks.every((task) => task.action === "OPEN_WEB"), true,
        "未协商 teacherAccountActions 时必须保持 OPEN_WEB（旧 Console 严格枚举）");

    const negotiated = await call(admin.token, "GET",
        `/api/v2/admin/schools/${school.id}/management-overview/current?staffActions=1&teacherAccountActions=1`);
    const negotiatedTasks = accountTasks(negotiated);
    assert.ok(negotiatedTasks.length > 0);
    assert.equal(negotiatedTasks.every((task) => task.action === "OPEN_TEACHER_ACCOUNT"), true,
        `协商后应派 OPEN_TEACHER_ACCOUNT，实际 ${negotiatedTasks.map((task) => task.action).join(",")}`);
    assert.equal((negotiated.body?.data?.tasks || []).filter((task) => task.source === "TEACHING")
        .every((task) => task.action === "OPEN_WEB"), true,
    "教师账号协商不能顺手改掉教学关系类待办的派发");

    const loginResult = await login(school, "first-teacher", PIN);
    assert.equal(loginResult.status, 200);

    const after = await call(admin.token, "GET",
        `/api/v2/admin/schools/${school.id}/management-overview/current?staffActions=1&teacherAccountActions=1`);
    const afterTasks = accountTasks(after);
    assert.deepEqual(afterTasks, [], "只有真实登录能清除首次登录待办");
    const stored = await prisma.account.findUnique({where: {id: teacher.account.id}});
    assert.ok(stored.lastLoginAt, "登录应记录 lastLoginAt");
});

test("accounts created by the old import stay manageable without a receipt", {skip}, async () => {
    const school = await makeSchool({suffix: "OLD"});
    const admin = await makeAdmin(school);
    const imported = await makeTeacher(school, {username: "imported-teacher", name: "导入教师"});

    const catalog = data(await call(admin.token, "GET", accountPath(school.id)));
    const entry = catalog.accounts.find((row) => row.id === imported.account.id);
    assert.ok(entry, "旧导入/旧网页建的账号必须出现在新目录里");

    const disabled = data(await call(admin.token, "PATCH", `${accountPath(school.id)}/${imported.account.id}`, {
        requestId: randomUUID(), expectedMode: "LOCAL_PIN", expectedVersion: entry.version, action: "DISABLE",
    }));
    assert.equal(disabled.account.disabled, true);
    const legacyView = await prisma.account.findMany({
        where: {provider: "school-local", providerId: localProviderId(school.code, "imported-teacher")},
        select: {id: true, localDisabled: true},
    });
    assert.deepEqual(legacyView, [{id: imported.account.id, localDisabled: true}],
        "旧读路径（/local-accounts 同一数据源）必须看到同一结果");
});
