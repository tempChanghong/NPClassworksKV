/**
 * 当前学期正式启用（/api/v2/admin/schools/:schoolId/term-preparation/drafts/:termId/activate）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「用检查页给出的启用证明把一份 DRAFT 变成全校当前学期」钉在数据库与真实路由上：
 *   - 证明里都有什么（版本、学期版本、诊断版本、逐屏版本），数据一动证明就失效；
 *   - 成功时到底改了哪些行：谁被归档、谁被启用、哪些屏被改绑、哪些屏按原样留在旧班；
 *   - 失效证明、重复启用、两位管理员并发启用不同草稿时绝不留下半个学期；
 *   - 回执按「操作者 + 学校」隔离，同校另一位管理员也取不到；
 *   - 旧网页 readiness / activate 的强制与「不重绑」参数保持原行为；
 *   - 旧网页在检查之后新增或停用一块屏，会让证明失效（这是本轮最常见的并发）；
 *   - 启用请求在等待学校行锁期间别人改了屏，「放锁后重读」必须判 STALE 而不是照旧执行。
 *
 * 运行（隔离库）：
 *   $env:DATABASE_URL='postgresql://…/term_activation_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/termActivation.integration.test.js
 *
 * 三处对契约的读法，产品落地后如需调整请改这里并说明：
 *   1. 本文件在 NPEP 关闭下运行，因此「有落点的屏」只可能是 VERIFY；
 *      REPAIR_REQUIRED / AWAITING_REPORT / REPORTED 需要真实部署身份与设备，留给联调夹具。
 *      RETAINED_ORIGINAL 是「没有落点、绑定原样留在旧学期班」的确定性结果。
 *   2. STALE 用正常 200 信封 + data.state 表达（与草稿提交一致），不写任何行；
 *      「目标已不是 DRAFT」「启用学期已变」这类根本性变化才走 409 TERM_ACTIVATION_CHANGED。
 *   3. 同 requestId 重放同一份请求必须回同一份回执；换目标再用同一编号属于冲突，
 *      本文件接受 409（错误码以 _CONFLICT 结尾）或原回执重放两种裁决，但都必须零新增行。
 *   4. 归档旧学期会让原凭据失效（数据库触发器），检查与回执都必须带 archiveInvalidatesNative:true；
 *      RETAINED_ORIGINAL 只表示绑定行没被移动，不表示那台大屏还能访问。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import express from "express";

import academicAdminRouter from "../routes/v2/academic-admin.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {localProviderId} from "../domain/localAccount.js";
import pg from "pg";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const skip = enabled ? false : "需要 RUN_DATABASE_TESTS=true 与隔离数据库";

const PREFIX = `TA${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const TARGET_YEAR = 2101;
const TARGET_SEMESTER = 1;
const HEX = /^[0-9a-f]{64}$/;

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
    assert.equal(response.body?.success, false, "拒绝响应仍是 success:true");
    if (code !== undefined) assert.equal(response.body?.code, code, `错误码不符：${response.body?.code}`);
    return response.body;
}

const basePath = (schoolId) => `/api/v2/admin/schools/${schoolId}/term-preparation`;
const previewPath = (schoolId) => `${basePath(schoolId)}/preview`;
const draftPath = (schoolId, termId) => `${basePath(schoolId)}/drafts/${termId}`;
const checkPath = (schoolId, termId) => `${draftPath(schoolId, termId)}/check`;
const activatePath = (schoolId, termId) => `${draftPath(schoolId, termId)}/activate`;
const activationReceiptPath = (schoolId, requestId) => `${basePath(schoolId)}/activation-receipts/${requestId}`;
const readinessPath = (termId, suffix = "") => `/api/v2/admin/terms/${termId}/transition-readiness${suffix}`;
const legacyActivatePath = (termId) => `/api/v2/admin/terms/${termId}/activate`;

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix) {
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`, name: `启用回归学校 ${suffix}`}});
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

async function makeTerm(school, {status = "ACTIVE", year = 2099, semester = 2, name = "当前学期"} = {}) {
    return prisma.academicTerm.create({data: {schoolId: school.id, name, academicYear: year, semester, status}});
}

async function makeGrade(term, {code = "G1", name = "高一"} = {}) {
    return prisma.grade.create({data: {termId: term.id, code, name}});
}

async function makeClass(term, grade, {code, name}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive: true,
    }});
}

async function makeSubject(school, {code = "MATH", name = "数学"} = {}) {
    return prisma.subject.create({data: {schoolId: school.id, code, name}});
}

async function makeScreen(school, adminClass, createdByAccountId, {name = "教室大屏", active = true} = {}) {
    return prisma.classroomScreenBinding.create({data: {
        schoolId: school.id,
        administrativeClassId: adminClass.id,
        name,
        tokenHash: randomUUID().replace(/-/g, ""),
        isActive: active,
        createdByAccountId,
    }});
}

/** 一个当前学期 + 三位管理员/教师 + 3 个行政班 + 两块大屏（一块可映射、一块无落点）。 */
async function seed(suffix) {
    const school = await makeSchool(suffix);
    const admin = await makeAccount(school, {name: "学校管理员", username: `admin-${suffix}`, role: "ADMIN"});
    const admin2 = await makeAccount(school, {name: "另一位管理员", username: `admin2-${suffix}`, role: "ADMIN"});
    const viewer = await makeAccount(school, {name: "只读成员", username: `viewer-${suffix}`, role: "VIEWER"});
    const term = await makeTerm(school);
    const grade = await makeGrade(term);
    await makeSubject(school);
    const class7 = await makeClass(term, grade, {code: "C07", name: "高一（7）班"});
    const class8 = await makeClass(term, grade, {code: "C08", name: "高一（8）班"});
    const class10 = await makeClass(term, grade, {code: "C10", name: "高一（10）班"});
    // 草稿会整份复制当前学期的班，所以"没有落点"的屏只能挂在别的学期：
    // 历史学期里的 C99 在新草稿中没有同码班，它必须原样留在原班。
    const pastTerm = await makeTerm(school, {status: "ARCHIVED", year: 2098, semester: 2, name: "历史学期"});
    const pastGrade = await makeGrade(pastTerm, {code: "G0", name: "历史年级"});
    const pastClass = await makeClass(pastTerm, pastGrade, {code: "C99", name: "历史（99）班"});
    const mappedScreen = await makeScreen(school, class7, admin.id, {name: "高一（7）班 大屏"});
    const orphanScreen = await makeScreen(school, pastClass, admin.id, {name: "历史（99）班 大屏"});
    return {
        school, admin, admin2, viewer, term, grade, class7, class8, class10,
        pastTerm, pastGrade, pastClass, mappedScreen, orphanScreen,
        adminToken: await tokenFor(admin),
        admin2Token: await tokenFor(admin2),
        viewerToken: await tokenFor(viewer),
    };
}

const targetTerm = (overrides = {}) => ({
    academicYear: TARGET_YEAR,
    semester: TARGET_SEMESTER,
    name: "目标学期",
    startsAt: "2101-02-20T00:00:00.000Z",
    endsAt: "2101-07-10T00:00:00.000Z",
    ...overrides,
});

async function preview(f, overrides = {}) {
    return call(f.adminToken, "POST", previewPath(f.school.id),
        {sourceTermId: f.term.id, target: targetTerm(overrides)});
}

/** 建一份草稿：整份复制当前学期（C07/C08/C10），历史学期的 C99 不在其中，因此只能保留原绑定。 */
async function draft(f, {token, overrides} = {}) {
    const value = data(await preview(f, overrides));
    const committed = data(await call(token ?? f.adminToken, "POST", basePath(f.school.id), {
        sourceTermId: f.term.id,
        target: {...targetTerm(overrides), ...{}},
        requestId: randomUUID(),
        expectedVersion: value.version,
    }));
    assert.equal(committed.state, "APPLIED");
    return committed.receipt.termId;
}

async function readCheck(f, termId, token) {
    return call(token ?? f.adminToken, "GET", checkPath(f.school.id, termId));
}

/** 探针：产品未接入时给出可执行提示，而不是一屏 404 断言噪音。 */
async function requireActivationApi(f, termId) {
    const response = await readCheck(f, termId);
    if (response.status === 404) {
        throw new Error(
            "学期启用接口尚未接入：启用前检查返回 404。"
            + " 请先挂载 /schools/:schoolId/term-preparation/drafts/:termId/check 与 …/activate。",
        );
    }
    const value = data(response);
    const proof = value.activationProof;
    if (proof === undefined || proof === null) {
        throw new Error(
            "启用前检查还没有返回 activationProof。"
            + " 期望 {version, termVersion, diagnosticsVersion, screens:[{bindingId, version}]}；"
            + " 同时需要 POST …/drafts/:termId/activate 与 GET /term-preparation/activation-receipts/:requestId。",
        );
    }
    assert.match(proof.version, HEX, "activationProof.version 必须是 64 位小写十六进制");
    assert.match(proof.termVersion, HEX, "activationProof.termVersion 必须是 64 位小写十六进制");
    assert.match(proof.diagnosticsVersion, HEX, "activationProof.diagnosticsVersion 必须是 64 位小写十六进制");
    assert.ok(Array.isArray(proof.screens), "activationProof.screens 必须是数组");
    for (const row of proof.screens) {
        assert.equal(typeof row.bindingId, "string");
        assert.match(row.version, HEX, `屏 ${row.bindingId} 的证明版本必须是 64 位小写十六进制`);
    }
    return value;
}

async function activate(f, termId, proof, {requestId = randomUUID(), token} = {}) {
    return call(token ?? f.adminToken, "POST", activatePath(f.school.id, termId), {requestId, proof});
}

const overviewPath = (schoolId, query = "") =>
    `/api/v2/admin/schools/${schoolId}/management-overview/current${query}`;

/**
 * 总览里「仍留在原班」的屏：只有在启用过、回执里确实没重绑、绑定也没被人工挪走时才出现。
 * 这条待办是 Console 的入口，多一条或少一条都会让管理员跑到错的班级。
 */
async function retainedTasks(f, query = "?termPreparation=1") {
    const value = data(await call(f.adminToken, "GET", overviewPath(f.school.id, query)));
    return value.tasks.filter((task) => task.code === "TERM_SCREEN_RETAINED_ORIGINAL");
}

/* ------------------------------------------------ 并发：学校行锁上的真实等待 */

/**
 * 用一条独立连接扮演「另一位管理员 / 旧网页」：先取学校行锁，再改绑定。
 * 旧网页的屏幕写入现在也走同一把锁，所以这段就是它那笔事务的前半段。
 */
async function holdSchoolLock(schoolId, applicationName) {
    if (!process.env.DATABASE_URL) throw new Error("并发用例需要 DATABASE_URL：必须与 Prisma 适配器连同一个库");
    const client = new pg.Client({connectionString: process.env.DATABASE_URL, application_name: applicationName});
    await client.connect();
    try {
        await client.query("BEGIN");
        await client.query('SELECT "id" FROM "School" WHERE "id" = $1 FOR UPDATE', [schoolId]);
        const {rows} = await client.query("SELECT pg_backend_pid() AS pid");
        return {client, pid: rows[0].pid};
    } catch (error) {
        await client.end().catch(() => {});
        throw error;
    }
}

/**
 * 设备凭据钉在 `npepBindingRevision` 上：归档学期、停用/改班都会让 revision +1（数据库触发器），
 * 设备随即 401 并被 NPEduTools 挂起。所以「旧凭据不变」= 所有绑定的 revision 一个都没动。
 */
const bindingRevisions = (schoolId) => prisma.classroomScreenBinding.findMany({
    where: {schoolId},
    select: {id: true, npepBindingRevision: true},
    orderBy: {id: "asc"},
});

/**
 * 等一个「正被当前持锁会话挡住的请求」出现在锁等待队列上，再放行后续写入。
 * 不用固定 sleep：只要请求没经过学校行锁，这里就会超时并说明原因。
 */
async function waitForLockWaiter(holder, {timeout = 10000, label = "启用请求"} = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        // 统计视图在一个事务里默认用快照，必须先清掉才看得到新出现的等待者。
        await holder.client.query("SELECT pg_stat_clear_snapshot()");
        const {rows} = await holder.client.query(`
            SELECT w.pid, w.state, w.wait_event_type, w.wait_event, w.query
              FROM pg_stat_activity w
             WHERE w.datname = current_database()
               AND w.pid <> pg_backend_pid()
               AND w.wait_event_type = 'Lock'
               AND pg_backend_pid() = ANY (pg_blocking_pids(w.pid))`);
        if (rows.length > 0) return rows[0];
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`${label} 在 ${timeout}ms 内没有出现在学校行锁的等待队列上：`
        + "说明它没有走 lockSchoolManagement，或锁的粒度与预期不同。"
        + "（wait_event 只对同角色会话可见；若见证连接与 Prisma 不是同一角色，需给见证角色 pg_read_all_stats。）");
}

/* ---------------------------------------------------------------- 断言辅助 */

const termRow = (id) => prisma.academicTerm.findUnique({where: {id}});
const activeTerms = (schoolId) => prisma.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: {id: true}});
const bindingOf = (id) => prisma.classroomScreenBinding.findUnique({
    where: {id}, select: {id: true, administrativeClassId: true, isActive: true, schoolId: true},
});

function assertNoWrite(snapshot, actual, label) {
    assert.deepEqual(actual, snapshot, `${label} 之后不应有任何写入`);
}

/**
 * 归档原学期时数据库触发器会让原凭据失效——即使绑定没有移动。
 * 因此响应必须显式声明这一点；「保留原绑定」不等于「设备还能访问」。
 */
function assertInvalidatesNative(payload) {
    const flag = payload?.archiveInvalidatesNative ?? payload?.receipt?.archiveInvalidatesNative;
    assert.equal(flag, true, "归档原学期必须声明 archiveInvalidatesNative:true");
}

/** 启用前后要对比的全部"会被写"的行。 */
async function snapshot(schoolId) {
    const [terms, bindings, preparationReceipts, activationReceipts] = await Promise.all([
        prisma.academicTerm.findMany({where: {schoolId}, select: {id: true, status: true}, orderBy: {id: "asc"}}),
        prisma.classroomScreenBinding.findMany({
            where: {schoolId},
            select: {id: true, administrativeClassId: true, isActive: true},
            orderBy: {id: "asc"},
        }),
        prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS count FROM "TermPreparationReceipt" WHERE "schoolId" = $1`, schoolId)
            .catch(() => [{count: -1}]),
        prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS count FROM "TermActivationReceipt" WHERE "schoolId" = $1`, schoolId)
            .catch(() => [{count: -1}]),
    ]);
    return {
        terms,
        bindings,
        receipts: {
            preparation: preparationReceipts[0]?.count ?? -1,
            activation: activationReceipts[0]?.count ?? -1,
        },
    };
}

/* ---------------------------------------------------------------- 全局钩子 */

test.before(async () => {
    if (!enabled) return;
    process.env.FRONTEND_URL = "https://school.example.test/";
    const app = express();
    app.use(express.json({limit: "2mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use(errorHandler);
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (!enabled) return;
    const schools = await prisma.school.findMany({where: {code: {startsWith: PREFIX}}, select: {id: true}});
    if (schools.length > 0) {
        const ids = schools.map((row) => row.id);
        await prisma.auditLog.deleteMany({where: {schoolId: {in: ids}}}).catch(() => {});
        // 大屏绑定对创建者是必填关系；回执表按 schoolId 存，两者都要先清。
        await prisma.classroomScreenBinding.deleteMany({where: {schoolId: {in: ids}}}).catch(() => {});
        for (const table of ["TermActivationReceipt", "TermPreparationReceipt"]) {
            await prisma.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "schoolId" = ANY($1::text[])`, ids).catch(() => {});
        }
        await prisma.$executeRawUnsafe(`DELETE FROM "School" WHERE "id" = ANY($1::text[])`, ids).catch(() => {});
    }
    await prisma.account.deleteMany({where: {providerId: {startsWith: PREFIX}}});
    await prisma.account.deleteMany({where: {name: {contains: PREFIX}}});
});

/* ------------------------------------------------------------------ 用例 */

test("the check hands out a proof that covers every active screen", {skip}, async () => {
    const f = await seed("A");
    const termId = await draft(f);
    const value = await requireActivationApi(f, termId);

    assert.equal(value.term.id, termId);
    assert.equal(value.term.status, "DRAFT");
    assert.equal(value.activeTerm?.id, f.term.id);
    assertInvalidatesNative(value);

    const proof = value.activationProof;
    const bindingIds = value.screens.map((row) => row.bindingId).sort();
    assert.deepEqual(proof.screens.map((row) => row.bindingId).sort(), bindingIds,
        "证明必须逐条覆盖检查页列出的每一块启用大屏（按绑定编号对齐）");
    assert.equal(new Set(proof.screens.map((row) => row.bindingId)).size, proof.screens.length, "同一块屏只应出现一次");

    // 证明与检查结果同源：同一次读取里版本稳定。
    const again = data(await readCheck(f, termId));
    assert.equal(again.activationProof.version, proof.version);
    assert.deepEqual(again.activationProof.screens, proof.screens);
});

test("activation archives the previous term and moves only the screens that have a landing class", {skip}, async () => {
    const f = await seed("B");
    const termId = await draft(f);
    const before = await requireActivationApi(f, termId);
    const orphanBefore = await bindingOf(f.orphanScreen.id);

    const requestId = randomUUID();
    const applied = data(await activate(f, termId, before.activationProof, {requestId}));
    assert.equal(applied.state, "APPLIED");
    assert.equal(applied.receipt.requestId, requestId);
    assert.equal(applied.receipt.term.id, termId);
    assertInvalidatesNative(applied);
    assert.equal(applied.receipt.archivedTerm?.id, f.term.id, "旧启用学期必须被归档并回执出来");
    assert.equal(await (await termRow(termId)).status, "ACTIVE");
    assert.equal((await termRow(f.term.id)).status, "ARCHIVED");
    assert.deepEqual((await activeTerms(f.school.id)).map((row) => row.id), [termId], "全校只能有一个启用学期");

    // 高一（7）在草稿里有同码班 → 绑定改到新班；历史学期的（99）班没有落点 → 原样保留。
    const newClass7 = await prisma.workspace.findFirst({
        where: {termId, code: "C07", type: "ADMIN_CLASS"}, select: {id: true},
    });
    assert.ok(newClass7, "草稿里应有同码的 C07");
    const mapped = await bindingOf(f.mappedScreen.id);
    assert.equal(mapped.administrativeClassId, newClass7.id, "有落点的屏应改绑到新学期同码班");
    assert.equal(mapped.isActive, true, "改绑不等于停用绑定");
    assert.deepEqual(await bindingOf(f.orphanScreen.id), orphanBefore, "没有落点的屏一个字段都不该动");

    assert.equal(applied.receipt.reboundScreens, 1);
    const byId = new Map(applied.screens.map((row) => [row.bindingId, row]));
    assert.equal(byId.size, 2);
    assert.equal(byId.get(f.orphanScreen.id).status, "RETAINED_ORIGINAL", "无落点的屏按 RETAINED_ORIGINAL 报告");
    // 「保留原绑定」只说明绑定行没被移动；归档触发器仍让原凭据失效，
    // 所以这条状态不能读成「这台大屏还能继续用」，要配合 archiveInvalidatesNative 一起解释。
    assert.ok(["VERIFY", "REPAIR_REQUIRED", "AWAITING_REPORT", "REPORTED"].includes(byId.get(f.mappedScreen.id).status),
        `有落点的屏状态超出约定集合：${byId.get(f.mappedScreen.id).status}`);
    // NPEP 关闭时没有部署身份，有落点的屏只能是 VERIFY。
    assert.equal(byId.get(f.mappedScreen.id).status, "VERIFY");
    assert.equal(applied.receipt.screens.length, 2);
});

test("a receipt belongs to the administrator who asked for it", {skip}, async () => {
    const f = await seed("C");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;
    const requestId = randomUUID();
    data(await activate(f, termId, proof, {requestId}));

    const mine = data(await call(f.adminToken, "GET", activationReceiptPath(f.school.id, requestId)));
    assert.equal(mine.receipt.requestId, requestId);
    assert.equal(mine.receipt.term.id, termId);
    assertInvalidatesNative(mine);
    assert.ok(Array.isArray(mine.screens));
    assert.equal(mine.screens.length, 2);

    failure(await call(f.admin2Token, "GET", activationReceiptPath(f.school.id, requestId)),
        404, "TERM_ACTIVATION_RECEIPT_NOT_FOUND");
    failure(await call(f.viewerToken, "GET", activationReceiptPath(f.school.id, requestId)), 403);
    failure(await call(f.adminToken, "GET", activationReceiptPath(f.school.id, randomUUID())),
        404, "TERM_ACTIVATION_RECEIPT_NOT_FOUND");
});

test("the same request number replays its own result", {skip}, async () => {
    const f = await seed("D");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;
    const requestId = randomUUID();
    const first = data(await activate(f, termId, proof, {requestId}));
    const before = await snapshot(f.school.id);

    const replay = await activate(f, termId, proof, {requestId});
    const replayed = data(replay);
    assert.equal(replayed.state, "APPLIED");
    assert.deepEqual(replayed.receipt, first.receipt, "同一编号重放必须回同一份回执");
    assertNoWrite(before, await snapshot(f.school.id), "同一编号重放");
});

test("a proof goes stale when the old web page adds a screen", {skip}, async () => {
    const f = await seed("E");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;

    // 旧网页在检查之后新登记一块屏：证明里的逐屏列表不再完整。
    const late = await makeScreen(f.school, f.class7, f.admin.id, {name: "检查之后新登记的大屏"});
    const before = await snapshot(f.school.id);

    const response = await activate(f, termId, proof);
    const value = data(response);
    assert.equal(value.state, "STALE", `预期 STALE，实际 ${JSON.stringify(value)}`);
    assert.ok(Array.isArray(value.changes) && value.changes.length > 0, "STALE 必须说明变了什么");
    for (const change of value.changes) assert.equal(typeof change, "string");
    assert.ok(Object.hasOwn(value, "check"), "STALE 应带 check 字段（可为 null 或最新检查）");
    if (value.check) {
        assert.equal(value.check.term.id, termId);
        const ids = value.check.screens.map((row) => row.bindingId);
        assert.ok(ids.includes(late.id), "最新检查应包含新登记的屏");
    }
    assertNoWrite(before, await snapshot(f.school.id), "失效证明");
});

test("a proof goes stale when a listed screen is deactivated", {skip}, async () => {
    const f = await seed("F");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;

    await prisma.classroomScreenBinding.update({where: {id: f.orphanScreen.id}, data: {isActive: false}});
    const before = await snapshot(f.school.id);

    const value = data(await activate(f, termId, proof));
    assert.equal(value.state, "STALE");
    assertNoWrite(before, await snapshot(f.school.id), "屏被停用后的失效证明");
});

test("activating twice with a fresh proof is refused once the term is already active", {skip}, async () => {
    const f = await seed("G");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;
    data(await activate(f, termId, proof));

    const before = await snapshot(f.school.id);
    const second = await readCheck(f, termId);
    // 已启用后检查页应拒绝，或至少不再给可用证明。
    if (second.status === 200) {
        failure(await activate(f, termId, data(second).activationProof ?? proof), 409, "TERM_ACTIVATION_CHANGED");
    } else {
        failure(second, 409, "TERM_DRAFT_CHANGED");
    }
    assertNoWrite(before, await snapshot(f.school.id), "重复启用");
});

test("two administrators activating different drafts leave exactly one active term", {skip}, async () => {
    const f = await seed("H");
    const firstTerm = await draft(f, {overrides: {name: "目标学期 A"}});
    const secondTerm = await draft(f, {overrides: {name: "目标学期 B", semester: 2}});
    const firstProof = (await requireActivationApi(f, firstTerm)).activationProof;
    const secondProof = (await requireActivationApi(f, secondTerm)).activationProof;
    const before = await snapshot(f.school.id);

    const [left, right] = await Promise.all([
        activate(f, firstTerm, firstProof, {requestId: randomUUID()}),
        activate(f, secondTerm, secondProof, {requestId: randomUUID()}),
    ]);

    const applied = [left, right].filter((response) => response.status === 200 && response.body?.data?.state === "APPLIED");
    assert.equal(applied.length, 1, `并发启用应恰好成功一次，实际 ${left.status}/${right.status}`);
    const loser = left.status === 200 && left.body?.data?.state === "APPLIED" ? right : left;
    assert.ok(
        (loser.status === 200 && loser.body?.data?.state === "STALE")
        || (loser.status === 409 && /TERM_ACTIVATION_(CHANGED|STALE)|TERM_DRAFT_CHANGED/.test(loser.body?.code || "")),
        `落败方必须是 STALE 或明确的 409，实际 ${loser.status} ${loser.body?.code || ""}`,
    );

    const active = await activeTerms(f.school.id);
    assert.equal(active.length, 1, "并发后全校只能有一个启用学期");
    const after = await snapshot(f.school.id);
    const loserTerm = active[0].id === firstTerm ? secondTerm : firstTerm;
    assert.equal((await termRow(loserTerm)).status, "DRAFT", "落败的草稿保持 DRAFT");
    const beforeClassOf = new Map(before.bindings.map((row) => [row.id, row.administrativeClassId]));
    const moved = after.bindings.filter((row) => beforeClassOf.get(row.id) !== row.administrativeClassId);
    assert.equal(moved.length, 1, "只有赢家能改绑它自己那份草稿里可映射的那一块屏");
});

test("a school with no active term can still be activated, and reports no archived term", {skip}, async () => {
    const school = await makeSchool("I");
    const admin = await makeAccount(school, {name: "管理员", username: "admin-i", role: "ADMIN"});
    const adminToken = await tokenFor(admin);
    await makeSubject(school);
    const draftTerm = await makeTerm(school, {status: "DRAFT", year: TARGET_YEAR, semester: TARGET_SEMESTER, name: "首个学期"});
    const grade = await makeGrade(draftTerm);
    await makeClass(draftTerm, grade, {code: "C07", name: "高一（7）班"});

    const f = {school, admin, adminToken};
    const value = await requireActivationApi(f, draftTerm.id);
    assert.equal(value.activeTerm, null);

    const applied = data(await activate(f, draftTerm.id, value.activationProof));
    assert.equal(applied.state, "APPLIED");
    assert.equal(applied.receipt.archivedTerm, null, "没有前任启用学期时 archivedTerm 必须是 null");
    assert.equal(applied.receipt.reboundScreens, 0);
    assert.deepEqual((await activeTerms(school.id)).map((row) => row.id), [draftTerm.id]);
});

test("an outsider, a viewer and a revoked member cannot activate", {skip}, async () => {
    const f = await seed("J");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;

    const outsider = await makeSchool("J2");
    const outsiderAdmin = await makeAccount(outsider, {name: "外校管理员", username: "admin-j2", role: "ADMIN"});
    const outsiderToken = await tokenFor(outsiderAdmin);

    failure(await activate(f, termId, proof, {token: outsiderToken}), 403, "SCHOOL_ADMIN_REQUIRED");
    failure(await activate(f, termId, proof, {token: f.viewerToken}), 403);
    failure(await call(outsiderToken, "GET", checkPath(f.school.id, termId)), 403);

    // 撤销管理权限后必须立刻失去启用能力。
    await prisma.schoolMember.update({
        where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.admin2.id}},
        data: {role: "VIEWER"},
    });
    failure(await activate(f, termId, proof, {token: f.admin2Token}), 403);
    assert.equal((await termRow(termId)).status, "DRAFT");
});

test("the legacy readiness hands out the same activation version and refuses a stale one", {skip}, async () => {
    const f = await seed("K");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;

    const ready = data(await call(f.adminToken, "GET", readinessPath(termId)));
    assert.match(ready.activationVersion, HEX, "旧 readiness 必须给出 activationVersion");
    assert.equal(ready.activationVersion, proof.version, "新旧两条路必须指向同一份启用版本");

    const fresh = await call(f.adminToken, "GET", readinessPath(termId, `?activationVersion=${ready.activationVersion}`));
    assert.equal(fresh.status, 200);
    assert.notEqual(fresh.body?.data?.stale, true, "版本一致时不得报无效");

    const stale = await call(f.adminToken, "GET", readinessPath(termId, `?activationVersion=${"0".repeat(64)}`));
    if (stale.status === 200) {
        assert.equal(stale.body?.data?.stale, true, "版本不一致时旧 readiness 必须自报无效");
    } else {
        failure(stale, 409);
    }

    const before = await snapshot(f.school.id);
    failure(await call(f.adminToken, "POST", legacyActivatePath(termId), {expectedVersion: "0".repeat(64)}), 409);
    assertNoWrite(before, await snapshot(f.school.id), "旧入口失效版本");
});

test("the legacy ordinary activate keeps rebindScreens:false and the original result shape", {skip}, async () => {
    const f = await seed("L");
    const termId = await draft(f);
    const mappedBefore = await bindingOf(f.mappedScreen.id);

    const activated = data(await call(f.adminToken, "POST", legacyActivatePath(termId), {
        rebindScreens: false,
        expectedVersion: (await requireActivationApi(f, termId)).activationProof.version,
    }));
    assert.equal(activated.term.id, termId);
    assert.equal(activated.reboundScreens, 0, "rebindScreens:false 时一块都不该改绑");
    assert.ok(Array.isArray(activated.unmappedScreens), "旧结果里的 unmappedScreens 必须保留");
    assert.deepEqual(await bindingOf(f.mappedScreen.id), mappedBefore, "不重绑时绑定保持原样");
    assert.equal((await termRow(f.term.id)).status, "ARCHIVED");
});

test("a proof from one draft is not accepted for another draft in the same school", {skip}, async () => {
    const f = await seed("M");
    const firstTerm = await draft(f, {overrides: {name: "目标学期 A"}});
    const secondTerm = await draft(f, {overrides: {name: "目标学期 B", semester: 2}});
    const firstProof = (await requireActivationApi(f, firstTerm)).activationProof;
    const before = await snapshot(f.school.id);

    const response = await activate(f, secondTerm, firstProof);
    assert.ok(
        (response.status === 200 && response.body?.data?.state === "STALE")
        || (response.status === 409 && /TERM_ACTIVATION_(CHANGED|STALE)/.test(response.body?.code || "")),
        `用别的草稿的证明必须被拒，实际 ${response.status} ${response.body?.code || ""}`,
    );
    assertNoWrite(before, await snapshot(f.school.id), "串用证明");
});

test("the overview reports a screen left on its original class only after activation", {skip}, async () => {
    const f = await seed("N");
    const termId = await draft(f);

    // 还没启用：没有回执，即使开了 termPreparation 也不该出现这条待办。
    assert.deepEqual(await retainedTasks(f), [], "启用前不应报保留原绑定");

    const proof = (await requireActivationApi(f, termId)).activationProof;
    assert.equal(data(await activate(f, termId, proof)).state, "APPLIED");

    // 默认入口不新增：旧 Console 严格枚举动作，多出来的待办会让它无从处理。
    assert.deepEqual(await retainedTasks(f, ""), [], "不带 termPreparation 时不得新增该待办");

    const [task] = await retainedTasks(f);
    assert.ok(task, "启用后必须报出仍留在原班的屏");
    assert.equal(task.source, "SCREEN");
    assert.equal(task.severity, "WARNING");
    assert.equal(task.screenId, f.orphanScreen.id, "必须指向仍原绑定的那一块屏");
    assert.equal(task.sourceTermId, f.pastTerm.id, "必须说明它还属于哪个学期");
    assert.equal(task.targetTab, "screens");
    assert.equal(task.action, "OPEN_WEB");
    assert.match(task.message, new RegExp(f.pastTerm.name), "文案要点出原学期");

    const single = await retainedTasks(f);
    assert.equal(single.length, 1, "已改绑到新班的屏不得出现在这条待办里");
    assert.equal(single.some((row) => row.screenId === f.mappedScreen.id), false);

    // 管理员后来替它选了新班：绑定不再指向原班，这条待办应当消失。
    const landing = await prisma.workspace.findFirst({where: {termId, code: "C07"}, select: {id: true}});
    await prisma.classroomScreenBinding.update({
        where: {id: f.orphanScreen.id},
        data: {administrativeClassId: landing.id},
    });
    assert.deepEqual(await retainedTasks(f), [], "换到新班后不得继续报保留原绑定");
});

test("two screens on the same class both follow it into the new term", {skip}, async () => {
    const f = await seed("O");
    // 同一个班里放第二块屏：启用时两块都要跟着走，且各算一台改绑。
    const second = await makeScreen(f.school, f.class7, f.admin.id, {name: "高一（7）班 后排"});
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;
    assert.equal(proof.screens.length, 3, "证明必须覆盖三块启用中的屏");

    const applied = data(await activate(f, termId, proof));
    assert.equal(applied.state, "APPLIED");
    assert.equal(applied.receipt.reboundScreens, 2, "同班两块屏都要改绑");

    const landing = await prisma.workspace.findFirst({where: {termId, code: "C07"}, select: {id: true}});
    for (const screen of [f.mappedScreen, second]) {
        const row = await bindingOf(screen.id);
        assert.equal(row.administrativeClassId, landing.id, `屏 ${screen.id} 应改绑到新学期的同名班`);
        assert.equal(row.isActive, true);
    }
    // 没有落点的那块仍在原班，且总览只报它一条。
    assert.equal((await bindingOf(f.orphanScreen.id)).administrativeClassId, f.pastClass.id);
    const retained = await retainedTasks(f);
    assert.equal(retained.length, 1);
    assert.equal(retained[0].screenId, f.orphanScreen.id);
});

test("a submit that races a screen rename on the school lock goes stale", {skip}, async () => {
    const f = await seed("Q");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;
    const renamed = "高一（7）班 大屏（旧网页改名）";
    const revisions = await bindingRevisions(f.school.id);

    // A：另一位管理员/旧网页已经拿到学校行锁，正在改这块屏的名字（同一把锁）。
    const holder = await holdSchoolLock(f.school.id, "term-activation-holder");
    const pending = activate(f, termId, proof).then(
        (value) => ({value}),
        (error) => ({error}),
    );
    let waiter = null;
    try {
        // B 必须真的停在锁上：不是靠 sleep 猜，而是从 pg_stat_activity 看到它被本会话阻塞。
        waiter = await waitForLockWaiter(holder, {label: "启用请求"});
        assert.equal(waiter.wait_event_type, "Lock", `B 应在锁上等待，实际 ${JSON.stringify(waiter)}`);
        assert.match(waiter.query, /"School"/i, `等待中的语句应是在锁学校行，实际：${waiter.query}`);
        await holder.client.query('UPDATE "ClassroomScreenBinding" SET "name" = $2 WHERE "id" = $1',
            [f.mappedScreen.id, renamed]);
        await holder.client.query("COMMIT");
    } finally {
        await holder.client.end().catch(() => {});
    }

    let timeout = null;
    const outcome = await Promise.race([
        pending,
        new Promise((resolve) => {
            timeout = setTimeout(() => resolve({timeout: true}), 20000);
        }),
    ]);
    if (timeout) clearTimeout(timeout);
    assert.equal(outcome.timeout, undefined, "锁释放后启用请求仍未返回");
    assert.equal(outcome.error, undefined, `启用请求不该抛错：${outcome.error?.message ?? ""}`);

    // 放锁后 B 重读（产品在互斥锁之后用 ReadCommitted 重读），证明已过期。
    const response = outcome.value;
    assert.equal(response.status, 200, `应回 200 STALE，实际 ${response.status} ${response.body?.code || ""}`);
    assert.equal(response.body?.data?.state, "STALE", "改名发生在锁等待期间，必须判 STALE");
    const changes = response.body.data.changes;
    assert.ok(Array.isArray(changes) && changes.length > 0, "STALE 必须列出变化");
    const joined = changes.join("\n");
    assert.ok(joined.includes(f.mappedScreen.id), `变化清单必须指出这块绑定，实际：${joined}`);
    // 回包里带着锁后重读的检查结果：名字必须是 A 提交的那一个，说明读的不是等待前的快照。
    const reread = response.body.data.check.screens.find((row) => row.bindingId === f.mappedScreen.id);
    assert.equal(reread?.name, renamed, "STALE 回包的 check 必须已读到 A 提交后的新名字");

    // 学期与旧绑定都没被动过：没有归档、没有启用、没有启用回执。
    assert.equal((await termRow(f.term.id)).status, "ACTIVE", "原学期必须仍是启用状态");
    assert.equal((await termRow(termId)).status, "DRAFT", "草稿必须仍是准备中");
    assert.equal((await activeTerms(f.school.id)).length, 1, "不得出现第二个启用学期");
    const receipts = await prisma.$queryRawUnsafe(
        'SELECT COUNT(*)::int AS count FROM "TermActivationReceipt" WHERE "schoolId" = $1', f.school.id);
    assert.equal(receipts[0].count, 0, "STALE 不得写启用回执");
    const binding = await prisma.classroomScreenBinding.findUnique({
        where: {id: f.mappedScreen.id},
        select: {name: true, administrativeClassId: true, isActive: true},
    });
    assert.deepEqual(binding, {name: renamed, administrativeClassId: f.class7.id, isActive: true},
        "绑定必须保持 A 写下的那一行");
    // 没有归档就没有触发器带来的 revision +1：设备凭据原样有效。
    assert.deepEqual(await bindingRevisions(f.school.id), revisions,
        "STALE 不得改任何绑定的 npepBindingRevision（旧设备凭据仍有效）");
});

test("a session revoked while waiting for the school lock cannot activate the term", {skip}, async () => {
    const f = await seed("R");
    const termId = await draft(f);
    const proof = (await requireActivationApi(f, termId)).activationProof;
    const before = await snapshot(f.school.id);
    const holder = await holdSchoolLock(f.school.id, "term-activation-revoke");
    const pending = activate(f, termId, proof);
    try {
        await waitForLockWaiter(holder);
        const {rowCount} = await holder.client.query(
            'UPDATE "AccountSession" SET "revokedAt" = CURRENT_TIMESTAMP WHERE "accountId" = $1 AND "revokedAt" IS NULL',
            [f.admin.id]);
        assert.equal(rowCount, 1);
        await holder.client.query("COMMIT");
    } finally {
        await holder.client.end();
        await pending;
    }
    failure(await pending, 401, "AUTH_JWT_EXPIRED");
    assertNoWrite(before, await snapshot(f.school.id), "登录会话在等待期间撤销");
});
