/**
 * 指定学期的教学安排与师资
 * （/api/v2/admin/schools/:schoolId/academic-terms/:termId/teaching/…）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 与 current-term 版本的区别只有两件事：学期由路径显式指定，写入必须带
 * 学期范围版本（expectedScope）。底层仍是同一批 gradeTeachingPlan /
 * currentStaffResponsibilities 服务，所以「复用原 payload / 原 response」
 * 与「响应形状不变」是本文件的硬约束。
 *
 * 要钉住的事：
 *   1. 同名三学期只能按 id 区分：学期名、年级名、班号全都相同，读回来的
 *      目录仍必须只属于路径上的那个学期；scopeVersion 随学期而变。
 *   2. 写入口令：preview / commit / PUT 都必须带 expectedScope，缺了就 409，
 *      且一行都不写。切启用学期后旧 scope 立刻失效（切回来也要重新读）。
 *   3. 旧网页真实改了同一份证据（另一个入口、另一个值来源）后，旧预览提交
 *      必须 STALE 且整批零写入，绝不能「部分成功」。
 *   4. 回执按「操作者 + 目标学期」隔离；别的管理员、别的学期路径都 404。
 *   5. 岗位写入没有独立回执，只能按服务器状态核对（GET 重读等于刚写入的值）。
 *   6. 教师的访问来自两处：岗位（年级组长/班主任）与独立成员行。默认
 *      /api/v2/me/workspaces 只出各校 ACTIVE 学期；显式 ?termId= 才保留
 *      历史学期的访问；改岗位不改变发布读取授权。
 *
 * 运行（隔离库，绝不要指向共享 5432 上的开发库）：
 *   psql "<admin url>" -c 'CREATE DATABASE npclassworks_test_scopedteaching OWNER classworks_debug'
 *   psql "<db url>" -f .artifacts/scoped-term/apply.sql
 *   psql "<db url>" -c 'GRANT USAGE ON SCHEMA public TO classworks_debug; GRANT ALL ON ALL TABLES IN SCHEMA public TO classworks_debug; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO classworks_debug;'
 *   $env:DATABASE_URL='postgresql://…/npclassworks_test_scopedteaching'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   node tests/scopedTermTeaching.integration.test.js
 * 用完整库 DROP，不写清理代码（隔离库本身就是一次性的）。
 *
 * 路由还没挂载时：本文件打印 `TEACHING_ROUTES_PENDING` 并 exit 2，
 * 不用 skip 冒充通过。
 */
import assert from "node:assert/strict";
import {appendFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import express from "express";

import academicAdminRouter from "../routes/v2/academic-admin.js";
import academicMeRouter from "../routes/v2/academic-me.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {localProviderId} from "../domain/localAccount.js";
import {getReadableWorkspaceIds} from "../services/publicationAuthorizationService.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
if (!enabled) {
    console.log("skip: 需要 RUN_DATABASE_TESTS=true 与隔离数据库");
    process.exit(0);
}

const PREFIX = `ST${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const TEAM = "秋季学期";

let server = null;
let origin = "";
/* 第 4 组提交出的回执，用于验证「学期状态变化后仍可原样读回」。 */
let keptReceipt = null;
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

function ok(response, label) {
    assert.ok(response.status >= 200 && response.status < 300,
        `${label}：预期 2xx，实际 ${response.status} ${JSON.stringify(response.body).slice(0, 400)}`);
    assert.equal(response.body?.success, true, `${label}：响应缺少 success:true`);
    return response.body.data;
}

function rejected(response, status, label) {
    assert.equal(response.status, status,
        `${label}：预期 ${status}，实际 ${response.status} ${JSON.stringify(response.body).slice(0, 400)}`);
    assert.equal(response.body?.success, false, `${label}：拒绝响应仍是 success:true`);
    return response.body;
}

/** 范围错误的码名可能随实现微调，但语义必须落在 *_SCOPE_CHANGED 上。 */
function expectScopeChanged(response, label) {
    const body = rejected(response, 409, label);
    assert.match(String(body.code), /_SCOPE_CHANGED$/, `${label}：错误码不像范围冲突：${body.code}`);
    return body;
}

const teachBase = (schoolId, termId) => `/api/v2/admin/schools/${schoolId}/academic-terms/${termId}/teaching`;
const plansPath = (schoolId, termId) => `${teachBase(schoolId, termId)}/grade-plans`;
const receiptPath = (schoolId, termId, requestId) => `${plansPath(schoolId, termId)}/receipts/${requestId}`;
const staffPath = (schoolId, termId, kind, targetId) =>
    `${teachBase(schoolId, termId)}/staff-responsibilities/${kind}/${targetId}`;

function query(params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
    const text = search.toString();
    return text ? `?${text}` : "";
}

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix) {
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`, name: `指定学期教学 ${suffix}`}});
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
    return (await generateTokenPair(account)).accessToken;
}

async function makeTerm(school, {status, year}) {
    return prisma.academicTerm.create({data: {schoolId: school.id, name: TEAM, academicYear: year, semester: 2, status}});
}

async function makeGrade(term, {code = "G7", name = "初一"} = {}) {
    return prisma.grade.create({data: {termId: term.id, code, name}});
}

async function makeClass(term, grade, {code = "C71", name = "初一（1）班"} = {}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive: true,
    }});
}

async function makeGroup(term, grade, subject, {code = "A1", name = "初一数学 A1"} = {}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, subjectId: subject.id,
        code, name, type: "COURSE_GROUP", isActive: true, isStudentSelectable: true,
    }});
}

async function makeRule(classRow, subject, {mode = "COURSE_GROUP", compulsory = false} = {}) {
    return prisma.administrativeClassSubject.create({data: {
        administrativeClassId: classRow.id, subjectId: subject.id, deliveryMode: mode, isCompulsory: compulsory,
    }});
}

async function makeAssignment(workspace, subject, account, position = "PRIMARY") {
    return prisma.teachingAssignment.create({data: {
        workspaceId: workspace.id, subjectId: subject.id, accountId: account.id, position, isActive: true,
    }});
}

async function makeMember(workspace, account, role = "TEACHER") {
    return prisma.workspaceMember.create({data: {workspaceId: workspace.id, accountId: account.id, role}});
}

async function makeClassLeader(classRow, account, position = "HEAD_TEACHER") {
    return prisma.administrativeClassLeadership.create({data: {
        administrativeClassId: classRow.id, accountId: account.id, position, isActive: true,
    }});
}

async function makeGradeLeader(grade, account, position = "PRIMARY") {
    return prisma.gradeLeadership.create({data: {gradeId: grade.id, accountId: account.id, position, isActive: true}});
}

/**
 * 三个同名学期（同名、同学期号、同年级名、同班号），只有 id 与学年不同：
 *   2097 ARCHIVED  2026 之前的旧学期：历史班的名单与岗位还在
 *   2098 DRAFT     下一学期：草稿
 *   2099 ACTIVE    当前学期
 */
async function seed() {
    const school = await makeSchool("A");
    const admin = await makeAccount(school, {name: "学校管理员", username: `admin-${PREFIX}`, role: "ADMIN"});
    const admin2 = await makeAccount(school, {name: "另一位管理员", username: `admin2-${PREFIX}`, role: "ADMIN"});
    const viewer = await makeAccount(school, {name: "只读成员", username: `viewer-${PREFIX}`, role: "VIEWER"});
    const teacherLead = await makeAccount(school, {name: "历史班班主任", username: `lead-${PREFIX}`});
    const teacherMember = await makeAccount(school, {name: "历史班任课", username: `member-${PREFIX}`});

    const past = await makeTerm(school, {status: "ARCHIVED", year: 2097});
    const draft = await makeTerm(school, {status: "DRAFT", year: 2098});
    const active = await makeTerm(school, {status: "ACTIVE", year: 2099});

    const gradePast = await makeGrade(past);
    const gradeDraft = await makeGrade(draft);
    const gradeActive = await makeGrade(active);

    const math = await prisma.subject.create({data: {schoolId: school.id, code: "MATH", name: "数学"}});
    const physics = await prisma.subject.create({data: {schoolId: school.id, code: "PHY", name: "物理"}});

    const classPast = await makeClass(past, gradePast);
    const classDraft = await makeClass(draft, gradeDraft);
    const classActive = await makeClass(active, gradeActive);

    // 当前学期的走班组：旧网页改它的名字，用来制造「另一个入口改了证据」。
    const groupActive = await makeGroup(active, gradeActive, math, {code: "A1", name: "初一数学 A1"});
    await prisma.workspaceSourceClass.create({data: {workspaceId: groupActive.id, administrativeClassId: classActive.id}});
    const ruleActive = await makeRule(classActive, math);
    await makeRule(classActive, physics, {mode: "ADMIN_CLASS", compulsory: true});

    // 历史学期：班主任 + 独立成员两条授权来源。
    await makeClassLeader(classPast, teacherLead);
    await makeMember(classPast, teacherMember, "VIEWER");
    await makeAssignment(classPast, math, teacherMember);

    return {
        school, admin, admin2, viewer, teacherLead, teacherMember,
        past, draft, active,
        gradePast, gradeDraft, gradeActive,
        math, physics,
        classPast, classDraft, classActive,
        groupActive, ruleActive,
        adminToken: await tokenFor(admin),
        admin2Token: await tokenFor(admin2),
        viewerToken: await tokenFor(viewer),
        leadToken: await tokenFor(teacherLead),
        memberToken: await tokenFor(teacherMember),
    };
}

/* ------------------------------------------------------------ 请求组织 */

function planBody(f, {gradeId = f.gradeActive.id, subjectId = f.math.id, termId = f.active.id,
    rules = [], groups = [], assignments = []} = {}) {
    return {termId, gradeId, subjectId, rules, groups, assignments};
}

function planPage(f, {termId = f.active.id, gradeId = f.gradeActive.id, subjectId = f.math.id, token} = {}) {
    return call(token ?? f.adminToken, "GET",
        `${plansPath(f.school.id, termId)}${query({gradeId, subjectId})}`);
}

async function preview(f, body, {scope, termId = f.active.id, token} = {}) {
    return call(token ?? f.adminToken, "POST", `${plansPath(f.school.id, termId)}/preview`,
        {...body, ...(scope === undefined ? {} : {expectedScope: scope})});
}

async function commit(f, body, {scope, termId = f.active.id, expectedVersion, expectedEvidence, requestId = randomUUID(),
    token} = {}) {
    return call(token ?? f.adminToken, "POST", plansPath(f.school.id, termId), {
        ...body,
        requestId,
        expectedVersion,
        expectedEvidence,
        ...(scope === undefined ? {} : {expectedScope: scope}),
    });
}

const scopeOf = async (f, opts) => ok(await planPage(f, opts), "读取教学目录").scopeVersion;

/* ------------------------------------------------------- 数据库快照 */

async function snapshot(f) {
    const [rules, groups, assignments, leaders] = await Promise.all([
        prisma.administrativeClassSubject.findMany({where: {administrativeClassId: {in: [f.classActive.id, f.classPast.id]}},
            orderBy: {subjectId: "asc"}, select: {administrativeClassId: true, subjectId: true, deliveryMode: true, isCompulsory: true}}),
        prisma.workspace.findMany({where: {id: {in: [f.groupActive.id]}},
            select: {id: true, name: true, code: true, isActive: true, isStudentSelectable: true}}),
        prisma.teachingAssignment.findMany({where: {workspaceId: {in: [f.groupActive.id, f.classActive.id]}},
            orderBy: {id: "asc"}, select: {id: true, workspaceId: true, accountId: true, position: true, isActive: true}}),
        prisma.administrativeClassLeadership.findMany({where: {administrativeClassId: f.classActive.id},
            orderBy: {id: "asc"}, select: {id: true, accountId: true, position: true, isActive: true}}),
    ]);
    return {rules, groups, assignments, leaders};
}

/* --------------------------------------------------------------- runner */

let failures = 0;

/* 沙箱里 stdout 不能重定向到文件，需要留证据时用 NPEP_TEST_LOG 指定一份追加日志。 */
function note(line) {
    console.log(line);
    const target = process.env.NPEP_TEST_LOG;
    if (!target) return;
    try {
        appendFileSync(target, `${line}\n`);
    } catch {
        // 证据文件写失败不能改变测试结论。
    }
}

async function step(label, fn) {
    try {
        await fn();
        note(`  ok   ${label}`);
    } catch (error) {
        failures += 1;
        note(`  FAIL ${label}`);
        console.error(error?.stack ?? error);
        if (error?.detail) console.error(JSON.stringify(error.detail).slice(0, 1200));
    }
}

/** 断言失败时把响应体挂到 error 上，方便直接看到服务端说了什么。 */
function withBody(response) {
    return (error) => {
        error.detail = response.body;
        return error;
    };
}

async function main() {
    const app = express();
    app.use(express.json({limit: "2mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use("/api/v2/me", academicMeRouter);
    app.use(errorHandler);
    server = app.listen(0);
    origin = `http://127.0.0.1:${server.address().port}`;

    const f = await seed();

    /* 只验夹具：路由未挂载时也能证明 seed() 与真实库结构对得上。 */
    if (process.env.SCOPED_TEACHING_SEED_ONLY === "true") {
        console.log("SEED OK " + JSON.stringify({
            school: f.school.id,
            terms: {draft: f.draft.id, active: f.active.id, past: f.past.id},
            classes: {active: f.classActive.id, past: f.classPast.id},
            group: f.groupActive.id,
            teacher: f.teacherMember.id,
        }));
        return;
    }

    /* 路由探针：还没挂载就明确报出来，不 skip。 */
    const probe = await planPage(f);
    if (typeof probe.body === "string" || probe.status === 404) {
        console.error("TEACHING_ROUTES_PENDING: 指定学期教学接口尚未挂载。");
        console.error("  期望：GET/POST " + plansPath(":schoolId", ":termId") + "[/preview|/receipts/:requestId]");
        console.error("  以及：GET/POST/PUT " + staffPath(":schoolId", ":termId", ":kind", ":targetId"));
        console.error("  探针实际返回：" + String(JSON.stringify(probe.body)).slice(0, 300));
        process.exitCode = 2;
        return;
    }
    if (probe.status >= 500) {
        throw new Error(`教学目录 GET 直接 5xx：${probe.status} ${String(JSON.stringify(probe.body)).slice(0, 500)}`);
    }

    await step("同名三学期、同名年级只能按 id 取到自己的目录", async () => {
        const past = ok(await planPage(f, {termId: f.past.id, gradeId: f.gradePast.id}), "历史学期目录");
        const active = ok(await planPage(f, {termId: f.active.id, gradeId: f.gradeActive.id}), "当前学期目录");
        assert.match(past.scopeVersion, /^[0-9a-f]{64}$/, "GET 必须回 64 位 hex 的 scopeVersion");
        assert.match(active.scopeVersion, /^[0-9a-f]{64}$/, "GET 必须回 64 位 hex 的 scopeVersion");
        assert.notEqual(past.scopeVersion, active.scopeVersion, "两个学期的范围版本不能相同");
        assert.deepEqual(past.classes.map((row) => row.id), [f.classPast.id], "历史学期目录混进了别的学期");
        assert.deepEqual(active.classes.map((row) => row.id), [f.classActive.id], "当前学期目录混进了别的学期");
        assert.ok(active.groups.some((row) => row.id === f.groupActive.id), "当前学期目录应带本学期的走班组");
        assert.equal(active.rows, undefined, "目录读取不该带预览 rows");

        // term 是路径所指学期，activeTerm 始终是学校当前启用的那个学期。
        assert.equal(active.term?.id, f.active.id, "term 应回显路径学期");
        assert.equal(past.term?.id, f.past.id, "历史学期页面的 term 应是历史学期本身");
        assert.equal(active.activeTerm?.id, f.active.id, "activeTerm 应是当前启用学期");
        assert.equal(past.activeTerm?.id, f.active.id, "读历史学期时 activeTerm 仍是当前启用学期");
    });

    await step("路径学期与载荷学期不一致必须 422，且零写入", async () => {
        const before = await snapshot(f);
        const body = planBody(f, {termId: f.past.id, gradeId: f.gradePast.id, subjectId: f.physics.id});
        const response = await preview(f, body, {scope: await scopeOf(f)});
        assert.ok(response.status === 422 || response.status === 409,
            `路径与载荷学期不一致应被拒绝，实际 ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
        assert.deepEqual(await snapshot(f), before, "被拒绝的请求写了库");
    });

    await step("写入缺 expectedScope 一律 409", async () => {
        const body = planBody(f);
        expectScopeChanged(await preview(f, body), "preview 缺 expectedScope");
        expectScopeChanged(await commit(f, body, {expectedVersion: "0".repeat(64), expectedEvidence: []}),
            "commit 缺 expectedScope");
        const staff = await call(f.adminToken, "PUT", staffPath(f.school.id, f.active.id, "grades", f.gradeActive.id), {
            termId: f.active.id, expectedVersion: "0".repeat(64), assignments: [],
        });
        expectScopeChanged(staff, "岗位 PUT 缺 expectedScope");
    });

    await step("当前学期：预览 → 提交 APPLIED，回执按人按学期隔离", async () => {
        const scope = await scopeOf(f);
        const body = planBody(f, {groups: [{key: "new-a2", groupId: null, operation: "CREATE", subjectId: f.math.id,
            name: "初一数学 A2", code: "A2", isStudentSelectable: true, sourceClassIds: [f.classActive.id]}]});
        const previewed = ok(await preview(f, body, {scope}), "预览");
        assert.equal(typeof previewed.version, "string", "预览要给版本");
        assert.ok(Array.isArray(previewed.evidence), "预览要给证据");
        assert.equal(previewed.canApply, true, `本次方案应可提交：${JSON.stringify(previewed.issues)}`);

        const requestId = randomUUID();
        const applied = ok(await commit(f, body, {scope, expectedVersion: previewed.version,
            expectedEvidence: previewed.evidence, requestId}), "提交");
        assert.equal(applied.state, "APPLIED", `预期 APPLIED，实际 ${applied.state}`);
        assert.equal(applied.receipt.requestId, requestId, "回执编号不符");

        const again = ok(await call(f.adminToken, "GET", receiptPath(f.school.id, f.active.id, requestId)), "本人读回执");
        assert.equal(again.requestId, requestId, "本人应能原样读回回执");
        keptReceipt = {termId: f.active.id, requestId, receipt: again};

        rejected(await call(f.admin2Token, "GET", receiptPath(f.school.id, f.active.id, requestId)), 404, "他人读回执");
        rejected(await call(f.adminToken, "GET", receiptPath(f.school.id, f.past.id, requestId)), 404, "别的学期路径读回执");
    });

    await step("旧网页改了同一份证据 → 提交 STALE 且整批零写入", async () => {
        const scope = await scopeOf(f);
        const body = planBody(f, {groups: [{key: f.groupActive.id, groupId: f.groupActive.id, operation: "UPDATE",
            subjectId: f.math.id, name: "初一数学 A1（改）", code: f.groupActive.code,
            isStudentSelectable: true, sourceClassIds: [f.classActive.id]}]});
        const previewed = ok(await preview(f, body, {scope}), "预览改名");
        assert.equal(previewed.canApply, true, `改名应可提交：${JSON.stringify(previewed.issues)}`);
        const before = await snapshot(f);

        // 另一个入口（旧网页）改同一个组的另一个值来源。
        const legacy = await call(f.adminToken, "PATCH", `/api/v2/admin/schools/${f.school.id}/course-groups/${f.groupActive.id}`,
            {name: "旧网页改的名字", code: f.groupActive.code, subjectId: f.math.id,
                sourceClassIds: [f.classActive.id], isStudentSelectable: true, isActive: true});
        ok(legacy, "旧网页改名");

        const afterLegacy = await snapshot(f);
        const stale = ok(await commit(f, body, {scope, expectedVersion: previewed.version,
            expectedEvidence: previewed.evidence}), "带旧版本提交");
        assert.equal(stale.state, "STALE", `预期 STALE，实际 ${stale.state}`);
        // 年级教学计划的证据键就是对象键本身：组用 groupId，班用 classId:subjectId。
        assert.ok(stale.changedKeys.includes(f.groupActive.id), `changedKeys 未指认被改的组：${stale.changedKeys}`);
        assert.deepEqual(await snapshot(f), afterLegacy, "STALE 之后仍然写了库");
        assert.notDeepEqual(afterLegacy, before, "旧网页那次修改没生效，用例前提不成立");
    });

    await step("切换启用学期后旧 scope 立刻失效", async () => {
        const pastScope = await scopeOf(f, {termId: f.past.id, gradeId: f.gradePast.id});
        await prisma.academicTerm.update({where: {id: f.active.id}, data: {status: "ARCHIVED"}});
        await prisma.academicTerm.update({where: {id: f.draft.id}, data: {status: "ACTIVE"}});
        try {
            const refreshed = await scopeOf(f, {termId: f.past.id, gradeId: f.gradePast.id});
            assert.notEqual(refreshed, pastScope, "启用学期变了，scopeVersion 必须变");

            const body = planBody(f, {termId: f.past.id, gradeId: f.gradePast.id});
            expectScopeChanged(await preview(f, body, {scope: pastScope, termId: f.past.id}), "切学期后用旧 scope 预览");

            // 回执只绑「人 + 学期 + 编号」，不该因为学期状态变化而读不到。
            const stillThere = ok(await call(f.adminToken, "GET",
                receiptPath(f.school.id, keptReceipt.termId, keptReceipt.requestId)), "切学期后读旧回执");
            assert.deepEqual(stillThere, keptReceipt.receipt, "学期状态变化后回执内容应原样可读");
        } finally {
            await prisma.academicTerm.update({where: {id: f.draft.id}, data: {status: "DRAFT"}});
            await prisma.academicTerm.update({where: {id: f.active.id}, data: {status: "ACTIVE"}});
        }
        const restored = await scopeOf(f, {termId: f.past.id, gradeId: f.gradePast.id});
        assert.notEqual(restored, pastScope, "切回来也是新的范围（不能靠旧 scope 复用）");
        const afterRestore = ok(await call(f.adminToken, "GET",
            receiptPath(f.school.id, keptReceipt.termId, keptReceipt.requestId)), "切回后读旧回执");
        assert.deepEqual(afterRestore, keptReceipt.receipt, "切回启用学期后回执仍应原样可读");
    });

    await step("岗位写入：scope 校验、按服务器状态核对、无独立回执", async () => {
        const scope = await scopeOf(f);
        const page = ok(await call(f.adminToken, "GET", staffPath(f.school.id, f.active.id, "grades", f.gradeActive.id)), "岗位 GET");
        assert.equal(typeof page.version, "string", "岗位 GET 要给版本");
        assert.equal(page.termId, f.active.id, "岗位 GET 应回显路径学期");
        assert.equal(typeof page.scopeVersion, "string", "岗位 GET 要带 scopeVersion");
        assert.match(page.scopeVersion, /^[0-9a-f]{64}$/, "岗位 GET 的 scopeVersion 应是 64 位 hex");
        assert.equal(page.scopeVersion, scope, "岗位 GET 的 scopeVersion 应与教学目录同源");
        assert.ok(page.policies && typeof page.policies === "object" && !Array.isArray(page.policies),
            "岗位 GET 要带只读 policies 对象");
        assert.deepEqual(Object.keys(page.policies).sort(),
            ["gradeLeaderMustBeHomeroom", "gradeLeaderMustTeach", "homeroomMustTeach"],
            "policies 只应有学校已有的三条规则");
        assert.ok(Object.values(page.policies).every((value) => typeof value === "boolean"),
            "policies 的值应是布尔");
        assert.equal(page.assignments.some((row) => "policies" in row), false, "policies 不该混进可写的 assignments");

        const assignments = [{accountId: f.viewer.id, position: "PRIMARY"}];
        const previewed = ok(await call(f.adminToken, "POST",
            `${staffPath(f.school.id, f.active.id, "grades", f.gradeActive.id)}/preview`,
            {termId: f.active.id, expectedScope: scope, expectedVersion: page.version, assignments}), "岗位预览");
        assert.equal(previewed.state, "READY", `岗位预览应 READY，实际 ${previewed.state}`);

        const applied = ok(await call(f.adminToken, "PUT", staffPath(f.school.id, f.active.id, "grades", f.gradeActive.id),
            {termId: f.active.id, expectedScope: scope, expectedVersion: page.version, assignments}), "岗位提交");
        assert.equal(applied.state, "APPLIED", `岗位提交应 APPLIED，实际 ${applied.state}`);

        const reread = ok(await call(f.adminToken, "GET", staffPath(f.school.id, f.active.id, "grades", f.gradeActive.id)), "岗位重读");
        assert.deepEqual(reread.assignments.map((row) => [row.accountId, row.position]),
            [[f.viewer.id, "PRIMARY"]], "重读结果与刚写入的不一致");
        const ghostReceipt = await call(f.adminToken, "GET",
            `${staffPath(f.school.id, f.active.id, "grades", f.gradeActive.id)}/receipts/${randomUUID()}`);
        // 岗位没有独立回执：这条路径根本不存在，所以 404 来自「无此路由」，
        // 响应体不是 NPEP 错误信封——这正是要证明的东西。
        assert.equal(ghostReceipt.status, 404, `岗位不该有独立回执，实际 ${ghostReceipt.status}`);

        // 旧 scope 再写一次必须 409，且状态不变。
        expectScopeChanged(await call(f.adminToken, "PUT", staffPath(f.school.id, f.active.id, "grades", f.gradeActive.id),
            {termId: f.active.id, expectedScope: "0".repeat(64), expectedVersion: reread.version, assignments: []}), "旧 scope 岗位 PUT");
        const after = ok(await call(f.adminToken, "GET", staffPath(f.school.id, f.active.id, "grades", f.gradeActive.id)), "岗位重读");
        assert.deepEqual(after.assignments.map((row) => row.accountId), [f.viewer.id], "被拒绝的岗位写入改了库");
    });

    await step("跨校与本学期权限", async () => {
        const other = await makeSchool("B");
        const otherAdmin = await makeAccount(other, {name: "外校管理员", username: `other-${PREFIX}`, role: "ADMIN"});
        const otherToken = await tokenFor(otherAdmin);
        const response = await planPage(f, {token: otherToken});
        assert.ok(response.status === 403 || response.status === 404,
            `外校管理员不该读到本校目录，实际 ${response.status}`);
        assert.ok((await planPage(f, {token: f.viewerToken})).status === 403, "只读成员不该读到结构面目录");
        // 空字符串令牌 → 不带 Authorization 头（planPage 的 token ?? admin 会把 null 当成「用管理员」）。
        const anonymous = await call("", "GET",
            `${plansPath(f.school.id, f.active.id)}${query({gradeId: f.gradeActive.id, subjectId: f.math.id})}`);
        assert.equal(anonymous.status, 401, `匿名必须 401，实际 ${anonymous.status}`);
    });

    await step("教师访问：岗位 / 成员分别授权，显式 termId 保留历史学期", async () => {
        const byDefault = ok(await call(f.memberToken, "GET", "/api/v2/me/workspaces"), "默认工作空间");
        const inPast = (rows) => rows.some((row) => row.workspace?.id === f.classPast.id);
        assert.equal(inPast(byDefault), false, "默认只该出 ACTIVE 学期，历史学期的班不该出现");

        const explicit = ok(await call(f.memberToken, "GET", `/api/v2/me/workspaces?termId=${f.past.id}`), "显式学期");
        const row = explicit.find((item) => item.workspace?.id === f.classPast.id);
        assert.ok(row, "显式 termId 时必须保留历史学期的班");
        assert.equal(row.workspace.term?.id ?? f.past.id, f.past.id, "返回的工作空间不属于指定学期");

        // 只有岗位、没有成员行的老师：默认不出现（历史学期不在 ACTIVE 范围内），
        // 显式 termId 时出现，但必须标成 responsibilityDerived 而不是成员行。
        const leadDefault = ok(await call(f.leadToken, "GET", "/api/v2/me/workspaces"), "岗位教师默认");
        const leadExplicit = ok(await call(f.leadToken, "GET", `/api/v2/me/workspaces?termId=${f.past.id}`), "岗位教师显式");
        assert.equal(leadDefault.some((item) => item.workspace?.id === f.classPast.id), false,
            "默认只该出 ACTIVE 学期，历史学期的班不该出现");
        const leadRow = leadExplicit.find((item) => item.workspace?.id === f.classPast.id);
        assert.ok(leadRow, "显式 termId 时，岗位应能读到历史学期的班");
        assert.equal(leadRow.responsibilityDerived, true, "岗位授权的行必须标 responsibilityDerived");
        assert.equal(leadRow.joinedAt, null, "岗位授权的行不该伪造 joinedAt");

        // 同一学期里，靠成员行拿到的访问则不应被标成责任派生。
        const memberRow = explicit.find((item) => item.workspace?.id === f.classPast.id);
        assert.equal(memberRow?.responsibilityDerived, undefined, "成员行授权的访问不该标 responsibilityDerived");
    });

    await step("改岗位不改变发布读取授权", async () => {
        const workspaces = [f.classPast.id, f.classActive.id, f.groupActive.id];
        const before = await getReadableWorkspaceIds(f.teacherMember.id, workspaces);
        const scope = await scopeOf(f);
        const page = ok(await call(f.adminToken, "GET", staffPath(f.school.id, f.active.id, "classes", f.classActive.id)), "岗位 GET");
        const assignments = [{accountId: f.viewer.id, position: "HEAD_TEACHER"}];
        const previewed = ok(await call(f.adminToken, "POST",
            `${staffPath(f.school.id, f.active.id, "classes", f.classActive.id)}/preview`,
            {termId: f.active.id, expectedScope: scope, expectedVersion: page.version, assignments}), "岗位预览");
        assert.equal(previewed.state, "READY", `岗位预览应 READY，实际 ${previewed.state}`);
        const applied = ok(await call(f.adminToken, "PUT", staffPath(f.school.id, f.active.id, "classes", f.classActive.id),
            {termId: f.active.id, expectedScope: scope, expectedVersion: page.version, assignments}), "岗位提交");
        assert.equal(applied.state, "APPLIED", `岗位提交应 APPLIED，实际 ${applied.state}`);
        const after = await getReadableWorkspaceIds(f.teacherMember.id, workspaces);
        assert.deepEqual([...after].sort(), [...before].sort(), "岗位变更改变了发布读取授权");
    });

    await step("历史学期的岗位接口：读得到，写入先被版本挡住（不改学期门）", async () => {
        const response = await call(f.adminToken, "GET", staffPath(f.school.id, f.past.id, "classes", f.classPast.id));
        const page = ok(response, "历史学期岗位 GET");
        assert.equal(typeof page.version, "string", "历史学期岗位 GET 也要给版本");

        // 用过期版本探一次写入：岗位接口用 200 + state:"STALE" 表达"版本过期"（不是 409），
        // 这也说明历史学期的写入没被学期门挡住，会走到版本校验。
        const probe = await call(f.adminToken, "PUT", staffPath(f.school.id, f.past.id, "classes", f.classPast.id),
            {termId: f.past.id, expectedScope: await scopeOf(f, {termId: f.past.id, gradeId: f.gradePast.id}),
                expectedVersion: "0".repeat(64), assignments: []});
        const stale = ok(probe, "历史学期岗位写入探测");
        assert.equal(stale.state, "STALE", `过期版本应回 STALE，实际 ${stale.state}`);
        assert.deepEqual(stale.current.assignments, page.assignments, "STALE 回包不该显示被改写的内容");

        // 真正提交一次空安排（先改成 STALE 之外的合法路径）会改库，所以这里只读回确认没动。
        const after = ok(await call(f.adminToken, "GET", staffPath(f.school.id, f.past.id, "classes", f.classPast.id)),
            "历史学期岗位重读");
        assert.deepEqual(after.assignments, page.assignments, "被拒绝的历史学期写入改了库");
    });

    await step("归档学期：拿归档期的新版本可以直接改这个班的岗位，别的学期同名班与发布/成员不动", async () => {
        const scope = await scopeOf(f, {termId: f.past.id, gradeId: f.gradePast.id});

        // 给归档班挂一条已发布内容，用来证明改岗位不会顺带动到发布。
        const publication = await prisma.publication.create({data: {
            type: "NOTICE", title: "历史学期通知", content: "历史学期通知内容", status: "PUBLISHED",
        }});
        await prisma.publicationTarget.create({data: {publicationId: publication.id, workspaceId: f.classPast.id}});

        const sideEffects = async () => ({
            members: await prisma.workspaceMember.findMany({
                where: {workspaceId: {in: [f.classPast.id, f.classActive.id, f.classDraft.id]}},
                select: {workspaceId: true, accountId: true, role: true},
                orderBy: [{workspaceId: "asc"}, {accountId: "asc"}],
            }),
            publications: await prisma.publication.findMany({
                select: {id: true, title: true, status: true, updatedAt: true}, orderBy: {id: "asc"},
            }),
            targets: await prisma.publicationTarget.findMany({
                select: {publicationId: true, workspaceId: true},
                orderBy: [{publicationId: "asc"}, {workspaceId: "asc"}],
            }),
        });
        const pageOf = async (termId, classId) => ok(await call(f.adminToken, "GET",
            staffPath(f.school.id, termId, "classes", classId)), "同名班岗位 GET");
        const siblingBefore = {active: await pageOf(f.active.id, f.classActive.id),
            draft: await pageOf(f.draft.id, f.classDraft.id)};
        const before = await sideEffects();

        // 关键点：用刚读回来的归档期版本，而不是伪造的过期版本。
        const page = ok(await call(f.adminToken, "GET", staffPath(f.school.id, f.past.id, "classes", f.classPast.id)),
            "归档班岗位 GET");
        const assignments = [
            {accountId: f.teacherLead.id, position: "HEAD_TEACHER"},
            {accountId: f.teacherMember.id, position: "CO_HEAD_TEACHER"},
        ];
        const previewed = ok(await call(f.adminToken, "POST",
            `${staffPath(f.school.id, f.past.id, "classes", f.classPast.id)}/preview`,
            {termId: f.past.id, expectedScope: scope, expectedVersion: page.version, assignments}), "归档班岗位预览");
        assert.equal(previewed.state, "READY", `归档学期预览应 READY，实际 ${previewed.state}`);

        const applied = ok(await call(f.adminToken, "PUT", staffPath(f.school.id, f.past.id, "classes", f.classPast.id),
            {termId: f.past.id, expectedScope: scope, expectedVersion: page.version, assignments}), "归档班岗位提交");
        assert.equal(applied.state, "APPLIED", `归档学期必须可写，实际 ${applied.state}`);

        const reread = ok(await call(f.adminToken, "GET", staffPath(f.school.id, f.past.id, "classes", f.classPast.id)),
            "归档班岗位重读");
        const pairs = rows => rows.map((row) => `${row.accountId}:${row.position}`).sort();
        assert.deepEqual(pairs(reread.assignments), pairs(assignments), "归档班岗位没有真正写入");

        // 同一个班号在另外两个学期各有一份：岗位与候选教师都不该被这次写入带动。
        const siblingAfter = {active: await pageOf(f.active.id, f.classActive.id),
            draft: await pageOf(f.draft.id, f.classDraft.id)};
        for (const key of ["active", "draft"]) {
            assert.deepEqual(siblingAfter[key].assignments, siblingBefore[key].assignments,
                `${key} 学期同名班的岗位被改了`);
            assert.deepEqual(siblingAfter[key].teachers, siblingBefore[key].teachers,
                `${key} 学期同名班的教师候选被改了`);
        }

        // 发布与直接成员都不该动：岗位写入只碰 AdministrativeClassLeadership。
        assert.deepEqual(await sideEffects(), before, "改归档班岗位动了成员或发布");
    });
}

try {
    await main();
} catch (error) {
    failures += 1;
    console.error("  FATAL");
    console.error(error?.stack ?? error);
    if (error?.detail) console.error(JSON.stringify(error.detail).slice(0, 2000));
} finally {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    await prisma.$disconnect();
}

if (failures > 0) {
    console.error(`\n${failures} 组失败`);
    process.exitCode = 1;
} else if (process.exitCode === undefined) {
    console.log("\n全部通过");
}
