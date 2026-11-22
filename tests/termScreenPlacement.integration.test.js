/**
 * 学期大屏落位（/api/v2/admin/schools/:schoolId/term-preparation/screen-placements/:bindingId）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「新学期已经启用、某块大屏仍原样留在旧学期班上」这件事的办理过程钉在数据库与真实路由上：
 *   - 页面给出哪些信息才够管理员判断（原班、可选目标班、逐目标版本、本次请求版本）；
 *   - 写入到底改了哪些行：绑定改到目标班、旧网页换班语义（凭据轮换）与原生触发器（设备撤权）都发生；
 *   - 谁在什么情况下会被拒：学校当前学期变了、保留绑定被人动过、目标班或目标班的大屏变了；
 *   - 回执按「操作者 + 学校」隔离，同编号重放回原回执，换请求必须冲突而不是覆盖；
 *   - 原启用人之外的学校管理员能接手；两人并发只允许一次成功；
 *   - 落位之后，启用回执的存档不变，动态结果里那一行补上 placement 并转为待核对；
 *     总览里「仍留在原班」的待办随之消失（只在客户端请求 screenPlacement 时才指向新页面）。
 *
 * 运行（隔离库，不要指向共享 5432 上的开发库）：
 *   $env:DATABASE_URL='postgresql://…/term_screen_placement_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/termScreenPlacement.integration.test.js
 *
 * 对契约的读法（产品落地后如需调整请改这里并说明）：
 *   1. 版本串只校验「有内容、同源稳定、数据一动就变」，不假定具体算法；
 *      当前实现是 sha256 十六进制，但断言只看它能不能挡住旧请求。
 *   2. 写入被拒统一 409 TERM_SCREEN_PLACEMENT_CHANGED，并用 details.reason 区分
 *      TERM_CHANGED / BINDING_CHANGED / TARGET_CHANGED；同编号换载荷按
 *      409 TERM_SCREEN_PLACEMENT_REQUEST_CONFLICT。并发失败的那一方走 CHANGED
 *      （它看到的「保留绑定」已经不成立），不是 500 或唯一索引原文。
 *   3. 只有「启用时留下、尚未落位」的屏有办理页面；已落位的屏、别人的落位、
 *      其它学期一律 404 TERM_SCREEN_PLACEMENT_NOT_AVAILABLE。
 *   4. 落位只改「绑定 + 凭据轮换 + 触发器撤权」，不产生设备配对；
 *      placement.status 的取值由设备观测决定，因此只校验契约内的四种状态。
 *   5. 没有 Console 回执的换班（旧网页直接改班）只能显示为 OBSERVED，且必须没有
 *      办理人/办理时间——不允许替别人编造一次落位。
 *   6. 落位后：启用回执的存档字段与 receipt.screens 逐字节不变，只有动态 screens
 *      里那一行变成 VERIFY 并补 placement；总览「仍留在原班」的待办消失。
 *      改按配对/首次上报显示需要真实设备与部署身份，留给联调夹具。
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

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const skip = enabled ? false : "需要 RUN_DATABASE_TESTS=true 与隔离数据库";

const PREFIX = `SP${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const TARGET_YEAR = 2102;
const TARGET_SEMESTER = 1;

/** 接口没挂载时的说明：这是本轮唯一会「全部跳过」的原因，写清楚要挂哪两条路由。 */
const PLACEMENT_PENDING = "学期大屏落位接口尚未挂载："
    + " GET /api/v2/admin/schools/:schoolId/term-preparation/screen-placements/:bindingId?termId=… 没有返回 JSON。"
    + " 需要同时挂上 POST 同路径与 GET /term-preparation/screen-placement-receipts/:requestId。";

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

const termBasePath = (schoolId) => `/api/v2/admin/schools/${schoolId}/term-preparation`;
const previewPath = (schoolId) => `${termBasePath(schoolId)}/preview`;
const draftPath = (schoolId, termId) => `${termBasePath(schoolId)}/drafts/${termId}`;
const checkPath = (schoolId, termId) => `${draftPath(schoolId, termId)}/check`;
const activatePath = (schoolId, termId) => `${draftPath(schoolId, termId)}/activate`;
const activationReceiptPath = (schoolId, requestId) => `${termBasePath(schoolId)}/activation-receipts/${requestId}`;
const placementPath = (schoolId, bindingId) => `${termBasePath(schoolId)}/screen-placements/${bindingId}`;
const placementReceiptPath = (schoolId, requestId) => `${termBasePath(schoolId)}/screen-placement-receipts/${requestId}`;
const legacyScreenPath = (schoolId, bindingId) => `/api/v2/admin/schools/${schoolId}/classroom-screens/${bindingId}`;
const overviewPath = (schoolId, query = "") =>
    `/api/v2/admin/schools/${schoolId}/management-overview/current${query}`;

function placementGet(f, bindingId = f.orphanScreen.id, {termId = f.termId, token} = {}) {
    return call(token ?? f.adminToken, "GET", `${placementPath(f.school.id, bindingId)}?termId=${encodeURIComponent(termId)}`);
}

function placementBody(page, target, {requestId = randomUUID(), termId = page.term.id, version, targetVersion} = {}) {
    return {
        requestId,
        termId,
        targetClassId: target.id,
        version: version ?? page.version,
        targetVersion: targetVersion ?? target.version,
    };
}

/**
 * 探针：路由没挂载时给出可执行提示，而不是在第一个断言处报「404 不是 2xx」。
 * 有路由但读不出来（5xx）属于产品错误，直接抛出来让人看见。
 */
async function requirePlacementApi(f) {
    const response = await placementGet(f);
    if (typeof response.body === "string") throw new Error(PLACEMENT_PENDING);
    if (response.status >= 500) {
        throw new Error(`大屏落位 GET 返回 ${response.status}：${String(response.body).slice(0, 300)}`);
    }
    const value = data(response);
    assert.equal(value.bindingId, f.orphanScreen.id, "页面必须回显被查询的绑定编号");
    assert.equal(typeof value.version, "string", "页面必须给出本次请求版本");
    assert.ok(value.version.length >= 16, `请求版本看起来不是内容摘要：${value.version}`);
    assert.ok(Array.isArray(value.candidates), "candidates 必须是数组");
    return value;
}

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix) {
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`, name: `落位回归学校 ${suffix}`}});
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

/**
 * 当前学期（2099，ACTIVE）里三个行政班 + 一块有落点的大屏；
 * 历史学期（2098，ARCHIVED）里 C99 + 一块没有落点的大屏——它才是要落位的那台。
 */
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
    const pastTerm = await makeTerm(school, {status: "ARCHIVED", year: 2098, semester: 2, name: "历史学期"});
    const pastGrade = await makeGrade(pastTerm, {code: "G0", name: "历史年级"});
    const pastClass = await makeClass(pastTerm, pastGrade, {code: "C99", name: "历史（99）班"});
    const homeScreen = await makeScreen(school, class7, admin.id, {name: "高一（7）班 大屏"});
    const orphanScreen = await makeScreen(school, pastClass, admin.id, {name: "历史（99）班 大屏"});
    return {
        school, admin, admin2, viewer, term, grade, class7, class8, class10,
        pastTerm, pastGrade, pastClass, homeScreen, orphanScreen,
        adminToken: await tokenFor(admin),
        admin2Token: await tokenFor(admin2),
        viewerToken: await tokenFor(viewer),
    };
}

const targetTerm = (overrides = {}) => ({
    academicYear: TARGET_YEAR,
    semester: TARGET_SEMESTER,
    name: "目标学期",
    startsAt: "2102-02-20T00:00:00.000Z",
    endsAt: "2102-07-10T00:00:00.000Z",
    ...overrides,
});

/** 准备一份「新学期已启用、某块屏留在旧班」的真实状态：走完整草稿 + 启用，而不是直接改库。 */
async function prepare(suffix) {
    const f = await seed(suffix);
    const preview = data(await call(f.adminToken, "POST", previewPath(f.school.id),
        {sourceTermId: f.term.id, target: targetTerm()}));
    const committed = data(await call(f.adminToken, "POST", termBasePath(f.school.id), {
        sourceTermId: f.term.id,
        target: targetTerm(),
        requestId: randomUUID(),
        expectedVersion: preview.version,
    }));
    assert.equal(committed.state, "APPLIED", "草稿提交应直接生效");
    const termId = committed.receipt.termId;

    const check = data(await call(f.adminToken, "GET", checkPath(f.school.id, termId)));
    const activationRequestId = randomUUID();
    const activated = data(await call(f.adminToken, "POST", activatePath(f.school.id, termId),
        {requestId: activationRequestId, proof: check.activationProof}));
    assert.equal(activated.state, "APPLIED", "启用应直接生效");
    return {
        ...f,
        termId,
        activationRequestId,
        activation: activated,
        currentTerm: f.term,
    };
}

/**
 * 再往下启用一届学期，让上一个学期变成历史学期。
 * 历史学期仍保留自己的启用回执，所以它的保留屏还读得出页面——只是不再可办理。
 */
async function activateNextTerm(f, target) {
    const preview = data(await call(f.adminToken, "POST", previewPath(f.school.id),
        {sourceTermId: f.termId, target}));
    const committed = data(await call(f.adminToken, "POST", termBasePath(f.school.id), {
        sourceTermId: f.termId,
        target,
        requestId: randomUUID(),
        expectedVersion: preview.version,
    }));
    assert.equal(committed.state, "APPLIED", "第二次草稿提交应直接生效");
    const termId = committed.receipt.termId;
    const check = data(await call(f.adminToken, "GET", checkPath(f.school.id, termId)));
    const activated = data(await call(f.adminToken, "POST", activatePath(f.school.id, termId),
        {requestId: randomUUID(), proof: check.activationProof}));
    assert.equal(activated.state, "APPLIED", "第二次启用应直接生效");
    return termId;
}

const bindingRow = (bindingId) => prisma.classroomScreenBinding.findUnique({
    where: {id: bindingId},
    select: {
        id: true, schoolId: true, administrativeClassId: true, isActive: true,
        name: true, credentialVersion: true, npepBindingRevision: true,
    },
});

/** 落位相关的全部可写行：一次读取，用于「失败时零写入」的比对。 */
async function placementState(f) {
    const [rows, binding] = await Promise.all([
        prisma.$queryRawUnsafe(
            `SELECT "requestId", "actorId", "bindingId", "fromClassId", "targetClassId"
               FROM "TermScreenPlacement" WHERE "schoolId" = $1 ORDER BY "bindingId"`, f.school.id),
        bindingRow(f.orphanScreen.id),
    ]);
    return {rows, binding};
}

/**
 * 总览里「仍留在原班的屏」。是否走新的落位页由 screenPlacement 开关决定，
 * 旧客户端不带这个开关时必须还拿到 OPEN_WEB。
 */
async function overviewTasks(f, query) {
    const value = data(await call(f.adminToken, "GET", overviewPath(f.school.id, query)));
    return value.tasks.filter((task) => task.code === "TERM_SCREEN_RETAINED_ORIGINAL");
}

function assertNoPlacementWrite(before, after, label) {
    assert.deepEqual(after, before, `${label} 之后不应新增落位行，也不应移动绑定`);
}

/**
 * 没有「启用时留下的、尚未落位」记录的屏（别人的落位、已落位的屏、别的学期）一律 404：
 * 页面只在该屏确实可以办理时存在，避免管理员照着一个打不开的页面反复尝试。
 */
function assertNoPlacementPage(response, label) {
    failure(response, 404, "TERM_SCREEN_PLACEMENT_NOT_AVAILABLE");
    assert.ok(response.body?.message, `${label} 的 404 必须带可读说明`);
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
        await prisma.classroomScreenBinding.deleteMany({where: {schoolId: {in: ids}}}).catch(() => {});
        for (const table of ["TermScreenPlacement", "TermActivationReceipt", "TermPreparationReceipt"]) {
            await prisma.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "schoolId" = ANY($1::text[])`, ids).catch(() => {});
        }
        await prisma.$executeRawUnsafe(`DELETE FROM "School" WHERE "id" = ANY($1::text[])`, ids).catch(() => {});
    }
    await prisma.account.deleteMany({where: {providerId: {startsWith: PREFIX}}});
    await prisma.account.deleteMany({where: {name: {contains: PREFIX}}});
});

/* ------------------------------------------------------------------ 用例 */

test("the page offers the original class and every landing class, and a stable request version", {skip}, async () => {
    const f = await prepare("A");
    const page = await requirePlacementApi(f);

    assert.equal(page.schoolId, f.school.id);
    assert.equal(page.term.id, f.termId);
    assert.equal(page.term.status, "ACTIVE");
    assert.equal(page.name, "历史（99）班 大屏");
    assert.equal(page.fromClass.id, f.pastClass.id, "fromClass 必须是绑定当前所在的旧学期班");
    assert.equal(page.canArrange, true, "还留在旧班的屏可以办理落位");
    assert.equal(page.placement, null);

    const codes = page.candidates.map((row) => row.code).sort();
    assert.deepEqual(codes, ["C07", "C08", "C10"], "候选只应是目标学期里启用中的行政班");
    for (const row of page.candidates) {
        assert.equal(typeof row.id, "string");
        assert.equal(typeof row.name, "string");
        assert.equal(typeof row.gradeName, "string");
        assert.ok(Array.isArray(row.screens), `候选班 ${row.code} 应带自己的大屏列表`);
        assert.equal(typeof row.version, "string", `候选班 ${row.code} 应带自己的版本`);
        assert.ok(row.version.length >= 16);
    }
    // C07 在新学期里已经有屏（原 C07 那块被改绑过来），C08/C10 还是空的。
    const byCode = new Map(page.candidates.map((row) => [row.code, row]));
    assert.equal(byCode.get("C07").screens.length, 1);
    assert.equal(byCode.get("C07").screens[0].id, f.homeScreen.id);
    assert.equal(byCode.get("C08").screens.length, 0);

    // 同源稳定：连读两次，请求版本与逐目标版本都不许抖。
    const again = await requirePlacementApi(f);
    assert.equal(again.version, page.version);
    assert.deepEqual(again.candidates.map((row) => [row.id, row.version]),
        page.candidates.map((row) => [row.id, row.version]));

    // 启用时已经跟着班级落位的大屏没有「保留、未落位」记录，因此不该出现办理页。
    assertNoPlacementPage(await placementGet(f, f.homeScreen.id), "已落位大屏的读取");
});

test("placing a screen moves the binding, rotates the web credential and revokes the native device", {skip}, async () => {
    const f = await prepare("B");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");
    const before = await bindingRow(f.orphanScreen.id);
    const requestId = randomUUID();

    const placed = data(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, target, {requestId})));
    assert.equal(placed.receipt.requestId, requestId);
    assert.equal(placed.receipt.termId, f.termId);
    assert.equal(placed.receipt.bindingId, f.orphanScreen.id);
    assert.equal(placed.receipt.fromClassId, f.pastClass.id);
    assert.equal(placed.receipt.targetClassId, target.id);
    assert.equal(Number.isNaN(Date.parse(placed.receipt.arrangedAt)), false, "回执必须带可解析的 arrangedAt");

    const placement = placed.placement;
    assert.equal(placement.source, "CONSOLE", "Console 办的落位来源必须是 CONSOLE");
    assert.equal(placement.bindingConfirmed, true, "绑定已完成换班，placement 必须自报 bindingConfirmed");
    assert.ok(["VERIFY", "AWAITING_PAIRING", "AWAITING_REPORT", "REPORTED"].includes(placement.status),
        `落位结果的状态取值不在契约里：${placement.status}`);
    assert.equal(placement.targetClass?.id ?? placement.targetClassId, target.id);
    assert.equal(placement.targetClass?.code, "C08");
    assert.equal(placement.lastReportedAt ?? null, null, "设备还没上报过，lastReportedAt 必须是 null");

    // 绑定：改到目标班，仍然启用；旧网页换班的两个副作用都在（凭据轮换 + 触发器撤权）。
    const after = await bindingRow(f.orphanScreen.id);
    assert.equal(after.administrativeClassId, target.id);
    assert.equal(after.isActive, true, "落位不等于停用绑定");
    assert.ok(after.credentialVersion > before.credentialVersion, "换班必须轮换凭据，否则旧网页会话仍然有效");
    assert.ok(Number(after.npepBindingRevision) > Number(before.npepBindingRevision),
        "改班必须让 npepBindingRevision 递增，原生设备才会被撤权");

    const rows = await prisma.$queryRawUnsafe(
        `SELECT "actorId", "fromClassId", "targetClassId", "digest" FROM "TermScreenPlacement"
          WHERE "schoolId" = $1 AND "bindingId" = $2`, f.school.id, f.orphanScreen.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorId, f.admin.id);
    assert.equal(rows[0].fromClassId, f.pastClass.id);
    assert.equal(rows[0].targetClassId, target.id);
    assert.match(String(rows[0].digest).trim(), /^[0-9a-fA-F]{64}$/, "落位行必须存请求摘要");

    const reread = data(await placementGet(f, f.orphanScreen.id));
    assert.equal(reread.placement.targetClass.id, target.id);
    assert.equal(reread.canArrange, false, "已经落位的屏不应再显示为可办理");
    assert.notEqual(reread.version, page.version, "落位之后请求版本必须变");

    // 落位之后候选清空：这块屏已经没有可再安排的目标，页面也不能再给「再办一次」的入口。
    assert.deepEqual(reread.candidates, [], "已办理的屏不再提供候选班");

    // 再办一次必须被拒，而不是把同一条落位改写到别的班。只能拿办理前的快照发（新编号、旧版本）。
    const target2 = page.candidates.find((row) => row.code === "C10");
    const refused = failure(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, target2)), 409, "TERM_SCREEN_PLACEMENT_CHANGED");
    assert.equal(refused.details?.reason, "BINDING_CHANGED",
        "绑定已经不在原班，冲突原因必须是 BINDING_CHANGED");
});

test("replaying the same request number returns the original receipt and writes nothing", {skip}, async () => {
    const f = await prepare("C");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");
    const body = placementBody(page, target);
    const first = data(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id), body));
    const before = await placementState(f);

    const replay = data(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id), body));
    assert.deepEqual(replay.receipt, first.receipt, "同一编号重放必须回同一份回执");
    assert.deepEqual(replay.placement, first.placement);
    assertNoPlacementWrite(before, await placementState(f), "同一编号重放");
});

test("the same request number cannot be reused for a different request", {skip}, async () => {
    const f = await prepare("D");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");
    const requestId = randomUUID();
    data(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, target, {requestId})));

    // 同一块屏、同一编号、换目标班：编号核对必须发生在「这台屏是否还能办理」之前，
    // 否则这里会先被判定成 BINDING_CHANGED，看起来像另一个错。用办理前的快照发，不依赖落位后的页面。
    const other = page.candidates.find((row) => row.code === "C10");
    const reuse = failure(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, other, {requestId})), 409, "TERM_SCREEN_PLACEMENT_REQUEST_CONFLICT");
    assert.equal(reuse.details?.reason, undefined, "编号冲突不是计划变化，不该带 reason");

    // 换一块屏沿用同一编号（直接替换路径里的 bindingId）：这是另一个请求，必须冲突，不能回放上一份回执。
    // 这块屏是启用之后才建的，本身没有「当时未匹配」记录、取不到预览，正好检验编号核对不依赖它能办。
    const spare = await makeScreen(f.school, f.pastClass, f.admin.id, {name: "历史（99）班 备用大屏"});
    assertNoPlacementPage(await placementGet(f, spare.id), "启用后新增大屏的读取");
    failure(await call(f.adminToken, "POST", placementPath(f.school.id, spare.id),
        placementBody(page, target, {requestId})), 409, "TERM_SCREEN_PLACEMENT_REQUEST_CONFLICT");

    const spareRows = await prisma.$queryRawUnsafe(
        `SELECT "bindingId" FROM "TermScreenPlacement" WHERE "schoolId" = $1 AND "requestId" = $2::uuid`,
        f.school.id, requestId);
    assert.deepEqual(spareRows.map(row => row.bindingId), [f.orphanScreen.id], "同一编号只保留首次成功的绑定回执");
});

test("an old-web change to the same binding makes the request stale instead of overwriting it", {skip}, async () => {
    const f = await prepare("E");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");

    // 旧网页先把这块屏直接换到新学期的一个班：页面给出的「保留绑定」已经不成立。
    // 旧网页只能绑当前启用学期的班（否则 422 SCREEN_TERM_NOT_ACTIVE），所以这里就是它真实的做法。
    data(await call(f.adminToken, "PATCH", legacyScreenPath(f.school.id, f.orphanScreen.id),
        {administrativeClassId: target.id}));

    // 旧网页换班之后，Console 应当读出「已由别处落位」，且不得替别人编造经办人与时间。
    const observed = data(await placementGet(f, f.orphanScreen.id));
    assert.equal(observed.canArrange, false, "旧网页已经换班的屏不能再由 Console 办理");
    assert.equal(observed.placement?.source, "OBSERVED", "没有 Console 回执的落位只能记为 OBSERVED");
    assert.equal(observed.placement?.targetClass?.id ?? observed.placement?.targetClassId, target.id);
    assert.equal(observed.placement?.arrangedAt ?? null, null, "OBSERVED 没有真实办理时间，必须是 null");
    assert.equal(observed.placement?.bindingConfirmed, true, "绑定确实已经在目标班里");

    const before = await placementState(f);

    const refused = failure(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, target)), 409, "TERM_SCREEN_PLACEMENT_CHANGED");
    assert.equal(refused.details?.reason, "BINDING_CHANGED", "绑定已被旧网页改走，原因必须是 BINDING_CHANGED");
    assertNoPlacementWrite(before, await placementState(f), "旧网页先改之后的落位");
});

test("deactivating the target class makes the request stale", {skip}, async () => {
    const f = await prepare("F");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C10");

    await prisma.workspace.update({where: {id: target.id}, data: {isActive: false}});
    const before = await placementState(f);

    const refused = failure(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, target)), 409, "TERM_SCREEN_PLACEMENT_CHANGED");
    assert.equal(refused.details?.reason, "TARGET_CHANGED", "目标班被停用，原因必须是 TARGET_CHANGED");
    assertNoPlacementWrite(before, await placementState(f), "目标班被停用之后的落位");
});

test("a screen added to the target class after reading makes the request stale", {skip}, async () => {
    const f = await prepare("G");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");

    await makeScreen(f.school, {id: target.id}, f.admin.id, {name: "目标班刚登记的大屏"});
    const before = await placementState(f);

    const refused = failure(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, target)), 409, "TERM_SCREEN_PLACEMENT_CHANGED");
    assert.equal(refused.details?.reason, "TARGET_CHANGED", "目标班的大屏列表变了，原因必须是 TARGET_CHANGED");
    assertNoPlacementWrite(before, await placementState(f), "目标班新增屏之后的落位");
});

test("two administrators placing the same screen at once leave exactly one placement", {skip}, async () => {
    const f = await prepare("H");
    const page = await requirePlacementApi(f);
    const first = page.candidates.find((row) => row.code === "C08");
    const second = page.candidates.find((row) => row.code === "C10");

    const [a, b] = await Promise.all([
        call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id), placementBody(page, first)),
        call(f.admin2Token, "POST", placementPath(f.school.id, f.orphanScreen.id), placementBody(page, second)),
    ]);
    const winners = [a, b].filter((response) => response.status === 200);
    const losers = [a, b].filter((response) => response.status !== 200);
    assert.equal(winners.length, 1, `并发落位必须恰好一次成功，实际 ${a.status}/${b.status}`);
    assert.equal(losers[0].status, 409, `失败的一方应是 409，实际 ${losers[0].status}`);
    assert.equal(losers[0].body.code, "TERM_SCREEN_PLACEMENT_CHANGED");
    assert.equal(losers[0].body.details?.reason, "BINDING_CHANGED",
        "先到的一方已经换走绑定，晚到的一方必须在绑定上失败");

    const rows = await prisma.$queryRawUnsafe(
        `SELECT "targetClassId" FROM "TermScreenPlacement" WHERE "schoolId" = $1 AND "bindingId" = $2`,
        f.school.id, f.orphanScreen.id);
    assert.equal(rows.length, 1, "并发落位只能留下一行");
    const winner = winners[0].body.data;
    assert.equal(rows[0].targetClassId, winner.receipt.targetClassId);
    const binding = await bindingRow(f.orphanScreen.id);
    assert.equal(binding.administrativeClassId, winner.receipt.targetClassId);
});

test("an administrator who did not run the activation can take over, and receipts stay per operator", {skip}, async () => {
    const f = await prepare("I");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");
    const requestId = randomUUID();

    const placed = data(await call(f.admin2Token, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, target, {requestId})));
    assert.equal(placed.receipt.requestId, requestId);

    const mine = data(await call(f.admin2Token, "GET", placementReceiptPath(f.school.id, requestId)));
    assert.deepEqual(mine.receipt, placed.receipt);
    assert.equal(mine.placement.targetClass.id, target.id);

    // 原启用人也看不到别人办的这张回执，更看不到别人的编号。
    failure(await call(f.adminToken, "GET", placementReceiptPath(f.school.id, requestId)),
        404, "TERM_SCREEN_PLACEMENT_RECEIPT_NOT_FOUND");
    failure(await call(f.viewerToken, "GET", placementReceiptPath(f.school.id, requestId)), 403);
    failure(await call(f.admin2Token, "GET", placementReceiptPath(f.school.id, randomUUID())),
        404, "TERM_SCREEN_PLACEMENT_RECEIPT_NOT_FOUND");

    const rows = await prisma.$queryRawUnsafe(
        `SELECT "actorId" FROM "TermScreenPlacement" WHERE "schoolId" = $1 AND "bindingId" = $2`,
        f.school.id, f.orphanScreen.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorId, f.admin2.id, "接手人应被记为这条落位的操作者");
});

test("another school and another term are refused", {skip}, async () => {
    const f = await prepare("J");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");

    // 跨校：拿 A 校的管理员去办 B 校的屏。
    const other = await seed("K");
    const crossSchool = await call(f.adminToken, "GET",
        `${placementPath(other.school.id, other.orphanScreen.id)}?termId=${encodeURIComponent(other.term.id)}`);
    assert.ok([403, 404].includes(crossSchool.status),
        `跨校读取应被拒绝，实际 ${crossSchool.status} ${crossSchool.body?.code || ""}`);

    // 切学期：带着旧学期编号去读，那边没有这次启用留下的保留记录。
    assertNoPlacementPage(await placementGet(f, f.orphanScreen.id, {termId: f.pastTerm.id}),
        "旧学期的读取");
    const before = await placementState(f);
    assertNoPlacementPage(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page, target, {termId: f.pastTerm.id})), "旧学期的落位");
    assertNoPlacementWrite(before, await placementState(f), "带着旧学期编号的落位");

    // 目标学期还没启用（DRAFT）时同样没有可办理的页面。
    const draftTerm = await makeTerm(f.school, {status: "DRAFT", year: 2103, semester: 1, name: "准备中的学期"});
    assertNoPlacementPage(await placementGet(f, f.orphanScreen.id, {termId: draftTerm.id}),
        "未启用学期的读取");
});

test("a term that is no longer the active term refuses the request with TERM_CHANGED", {skip}, async () => {
    const f = await prepare("N");
    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");

    await activateNextTerm(f, {
        academicYear: 2103,
        semester: 1,
        name: "下一届学期",
        startsAt: "2103-02-20T00:00:00.000Z",
        endsAt: "2103-07-10T00:00:00.000Z",
    });

    // 页面仍停在被启用过的那个学期：它自己的启用回执还在，所以读得出来，但不能办。
    const stale = data(await placementGet(f, f.orphanScreen.id));
    assert.equal(stale.term.id, f.termId);
    assert.equal(stale.term.status, "ARCHIVED", "它已经不是当前启用学期");
    assert.equal(stale.canArrange, false, "历史学期里的保留屏不能再办理");

    const before = await placementState(f);
    const staleTarget = stale.candidates.find((row) => row.code === "C08") ?? target;
    const refused = failure(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(stale, staleTarget)), 409, "TERM_SCREEN_PLACEMENT_CHANGED");
    assert.equal(refused.details?.reason, "TERM_CHANGED", "学期已被下一届顶替，原因必须是 TERM_CHANGED");
    assertNoPlacementWrite(before, await placementState(f), "学期被下一届顶替之后的落位");
});

test("the activation receipt keeps its screens and only gains a placement on the placed row", {skip}, async () => {
    const f = await prepare("L");
    const before = data(await call(f.adminToken, "GET", activationReceiptPath(f.school.id, f.activationRequestId)));
    const orphanBefore = before.screens.find((row) => row.bindingId === f.orphanScreen.id);
    const homeBefore = before.screens.find((row) => row.bindingId === f.homeScreen.id);
    assert.ok(orphanBefore, "启用回执里应有这块没有落点的屏");
    assert.equal(orphanBefore.status, "RETAINED_ORIGINAL");
    assert.equal(orphanBefore.placement ?? null, null, "还没落位时回执行不应带落位结果");

    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");
    data(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id), placementBody(page, target)));

    const after = data(await call(f.adminToken, "GET", activationReceiptPath(f.school.id, f.activationRequestId)));
    assert.equal(after.screens.length, before.screens.length, "落位不能让启用回执增减行");
    const orphanAfter = after.screens.find((row) => row.bindingId === f.orphanScreen.id);
    const homeAfter = after.screens.find((row) => row.bindingId === f.homeScreen.id);
    assert.equal(orphanAfter.status, "VERIFY", "落位之后这一行应变成待核对，而不是继续显示「仍留在原班」");
    assert.equal(orphanAfter.placement?.targetClass?.id ?? orphanAfter.placement?.targetClassId, target.id);
    assert.equal(orphanAfter.placement?.source, "CONSOLE");
    assert.equal(orphanAfter.placement?.bindingConfirmed, true, "落位结果要自报绑定已确认");
    assert.equal(orphanAfter.lastReportedAt ?? null, null, "还没上报过，动态行不能编造上报时间");
    assert.deepEqual(homeAfter, homeBefore, "没被落位的屏那一行必须原样");
    // 历史回执本身是存档：逐字段不改，动态状态只在 screens 上叠加。
    assert.deepEqual(after.receipt, before.receipt, "落位不能改写已存档的启用回执");
    for (const key of ["requestId", "termId", "reboundScreens", "archiveInvalidatesNative"]) {
        assert.deepEqual(after.receipt[key], before.receipt[key], `启用回执的 ${key} 不应因落位而变`);
    }
});

test("the overview points at the new page only when the client asks for it, and stops asking after placement", {skip}, async () => {
    const f = await prepare("M");
    const retained = async (query) =>
        (await overviewTasks(f, query)).find((task) => task.screenId === f.orphanScreen.id);

    const legacy = await retained("?termPreparation=1");
    assert.ok(legacy, "落位前总览必须把这块屏列在「仍留在原班」里");
    assert.equal(legacy.action, "OPEN_WEB", "旧 Console 不请求新页面时仍回退到网页办理");
    assert.equal(legacy.targetTab, "screens");
    assert.equal(legacy.sourceTermId, f.pastTerm.id);

    const native = await retained("?termPreparation=1&screenPlacement=1");
    assert.equal(native.action, "OPEN_TERM_SCREEN_PLACEMENT", "请求新页面后同一张待办应指向落位页");

    const page = await requirePlacementApi(f);
    const target = page.candidates.find((row) => row.code === "C08");
    data(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id), placementBody(page, target)));

    for (const query of ["?termPreparation=1", "?termPreparation=1&screenPlacement=1"]) {
        assert.equal(await retained(query), undefined, `落位之后（${query}）不应再要求管理员处理这块屏`);
    }
});


/** 预览并提交一次学期状态（同一学期归档/再启用时用来制造下一轮启用回执）。 */
async function changeTermStatus(f, termId, action, rebindScreens = false) {
    const preview = data(await call(f.adminToken, "POST",
        `${termBasePath(f.school.id)}/terms/${termId}/status-preview`, {action, rebindScreens}));
    const requestId = randomUUID();
    const value = data(await call(f.adminToken, "POST",
        `${termBasePath(f.school.id)}/terms/${termId}/status`,
        {action, rebindScreens, requestId, proof: preview.proof, force: false}));
    assert.equal(value.state, "APPLIED", `${action} 应直接生效`);
    return {requestId, value};
}

test("each activation round arranges only its own unmatched screens", {skip}, async () => {
    const f = await prepare("R2");
    const pageOf = async (activationRequestId) => data(await call(f.adminToken, "GET",
        `${placementPath(f.school.id, f.orphanScreen.id)}?termId=${f.termId}&activationRequestId=${activationRequestId}`));

    // 第一轮：目标学期启用时这块屏留在历史班，页面绑定第一轮回执。
    const page1 = await pageOf(f.activationRequestId);
    assert.equal(page1.activationRequestId, f.activationRequestId, "第一轮页面应绑定第一轮启用回执");
    assert.equal(page1.canArrange, true, "第一轮页面应可安排");
    const targetClass = page1.candidates.find((row) => row.code === "C08");
    assert.ok(targetClass, "第一轮页面应提供目标班候选");

    const placed1 = data(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page1, targetClass, {activationRequestId: f.activationRequestId})));
    assert.equal(placed1.receipt.activationRequestId, f.activationRequestId);
    assert.equal((await bindingRow(f.orphanScreen.id)).administrativeClassId, targetClass.id, "第一轮应真的把屏挪进目标班");

    // 重新启用原学期（保留绑定），再用合法网页 PATCH 把这块屏调回历史原班 C99。
    await changeTermStatus(f, f.pastTerm.id, "ACTIVATE", false);
    const moved = data(await call(f.adminToken, "PATCH", legacyScreenPath(f.school.id, f.orphanScreen.id),
        {administrativeClassId: f.pastClass.id}));
    assert.equal(moved.administrativeClassId, f.pastClass.id, "网页换班应把屏调回历史原班");

    // 再用 rebindScreens:true 启用目标学期：C99 在目标学期没有同码班，屏重新变成未匹配。
    const round2 = await changeTermStatus(f, f.termId, "ACTIVATE", true);
    const round2Id = round2.value.receipt.requestId;
    assert.notEqual(round2Id, f.activationRequestId, "两轮启用回执编号必须不同");

    // 同班另一屏（第二轮页面读之前放进目标班），用来证明第二轮只挪待测屏。
    const neighbor = await makeScreen(f.school, targetClass, f.admin.id, {name: "同班邻居屏"});

    // 旧一轮的页面在第二轮必须零写入。
    const before = await placementState(f);
    failure(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page1, targetClass, {activationRequestId: f.activationRequestId})),
        409, "TERM_SCREEN_PLACEMENT_CHANGED");
    assert.deepEqual(await placementState(f), before, "旧一轮预览不得写入任何行");

    // 第二轮页面：绑定新回执、真的可安排、写入自己的回执。
    const page2 = await pageOf(round2Id);
    assert.equal(page2.activationRequestId, round2Id, "第二轮页面应绑定第二轮启用回执");
    assert.equal(page2.canArrange, true, "第二轮页面应再次可安排");
    const target2 = page2.candidates.find((row) => row.code === "C08");
    const placed2 = data(await call(f.adminToken, "POST", placementPath(f.school.id, f.orphanScreen.id),
        placementBody(page2, target2, {activationRequestId: round2Id})));
    assert.equal(placed2.receipt.activationRequestId, round2Id);
    assert.notEqual(placed2.receipt.requestId, placed1.receipt.requestId, "第二轮必须写自己的回执编号");
    assert.equal((await bindingRow(f.orphanScreen.id)).administrativeClassId, targetClass.id, "第二轮应真的再写一次绑定");

    // 两端本人回执各自读取，互不串轮次。
    const first = data(await call(f.adminToken, "GET", placementReceiptPath(f.school.id, placed1.receipt.requestId)));
    assert.equal(first.receipt.activationRequestId, f.activationRequestId, "第一轮回执仍只属于第一轮");
    assert.equal(first.placement.targetClass.id, targetClass.id);
    const second = data(await call(f.adminToken, "GET", placementReceiptPath(f.school.id, placed2.receipt.requestId)));
    assert.equal(second.receipt.activationRequestId, round2Id, "第二轮回执应属于第二轮");

    // 同班另一屏没有被挪。
    assert.equal((await bindingRow(neighbor.id)).administrativeClassId, targetClass.id, "同班另一屏不应被挪");
});
