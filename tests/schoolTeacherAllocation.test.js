/**
 * 学校教师分配（/api/v2/admin/schools/:schoolId/teacher-allocation）真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「一张表能不能安心按下保存」钉在数据库上——谁被建、谁被加、谁被撤、谁完全不许动，
 * 以及旧 PIN、登录会话、职责、表外关系、跨学期同码、旧网页并发、可信邮箱认领各自会发生什么。
 *
 * 运行（隔离库，接口 ready 后）：
 *   $env:DATABASE_URL='postgresql://…/teacher_allocation_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/schoolTeacherAllocation.test.js
 *
 * 约定：不打印、不落盘任何 PIN / 共享口令 / 邮箱；断言只比较状态、结构与数据库行，不打印请求体。
 * 接口未挂载时本文件整体 skip（见 requireApi），不会用一堆 404 噪音冒充失败。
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
import {claimWorkspaceInvitations} from "../services/workspaceAssignmentImportService.js";
import {localProviderId, normalizeLocalUsername} from "../domain/localAccount.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const skip = enabled ? false : "需要 RUN_DATABASE_TESTS=true 与隔离数据库";

const PREFIX = `AL${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const PIN = "482915";
const OTHER_PIN = "739164";
const SHARED_PASSWORD = "allocation-shared-password";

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

/** 递归检查回执/目录：不得出现 PIN、口令、哈希或任何凭据派生值。 */
function assertNoSecrets(value, where = "payload") {
    const seen = new Set();
    const walk = (node, path) => {
        if (node === null || node === undefined) return;
        if (typeof node === "string") {
            assert.notEqual(node, PIN, `${path} 泄露了 PIN`);
            assert.notEqual(node, OTHER_PIN, `${path} 泄露了新 PIN`);
            assert.notEqual(node, SHARED_PASSWORD, `${path} 泄露了共享口令`);
            assert.equal(/^\$2[aby]\$/.test(node), false, `${path} 泄露了 bcrypt 哈希`);
            return;
        }
        if (typeof node !== "object") return;
        if (seen.has(node)) return;
        seen.add(node);
        for (const [key, child] of Object.entries(node)) {
            assert.equal(/pin|password|hash|secret|verifier/i.test(key), false, `${path}.${key} 不应出现在响应里`);
            walk(child, `${path}.${key}`);
        }
    };
    walk(value, where);
}

const schoolBase = (schoolId) => `/api/v2/admin/schools/${schoolId}`;
const allocationPath = (schoolId) => `${schoolBase(schoolId)}/teacher-allocation`;
const receiptPath = (schoolId, requestId) => `${allocationPath(schoolId)}/receipts/${requestId}`;
const subscribePath = (workspaceId, accountId) => `/api/v2/admin/workspaces/${workspaceId}/members/${accountId}`;
const upsertMemberPath = (workspaceId) => `/api/v2/admin/workspaces/${workspaceId}/members`;
const removeInvitePath = (workspaceId, invitationId) =>
    `/api/v2/admin/workspaces/${workspaceId}/invitations/${invitationId}`;
const myWorkspacesPath = "/api/v2/me/workspaces";

const exactAccess = (fixture, action) => ({
    path: allocationPath(fixture.school.id) + "/targeted-access",
    preview: async target => data(await call(fixture.admin.token, "POST", allocationPath(fixture.school.id) + "/targeted-access/preview",
        {termId: fixture.term.id, workspaceId: fixture.first.id, action, ...target})),
    commit: async (review, requestId = randomUUID()) => data(await call(fixture.admin.token, "POST",
        allocationPath(fixture.school.id) + "/targeted-access", {action, termId: review.termId, workspaceId: review.workspaceId,
            accountId: review.accountId, subjectId: review.subjectId, invitationId: review.invitationId, expectedVersion: review.version, requestId})),
});

test("exact withdrawal after a login-mode switch affects only the specified invitation", {skip}, async () => {
    const school = await makeSchool({suffix: "TARGETINV", mode: "OAUTH_EMAIL"});
    const f = await seedGrade(school, {suffix: "TARGETINV"});
    const identity = await makeOAuthAccount(school, {email: randomUUID() + "@example.test"});
    const chosen = await makeInvite(f.first, {email: identity.email, invitedBy: f.admin.account.id});
    const peer = await makeInvite(f.second, {email: identity.email, invitedBy: f.admin.account.id});
    const action = exactAccess(f, "REVOKE");
    const old = await action.preview({invitationId: chosen.id});
    await prisma.school.update({where: {id: school.id}, data: {teacherAuthMode: "LOCAL_PIN"}});
    assert.equal((await action.commit(old)).state, "STALE");
    const fresh = await action.preview({invitationId: chosen.id});
    assert.equal(fresh.canApply, true);
    const request = randomUUID();
    const {receipt} = await action.commit(fresh, request);
    assert.equal(receipt.invitationId, chosen.id);
    assert.deepEqual(data(await call(f.admin.token, "GET", action.path + "/receipts/" + request)), receipt);
    failure(await call(f.admin.token, "GET", receiptPath(school.id, request)), 404, "TEACHER_ALLOCATION_RECEIPT_NOT_FOUND");
    const otherAdmin = await makeAdmin(school);
    failure(await call(otherAdmin.token, "GET", action.path + "/receipts/" + request), 404, "TEACHER_ACCESS_RECEIPT_NOT_FOUND");
    await prisma.school.update({where: {id: school.id}, data: {teacherAuthMode: "OAUTH_EMAIL"}});
    await claimWorkspaceInvitations({accountId: identity.account.id, email: identity.email});
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.first.id, accountId: identity.account.id}}), 0);
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.second.id, accountId: identity.account.id}}), 1);
    assert.ok((await prisma.workspaceMemberInvite.findUniqueOrThrow({where: {id: peer.id}})).claimedAt);
});

test("targeted access rejects claimed invitations and stale roles and preserves a disabled teacher's duties", {skip}, async () => {
    const school = await makeSchool({suffix: "TARGETRM", mode: "OAUTH_EMAIL"});
    const f = await seedGrade(school, {suffix: "TARGETRM"});
    const oauth = await makeOAuthAccount(school, {email: randomUUID() + "@example.test"});
    const changed = await makeInvite(f.second, {email: oauth.email, invitedBy: f.admin.account.id});
    const inviteAction = exactAccess(f, "REVOKE");
    const preview = await inviteAction.preview({workspaceId: f.second.id, invitationId: changed.id});
    await claimWorkspaceInvitations({accountId: oauth.account.id, email: oauth.email});
    assert.equal((await inviteAction.commit(preview)).state, "STALE");
    const teacher = await makeTeacher(school, {username: "disabled-direct", disabled: true, email: oauth.email});
    const unrelated = await makeInvite(f.first, {email: oauth.email, invitedBy: f.admin.account.id});
    await makeMember(f.first, teacher.account);
    await makeDuty(f.grade, teacher);
    const teaching = await makeAssignment(f.first, f.subject, teacher.account);
    const action = exactAccess(f, "REMOVE");
    const before = await action.preview({accountId: teacher.account.id});
    assert.equal(before.canApply, true);
    assert.equal(before.dutyRole, "TEACHER");
    await makeMember(f.first, teacher.account, "VIEWER");
    assert.equal((await action.commit(before)).state, "STALE");
    const actual = await action.preview({accountId: teacher.account.id});
    assert.equal((await action.commit(actual)).state, "APPLIED");
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.first.id, accountId: teacher.account.id}}), 0);
    assert.equal(await prisma.teachingAssignment.count({where: {id: teaching.id, isActive: true}}), 1);
    assert.equal(await prisma.gradeLeadership.count({where: {gradeId: f.grade.id, accountId: teacher.account.id, isActive: true}}), 1);
    assert.equal((await prisma.workspaceMemberInvite.findUniqueOrThrow({where: {id: unrelated.id}})).claimedAt, null);
    assert.equal((await prisma.account.findUniqueOrThrow({where: {id: teacher.account.id}})).localDisabled, true);
});

test("the exact missing-access task grants the matching role without rewriting teaching", {skip}, async () => {
    const school = await makeSchool({suffix: "TARGETFIX"});
    const f = await seedGrade(school, {suffix: "TARGETFIX"});
    const teacher = await makeTeacher(school, {username: "exact-access"});
    await prisma.administrativeClassSubject.create({data: {administrativeClassId: f.first.id, subjectId: f.subject.id,
        deliveryMode: "ADMIN_CLASS", isCompulsory: true}});
    const teaching = await makeAssignment(f.first, f.subject, teacher.account, "CO_TEACHER");
    const query = schoolBase(school.id) + "/management-overview/current?courseGroupActions=1&teacherAccessActions=1";
    const overview = async () => (data(await call(f.admin.token, "GET", query))).tasks.find(row => row.code === "TEACHER_ACCESS_MISSING");
    const task = await overview();
    assert.deepEqual([task.action, task.accountId, task.classId, task.subjectId], ["OPEN_TEACHER_ACCESS", teacher.account.id, f.first.id, f.subject.id]);
    const action = exactAccess(f, "REPAIR");
    const review = await action.preview({accountId: task.accountId, subjectId: task.subjectId});
    assert.equal(review.newRole, "ASSISTANT");
    assert.equal((await action.commit(review)).state, "APPLIED");
    assert.equal(await overview(), undefined);
    assert.equal(await prisma.teachingAssignment.count({where: {id: teaching.id, isActive: true}}), 1);
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.second.id, accountId: teacher.account.id}}), 0);
});

const normalizeEmail = (value) => String(value ?? "").trim().toLowerCase();

/* --------------------------------------------------------------- fixtures */

async function makeSchool({suffix, mode = "LOCAL_PIN", sharedPassword = null, allowOAuth = false}) {
    return prisma.school.create({
        data: {
            code: `${PREFIX}${suffix}`,
            name: `教师分配测试学校 ${suffix}`,
            teacherAuthMode: mode,
            allowOAuthTeacherLogin: allowOAuth,
            ...(sharedPassword ? {teacherSharedPasswordHash: await bcrypt.hash(sharedPassword, 10)} : {}),
        },
    });
}

async function makeTerm(school, {status = "ACTIVE", year = 2099, semester = 1, name} = {}) {
    return prisma.academicTerm.create({
        data: {schoolId: school.id, name: name ?? `${school.code} 学期`, academicYear: year, semester, status},
    });
}

async function makeGrade(term, {code, name, sortOrder = 1}) {
    return prisma.grade.create({data: {termId: term.id, code, name, sortOrder}});
}

async function makeSubject(school, {code, name, category = "CORE"}) {
    return prisma.subject.create({data: {schoolId: school.id, code, name, category}});
}

async function makeClass(term, grade, {code, name, type = "ADMIN_CLASS", subject = null, selectable = true}) {
    return prisma.workspace.create({
        data: {
            termId: term.id,
            gradeId: grade?.id ?? null,
            subjectId: subject?.id ?? null,
            code,
            name,
            type,
            isStudentSelectable: selectable,
        },
    });
}

async function makeAdmin(school, {role = "ADMIN", login = true} = {}) {
    const username = `admin-${randomUUID().slice(0, 6)}`;
    const account = await prisma.account.create({
        data: {provider: "school-local", providerId: localProviderId(school.code, username),
            localUsername: username, name: "学校管理员"},
    });
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
    if (!login) return {account, token: null, username};
    const tokens = await generateTokenPair(account);
    return {account, token: tokens.accessToken, refresh: tokens.refreshToken, username};
}

async function makeTeacher(school, {username, name = "测试教师", pin = PIN, disabled = false, login = false, email = null} = {}) {
    const normalized = normalizeLocalUsername(username);
    const account = await prisma.account.create({
        data: {
            provider: "school-local",
            providerId: localProviderId(school.code, normalized),
            localUsername: normalized,
            name,
            email,
            localPasswordHash: pin === null ? null : await bcrypt.hash(pin, 10),
            localDisabled: disabled,
        },
    });
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "VIEWER"}});
    if (!login) return {account, token: null, username: normalized};
    const tokens = await generateTokenPair(account);
    return {account, token: tokens.accessToken, refresh: tokens.refreshToken, username: normalized};
}

/** OAuth 侧账号：provider 不是 school-local，可信邮箱来自登录后的 verified profile。 */
async function makeOAuthAccount(school, {email, name = "OAuth 教师", provider = "hly"} = {}) {
    const account = await prisma.account.create({
        data: {
            provider,
            providerId: `${provider}-${randomUUID()}`,
            email,
            name,
            providerData: {email_verified: true, email},
        },
    });
    const tokens = await generateTokenPair(account);
    return {account, token: tokens.accessToken, email};
}

async function makeMember(workspace, account, role = "TEACHER") {
    return prisma.workspaceMember.upsert({
        where: {workspaceId_accountId: {workspaceId: workspace.id, accountId: account.id}},
        update: {role},
        create: {workspaceId: workspace.id, accountId: account.id, role},
    });
}

async function makeInvite(workspace, {email, role = "TEACHER", invitedBy}) {
    return prisma.workspaceMemberInvite.upsert({
        where: {workspaceId_normalizedEmail: {workspaceId: workspace.id, normalizedEmail: normalizeEmail(email)}},
        update: {role, claimedAt: null, claimedByAccountId: null},
        create: {workspaceId: workspace.id, email, normalizedEmail: normalizeEmail(email), role, invitedByAccountId: invitedBy},
    });
}

async function makeAssignment(workspace, subject, account, position = "PRIMARY") {
    return prisma.teachingAssignment.create({data: {workspaceId: workspace.id, subjectId: subject.id, accountId: account.id, position}});
}

async function makeDuty(grade, teacher) {
    return prisma.gradeLeadership.create({data: {gradeId: grade.id, accountId: teacher.account.id, position: "PRIMARY"}});
}

async function login(school, username, password) {
    return call(null, "POST", "/api/accounts/local/login", {schoolCode: school.code, username, password});
}

/** 一张学期的年级 + 一个学科 + 两个行政班 + 管理员，够大多数用例用。 */
async function seedGrade(school, {suffix, termStatus = "ACTIVE", year = 2099} = {}) {
    const term = await makeTerm(school, {status: termStatus, year, semester: 1, name: `${suffix} 学期`});
    const grade = await makeGrade(term, {code: `G${suffix}`, name: `${suffix} 年级`, sortOrder: 1});
    const subject = await makeSubject(school, {code: `M${suffix}`, name: `数学 ${suffix}`});
    const first = await makeClass(term, grade, {code: `C${suffix}1`, name: `${suffix} 一班`});
    const second = await makeClass(term, grade, {code: `C${suffix}2`, name: `${suffix} 二班`});
    const admin = await makeAdmin(school);
    return {school, term, grade, subject, first, second, admin};
}

/** 零写入断言用：把本学期的账号、成员、邀请、任课、职责拍成可 deepEqual 的快照。 */
async function allocationSnapshot(school) {
    const [accounts, members, invitations, teaching, duties] = await Promise.all([
        prisma.account.findMany({
            where: {schoolMemberships: {some: {schoolId: school.id}}},
            orderBy: {id: "asc"},
            select: {id: true, localDisabled: true, tokenVersion: true, email: true},
        }),
        prisma.workspaceMember.findMany({
            where: {workspace: {term: {schoolId: school.id}}},
            orderBy: [{workspaceId: "asc"}, {accountId: "asc"}],
            select: {workspaceId: true, accountId: true, role: true},
        }),
        prisma.workspaceMemberInvite.findMany({
            where: {workspace: {term: {schoolId: school.id}}},
            orderBy: {id: "asc"},
            select: {workspaceId: true, normalizedEmail: true, role: true, claimedAt: true, claimedByAccountId: true},
        }),
        prisma.teachingAssignment.findMany({
            where: {workspace: {term: {schoolId: school.id}}},
            orderBy: {id: "asc"},
            select: {id: true, workspaceId: true, accountId: true, isActive: true, position: true},
        }),
        prisma.gradeLeadership.findMany({
            where: {grade: {term: {schoolId: school.id}}},
            orderBy: {id: "asc"},
            select: {id: true, gradeId: true, accountId: true, isActive: true, position: true},
        }),
    ]);
    return {accounts, members, invitations, teaching, duties};
}

/* ------------------------------------------------------------ 请求体工具 */

function planBody({mode = "LOCAL_PIN", term = null, termStatus = "ACTIVE", grade = null, teachers}) {
    return {mode, termId: term?.id ?? null, termStatus, gradeId: grade?.id ?? null, teachers};
}

const setAccess = (workspace, role = "TEACHER", extra = {}) => ({
    workspaceId: workspace.id, operation: "SET", role, ...extra,
});

async function preview(f, body, token) {
    return call(token ?? f.admin.token, "POST", `${allocationPath(f.school.id)}/preview`, body);
}

async function commit(f, request, {requestId = randomUUID(), token} = {}) {
    return call(token ?? f.admin.token, "POST", allocationPath(f.school.id), {...request, requestId});
}

/** 预览并把版本/证据拼进可提交的请求体。 */
async function prepared(f, body, token) {
    const value = data(await preview(f, body, token));
    return {preview: value, request: {...body, expectedVersion: value.version, expectedEvidence: value.evidence}};
}

/** 探针：产品未接入时给一条可执行的中文提示，而不是让每个用例都撞 404。 */
async function requireApi(schoolId, token) {
    const probe = await call(token, "GET", allocationPath(schoolId));
    if (probe.status === 404) {
        throw new Error(
            "teacher-allocation 接口尚未接入：GET 返回 404。"
            + "请在 routes/v2/academic-admin.js 挂载 /schools/:schoolId/teacher-allocation"
            + "（GET、POST /preview、POST、GET /receipts/:requestId）后重跑本文件。",
        );
    }
    assert.equal(probe.status, 200, `教师分配目录不可用：${probe.status} ${probe.body?.code || ""}`);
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
    process.env.FRONTEND_URL = "https://school.example.test/";
    if (!enabled) return;
    const probeSchool = await makeSchool({suffix: "PROBE"});
    const probeAdmin = await makeAdmin(probeSchool);
    await requireApi(probeSchool.id, probeAdmin.token);
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (!enabled) return;
    const schools = await prisma.school.findMany({where: {code: {startsWith: PREFIX}}, select: {id: true}});
    if (schools.length) {
        // 回执表由产品用 raw SQL 写入，生成客户端里没有对应委托，所以这里也走 raw SQL。
        for (const school of schools) {
            await prisma.$executeRaw`DELETE FROM "SchoolTeacherAllocationReceipt" WHERE "schoolId" = ${school.id}`;
        }
        await prisma.school.deleteMany({where: {id: {in: schools.map((school) => school.id)}}});
    }
    await prisma.account.deleteMany({where: {providerId: {startsWith: PREFIX}, provider: "school-local"}});
    await prisma.account.deleteMany({where: {providerId: {startsWith: "hly-"}}});
});

/* -------------------------------------------------------------- 目录与形状 */

test("the catalogue returns the school, its terms and one selectable scope", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "CAT"});
    const f = await seedGrade(school, {suffix: "CAT"});
    await requireApi(school.id, f.admin.token);

    const overview = data(await call(f.admin.token, "GET", allocationPath(school.id)));
    assert.equal(overview.schoolId, school.id, "目录要回显学校");
    assert.equal(overview.mode, "LOCAL_PIN", "目录要回显学校登录方式");
    assert.ok(Array.isArray(overview.terms) && overview.terms.some((row) => row.id === f.term.id), "目录要带学期");
    assertNoSecrets(overview);

    const scoped = data(await call(f.admin.token, "GET",
        `${allocationPath(school.id)}?termId=${f.term.id}&gradeId=${f.grade.id}`));
    assert.equal(scoped.termId, f.term.id);
    assert.equal(scoped.gradeId, f.grade.id);
    for (const key of ["accounts", "workspaces", "members", "invitations", "teaching", "duties"])
        assert.ok(Array.isArray(scoped[key]), `${key} 必须是数组`);
    assert.ok(scoped.workspaces.some((row) => row.id === f.first.id), "目录要含本年级行政班");
    assertNoSecrets(scoped);
});

/* ---------------------------------------------------------------- 只建账号 */

test("a teacher without access is only given an account, and can sign in with the new PIN", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "ONLY"});
    const f = await seedGrade(school, {suffix: "ONLY"});
    await requireApi(school.id, f.admin.token);

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {username: "only.account", name: "只建账号的教师", pin: PIN},
    ]});
    const {preview: shown, request} = await prepared(f, body);
    assert.equal(shown.canApply, true, "只建账号不需要任何确认");
    assert.ok(shown.changes.some((row) => row.teacher === "只建账号的教师" || row.teacher === "only.account"),
        "预览要指出这名教师");

    const value = data(await commit(f, request));
    assert.equal(value.state, "APPLIED");
    assert.equal(value.receipt.teachers.length, 1);
    const teacher = value.receipt.teachers[0];
    assert.equal(teacher.created, true, "回执要标明账号是新建的");
    assert.deepEqual(teacher.access ?? [], [], "没有任何教学空间授权");
    assertNoSecrets(value);

    const account = await prisma.account.findFirstOrThrow({where: {id: teacher.accountId ?? teacher.account?.id}});
    assert.equal(account.provider, "school-local");
    assert.equal(account.providerId, localProviderId(school.code, "only.account"));
    assert.equal(account.localUsername, "only.account");
    assert.equal(await prisma.schoolMember.count({where: {schoolId: school.id, accountId: account.id, role: "VIEWER"}}), 1,
        "新建教师先是本校普通成员");
    assert.equal(await prisma.workspaceMember.count({where: {accountId: account.id}}), 0, "没有授权就没有空间成员行");

    assert.equal((await login(school, "only.account", PIN)).status, 200, "新建账号能用 PIN 登录");
});

/* -------------------------------------------------- 已有本地身份忽略 PIN */

test("an existing local identity keeps its PIN and its login session", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "KEEP"});
    const f = await seedGrade(school, {suffix: "KEEP"});
    await requireApi(school.id, f.admin.token);
    const teacher = await makeTeacher(school, {username: "kept.teacher", name: "已有教师", pin: PIN, login: true});
    const before = await prisma.account.findUniqueOrThrow({
        where: {id: teacher.account.id}, select: {localPasswordHash: true, tokenVersion: true},
    });

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: teacher.account.id, pin: OTHER_PIN, access: [setAccess(f.first, "TEACHER")]},
    ]});
    const {request} = await prepared(f, body);
    const value = data(await commit(f, request));
    assert.equal(value.state, "APPLIED");

    const after = await prisma.account.findUniqueOrThrow({
        where: {id: teacher.account.id}, select: {localPasswordHash: true, tokenVersion: true},
    });
    assert.equal(after.localPasswordHash, before.localPasswordHash, "已有身份的 PIN 不能被这次分配改写");
    assert.equal(after.tokenVersion, before.tokenVersion, "分配不能顺带作废登录会话");
    assert.equal((await call(teacher.token, "GET", myWorkspacesPath)).status, 200, "原先的会话仍然可用");

    assert.equal((await login(school, "kept.teacher", PIN)).status, 200, "旧 PIN 仍然有效");
    assert.equal((await login(school, "kept.teacher", OTHER_PIN)).status, 401, "请求里捎带的 PIN 被忽略，不能变成新口令");
    assert.equal(await prisma.workspaceMember.count({
        where: {workspaceId: f.first.id, accountId: teacher.account.id},
    }), 1, "授权本身要真的落下");
});

/* ------------------------------------------------------------ 角色与降级 */

test("adding a member needs no confirmation, lowering one does", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "ROLE"});
    const f = await seedGrade(school, {suffix: "ROLE"});
    await requireApi(school.id, f.admin.token);
    const teacher = await makeTeacher(school, {username: "role.teacher", name: "角色教师"});
    await makeMember(f.first, teacher.account, "TEACHER");

    const added = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: teacher.account.id, access: [setAccess(f.second, "ASSISTANT")]},
    ]});
    const {request: addRequest} = await prepared(f, added);
    assert.equal(data(await commit(f, addRequest)).state, "APPLIED", "新增一条助教授权不必确认");
    assert.equal((await prisma.workspaceMember.findUniqueOrThrow({
        where: {workspaceId_accountId: {workspaceId: f.second.id, accountId: teacher.account.id}},
    })).role, "ASSISTANT");

    const before = await allocationSnapshot(school);
    const downgrade = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: teacher.account.id, access: [setAccess(f.first, "VIEWER")]},
    ]});
    const plain = data(await preview(f, downgrade));
    assert.equal(plain.canApply, false, "从教师降成查看必须先确认");
    assert.ok(plain.changes.some((row) => row.action === "BLOCK"), "要有一行明确的阻断说明");
    const blocked = data(await commit(f, {...downgrade, expectedVersion: plain.version, expectedEvidence: plain.evidence}));
    assert.notEqual(blocked.state, "APPLIED", "未确认的降级不能写");
    assert.deepEqual(await allocationSnapshot(school), before, "未确认的降级必须零写入");

    const confirmed = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: teacher.account.id, access: [setAccess(f.first, "VIEWER", {confirmReduction: true})]},
    ]});
    const {request} = await prepared(f, confirmed);
    assert.equal(data(await commit(f, request)).state, "APPLIED", "明确确认后可以降级");
    assert.equal((await prisma.workspaceMember.findUniqueOrThrow({
        where: {workspaceId_accountId: {workspaceId: f.first.id, accountId: teacher.account.id}},
    })).role, "VIEWER");
});

/* ------------------------------------------------------------ 管理员禁改 */

test("a school administrator in the table is refused instead of being demoted", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "GUARD"});
    const f = await seedGrade(school, {suffix: "GUARD"});
    await requireApi(school.id, f.admin.token);
    const peer = await makeAdmin(school, {role: "ADMIN"});
    await makeMember(f.first, peer.account, "TEACHER");
    const before = await allocationSnapshot(school);

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: peer.account.id, access: [{workspaceId: f.first.id, operation: "REMOVE"}]},
    ]});
    const shown = data(await preview(f, body));
    assert.equal(shown.canApply, false, "学校管理员不能被这张表撤权");
    assert.ok(shown.changes.some((row) => row.action === "BLOCK"), "要指出具体是哪一行被拦");
    const blocked = data(await commit(f, {...body, expectedVersion: shown.version, expectedEvidence: shown.evidence}));
    assert.notEqual(blocked.state, "APPLIED");
    assert.deepEqual(await allocationSnapshot(school), before, "被拒后零写入");
    assert.equal((await prisma.schoolMember.findUniqueOrThrow({
        where: {schoolId_accountId: {schoolId: school.id, accountId: peer.account.id}},
    })).role, "ADMIN");
});

/* --------------------------------------------------------- 表外关系不动 */

test("relationships outside the confirmed table are left alone", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "OUT"});
    const f = await seedGrade(school, {suffix: "OUT"});
    await requireApi(school.id, f.admin.token);
    const teacher = await makeTeacher(school, {username: "outside.teacher", name: "表外教师"});
    const elsewhereGrade = await makeGrade(f.term, {code: "GX", name: "别的年级", sortOrder: 2});
    const elsewhere = await makeClass(f.term, elsewhereGrade, {code: "CX", name: "表外班级"});
    await makeMember(f.first, teacher.account, "TEACHER");
    await makeMember(elsewhere, teacher.account, "ASSISTANT");
    await makeAssignment(elsewhere, f.subject, teacher.account);

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: teacher.account.id, access: [{workspaceId: f.first.id, operation: "REMOVE", confirmReduction: true}]},
    ]});
    const {request} = await prepared(f, body);
    assert.equal(data(await commit(f, request)).state, "APPLIED");

    assert.equal(await prisma.workspaceMember.count({
        where: {workspaceId: f.first.id, accountId: teacher.account.id},
    }), 0, "确认范围内的成员被移除");
    assert.equal((await prisma.workspaceMember.findUniqueOrThrow({
        where: {workspaceId_accountId: {workspaceId: elsewhere.id, accountId: teacher.account.id}},
    })).role, "ASSISTANT", "表外的成员关系一点都不动");
    assert.equal((await prisma.teachingAssignment.findFirstOrThrow({
        where: {workspaceId: elsewhere.id, accountId: teacher.account.id},
    })).isActive, true, "表外的任课也不动");
});

/* -------------------------------------------------------------- 职责独立 */

test("teaching duties survive a workspace allocation change", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "DUTY"});
    const f = await seedGrade(school, {suffix: "DUTY"});
    await requireApi(school.id, f.admin.token);
    const teacher = await makeTeacher(school, {username: "duty.teacher", name: "职责教师"});
    const duty = await makeDuty(f.grade, teacher);
    await makeMember(f.first, teacher.account, "TEACHER");

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: teacher.account.id, access: [{workspaceId: f.first.id, operation: "REMOVE", confirmReduction: true}]},
    ]});
    const {request} = await prepared(f, body);
    assert.equal(data(await commit(f, request)).state, "APPLIED");

    assert.equal((await prisma.gradeLeadership.findUniqueOrThrow({where: {id: duty.id}})).isActive, true,
        "年级职责不随空间授权被撤");
    const scoped = data(await call(f.admin.token, "GET",
        `${allocationPath(school.id)}?termId=${f.term.id}&gradeId=${f.grade.id}`));
    assert.ok(scoped.duties.some((row) => row.targetId === duty.gradeId || row.gradeId === duty.gradeId),
        "目录里的职责列表仍能看到这条年级职责");
});

/* --------------------------------------------------------- 同码跨学期 */

test("a workspace code reused in another term is resolved only inside the confirmed term", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "TERM"});
    const f = await seedGrade(school, {suffix: "TERM"});
    await requireApi(school.id, f.admin.token);
    const other = await makeTerm(school, {status: "DRAFT", year: 2098, name: "另一学期"});
    const otherGrade = await makeGrade(other, {code: "GOLD", name: "旧年级", sortOrder: 1});
    const sameCodeOtherTerm = await makeClass(other, otherGrade, {code: f.first.code, name: "旧学期的同名班"});
    const teacher = await makeTeacher(school, {username: "code.teacher", name: "同码教师"});
    await makeMember(f.first, teacher.account, "TEACHER");
    await makeMember(sameCodeOtherTerm, teacher.account, "VIEWER");

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: teacher.account.id, access: [{
            workspaceCode: f.first.code, operation: "SET", role: "ASSISTANT", confirmReduction: true,
        }]},
    ]});
    const {request} = await prepared(f, body);
    assert.equal(data(await commit(f, request)).state, "APPLIED");

    assert.equal((await prisma.workspaceMember.findUniqueOrThrow({
        where: {workspaceId_accountId: {workspaceId: f.first.id, accountId: teacher.account.id}},
    })).role, "ASSISTANT", "按代码命中的是确认学期里的那一个");
    assert.equal((await prisma.workspaceMember.findUniqueOrThrow({
        where: {workspaceId_accountId: {workspaceId: sameCodeOtherTerm.id, accountId: teacher.account.id}},
    })).role, "VIEWER", "另一学期的同码班不动");
});

/* ------------------------------------------------------------ 通用口令 */

test("shared-password schools create teachers without a personal PIN", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "SHARE", mode: "SHARED_PASSWORD", sharedPassword: SHARED_PASSWORD});
    const f = await seedGrade(school, {suffix: "SHARE"});
    await requireApi(school.id, f.admin.token);

    const body = planBody({mode: "SHARED_PASSWORD", term: f.term, grade: f.grade, teachers: [
        {username: "shared.teacher", name: "通用口令教师", access: [setAccess(f.first, "TEACHER")]},
    ]});
    const {request} = await prepared(f, body);
    assert.equal(data(await commit(f, request)).state, "APPLIED");

    const account = await prisma.account.findFirstOrThrow({
        where: {providerId: localProviderId(school.code, "shared.teacher")},
    });
    assert.equal(account.localPasswordHash, null, "通用口令学校不落个人 PIN 哈希");
    assert.equal((await login(school, "shared.teacher", SHARED_PASSWORD)).status, 200, "用学校通用口令能登录");
    assert.equal((await login(school, "shared.teacher", PIN)).status, 401, "个人 PIN 在这个模式下不该生效");
});

/* ------------------------------------------------------------ PIN 校验 */

test("a malformed PIN never reaches the database", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "BADPIN"});
    const f = await seedGrade(school, {suffix: "BADPIN"});
    await requireApi(school.id, f.admin.token);
    const before = await allocationSnapshot(school);

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {username: "short.pin", name: "短 PIN 教师", pin: "12"},
    ]});
    const response = await preview(f, body);
    if (response.status === 200) {
        const shown = data(response);
        assert.equal(shown.canApply, false, "不足 4 位的 PIN 不能提交");
        assert.ok(shown.changes.some((row) => row.action === "BLOCK"), "要指出 PIN 行有问题");
    } else {
        assert.ok([400, 409, 422].includes(response.status), `PIN 非法应被拒，实际 ${response.status}`);
    }
    assert.deepEqual(await allocationSnapshot(school), before, "非法 PIN 不能留下任何账号");
    assert.equal(await prisma.account.count({where: {providerId: localProviderId(school.code, "short.pin")}}), 0);
});

/* -------------------------------------------- OAUTH 邮箱预分配与认领 */

test("an OAuth school pre-assigns by email, and only a claimed invitation becomes a membership", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "OAUTH", mode: "OAUTH_EMAIL", allowOAuth: true});
    const f = await seedGrade(school, {suffix: "OAUTH"});
    await requireApi(school.id, f.admin.token);
    const email = `allocation-${randomUUID().slice(0, 8)}@example.test`;

    const body = planBody({mode: "OAUTH_EMAIL", term: f.term, grade: f.grade, teachers: [
        {email, name: "邮箱教师", access: [setAccess(f.first, "TEACHER")]},
    ]});
    const {request} = await prepared(f, body);
    const value = data(await commit(f, request));
    assert.equal(value.state, "APPLIED");
    assert.equal(value.receipt.teachers[0].created, false, "OAuth 侧还没有本地账号可建");
    assert.equal(value.receipt.teachers[0].access[0].state, "INVITED", "邮箱授权先是邀请");
    assert.ok(value.receipt.teachers[0].access[0].invitationId, "回执要能对上邀请编号");
    assertNoSecrets(value);

    const invite = await prisma.workspaceMemberInvite.findFirstOrThrow({
        where: {workspaceId: f.first.id, normalizedEmail: normalizeEmail(email)},
    });
    assert.equal(invite.claimedAt, null, "登录前邀请保持未认领");
    assert.equal(await prisma.workspaceMember.count({
        where: {workspaceId: f.first.id, accountId: {not: undefined}},
    }), 0, "未认领前不凭空产生成员");

    const oauth = await makeOAuthAccount(school, {email});
    const hidden = data(await call(oauth.token, "GET", myWorkspacesPath));
    assert.equal(hidden.some((row) => row.workspace.id === f.first.id), false, "邀请未认领时教师看不到这个空间");

    const claimed = await claimWorkspaceInvitations({accountId: oauth.account.id, email: `  ${email.toUpperCase()} `});
    assert.ok(claimed.claimed >= 1, "可信邮箱（大小写/空格归一后）能认领邀请");
    assert.equal((await prisma.workspaceMember.findUniqueOrThrow({
        where: {workspaceId_accountId: {workspaceId: f.first.id, accountId: oauth.account.id}},
    })).role, "TEACHER", "认领后角色与邀请一致");
    assert.ok((await prisma.workspaceMemberInvite.findUniqueOrThrow({where: {id: invite.id}})).claimedAt,
        "认领要留时间戳");

    const visible = data(await call(oauth.token, "GET", myWorkspacesPath));
    assert.equal(visible.some((row) => row.workspace.id === f.first.id), true, "OAuth 学校允许邮箱登录，认领后可见");
});

test("an OAuth account does not see a workspace in a school that only allows personal PINs", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "NOOA", mode: "LOCAL_PIN", allowOAuth: false});
    const f = await seedGrade(school, {suffix: "NOOA"});
    await requireApi(school.id, f.admin.token);
    const oauth = await makeOAuthAccount(school, {email: `no-oauth-${randomUUID().slice(0, 8)}@example.test`});
    await makeMember(f.first, oauth.account, "TEACHER");

    const visible = data(await call(oauth.token, "GET", myWorkspacesPath));
    assert.equal(visible.some((row) => row.workspace.id === f.first.id), false,
        "学校没开邮箱登录时，OAuth 账号即使有成员行也不该看到空间");
});

/* ------------------------------------------------------- 邮箱不唯一 */

test("an email that matches more than one account is refused instead of guessed", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "DUPMAIL", mode: "OAUTH_EMAIL", allowOAuth: true});
    const f = await seedGrade(school, {suffix: "DUPMAIL"});
    await requireApi(school.id, f.admin.token);
    const email = `dup-${randomUUID().slice(0, 8)}@example.test`;
    await makeTeacher(school, {username: "dup.local", name: "同邮箱本地教师", email});
    await makeOAuthAccount(school, {email});
    const before = await allocationSnapshot(school);

    const body = planBody({mode: "OAUTH_EMAIL", term: f.term, grade: f.grade, teachers: [
        {email, name: "同邮箱教师", access: [setAccess(f.first, "TEACHER")]},
    ]});
    const response = await preview(f, body);
    if (response.status === 200) {
        const shown = data(response);
        assert.equal(shown.canApply, false, "邮箱对应多个账号时必须要求管理员改用账号");
        assert.ok(shown.changes.some((row) => row.action === "BLOCK"));
    } else {
        assert.ok([409, 422].includes(response.status), `邮箱不唯一应被拒，实际 ${response.status}`);
    }
    assert.deepEqual(await allocationSnapshot(school), before, "拒绝后零写入");
});

/* ------------------------------------------------- 认领会作废旧预览 */

test("claiming an invitation after the preview makes the old plan stale", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "RACE", mode: "OAUTH_EMAIL", allowOAuth: true});
    const f = await seedGrade(school, {suffix: "RACE"});
    await requireApi(school.id, f.admin.token);
    const email = `race-${randomUUID().slice(0, 8)}@example.test`;
    const invite = await makeInvite(f.first, {email, role: "TEACHER", invitedBy: f.admin.account.id});

    const body = planBody({mode: "OAUTH_EMAIL", term: f.term, grade: f.grade, teachers: [
        {email, access: [{invitationId: invite.id, operation: "REVOKE"}]},
    ]});
    const {request} = await prepared(f, body);

    const oauth = await makeOAuthAccount(school, {email});
    await claimWorkspaceInvitations({accountId: oauth.account.id, email});

    const value = data(await commit(f, request));
    assert.ok(["STALE", "BLOCKED"].includes(value.state), `认领抢先一步后不能再按旧预览撤邀请，实际 ${value.state}`);
    if (value.state === "STALE") assert.ok(Array.isArray(value.changedKeys) && value.changedKeys.length > 0,
        "过期要指出哪些键变了");
    assert.equal(await prisma.workspaceMember.count({
        where: {workspaceId: f.first.id, accountId: oauth.account.id},
    }), 1, "已认领的成员不能被旧预览撤掉");
    assert.ok((await prisma.workspaceMemberInvite.findUniqueOrThrow({where: {id: invite.id}})).claimedAt,
        "认领记录仍然保留");
});

test("concurrent claim and exact withdrawal leave one consistent invitation outcome", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "CLAIMWITHDRAW", mode: "OAUTH_EMAIL"});
    const f = await seedGrade(school, {suffix: "CLAIMWITHDRAW"});
    await requireApi(school.id, f.admin.token);
    const email = `claim-withdraw-${randomUUID()}@example.test`;
    const oauth = await makeOAuthAccount(school, {email});
    const invite = await makeInvite(f.first, {email, role: "ASSISTANT", invitedBy: f.admin.account.id});
    const {request} = await prepared(f, planBody({mode: "OAUTH_EMAIL", term: f.term, grade: f.grade, teachers: [
        {email, access: [{workspaceId: f.first.id, invitationId: invite.id, operation: "REVOKE"}]},
    ]}));

    const [withdrawal, claim] = await Promise.all([
        commit(f, request), claimWorkspaceInvitations({accountId: oauth.account.id, email}),
    ]);
    const result = data(withdrawal);
    const member = await prisma.workspaceMember.findUnique({where: {workspaceId_accountId: {workspaceId: f.first.id, accountId: oauth.account.id}}});
    const recorded = await prisma.workspaceMemberInvite.findUnique({where: {id: invite.id}});
    if (result.state === "APPLIED") {
        assert.equal(claim.claimed, 0);
        assert.equal(member, null);
        assert.equal(recorded, null);
    } else {
        assert.equal(result.state, "STALE");
        assert.equal(claim.claimed, 1);
        assert.equal(member?.role, "ASSISTANT");
        assert.equal(recorded?.claimedByAccountId, oauth.account.id);
    }
});

/* ------------------------------------------------------- 旧网页并发 */

test("a legacy member write after the preview also invalidates the plan", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "LEGACY"});
    const f = await seedGrade(school, {suffix: "LEGACY"});
    await requireApi(school.id, f.admin.token);
    const teacher = await makeTeacher(school, {username: "legacy.teacher", name: "旧网页教师"});
    await makeMember(f.first, teacher.account, "VIEWER");

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {accountId: teacher.account.id, access: [setAccess(f.first, "TEACHER")]},
    ]});
    const {request} = await prepared(f, body);

    // 旧网页在同一把学校锁下改了同一个成员。
    data(await call(f.admin.token, "PUT", upsertMemberPath(f.first.id), {
        accountId: teacher.account.id, role: "ASSISTANT",
    }));

    const value = data(await commit(f, request));
    assert.ok(["STALE", "BLOCKED"].includes(value.state), `旧网页先改后必须重核，实际 ${value.state}`);
    assert.equal((await prisma.workspaceMember.findUniqueOrThrow({
        where: {workspaceId_accountId: {workspaceId: f.first.id, accountId: teacher.account.id}},
    })).role, "ASSISTANT", "以旧网页写入的值为准，旧预览不能覆盖它");
});

/* --------------------------------------------------------- 回执隔离 */

test("a receipt is readable only by the operator who committed it", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "RECEIPT"});
    const f = await seedGrade(school, {suffix: "RECEIPT"});
    await requireApi(school.id, f.admin.token);
    const peer = await makeAdmin(school, {role: "ADMIN"});
    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {username: "receipt.teacher", name: "回执教师", pin: PIN},
    ]});
    const {request} = await prepared(f, body);
    const requestId = randomUUID();
    const first = {...request, requestPinDelivery: true};
    const value = data(await commit(f, first, {requestId}));
    assert.equal(value.state, "APPLIED");
    const teacherId = value.receipt.teachers[0].accountId;
    const current = data(await call(f.admin.token, "GET", allocationPath(school.id)));
    const account = current.accounts.find(row => row.id === teacherId);
    assert.equal(current.schoolCode, school.code);
    assert.deepEqual(value.appliedPins, [{accountId: teacherId, version: account.credentialVersion}]);
    const retry = {...first, teachers: first.teachers.map(row => ({...row, pin: OTHER_PIN}))};
    const repeated = data(await commit(f, retry, {requestId}));
    assert.deepEqual(repeated.receipt, value.receipt);
    assert.equal(repeated.appliedPins, undefined);
    const saved = await prisma.account.findUniqueOrThrow({where: {id: teacherId}});
    assert.ok(await bcrypt.compare(PIN, saved.localPasswordHash));
    assert.ok(!await bcrypt.compare(OTHER_PIN, saved.localPasswordHash));

    const mine = data(await call(f.admin.token, "GET", receiptPath(school.id, requestId)));
    assert.equal(mine.requestId, requestId);
    assert.deepEqual(mine.teachers, value.receipt.teachers, "同一编号回读的就是提交时那份回执");
    assertNoSecrets(mine);

    const other = await call(peer.token, "GET", receiptPath(school.id, requestId));
    assert.ok([403, 404].includes(other.status), `同校其他管理员不该读到别人的回执，实际 ${other.status}`);
    assert.equal((await call(f.admin.token, "GET", receiptPath(school.id, randomUUID()))).status, 404,
        "不存在的回执是 404");
});

/* ------------------------------------------------------------ 跨校隔离 */

test("another school's administrator cannot read or write this allocation", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "MINE"});
    const f = await seedGrade(school, {suffix: "MINE"});
    await requireApi(school.id, f.admin.token);
    const stranger = await makeSchool({suffix: "STRANGER"});
    const strangerAdmin = await makeAdmin(stranger);
    const before = await allocationSnapshot(school);

    const directory = await call(strangerAdmin.token, "GET", allocationPath(school.id));
    assert.ok([403, 404].includes(directory.status), `跨校读目录应被拒，实际 ${directory.status}`);

    const body = planBody({term: f.term, grade: f.grade, teachers: [
        {username: "intruder.teacher", name: "越界教师", pin: PIN, access: [setAccess(f.first, "TEACHER")]},
    ]});
    const previewed = await call(strangerAdmin.token, "POST", `${allocationPath(school.id)}/preview`, body);
    assert.ok([403, 404].includes(previewed.status), `跨校预览应被拒，实际 ${previewed.status}`);
    assert.deepEqual(await allocationSnapshot(school), before, "越界请求零写入");
});

/* ------------------------------------- 旧网页直接授权与可信邮箱认领 */

test("a legacy direct grant consumes the pending invitation, and removing it stays removed", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "DIRECT", mode: "OAUTH_EMAIL", allowOAuth: true});
    const f = await seedGrade(school, {suffix: "DIRECT"});
    const email = `direct-${randomUUID().slice(0, 8)}@example.test`;
    const oauth = await makeOAuthAccount(school, {email});
    const invite = await makeInvite(f.first, {email, role: "TEACHER", invitedBy: f.admin.account.id});

    // 旧网页名册导入先留下一张待认领邀请，随后同一个人又被按邮箱加成直接成员。
    data(await call(f.admin.token, "PUT", upsertMemberPath(f.first.id), {email, role: "TEACHER"}));
    const granted = await prisma.workspaceMemberInvite.findUniqueOrThrow({where: {id: invite.id}});
    assert.ok(granted.claimedAt, "直接授予时就该把同班待认领邀请收口，邀请历史保留");
    assert.equal(granted.claimedByAccountId, oauth.account.id, "只有同一个可信账号才配得上这张邀请");
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.first.id, accountId: oauth.account.id}}), 1);

    const removed = await call(f.admin.token, "DELETE", subscribePath(f.first.id, oauth.account.id));
    assert.equal(removed.status, 204, `移除直接成员应当成功，实际 ${removed.status}`);
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.first.id, accountId: oauth.account.id}}), 0);

    // 重新登录认领：已收口的邀请不会再开一次门。
    assert.deepEqual(await claimWorkspaceInvitations({accountId: oauth.account.id, email}), {claimed: 0});
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.first.id, accountId: oauth.account.id}}), 0,
        "移除后重新认领不能把访问还回来");
});

test("removing a legacy member whose invitation is still pending closes that invitation", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "COEXIST", mode: "OAUTH_EMAIL", allowOAuth: true});
    const f = await seedGrade(school, {suffix: "COEXIST"});
    const email = `coexist-${randomUUID().slice(0, 8)}@example.test`;
    const oauth = await makeOAuthAccount(school, {email});
    const invite = await makeInvite(f.first, {email, role: "TEACHER", invitedBy: f.admin.account.id});
    // 修复前留下的旧数据：直接成员与待认领邀请同时存在。
    await makeMember(f.first, oauth.account, "TEACHER");

    const removed = await call(f.admin.token, "DELETE", subscribePath(f.first.id, oauth.account.id));
    assert.equal(removed.status, 204, `移除旧成员应当成功，实际 ${removed.status}`);

    const closed = await prisma.workspaceMemberInvite.findUniqueOrThrow({where: {id: invite.id}});
    assert.ok(closed.claimedAt, "移除直接成员时要把它名下那张待认领邀请收口");
    assert.equal(closed.claimedByAccountId, oauth.account.id, "记成已由此账号认领，邀请行保留");
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.first.id, accountId: oauth.account.id}}), 0);
    assert.deepEqual(await claimWorkspaceInvitations({accountId: oauth.account.id, email}), {claimed: 0},
        "同一可信身份重新登录也不该复活");
});

test("a member without a trusted email never touches another identity's invitation", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "OTHER", mode: "OAUTH_EMAIL", allowOAuth: true});
    const f = await seedGrade(school, {suffix: "OTHER"});
    const email = `other-${randomUUID().slice(0, 8)}@example.test`;
    const oauth = await makeOAuthAccount(school, {email});
    const invite = await makeInvite(f.first, {email, role: "TEACHER", invitedBy: f.admin.account.id});
    const teacher = await makeTeacher(school, {username: "plain.teacher", name: "无邮箱教师"});
    await makeMember(f.first, teacher.account, "VIEWER");

    const removed = await call(f.admin.token, "DELETE", subscribePath(f.first.id, teacher.account.id));
    assert.equal(removed.status, 204, `移除本地成员应当成功，实际 ${removed.status}`);
    const untouched = await prisma.workspaceMemberInvite.findUniqueOrThrow({where: {id: invite.id}});
    assert.equal(untouched.claimedAt, null, "没有可信邮箱的账号不能替别人的邮箱身份认领");
    assert.equal(untouched.claimedByAccountId, null);
    assert.deepEqual(await claimWorkspaceInvitations({accountId: oauth.account.id, email}), {claimed: 1},
        "邀请仍属于真正的可信邮箱主人");
});

test("the allocation tool refuses to remove a member who still owns a pending invitation", async (t) => {
    if (!enabled) return t.skip(skip);
    const school = await makeSchool({suffix: "PENDING", mode: "OAUTH_EMAIL", allowOAuth: true});
    const f = await seedGrade(school, {suffix: "PENDING"});
    await requireApi(school.id, f.admin.token);
    const email = `pending-${randomUUID().slice(0, 8)}@example.test`;
    const oauth = await makeOAuthAccount(school, {email});
    const invite = await makeInvite(f.first, {email, role: "TEACHER", invitedBy: f.admin.account.id});
    // 旧数据：直接成员与待认领邀请同时存在（修复前留下的样子）。
    await makeMember(f.first, oauth.account, "TEACHER");

    const removal = planBody({mode: "OAUTH_EMAIL", term: f.term, grade: f.grade, teachers: [
        {accountId: oauth.account.id, email, access: [{workspaceId: f.first.id, operation: "REMOVE"}]},
    ]});
    const blocked = data(await preview(f, removal));
    assert.equal(blocked.canApply, false, "还有待认领邀请时不能直接移除");
    const blockedRow = blocked.changes.find(row => row.action === "BLOCK" && /待认领邀请/.test(row.message ?? ""));
    assert.ok(blockedRow, "阻断要落在访问行上，并说明先撤回邀请");
    assert.equal(blockedRow.key, "teacher:0:access:0");
    const refused = data(await commit(f, {...removal, expectedVersion: blocked.version, expectedEvidence: blocked.evidence}));
    assert.equal(refused.state, "BLOCKED", `不能悄悄移除，实际 ${refused.state}`);
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.first.id, accountId: oauth.account.id}}), 1,
        "阻断时成员仍在");

    // 先明确撤回那张邀请，再移除直接访问。
    const revoke = planBody({mode: "OAUTH_EMAIL", term: f.term, grade: f.grade, teachers: [
        {accountId: oauth.account.id, email, access: [{workspaceId: f.first.id, operation: "REVOKE", invitationId: invite.id}]},
    ]});
    const revoked = await prepared(f, revoke);
    assert.equal(data(await commit(f, revoked.request)).state, "APPLIED");
    assert.equal(await prisma.workspaceMemberInvite.count({where: {id: invite.id}}), 0, "撤回后邀请行不再存在");

    const after = await prepared(f, removal);
    assert.equal(data(await commit(f, after.request)).state, "APPLIED");
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.first.id, accountId: oauth.account.id}}), 0);
    assert.deepEqual(await claimWorkspaceInvitations({accountId: oauth.account.id, email}), {claimed: 0},
        "邀请已撤回，重新登录也不会复活");
});
