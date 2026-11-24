/**
 * 学校管理账号与权限交接（/api/v2/admin/schools/:schoolId/management-accounts）真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「谁能不能改谁的管理权」钉在数据库上——只有本校 OWNER 能授予/撤销管理权（含 ADMIN）、
 * 设置其他管理账号的登录与 PIN；短名归一化后的重复；跨校账号不得被拉进来；最后一位
 * 「已验证可登录」的 OWNER 必须在接任者用真实凭据重新登录后才退得掉；并发交接不会留下零 OWNER；
 * 旧网页成员入口与本地管理员入口不能绕过这些边界。
 *
 * 权限 epoch：授权写入 SchoolManagementAuthority 的 adminEpoch/ownerEpoch，登录写入
 * SchoolManagementLogin.grants 快照。只有「快照里的 epoch 与当前一致」的会话才算已验证，
 * 所以「先授权、后登录」的接任者不会被提前当成已验证。
 *
 * 运行（隔离库）：
 *   $env:DATABASE_URL='postgresql://…/npclassworks_test_management'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/schoolManagementAccounts.integration.test.js
 *
 * 约定：不打印、不落盘任何 PIN；断言只比较状态、结构与数据库行，不打印请求体。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import express from "express";

import academicAdminRouter from "../routes/v2/academic-admin.js";
import accountsRouter from "../routes/accounts.js";
import academicMeRouter from "../routes/v2/academic-me.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {localProviderId, normalizeLocalUsername} from "../domain/localAccount.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const PREFIX = `MG${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const PIN = "482915";
const NEW_PIN = "739164";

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

function assertNoSecrets(value, where = "payload") {
    const seen = new Set();
    const walk = (node, path) => {
        if (node === null || node === undefined) return;
        if (typeof node === "string") {
            assert.notEqual(node, PIN, `${path} 泄露了 PIN`);
            assert.notEqual(node, NEW_PIN, `${path} 泄露了新 PIN`);
            assert.equal(/^\$2[aby]\$/.test(node), false, `${path} 泄露了 bcrypt 哈希`);
            return;
        }
        if (typeof node !== "object") return;
        if (seen.has(node)) return;
        seen.add(node);
        for (const [key, child] of Object.entries(node)) {
            const allowed = /^(hasPersonalPin|needsPin|pinSet)$/.test(key) && typeof child === "boolean";
            if (!allowed) {
                assert.equal(/pin|password|hash|secret/i.test(key), false, `${path}.${key} 不应出现在响应里`);
            }
            walk(child, `${path}.${key}`);
        }
    };
    walk(value, where);
}

const schoolBase = (schoolId) => `/api/v2/admin/schools/${schoolId}`;
const accountsPath = (schoolId) => `${schoolBase(schoolId)}/management-accounts`;
const previewPath = (schoolId) => `${accountsPath(schoolId)}/preview`;
const requestPath = (schoolId, requestId) => `${accountsPath(schoolId)}/requests/${requestId}`;
const memberPath = (schoolId) => `${schoolBase(schoolId)}/members`;
const memberTargetPath = (schoolId, accountId) => `${memberPath(schoolId)}/${accountId}`;
const localAccountPath = (schoolId, accountId) => `${schoolBase(schoolId)}/local-accounts/${accountId}`;

/** 账号 id 在目录里叫 id；兼容 accountId 形态，避免契约字段名微调就红。 */
const accountKey = (row) => row?.accountId ?? row?.id ?? row?.account?.id ?? null;

/* --------------------------------------------------------------- fixtures */

async function makeSchool({suffix, mode = "LOCAL_PIN"}) {
    return prisma.school.create({
        data: {code: `${PREFIX}${suffix}`, name: `管理账号测试学校 ${suffix}`, teacherAuthMode: mode},
    });
}

async function makeAccount(school, {role = "VIEWER", name = "管理账号", provider = "school-local", login = true, username} = {}) {
    const normalized = normalizeLocalUsername(username ?? `acct-${randomUUID().slice(0, 6)}`);
    const account = provider === "school-local"
        ? await prisma.account.create({
            data: {
                provider: "school-local",
                providerId: localProviderId(school.code, normalized),
                localUsername: normalized,
                name,
            },
        })
        : await prisma.account.create({
            data: {provider, providerId: `${provider}-${randomUUID()}`, name, email: `${PREFIX.toLowerCase()}-${randomUUID()}@example.test`},
        });
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
    if (!login) return {account, username: normalized, token: null};
    const tokens = await generateTokenPair(account);
    return {account, username: normalized, token: tokens.accessToken, refresh: tokens.refreshToken};
}

const ownerCount = (schoolId) => prisma.schoolMember.count({where: {schoolId, role: "OWNER"}});

async function membershipRole(schoolId, accountId) {
    const row = await prisma.schoolMember.findUnique({where: {schoolId_accountId: {schoolId, accountId}}});
    return row?.role ?? null;
}

/** 真实本地登录：会写 AccountSession 与 SchoolManagementLogin 的 grants 快照。 */
async function localLogin(school, username, pin) {
    return call(null, "POST", "/api/accounts/local/login", {schoolCode: school.code, username, password: pin});
}

/** 夹具复位：把角色写回期望值，并清掉 epoch 行，避免后续用例被历史 epoch 卡住。 */
async function resetRoles(schoolId, roles) {
    for (const [accountId, role] of Object.entries(roles)) {
        await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId, accountId}}, data: {role}});
    }
    await prisma.$executeRaw`DELETE FROM "SchoolManagementAuthority" WHERE "schoolId"=${schoolId}`;
}

/* -------------------------------------------------------------- bootstrap */

test.before(async () => {
    if (!enabled) {
        return;
    }
    process.env.FRONTEND_URL = process.env.FRONTEND_URL || "https://school.example.test/";
    const app = express();
    app.use(express.json({limit: "2mb"}));
    app.use("/api/accounts", accountsRouter);
    app.use("/api/v2/admin", academicAdminRouter);
    app.use("/api/v2/me", academicMeRouter);
    app.use(errorHandler);
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", () => {
            origin = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});

test.after(async () => {
    if (!enabled) return;
    if (server) await new Promise((resolve) => server.close(resolve));
    await prisma.school.deleteMany({where: {code: {startsWith: PREFIX}}});
    await prisma.account.deleteMany({where: {OR: [
        {providerId: {startsWith: PREFIX}},
        {providerId: {startsWith: PREFIX.toLowerCase()}},
    ]}});
});

test("学校管理账号与权限交接", async (t) => {
    if (!enabled) {
        t.skip("需要 RUN_DATABASE_TESTS=true 与隔离数据库");
        return;
    }

    /* ------------------------------------------------------------ 夹具 */

    const school = await makeSchool({suffix: "A"});
    const other = await makeSchool({suffix: "B"});
    const owner = await makeAccount(school, {role: "OWNER", name: "管理账号 所有者", username: "owner-one"});
    const admin = await makeAccount(school, {role: "ADMIN", name: "管理账号 管理员", username: "admin-two"});
    const viewer = await makeAccount(school, {role: "VIEWER", name: "管理账号 教师", username: "viewer-three"});
    const outsider = await makeAccount(other, {role: "ADMIN", name: "管理账号 外校", username: "outside-four"});
    const oauth = await makeAccount(school, {role: "VIEWER", name: "管理账号 OAuth", provider: "hly"});

    const list = async (token = owner.token) => call(token, "GET", accountsPath(school.id));
    const find = (rows, accountId) => rows.find((row) => accountKey(row) === accountId) ?? null;

    /* 1. 目录只给本校管理者看，且只列本校账号。 */
    await t.test("只有本校管理者能读目录", async () => {
        const response = await list();
        const body = data(response);
        assert.equal(body.schoolId, school.id);
        assert.equal(body.actorId, owner.account.id);
        assert.equal(body.actorRole, "OWNER");
        assertNoSecrets(body);

        assert.ok(find(body.accounts, owner.account.id), "目录应包含 OWNER");
        assert.ok(find(body.accounts, admin.account.id), "目录应包含 ADMIN");
        assert.ok(find(body.accounts, viewer.account.id), "目录应包含普通成员");
        assert.equal(find(body.accounts, outsider.account.id), null, "目录不得出现外校账号");

        // 还没有任何管理登录证据时，不宣称已核对。
        const ownerRow = find(body.accounts, owner.account.id);
        assert.equal(ownerRow.managementLoginAt, null);
        assert.equal(ownerRow.awaitsManagementLogin, false);

        assert.equal(failure(await list(viewer.token), 403, "SCHOOL_ADMIN_REQUIRED") !== null, true);
        failure(await call(outsider.token, "GET", accountsPath(school.id)), 403, "SCHOOL_ADMIN_REQUIRED");
        failure(await call(null, "GET", accountsPath(school.id)), 401);
    });

    /* 2. ADMIN 不能授予/撤销管理权，预览与提交都挡住。 */
    await t.test("ADMIN 不能授予或撤销管理权", async () => {
        const promote = {action: "ROLE", accountId: viewer.account.id, role: "ADMIN"};
        failure(await call(admin.token, "POST", previewPath(school.id), promote), 403, "SCHOOL_OWNER_REQUIRED");
        failure(await call(admin.token, "POST", accountsPath(school.id), {
            ...promote, requestId: randomUUID(), expectedFingerprint: "a".repeat(64),
        }), 403, "SCHOOL_OWNER_REQUIRED");
        assert.equal(await membershipRole(school.id, viewer.account.id), "VIEWER");
    });

    /* 3. 新建管理账号：短名归一化、重复 409、需要个人 PIN。 */
    await t.test("新建账号短名归一化且重复被拒", async () => {
        const create = {action: "CREATE", username: "  New.Admin ", name: "新管理员", role: "ADMIN"};
        const preview = data(await call(owner.token, "POST", previewPath(school.id), create));
        assert.equal(preview.canConfirm, true);
        assert.equal(preview.needsPin, true, "新建本地管理账号必须设置个人 PIN");
        assertNoSecrets(preview);

        const created = data(await call(owner.token, "POST", accountsPath(school.id), {
            ...create, requestId: randomUUID(), expectedFingerprint: preview.fingerprint, pin: PIN,
        }));
        assert.equal(created.action, "CREATE");
        assert.equal(created.role, "ADMIN");

        const row = await prisma.account.findUnique({where: {id: created.accountId}});
        assert.equal(row.localUsername, "new.admin", "短账号应落库为归一化形式");

        const listed = find(data(await list()).accounts, created.accountId);
        assert.equal(listed.hasPersonalPin, true);

        const duplicate = await call(owner.token, "POST", previewPath(school.id),
            {action: "CREATE", username: "NEW.ADMIN", name: "重复", role: "ADMIN"});
        const body = failure(duplicate, 409, "LOCAL_USERNAME_EXISTS");
        assert.equal(body.details.accountId, created.accountId, "409 应指回已存在的账号");
    });

    /* 4. ROLE 只认同校成员；提升管理角色需要给临时代码。 */
    await t.test("ROLE 只认确切的本校成员", async () => {
        const promote = {action: "ROLE", accountId: viewer.account.id, role: "ADMIN"};
        const preview = data(await call(owner.token, "POST", previewPath(school.id), promote));
        assert.equal(preview.canConfirm, true);
        assert.equal(preview.needsPin, true, "没有个人凭据的本地账号提升管理角色时要设 PIN");

        data(await call(owner.token, "POST", accountsPath(school.id), {
            ...promote, requestId: randomUUID(), expectedFingerprint: preview.fingerprint, pin: PIN,
        }));
        assert.equal(await membershipRole(school.id, viewer.account.id), "ADMIN");

        failure(await call(owner.token, "POST", previewPath(school.id),
            {action: "ROLE", accountId: outsider.account.id, role: "ADMIN"}), 404, "MANAGEMENT_ACCOUNT_NOT_FOUND");
        failure(await call(owner.token, "POST", previewPath(school.id), {action: "ROLE", role: "ADMIN"}), 400);
    });

    /* 5. 最后一位 OWNER：接任者必须先真实登录（epoch 快照），不是先授权就算。 */
    await t.test("最后一位 OWNER 要等接任者真实登录后才能退出", async () => {
        const create = {action: "CREATE", username: "owner-next", name: "接任所有者", role: "OWNER"};
        const created = data(await call(owner.token, "POST", previewPath(school.id), create));
        assert.equal(created.needsPin, true);
        const successor = data(await call(owner.token, "POST", accountsPath(school.id), {
            ...create, requestId: randomUUID(), expectedFingerprint: created.fingerprint, pin: PIN,
        }));
        assert.equal(successor.role, "OWNER");

        const demote = {action: "ROLE", accountId: owner.account.id, role: "ADMIN"};
        const blocked = data(await call(owner.token, "POST", previewPath(school.id), demote));
        assert.equal(blocked.canConfirm, false);
        assert.equal(blocked.blockedCode, "OWNER_SUCCESSOR_NOT_READY");

        failure(await call(owner.token, "POST", accountsPath(school.id), {
            ...demote, requestId: randomUUID(), expectedFingerprint: blocked.fingerprint, pin: PIN,
        }), 409, "OWNER_SUCCESSOR_NOT_READY");
        assert.equal(await membershipRole(school.id, owner.account.id), "OWNER");

        // 接任者用真实本地登录拿到带 epoch 的会话。
        const login = data(await localLogin(school, "owner-next", PIN));
        assert.ok(login.access_token, "真实登录应返回 access_token");
        assertNoSecrets(login);

        const allowed = data(await call(owner.token, "POST", previewPath(school.id), demote));
        assert.equal(allowed.canConfirm, true, "接任者登录后应允许交接");
        assert.equal(allowed.needsPin, true, "给接任者设过 PIN 后，降级原 OWNER 仍要求一次个人 PIN");

        data(await call(owner.token, "POST", accountsPath(school.id), {
            ...demote, requestId: randomUUID(), expectedFingerprint: allowed.fingerprint, pin: NEW_PIN,
        }));
        assert.equal(await membershipRole(school.id, owner.account.id), "ADMIN");
        assert.equal(await membershipRole(school.id, successor.accountId), "OWNER");

        await resetRoles(school.id, {
            [owner.account.id]: "OWNER",
            [successor.accountId]: "ADMIN",
        });
    });

    /* 6. 并发交接：两人同时互降，库里至少留一位 OWNER。 */
    await t.test("并发互降不会留下零 OWNER", async () => {
        const second = await makeAccount(school, {role: "VIEWER", name: "并列所有者", username: "owner-six"});
        const grant = {action: "ROLE", accountId: second.account.id, role: "OWNER"};
        const granted = data(await call(owner.token, "POST", previewPath(school.id), grant));
        assert.equal(granted.needsPin, true);
        data(await call(owner.token, "POST", accountsPath(school.id), {
            ...grant, requestId: randomUUID(), expectedFingerprint: granted.fingerprint, pin: PIN,
        }));
        assert.equal(await ownerCount(school.id), 2);

        const prepare = async (as, target) => {
            const demote = {action: "ROLE", accountId: target.account.id, role: "ADMIN"};
            const previewed = await call(as.token, "POST", previewPath(school.id), demote);
            if (previewed.status !== 200) return previewed;
            const draft = data(previewed);
            return call(as.token, "POST", accountsPath(school.id), {
                ...demote, requestId: randomUUID(), expectedFingerprint: draft.fingerprint,
                ...(draft.needsPin ? {pin: PIN} : {}),
            });
        };
        const [left, right] = await Promise.all([prepare(owner, second), prepare(second, owner)]);

        for (const response of [left, right]) {
            assert.ok([200, 403, 409].includes(response.status), `并发结果异常：${response.status}`);
        }
        assert.ok(await ownerCount(school.id) >= 1, "任何并发结果都必须留下 OWNER");

        await resetRoles(school.id, {
            [owner.account.id]: "OWNER",
            [second.account.id]: "ADMIN",
        });
    });

    /* 7. 跨校 OAuth：按精确 id 且必须同校；新授权只给「授权的后新会话」。 */
    await t.test("跨校 OAuth 只能按精确 id，且新授权等新会话", async () => {
        const grant = {action: "ROLE", accountId: oauth.account.id, role: "ADMIN"};
        const preview = data(await call(owner.token, "POST", previewPath(school.id), grant));
        assert.equal(preview.canConfirm, true);
        assert.equal(preview.needsPin, false, "OAuth 账号不需要个人 PIN");
        data(await call(owner.token, "POST", accountsPath(school.id), {
            ...grant, requestId: randomUUID(), expectedFingerprint: preview.fingerprint,
        }));

        // 旧会话是授权之前建立的：epoch 快照里没有这条管理权，不能被当成已验证。
        const schoolsOf = async (token) => data(await call(token, "GET", "/api/v2/me/schools"));
        const roleAt = (rows) => rows.find((row) => row.school?.id === school.id)?.role ?? null;
        assert.equal(roleAt(await schoolsOf(oauth.token)), "VIEWER", "授权后旧会话仍是普通成员");

        const [authority] = await prisma.$queryRaw`SELECT "adminEpoch","ownerEpoch" FROM "SchoolManagementAuthority"
            WHERE "schoolId"=${school.id} AND "accountId"=${oauth.account.id}`;
        assert.ok(authority?.adminEpoch, "授权应写入 adminEpoch");

        // OAuth 真实回调不在本仓库夹具内：这里模拟认证存储在「新会话」写入的 grants 快照。
        const refreshed = await generateTokenPair(oauth.account);
        await prisma.$executeRaw`INSERT INTO "SchoolManagementLogin" ("sessionId","accountId","schoolId","method","tokenVersion","grants")
            VALUES (${refreshed.sessionId},${oauth.account.id},NULL,'OAUTH',${oauth.account.tokenVersion},
                ${JSON.stringify({[school.id]: {admin: authority.adminEpoch, owner: authority.ownerEpoch}})}::jsonb)`;

        assert.equal(roleAt(await schoolsOf(refreshed.accessToken)), "ADMIN", "新会话应拿到管理权");
        assert.equal(roleAt(await schoolsOf(oauth.token)), "VIEWER", "旧会话不会因别人重登而被升级");

        const foreign = await prisma.account.create({
            data: {provider: "hly", providerId: `hly-${randomUUID()}`, name: "管理账号 外校 OAuth",
                email: `${PREFIX.toLowerCase()}-outside@example.test`},
        });
        await prisma.schoolMember.create({data: {schoolId: other.id, accountId: foreign.id, role: "VIEWER"}});
        failure(await call(owner.token, "POST", previewPath(school.id),
            {action: "ROLE", accountId: foreign.id, role: "ADMIN"}), 404, "MANAGEMENT_ACCOUNT_NOT_FOUND");
        failure(await call(owner.token, "PUT", memberPath(school.id),
            {accountId: foreign.id, role: "ADMIN"}), 404, "MANAGEMENT_ACCOUNT_NOT_FOUND");
        assert.equal(await membershipRole(other.id, foreign.id), "VIEWER");

        failure(await call(owner.token, "POST", previewPath(school.id),
            {action: "ROLE", email: foreign.email, role: "ADMIN"}), 400, "INVALID_MANAGEMENT_ACCOUNT_ACTION");
    });
    /* 8. 旧入口不能绕过：旧成员入口与旧本地管理员入口都要 403/409。 */
    await t.test("旧网页成员入口与本地管理员入口不能绕过", async () => {
        await prisma.$executeRaw`DELETE FROM "SchoolManagementAuthority" WHERE "schoolId"=${school.id}`;
        await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: school.id, accountId: owner.account.id}}, data: {role: "OWNER"}});
        await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: school.id, accountId: viewer.account.id}}, data: {role: "ADMIN"}});
        await prisma.schoolMember.updateMany({where: {schoolId: school.id, role: "OWNER", accountId: {not: owner.account.id}}, data: {role: "ADMIN"}});
        assert.equal(await ownerCount(school.id), 1);

        // 旧成员入口：自己退出被 LAST_SCHOOL_OWNER 挡住；ADMIN 动 OWNER 被 SCHOOL_OWNER_REQUIRED 挡住。
        failure(await call(owner.token, "PUT", memberPath(school.id), {accountId: owner.account.id, role: "ADMIN"}),
            409, "LAST_SCHOOL_OWNER");
        failure(await call(admin.token, "PUT", memberPath(school.id), {accountId: owner.account.id, role: "ADMIN"}),
            403, "SCHOOL_OWNER_REQUIRED");
        failure(await call(admin.token, "DELETE", memberTargetPath(school.id, owner.account.id)),
            403, "SCHOOL_OWNER_REQUIRED");
        assert.equal(await membershipRole(school.id, owner.account.id), "OWNER");

        // 旧入口也不能把普通成员直接提成管理角色。
        failure(await call(admin.token, "PUT", memberPath(school.id), {accountId: viewer.account.id, role: "ADMIN"}),
            403, "SCHOOL_OWNER_REQUIRED");

        // 旧本地管理员入口：ADMIN 不能停用或重置 OWNER，也不能替另一位 ADMIN 改 PIN。
        failure(await call(admin.token, "PATCH", localAccountPath(school.id, owner.account.id), {disabled: true}),
            403, "SCHOOL_OWNER_REQUIRED");
        failure(await call(admin.token, "PATCH", localAccountPath(school.id, viewer.account.id), {pin: NEW_PIN}),
            403, "SCHOOL_OWNER_REQUIRED");
        assert.equal(await ownerCount(school.id), 1, "旧入口不得清空或新增 OWNER");
    });

    /* 9. 回执与幂等：同编号同指纹回放，换载荷冲突，外人查不到。 */
    await t.test("回执只属于本人，同编号换指纹要冲突", async () => {
        const target = await makeAccount(school, {role: "VIEWER", name: "管理账号 回执", username: "receipt-seven"});
        const promote = {action: "ROLE", accountId: target.account.id, role: "ADMIN"};
        const preview = data(await call(owner.token, "POST", previewPath(school.id), promote));
        assert.equal(preview.needsPin, true);

        const requestId = randomUUID();
        const body = {...promote, requestId, expectedFingerprint: preview.fingerprint, pin: PIN};
        const first = data(await call(owner.token, "POST", accountsPath(school.id), body));
        assert.equal(first.requestId, requestId);
        assert.equal(first.action, "ROLE");
        assertNoSecrets(first);

        const replay = data(await call(owner.token, "POST", accountsPath(school.id), {...body, pin: NEW_PIN}));
        assert.deepEqual(replay, {...first, replayed: true}, "同编号的重试须标出原操作回执");
        assert.equal((await localLogin(school, target.username, PIN)).status, 200);
        assert.equal((await localLogin(school, target.username, NEW_PIN)).status, 401);

        const conflict = await call(owner.token, "POST", accountsPath(school.id), {
            ...body, role: "OWNER", expectedFingerprint: "f".repeat(64),
        });
        assert.ok([409, 422].includes(conflict.status), `换载荷应冲突，实际 ${conflict.status}`);

        const receipt = data(await call(owner.token, "GET", requestPath(school.id, requestId)));
        assert.equal(receipt.requestId, requestId);
        failure(await call(admin.token, "GET", requestPath(school.id, requestId)), 404, "MANAGEMENT_ACCOUNT_RECEIPT_NOT_FOUND");
        failure(await call(outsider.token, "GET", requestPath(school.id, requestId)), 404, "MANAGEMENT_ACCOUNT_RECEIPT_NOT_FOUND");

        const reset = {action: "RESET_PIN", accountId: target.account.id};
        const next = data(await call(owner.token, "POST", previewPath(school.id), reset));
        const nextId = randomUUID(), nextPath = requestPath(school.id, nextId);
        const nextBody = {...reset, requestId: nextId, expectedFingerprint: next.fingerprint, pin: NEW_PIN, requestCredentialDelivery: true};
        const confirmed = data(await call(owner.token, "POST", accountsPath(school.id), nextBody));
        assertNoSecrets(confirmed);
        assert.deepEqual(confirmed.credentialDelivery, {accountId: target.account.id, username: target.username,
            credentialVersion: confirmed.credentialDelivery.credentialVersion});
        assert.ok(Number.isSafeInteger(confirmed.credentialDelivery.credentialVersion));
        assert.deepEqual(data(await call(owner.token, "GET", nextPath + "/pin-delivery")), confirmed.credentialDelivery);
        assert.equal(data(await call(owner.token, "GET", nextPath)).credentialDelivery, undefined);
        assert.equal(data(await call(owner.token, "POST", accountsPath(school.id), nextBody)).credentialDelivery, undefined);
    });

    await t.test("恢复等待在学校锁后重新核对交接，合法恢复仍能登录", async () => {
        const setupKey = process.env.BOOTSTRAP_SETUP_KEY ?? randomUUID();
        const previous = process.env.BOOTSTRAP_SETUP_KEY;
        process.env.BOOTSTRAP_SETUP_KEY = setupKey;
        try {
            const from = await makeAccount(school, {role: "OWNER", username: "recover-original"});
            const to = await makeAccount(school, {role: "OWNER", username: "recover-successor", login: false});
            const recovery = username => call(null, "POST", "/api/accounts/local/recover-owner", {
                setupKey, schoolCode: school.code, username, newPin: NEW_PIN,
            });
            let pending;
            await prisma.$transaction(async tx => {
                await tx.$queryRaw`SELECT "id" FROM "School" WHERE id=${school.id} FOR UPDATE`;
                await tx.schoolMember.update({where: {schoolId_accountId: {schoolId: school.id, accountId: from.account.id}}, data: {role: "ADMIN"}});
                pending = recovery(from.username);
                for (let attempt = 0; attempt < 100; attempt++) {
                    const [waiting] = await prisma.$queryRaw`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                        WHERE wait_event_type='Lock' AND datname=current_database()
                        AND query LIKE 'SELECT "id" FROM "School" WHERE "code" = % FOR UPDATE%') AS blocked`;
                    if (waiting.blocked) return;
                    await delay(20);
                }
                assert.fail("恢复请求应当在交接使用的同一学校行锁等待");
            }, {timeout: 10000});
            failure(await pending, 404, "LOCAL_OWNER_NOT_FOUND");
            const unchanged = await prisma.account.findUnique({where: {id: from.account.id}});
            assert.equal(unchanged.localPasswordHash, null);
            assert.equal(unchanged.tokenVersion, from.account.tokenVersion);
            assert.equal((await recovery(to.username)).status, 200);
            assert.equal((await localLogin(school, to.username, NEW_PIN)).status, 200);
        } finally {
            if (previous === undefined) delete process.env.BOOTSTRAP_SETUP_KEY;
            else process.env.BOOTSTRAP_SETUP_KEY = previous;
        }
    });

    await t.test("无效 JSON 不会把初始 PIN 交给错误日志或回包", async () => {
        const logging = t.mock.method(console, "error", () => {});
        try {
            const response = await fetch(`${origin}${accountsPath(school.id)}`, {
                method: "POST", headers: {Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json"},
                body: `{"pin":"${PIN}", invalid`,
            });
            assert.equal(response.status, 400);
            assert.equal((await response.text()).includes(PIN), false);
            assert.equal(logging.mock.callCount(), 1);
            assert.equal(JSON.stringify(logging.mock.calls[0].arguments).includes(PIN), false);
        } finally { logging.mock.restore(); }
    });
});
