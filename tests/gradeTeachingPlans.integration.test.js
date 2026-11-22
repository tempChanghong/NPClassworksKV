/**
 * 年级教学计划（/api/v2/admin/schools/:schoolId/current-term/grade-teaching-plans）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「一个年级、一门学科的教学安排」当成一个可以一次确认、可重放、可对账的整体来钉住：
 *   - 页面给出的目录只覆盖该年级，规则与走班组按班列出，预览带版本与逐项证据；
 *   - 写入只改本次确认范围（某年级某学科）内的行，别年级、别学科一行不动；
 *   - 退休走班组后同年级另一个班仍可继续开课；恢复必须复用原组 ID；
 *   - 没有发布、没有任何任课历史时才能原地改科；有历史（任课或发布）就锁住，只能另建并保留旧 ID；
 *   - 同量来源替换、同量任课替换按预期改行，移除任课只停用关联、不删历史、不收回成员权限；
 *   - 预览之后数据被别处改动（含发布）必须 STALE，不能用旧版本号覆盖；
 *   - 回执按「操作者 + 学校」隔离，同编号重放回原回执，换载荷必须冲突而不是覆盖；
 *   - 停用不删除来源班、任课与独立权限。
 *
 * 运行（隔离库，不要指向共享 5432 上的开发库）：
 *   $env:DATABASE_URL='postgresql://…/grade_teaching_plans_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/gradeTeachingPlans.integration.test.js
 *
 * 对契约的读法（与 2026-11-21 落地的 gradeTeachingPlanService / gradeTeachingPlanReadService 对齐）：
 *   1. 版本是 sha256([schoolId, draft, evidence])，evidence 覆盖「本次 touch 到的
 *      行 + 组 + 教师 + 范围」。没被本次方案 touch 的数据变了，版本不一定会动，
 *      所以「发布竞态」必须让发布命中本方案正在改的教学班。
 *   2. 无 gradeId 或 subjectId 的 GET 只回目录（classes/groups/teachers 是空数组）；
 *      带全筛选才回该年级该学科的班、组与教师，且响应不回显 gradeId/subjectId，
 *      由调用方自己记住本次范围。
 *   3. 写入结果只有三种 state：APPLIED 带 receipt；STALE 带 preview 与 changedKeys；
 *      BLOCKED 带 preview。预览阶段能提前发现的阻断（越界、有历史改科）体现为
 *      canApply:false + issues，提交时不得变成部分成功。
 *   4. 已有组用 groupId 当 key；新建组 key 是本次请求内的短键，回执 createdGroups
 *      负责把短键映射到真实 ID，别按名称/代码猜成功。
 *   5. RETIRE 只接受 key/groupId/operation；其余操作必须带全 name/code/subjectId/
 *      isStudentSelectable/sourceClassIds，否则 422 GRADE_PLAN_INVALID。
 *   6. 走班来源必须在本方案内随同一科目设为 COURSE_GROUP，否则
 *      GRADE_PLAN_WALKING_SOURCE_CONFLICT：新建/改科一个组时，被它引用的行政班
 *      要同时提交该科目的规则，不能指望旧规则兜着。
 *   7. 「改科」只有在无发布、无任课历史时允许；撤回发布不解锁——历史发布版本的
 *      目标永久计入 publicationIds。有历史时另建新组并保留旧组 ID，旧组的来源与
 *      任课照旧保留。
 *   8. 明确移除任课是「停用关联」而不是删行，成员（WorkspaceMember）权限不收回；
 *      停用组也不删除来源班与任课；快照断言要按 isActive 过滤「当前任课」。
 *   9. 同编号重放必须原样重发**同一份**请求（同 draft + 同 expectedVersion），
 *      因为回执 digest 只认这两个值；重新预览再提交会变成 409 GRADE_PLAN_REQUEST_CONFLICT。
 *  10. 学生端旧选择没有 HTTP 路由可断言（routes/v2 下没有学生选课入口），本轮只按
 *      「停用/改科后不留下可选的旧组」这类数据库事实覆盖，真实浏览器验收由人工完成。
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
import {saveFullClassRules} from "./fixtures/classSubjectRuleRequests.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const skip = enabled ? false : "需要 RUN_DATABASE_TESTS=true 与隔离数据库";

const PREFIX = `GP${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const TERM_YEAR = 2099;
const TERM_SEMESTER = 2;

/** 接口没挂载时的说明：这是本轮唯一会「全部跳过」的原因，写清楚要挂哪三条路由。 */
const PLANS_PENDING = "年级教学计划接口尚未挂载："
    + " GET /api/v2/admin/schools/:schoolId/current-term/grade-teaching-plans?termId=&gradeId=&subjectId= 没有返回 JSON。"
    + " 需要同时挂上 POST 同路径 /preview、POST 根路径（提交）与 GET /receipts/:requestId。";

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

const plansPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/current-term/grade-teaching-plans`;
const receiptPath = (schoolId, requestId) => `${plansPath(schoolId)}/receipts/${requestId}`;
const legacyStructurePath = (schoolId) => `/api/v2/admin/schools/${schoolId}/academic-structure`;
const legacyGroupPath = (schoolId, groupId) => `/api/v2/admin/schools/${schoolId}/course-groups/${groupId}`;
const legacyRulesPath = (schoolId, classId) =>
    `/api/v2/admin/schools/${schoolId}/administrative-classes/${classId}/subject-rules`;
const legacyAssignmentPath = (schoolId, assignmentId) =>
    `/api/v2/admin/schools/${schoolId}/teaching-assignments/${assignmentId}`;
const legacyAssignmentsPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/teaching-assignments`;
// Console 的走班任课入口：/current-term/course-groups/:classId/teaching-assignments[/preview]。
const groupTeachingPath = (schoolId, groupId) =>
    `/api/v2/admin/schools/${schoolId}/current-term/course-groups/${groupId}/teaching-assignments`;

function query({termId, gradeId, subjectId}) {
    const params = new URLSearchParams();
    if (termId) params.set("termId", termId);
    if (gradeId) params.set("gradeId", gradeId);
    if (subjectId) params.set("subjectId", subjectId);
    const text = params.toString();
    return text ? `?${text}` : "";
}

function page(f, {gradeId = f.grade7.id, subjectId = f.math.id, termId = f.term.id, token} = {}) {
    return call(token ?? f.adminToken, "GET", `${plansPath(f.school.id)}${query({termId, gradeId, subjectId})}`);
}

/* ----------------------------------------------------------------- 探针 */

let apiMissing = null;

/**
 * 探针：路由没挂载时让每个用例 skip 并给出可执行提示，而不是在断言处报
 * 「404 不是 2xx」。有路由但读不出来（5xx）属于产品错误，直接抛出来。
 */
async function missing(f) {
    if (apiMissing !== null) return apiMissing;
    const response = await page(f);
    if (typeof response.body === "string") {
        apiMissing = true;
        return true;
    }
    if (response.status >= 500) {
        throw new Error(`年级教学计划 GET 返回 ${response.status}：${String(JSON.stringify(response.body)).slice(0, 300)}`);
    }
    apiMissing = false;
    return false;
}

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix) {
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`, name: `教学计划回归学校 ${suffix}`}});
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

/** 令牌来源：generateTokenPair 每次签发都会落一条 AccountSession，撤销按会话生效。 */
async function tokenPairFor(account) {
    const tokens = await generateTokenPair(account);
    return {accessToken: tokens.accessToken, sessionId: tokens.sessionId};
}

async function makeTerm(school, {status = "ACTIVE", year = TERM_YEAR, semester = TERM_SEMESTER, name = "当前学期"} = {}) {
    return prisma.academicTerm.create({data: {schoolId: school.id, name, academicYear: year, semester, status}});
}

async function makeGrade(term, {code, name}) {
    return prisma.grade.create({data: {termId: term.id, code, name}});
}

async function makeClass(term, grade, {code, name}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive: true,
    }});
}

async function makeSubject(school, {code, name}) {
    return prisma.subject.create({data: {schoolId: school.id, code, name}});
}

async function makeGroup(term, grade, subject, {code, name, isStudentSelectable = true}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, subjectId: subject.id,
        code, name, type: "COURSE_GROUP", isActive: true, isStudentSelectable,
    }});
}

async function makeRule(classRow, subject, {mode = "COURSE_GROUP", compulsory = false} = {}) {
    return prisma.administrativeClassSubject.create({data: {
        administrativeClassId: classRow.id, subjectId: subject.id,
        deliveryMode: mode, isCompulsory: compulsory,
    }});
}

async function makeAssignment(workspace, subject, account, position = "PRIMARY") {
    return prisma.teachingAssignment.create({data: {
        workspaceId: workspace.id, subjectId: subject.id, accountId: account.id,
        position, isActive: true,
    }});
}

async function makeSource(group, classRow) {
    return prisma.workspaceSourceClass.create({data: {
        workspaceId: group.id, administrativeClassId: classRow.id,
    }});
}

async function makeMember(workspace, account, role = "TEACHER") {
    return prisma.workspaceMember.create({data: {workspaceId: workspace.id, accountId: account.id, role}});
}

/**
 * 一个年级三个班 + 三个年级各有一套走班组：
 *   7 年级：C71→A1，C72→A2，C73 选了走班但还没建组（用来接新建组与换来源）
 *   8 年级：C81→B1，C82 随班（用来验证「改回随班并分教师」）
 *   9 年级：C91→D1（本轮完全不该被碰到）
 */
async function seed(suffix) {
    const school = await makeSchool(suffix);
    const admin = await makeAccount(school, {name: "学校管理员", username: `admin-${suffix}`, role: "ADMIN"});
    const admin2 = await makeAccount(school, {name: "另一位管理员", username: `admin2-${suffix}`, role: "ADMIN"});
    const viewer = await makeAccount(school, {name: "只读成员", username: `viewer-${suffix}`, role: "VIEWER"});
    const [t1, t2, t3, t4, t5, t6] = await Promise.all([
        makeAccount(school, {name: "教师一", username: `t1-${suffix}`}),
        makeAccount(school, {name: "教师二", username: `t2-${suffix}`}),
        makeAccount(school, {name: "教师三", username: `t3-${suffix}`}),
        makeAccount(school, {name: "教师四", username: `t4-${suffix}`}),
        makeAccount(school, {name: "教师五", username: `t5-${suffix}`}),
        makeAccount(school, {name: "教师六", username: `t6-${suffix}`}),
    ]);

    const term = await makeTerm(school);
    const grade7 = await makeGrade(term, {code: "G7", name: "初一"});
    const grade8 = await makeGrade(term, {code: "G8", name: "初二"});
    const grade9 = await makeGrade(term, {code: "G9", name: "初三"});

    const math = await makeSubject(school, {code: "MATH", name: "数学"});
    const physics = await makeSubject(school, {code: "PHY", name: "物理"});

    const class71 = await makeClass(term, grade7, {code: "C71", name: "初一（1）班"});
    const class72 = await makeClass(term, grade7, {code: "C72", name: "初一（2）班"});
    const class73 = await makeClass(term, grade7, {code: "C73", name: "初一（3）班"});
    const class81 = await makeClass(term, grade8, {code: "C81", name: "初二（1）班"});
    const class82 = await makeClass(term, grade8, {code: "C82", name: "初二（2）班"});
    const class91 = await makeClass(term, grade9, {code: "C91", name: "初三（1）班"});

    const groupA1 = await makeGroup(term, grade7, math, {code: "A1", name: "初一数学 A1"});
    const groupA2 = await makeGroup(term, grade7, math, {code: "A2", name: "初一数学 A2"});
    const groupB1 = await makeGroup(term, grade8, math, {code: "B1", name: "初二数学 B1"});
    const groupD1 = await makeGroup(term, grade9, math, {code: "D1", name: "初三数学 D1"});
    await Promise.all([
        makeSource(groupA1, class71),
        makeSource(groupA2, class72),
        makeSource(groupB1, class81),
        makeSource(groupD1, class91),
    ]);

    await Promise.all([
        makeRule(class71, math),
        makeRule(class72, math),
        makeRule(class73, math),
        makeRule(class81, math),
        makeRule(class82, math, {mode: "ADMIN_CLASS", compulsory: true}),
        makeRule(class91, math),
    ]);

    const assignmentA1 = await makeAssignment(groupA1, math, t1);
    const assignmentA2 = await makeAssignment(groupA2, math, t2);
    const assignmentB1 = await makeAssignment(groupB1, math, t3);
    const assignmentC82 = await makeAssignment(class82, math, t4);
    const assignmentD1 = await makeAssignment(groupD1, math, t5);

    // 与任课无关的独立权限：退休/停用组、移除任课后都不许收回。
    await makeMember(class71, t1, "TEACHER");
    await makeMember(groupA1, t1, "TEACHER");

    return {
        school, admin, admin2, viewer, t1, t2, t3, t4, t5, t6,
        term, grade7, grade8, grade9,
        math, physics,
        class71, class72, class73, class81, class82, class91,
        groupA1, groupA2, groupB1, groupD1,
        assignmentA1, assignmentA2, assignmentB1, assignmentC82, assignmentD1,
        adminToken: await tokenFor(admin),
        admin2Token: await tokenFor(admin2),
        viewerToken: await tokenFor(viewer),
    };
}

/* ------------------------------------------------------------ 请求组织 */

function planBody(f, {gradeId = f.grade7.id, subjectId = f.math.id, termId = f.term.id,
    rules = [], groups = [], assignments = []} = {}) {
    return {termId, gradeId, subjectId, rules, groups, assignments};
}

function ruleOf(f, classRow, mode, compulsory, subjectId = f.math.id) {
    return {classId: classRow.id, subjectId, mode, compulsory};
}

/** RETIRE 只要三个字段；其余操作必须带全，见文件头第 5 条。 */
function retire(group) {
    return {key: group.id, groupId: group.id, operation: "RETIRE"};
}

function groupFields(group, subjectId, {sourceClassIds, name, code, isStudentSelectable} = {}) {
    return {
        key: group.id, groupId: group.id, subjectId,
        name: name ?? group.name, code: code ?? group.code,
        isStudentSelectable: isStudentSelectable ?? group.isStudentSelectable,
        sourceClassIds,
    };
}

function restore(group, subjectId, sourceClassIds) {
    return {...groupFields(group, subjectId, {sourceClassIds}), operation: "RESTORE"};
}

function reclassify(group, fromSubjectId, toSubjectId, sourceClassIds) {
    return {...groupFields(group, toSubjectId, {sourceClassIds}), operation: "RECLASSIFY"};
}

function updateGroup(group, subjectId, {sourceClassIds, name, code, isStudentSelectable} = {}) {
    return {
        ...groupFields(group, subjectId, {sourceClassIds, name, code, isStudentSelectable}),
        operation: "UPDATE",
    };
}

function createGroup({key = "new-group", subjectId, name, code, sourceClassIds, isStudentSelectable = true}) {
    return {
        key, groupId: null, operation: "CREATE", subjectId, name, code,
        isStudentSelectable, sourceClassIds,
    };
}

function addTeacher(workspaceKey, subjectId, account, position = "PRIMARY") {
    return {workspaceKey, subjectId, action: "ADD", accountId: account.id, position};
}

function removeTeacher(workspaceKey, subjectId, account, position, assignmentId) {
    return {
        workspaceKey, subjectId, action: "REMOVE", accountId: account.id,
        position, assignmentId,
    };
}

async function preview(f, body, {token} = {}) {
    return call(token ?? f.adminToken, "POST", `${plansPath(f.school.id)}/preview`, body);
}

async function commit(f, body, {requestId = randomUUID(), expectedVersion, expectedEvidence, token} = {}) {
    return call(token ?? f.adminToken, "POST", plansPath(f.school.id), {
        ...body,
        requestId,
        expectedVersion,
        expectedEvidence,
    });
}

function expectPreview(response) {
    const value = data(response);
    assert.equal(typeof value.version, "string", "预览必须给出本次确认的版本");
    assert.ok(value.version.length >= 16, `预览版本看起来不是内容摘要：${value.version}`);
    assert.ok(Array.isArray(value.rows), "rows 必须是数组");
    assert.ok(Array.isArray(value.issues), "issues 必须是数组");
    assert.equal(typeof value.canApply, "boolean", "canApply 必须是布尔值");
    assert.ok(Array.isArray(value.evidence), "evidence 必须是数组");
    for (const item of value.evidence) {
        assert.equal(typeof item.key, "string", "evidence 每项要有 key");
        assert.equal(typeof item.version, "string", "evidence 每项要有 version");
    }
    return value;
}

test("a selected classroom assignment removal rechecks the teacher's separate membership", {skip}, async () => {
    const f = await seed("MEMBERCHANGE");
    const path = `/api/v2/admin/schools/${f.school.id}/academic-terms/${f.term.id}/teaching/grade-plans`;
    const base = data(await call(f.adminToken, "GET", path));
    const memberPath = `/api/v2/admin/workspaces/${f.class82.id}/members`;
    await makeMember(f.class82, f.t4, "TEACHER");
    const body = {...planBody(f, {gradeId: f.grade8.id, assignments: [{
        workspaceKey: f.class82.id, subjectId: f.math.id, action: "REMOVE", assignmentId: f.assignmentC82.id,
    }]}), expectedScope: base.scopeVersion};
    const observe = async () => expectPreview(await call(f.adminToken, "POST", path + "/preview", body));
    const apply = (review, requestId) => call(f.adminToken, "POST", path, {...body, requestId,
        expectedVersion: review.version, expectedEvidence: review.evidence});
    async function rejectOld(review) {
        const requestId = randomUUID();
        const reply = data(await apply(review, requestId));
        assert.equal(reply.state, "STALE");
        assert.ok(reply.changedKeys.includes(`${f.class82.id}:${f.math.id}`));
        assert.equal((await prisma.teachingAssignment.findUniqueOrThrow({where: {id: f.assignmentC82.id}})).isActive, true);
        failure(await call(f.adminToken, "GET", `${path}/receipts/${requestId}`), 404, "GRADE_PLAN_RECEIPT_NOT_FOUND");
    }
    const first = await observe();
    assert.equal(first.teacherChanges[0].membershipRole, "TEACHER");
    assert.match(first.notices.find(row => row.code === "GRADE_PLAN_TEACHER_PENDING").message, /学校总览/);
    data(await call(f.admin2Token, "PUT", memberPath, {accountId: f.t4.id, role: "ASSISTANT"}));
    await rejectOld(first);

    const next = await observe();
    assert.equal(next.teacherChanges[0].membershipRole, "ASSISTANT");
    assert.equal((await call(f.admin2Token, "DELETE", memberPath + "/" + f.t4.id)).status, 204);
    await rejectOld(next);
    const latest = await observe();
    assert.equal(latest.teacherChanges[0].membership, "NONE");
    assert.equal(data(await apply(latest, randomUUID())).state, "APPLIED");
    assert.equal((await prisma.teachingAssignment.findUniqueOrThrow({where: {id: f.assignmentC82.id}})).isActive, false);
});

function expectApplied(response, label) {
    const value = data(response);
    assert.equal(value.state, "APPLIED", `${label}：预期 APPLIED，实际 ${value.state}`);
    assert.ok(value.receipt, `${label}：APPLIED 必须带回执`);
    for (const field of ["requestId", "termId", "gradeId", "subjectId"]) {
        assert.equal(typeof value.receipt[field], "string", `${label}：回执缺少 ${field}`);
    }
    assert.ok(Array.isArray(value.receipt.createdGroups), `${label}：回执缺少 createdGroups`);
    return value;
}

/** 被拒绝的写入：409 / 422 直接暴露，否则必须是 STALE 或 BLOCKED，绝不能是别的 state。 */
function expectNotApplied(response, label) {
    if (response.status === 409 || response.status === 422) {
        const body = failure(response, response.status);
        return {state: body?.code ?? "REJECTED", body};
    }
    const value = data(response);
    assert.ok(value.state === "STALE" || value.state === "BLOCKED",
        `${label}：预期未写入，实际 ${value.state}`);
    assert.ok(value.preview && Array.isArray(value.preview.rows), `${label}：未写入时必须带回最新预览`);
    if (value.state === "STALE") {
        assert.ok(Array.isArray(value.changedKeys) && value.changedKeys.length > 0,
            `${label}：STALE 必须列出变化的键`);
    }
    return value;
}

/* ------------------------------------------------------- 数据库快照 */

const ids = (rows) => rows.map((row) => row.id).sort();

const workspaceIdsOf = (groups, classes) => [...groups, ...classes].map((row) => row.id).sort();

async function gradeSnapshot(f, gradeRow) {
    const [groups, classes] = await Promise.all([
        prisma.workspace.findMany({
            where: {termId: f.term.id, gradeId: gradeRow.id, type: "COURSE_GROUP"},
            select: {id: true, code: true, name: true, subjectId: true, isActive: true, isStudentSelectable: true},
            orderBy: {id: "asc"},
        }),
        prisma.workspace.findMany({
            where: {termId: f.term.id, gradeId: gradeRow.id, type: "ADMIN_CLASS"},
            select: {id: true},
        }),
    ]);
    const workspaceIds = workspaceIdsOf(groups, classes);
    const [rules, assignments, sources, members] = await Promise.all([
        prisma.administrativeClassSubject.findMany({
            where: {administrativeClassId: {in: ids(classes)}},
            select: {administrativeClassId: true, subjectId: true, deliveryMode: true, isCompulsory: true},
            orderBy: [{administrativeClassId: "asc"}, {subjectId: "asc"}],
        }),
        prisma.teachingAssignment.findMany({
            where: {workspaceId: {in: workspaceIds}},
            select: {id: true, workspaceId: true, subjectId: true, accountId: true, position: true, isActive: true},
            orderBy: {id: "asc"},
        }),
        prisma.workspaceSourceClass.findMany({
            where: {workspaceId: {in: ids(groups)}},
            select: {workspaceId: true, administrativeClassId: true},
            orderBy: [{workspaceId: "asc"}, {administrativeClassId: "asc"}],
        }),
        prisma.workspaceMember.findMany({
            where: {workspaceId: {in: workspaceIds}},
            select: {workspaceId: true, accountId: true, role: true},
            orderBy: [{workspaceId: "asc"}, {accountId: "asc"}],
        }),
    ]);
    return {groups, rules, assignments, sources, members};
}

async function wholeSnapshot(f) {
    return {
        g7: await gradeSnapshot(f, f.grade7),
        g8: await gradeSnapshot(f, f.grade8),
        g9: await gradeSnapshot(f, f.grade9),
    };
}

function assertNoWrite(before, after, label) {
    assert.deepEqual(after, before, `${label} 之后不应有任何行被改动`);
}

const sourcesOf = (snapshot, groupId) => snapshot.sources
    .filter((row) => row.workspaceId === groupId)
    .map((row) => row.administrativeClassId);

const assignmentsOf = (snapshot, workspaceId) => snapshot.assignments
    .filter((row) => row.workspaceId === workspaceId)
    .map((row) => `${row.accountId}:${row.position}:${row.isActive ? "on" : "off"}`)
    .sort();

/** 「当前任课」= 只算 isActive 的行；被停用的历史关系单独断言。 */
const activeAssignmentsOf = (snapshot, workspaceId) => snapshot.assignments
    .filter((row) => row.workspaceId === workspaceId && row.isActive)
    .map((row) => `${row.accountId}:${row.position}`)
    .sort();

const groupOf = (snapshot, groupId) => snapshot.groups.find((row) => row.id === groupId);

const ruleOfClass = (snapshot, classRow) => snapshot.rules.find((row) => row.administrativeClassId === classRow.id);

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
        const schoolIds = schools.map((row) => row.id);
        await prisma.$executeRawUnsafe(`DELETE FROM "School" WHERE "id" = ANY($1::text[])`, schoolIds).catch(() => {});
    }
    await prisma.account.deleteMany({where: {providerId: {startsWith: PREFIX}}});
    await prisma.account.deleteMany({where: {name: {contains: PREFIX}}});
});

/* ------------------------------------------------------------------ 用例 */

test("the catalogue lists this term's grades, subjects and classes, and the page narrows to one grade", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("cat");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const empty = data(await call(f.adminToken, "GET", `${plansPath(f.school.id)}${query({termId: f.term.id})}`));
    assert.equal(empty.schoolId, f.school.id, "目录必须回显学校");
    assert.equal(empty.termId, f.term.id, "目录必须回显学期");
    assert.equal(empty.termName, "当前学期", "目录要回显学期名");
    assert.ok(Array.isArray(empty.grades) && empty.grades.length >= 3, "目录要给出该学期的年级");
    assert.ok(Array.isArray(empty.subjects) && empty.subjects.length >= 2, "目录要给出学校学科");
    assert.deepEqual(empty.classes, [], "只取目录时不该把行政班整页带回来");
    assert.deepEqual(empty.groups, [], "只取目录时不该把走班组整页带回来");
    assert.deepEqual(empty.teachers, [], "只取目录时不该把教师整页带回来");

    const value = data(await page(f));
    assert.equal(value.termId, f.term.id, "页面必须落在当前学期");
    assert.deepEqual(value.grades.map((row) => row.id).sort(), [f.grade7.id, f.grade8.id, f.grade9.id].sort(),
        "目录要覆盖本学期的年级");
    const classIds = value.classes.map((row) => row.id).sort();
    assert.deepEqual(classIds, [f.class71.id, f.class72.id, f.class73.id].sort(),
        "选了年级就只能列出该年级的班");
    assert.ok(value.classes.every((row) => Array.isArray(row.rules)), "每个班要带自己的授课规则");
    const rule71 = value.classes.find((row) => row.id === f.class71.id).rules.find((row) => row.subjectId === f.math.id);
    assert.equal(rule71.mode, "COURSE_GROUP", "规则要以 mode 回显（不是 deliveryMode）");
    const grade8Page = data(await page(f, {gradeId: f.grade8.id}));
    const assignment82 = grade8Page.classes.find((row) => row.id === f.class82.id).assignments;
    assert.deepEqual(assignment82.map((row) => `${row.accountId}:${row.position}`), [`${f.t4.id}:PRIMARY`],
        "行政班的任课要按当前有效关系回显");
    const groupIds = value.groups.map((row) => row.id).sort();
    assert.deepEqual(groupIds, [f.groupA1.id, f.groupA2.id].sort(),
        "走班组按年级收敛（该年级其他学科的组也会出现，本夹具只有数学组）");
    const groupA1 = value.groups.find((row) => row.id === f.groupA1.id);
    assert.deepEqual(groupA1.sourceClassIds, [f.class71.id], "组要回显来源行政班");
    assert.equal(groupA1.assignmentHistoryCount, 1, "组要回显任课历史条数");
    assert.equal(groupA1.publicationCount, 0, "组要回显关联发布条数");
    assert.ok(Array.isArray(groupA1.members) && groupA1.members.length === 1, "组要回显独立成员权限");
    assert.ok(value.teachers.some((row) => row.id === f.t1.id), "教师清单要包含本校教师");
    assert.equal(value.rows, undefined, "GET 不是预览，不该带 rows");
});

test("the preview version is stable for the same data and moves when the data moves", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("ver");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const body = planBody(f, {rules: [ruleOf(f, f.class71, "ADMIN_CLASS", true)]});
    const first = expectPreview(await preview(f, body));
    const second = expectPreview(await preview(f, body));
    assert.equal(second.version, first.version, "同样的数据两次预览必须给同一个版本");

    // 旧网页先改一次（这里退休 A1），页面版本必须跟着动，旧预览不能再用。
    // 组上还有成员与任课，旧网页必须先确认影响：confirmImpact:true 走同一把学校锁。
    data(await call(f.adminToken, "PATCH", legacyGroupPath(f.school.id, f.groupA1.id),
        {isActive: false, confirmImpact: true}));
    const afterLegacy = expectPreview(await preview(f, body));
    assert.notEqual(afterLegacy.version, first.version, "旧网页改过数据之后版本必须变化");
    assert.equal(groupOf(await gradeSnapshot(f, f.grade7), f.groupA1.id).isActive, false,
        "旧网页退休后组应停用");
});

test("retiring the first group leaves the second grade-7 class teaching and grade 9 untouched", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("retire");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const before = await wholeSnapshot(f);
    const body = planBody(f, {groups: [retire(f.groupA1, f.math.id)]});
    const previewed = expectPreview(await preview(f, body));
    assert.equal(previewed.canApply, true, `退休一个可退休的组不该被拦：${JSON.stringify(previewed.issues)}`);

    const applied = expectApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "退休 A1");
    assert.equal(applied.receipt.gradeId, f.grade7.id, "回执必须落在本次年级");
    assert.equal(applied.receipt.subjectId, f.math.id, "回执必须落在本次学科");
    assert.deepEqual(applied.receipt.createdGroups, [], "退休不是新建");

    const after = await wholeSnapshot(f);
    assert.equal(groupOf(after.g7, f.groupA1.id).isActive, false, "A1 应停用");
    assert.equal(groupOf(after.g7, f.groupA2.id).isActive, true, "同年级的 A2 必须还能开课");
    assert.deepEqual(sourcesOf(after.g7, f.groupA1.id), [f.class71.id], "停用不删除来源班");
    assert.deepEqual(assignmentsOf(after.g7, f.groupA1.id), assignmentsOf(before.g7, f.groupA1.id),
        "停用不删除任课");
    assert.deepEqual(after.g7.members, before.g7.members, "停用不收回成员权限");
    assert.equal(ruleOfClass(after.g7, f.class71).deliveryMode, "COURSE_GROUP",
        "退休组不等于把班改回随班");
    assert.deepEqual(after.g8, before.g8, "8 年级一行都不该动");
    assert.deepEqual(after.g9, before.g9, "9 年级一行都不该动");
});

test("restoring a group reuses the original id", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("restore");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const before = await wholeSnapshot(f);
    const retireBody = planBody(f, {groups: [retire(f.groupA1, f.math.id)]});
    const retired = expectPreview(await preview(f, retireBody));
    expectApplied(await commit(f, retireBody, {
        expectedVersion: retired.version, expectedEvidence: retired.evidence,
    }), "先退休");

    const restoreBody = planBody(f, {groups: [restore(f.groupA1, f.math.id, [f.class71.id])]});
    const previewed = expectPreview(await preview(f, restoreBody));
    assert.equal(previewed.canApply, true, `恢复一个停用的组不该被拦：${JSON.stringify(previewed.issues)}`);
    const applied = expectApplied(await commit(f, restoreBody, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "恢复 A1");
    assert.deepEqual(applied.receipt.createdGroups, [], "恢复不是新建，不得产生新 ID");

    const snapshot = await gradeSnapshot(f, f.grade7);
    const restored = groupOf(snapshot, f.groupA1.id);
    assert.ok(restored, "恢复必须复用原组 ID");
    assert.equal(restored.isActive, true, "恢复后组应启用");
    assert.deepEqual(sourcesOf(snapshot, f.groupA1.id), [f.class71.id], "恢复后来源班保持");
    assert.deepEqual(assignmentsOf(snapshot, f.groupA1.id), assignmentsOf(before.g7, f.groupA1.id),
        "恢复不额外写任课");
    assert.deepEqual(snapshot.members, before.g7.members, "恢复不改成员权限");
});

test("grade 8 can go back to class-based teaching with two teachers", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("grade8");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const before = await wholeSnapshot(f);
    const body = planBody(f, {
        gradeId: f.grade8.id,
        rules: [ruleOf(f, f.class81, "ADMIN_CLASS", true)],
        groups: [retire(f.groupB1, f.math.id)],
        assignments: [
            addTeacher(f.class81.id, f.math.id, f.t3, "PRIMARY"),
            addTeacher(f.class81.id, f.math.id, f.t6, "CO_TEACHER"),
        ],
    });
    const previewed = expectPreview(await preview(f, body));
    assert.equal(previewed.canApply, true, `改回随班并分教师不该被拦：${JSON.stringify(previewed.issues)}`);
    expectApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "初二改回随班");

    const after = await wholeSnapshot(f);
    assert.equal(ruleOfClass(after.g8, f.class81).deliveryMode, "ADMIN_CLASS", "C81 的规则应改成随班");
    assert.equal(ruleOfClass(after.g8, f.class81).isCompulsory, true, "随班规则要按提交的必修保存");
    assert.equal(groupOf(after.g8, f.groupB1.id).isActive, false, "B1 应停用");
    assert.deepEqual(assignmentsOf(after.g8, f.groupB1.id), assignmentsOf(before.g8, f.groupB1.id),
        "退休 B1 不删它的历史任课");
    assert.deepEqual(assignmentsOf(after.g8, f.class81.id),
        [`${f.t3.id}:PRIMARY:on`, `${f.t6.id}:CO_TEACHER:on`].sort(),
        "行政班上任课应落到 C81 的工作空间");
    assert.deepEqual(after.g7, before.g7, "7 年级不该被动");
    assert.deepEqual(after.g9, before.g9, "9 年级不该被动");
});

test("operations outside the confirmed grade are refused instead of silently applied", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("scope");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const before = await wholeSnapshot(f);
    const body = planBody(f, {
        gradeId: f.grade8.id,
        groups: [retire(f.groupA2, f.math.id)],
        rules: [ruleOf(f, f.class71, "ADMIN_CLASS", true)],
    });
    const previewed = expectPreview(await preview(f, body));
    assert.equal(previewed.canApply, false, "越界的预览必须给出不可提交");
    assert.ok(previewed.issues.length > 0, "越界必须说明是哪一项越界");

    const committed = await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    });
    expectNotApplied(committed, "越界提交");
    assertNoWrite(before, await wholeSnapshot(f), "越界提交");
});

test("a group without assignments or publications may change subject in place", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("reclassify-ok");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const createBody = planBody(f, {
        groups: [createGroup({
            key: "g-new", subjectId: f.math.id, name: "初一数学 A3", code: "A3",
            sourceClassIds: [f.class73.id],
        })],
    });
    const created = expectPreview(await preview(f, createBody));
    assert.equal(created.canApply, true, `新建组不该被拦：${JSON.stringify(created.issues)}`);
    const appliedCreate = expectApplied(await commit(f, createBody, {
        expectedVersion: created.version, expectedEvidence: created.evidence,
    }), "新建 A3");
    assert.equal(appliedCreate.receipt.createdGroups.length, 1, "回执要给出新建的组");
    assert.equal(appliedCreate.receipt.createdGroups[0].key, "g-new", "回执要按短键映射真实 ID");
    const createdId = appliedCreate.receipt.createdGroups[0].id;
    assert.equal(typeof createdId, "string", "新建组必须回真实 ID");

    const createdGroup = await prisma.workspace.findUnique({where: {id: createdId}});
    assert.equal(createdGroup.code, "A3", "新建组的代码按提交保存");
    assert.equal(createdGroup.subjectId, f.math.id, "新建组应落在小学数学");

    // 改科后 A3 仍是 C73 的走班来源：同一方案里必须把 C73 的物理规则设成走班，
    // 否则会被 GRADE_PLAN_WALKING_SOURCE_CONFLICT 拦住（这正是「来源与规则显式」）。
    const body = planBody(f, {
        rules: [ruleOf(f, f.class73, "COURSE_GROUP", false, f.physics.id)],
        groups: [reclassify(
            {id: createdId, name: "初一数学 A3", code: "A3", isStudentSelectable: true},
            f.math.id, f.physics.id, [f.class73.id],
        )],
    });
    const previewed = expectPreview(await preview(f, body));
    assert.equal(previewed.canApply, true, `无历史的组可以改科：${JSON.stringify(previewed.issues)}`);
    const applied = expectApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "改科 A3");
    assert.deepEqual(applied.receipt.createdGroups, [], "改科不是新建");

    const snapshot = await gradeSnapshot(f, f.grade7);
    assert.equal(groupOf(snapshot, createdId).subjectId, f.physics.id, "组应原地改到物理");
    assert.deepEqual(sourcesOf(snapshot, createdId), [f.class73.id], "改科不丢来源班");
});

test("a group with assignment history is locked; the replacement group keeps the old id", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("reclassify-no");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const before = await wholeSnapshot(f);
    const lockedBody = planBody(f, {groups: [reclassify(f.groupA2, f.math.id, f.physics.id, [f.class72.id])]});
    const previewed = expectPreview(await preview(f, lockedBody));
    assert.equal(previewed.canApply, false, "有任课历史的组不得原地改科");
    assert.ok(previewed.issues.length > 0, "锁住改科必须说明原因");
    expectNotApplied(await commit(f, lockedBody, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "有历史时改科");
    assert.deepEqual(await wholeSnapshot(f), before, "被锁的改科不得写任何行");

    // 另建也要显式：新组以 C72 为来源，则 C72 的物理规则必须同方案设成走班。
    const createBody = planBody(f, {
        rules: [ruleOf(f, f.class72, "COURSE_GROUP", false, f.physics.id)],
        groups: [createGroup({
            key: "a2-phy", subjectId: f.physics.id, name: "初二物理 A2b", code: "A2b",
            sourceClassIds: [f.class72.id],
        })],
    });
    const created = expectPreview(await preview(f, createBody));
    assert.equal(created.canApply, true, `另建新组不该被拦：${JSON.stringify(created.issues)}`);
    const applied = expectApplied(await commit(f, createBody, {
        expectedVersion: created.version, expectedEvidence: created.evidence,
    }), "另建 A2b");
    const newId = applied.receipt.createdGroups[0].id;

    const after = await wholeSnapshot(f);
    assert.equal(groupOf(after.g7, f.groupA2.id).subjectId, f.math.id, "旧组必须留在原学科");
    assert.deepEqual(assignmentsOf(after.g7, f.groupA2.id), assignmentsOf(before.g7, f.groupA2.id),
        "旧组的任课历史必须保留");
    assert.equal(groupOf(after.g7, newId).subjectId, f.physics.id, "新组落在新学科");
    assert.notEqual(newId, f.groupA2.id, "新组必须是新 ID");
});

test("a published target keeps the subject locked even after the publication is withdrawn", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("publish-lock");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const publication = await prisma.publication.create({data: {
        authorAccountId: f.admin.id,
        type: "ASSIGNMENT",
        subjectId: f.math.id,
        title: "第一周作业",
        content: "教学计划回归用的发布",
        status: "PUBLISHED",
        publishAt: new Date(),
    }});
    await prisma.publicationTarget.create({data: {publicationId: publication.id, workspaceId: f.groupB1.id}});
    // 真实的历史版本：发布当时的快照里把 B1 记成目标，后面会把「当前目标」移走。
    await prisma.publicationRevision.create({data: {
        publicationId: publication.id,
        revision: 1,
        snapshot: {targetWorkspaceIds: [f.groupB1.id], title: "第一周作业"},
        action: "CREATED",
        actorType: "ACCOUNT",
        editorAccountId: f.admin.id,
    }});

    const body = planBody(f, {gradeId: f.grade8.id,
        groups: [reclassify(f.groupB1, f.math.id, f.physics.id, [f.class81.id])]});
    const previewed = expectPreview(await preview(f, body));
    assert.equal(previewed.canApply, false, "有发布时不得原地改科");
    assert.ok(previewed.issues.some((row) => row.code === "COURSE_GROUP_SUBJECT_LOCKED"),
        `锁住改科要给出可核对的代码：${JSON.stringify(previewed.issues)}`);
    expectNotApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "有发布时改科");
    assert.equal(groupOf(await gradeSnapshot(f, f.grade8), f.groupB1.id).subjectId, f.math.id,
        "被发布锁住时组仍留在原学科");

    // 撤回只是让发布不再生效。真正要证明的是：当前目标被挪走后，
    // 只靠 PublicationRevision.snapshot.targetWorkspaceIds 也足以锁住改科。
    await prisma.publication.update({where: {id: publication.id}, data: {status: "WITHDRAWN"}});
    await prisma.publicationTarget.deleteMany({where: {publicationId: publication.id}});
    const liveTargets = await prisma.publicationTarget.count({where: {workspaceId: f.groupB1.id}});
    assert.equal(liveTargets, 0, "这条用例要验证历史版本，当前发布目标必须已经移走");
    const revision = await prisma.publicationRevision.findFirst({where: {publicationId: publication.id}});
    assert.deepEqual(revision.snapshot.targetWorkspaceIds, [f.groupB1.id], "历史快照要保留目标教学班");

    const afterWithdraw = expectPreview(await preview(f, body));
    assert.equal(afterWithdraw.canApply, false,
        `只有历史版本时不该解锁改科：${JSON.stringify(afterWithdraw.issues)}`);
    assert.ok(afterWithdraw.issues.some((row) => row.code === "COURSE_GROUP_SUBJECT_LOCKED"),
        `历史目标也必须给出锁住的代码：${JSON.stringify(afterWithdraw.issues)}`);
    const lockedPage = data(await page(f, {gradeId: f.grade8.id}));
    assert.ok(lockedPage.groups.find((row) => row.id === f.groupB1.id).publicationCount >= 1,
        "历史发布仍要计入 publicationCount");

    // 只能另建：新组保留旧组 ID 与它自己的发布历史。
    const createBody = planBody(f, {
        gradeId: f.grade8.id,
        rules: [ruleOf(f, f.class81, "COURSE_GROUP", false, f.physics.id)],
        groups: [createGroup({
            key: "b1-phy", subjectId: f.physics.id, name: "初二物理 B1b", code: "B1b",
            sourceClassIds: [f.class81.id],
        })],
    });
    const created = expectPreview(await preview(f, createBody));
    assert.equal(created.canApply, true, `另建新组不该被拦：${JSON.stringify(created.issues)}`);
    const applied = expectApplied(await commit(f, createBody, {
        expectedVersion: created.version, expectedEvidence: created.evidence,
    }), "另建 B1b");
    const newId = applied.receipt.createdGroups[0].id;

    const after = await gradeSnapshot(f, f.grade8);
    assert.equal(groupOf(after, f.groupB1.id).subjectId, f.math.id, "旧组留在原学科");
    assert.equal(groupOf(after, newId).subjectId, f.physics.id, "新组落在物理");
    assert.deepEqual(sourcesOf(after, f.groupB1.id), [f.class81.id], "旧组来源不改");
    assert.deepEqual(sourcesOf(after, newId), [f.class81.id], "新组从同一来源班开出");
});

test("replacing sources and teachers with the same counts rewrites exactly those rows", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("swap");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    // 旧合同：任课会顺带加成员权限。先给新教师一条 VIEWER，用来验证「提升」；
    // seed 里 t1 在 A1 上还有一条独立成员记录，用来验证「不收回」。
    await makeMember(f.groupA1, f.t6, "VIEWER");

    const before = await wholeSnapshot(f);
    const body = planBody(f, {
        groups: [updateGroup(f.groupA1, f.math.id, {sourceClassIds: [f.class73.id]})],
        assignments: [
            removeTeacher(f.groupA1.id, f.math.id, f.t1, "PRIMARY", f.assignmentA1.id),
            addTeacher(f.groupA1.id, f.math.id, f.t6, "PRIMARY"),
        ],
    });
    const previewed = expectPreview(await preview(f, body));
    assert.equal(previewed.canApply, true, `同量替换不该被拦：${JSON.stringify(previewed.issues)}`);
    expectApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "同量替换");

    const after = await wholeSnapshot(f);
    assert.deepEqual(sourcesOf(after.g7, f.groupA1.id), [f.class73.id], "来源班应整体替换");
    assert.equal(sourcesOf(after.g7, f.groupA1.id).length,
        sourcesOf(before.g7, f.groupA1.id).length, "来源数量保持一致");
    assert.deepEqual(activeAssignmentsOf(after.g7, f.groupA1.id), [`${f.t6.id}:PRIMARY`],
        "移除的任课只停用、新增的任课生效");
    const removed = after.g7.assignments.find((row) => row.id === f.assignmentA1.id);
    assert.ok(removed, "移除任课不能删行");
    assert.equal(removed.isActive, false, "移除任课应停用关联而不是删除");
    // 旧合同要核对两件事：原成员的权限保留；新教师的任课按角色「加或提升」成员权限。
    const membersOf = (snapshot, workspaceId) => snapshot.members.filter((row) => row.workspaceId === workspaceId);
    const membersBefore = membersOf(before.g7, f.groupA1.id);
    const membersAfter = membersOf(after.g7, f.groupA1.id);
    for (const row of membersBefore) {
        if (row.accountId === f.t6.id) continue; // 这一行是要被提升的，下面单独核对
        const now = membersAfter.find((next) => next.accountId === row.accountId);
        assert.ok(now, `换教师不能收回 ${row.accountId} 已有的成员权限`);
        assert.equal(now.role, row.role, `换教师不能让 ${row.accountId} 的权限降级`);
    }
    const upgraded = membersAfter.find((row) => row.accountId === f.t6.id);
    assert.ok(upgraded, "新增任课必须按旧合同补上成员权限");
    assert.equal(upgraded.role, "TEACHER", "主讲任课把 VIEWER 提升为 TEACHER");
    const others = (rows) => rows.filter((row) => row.accountId !== f.t6.id);
    assert.deepEqual(others(membersAfter), others(membersBefore), "换教师不该动到其他人的成员权限");
    assert.deepEqual(assignmentsOf(after.g7, f.groupA2.id), assignmentsOf(before.g7, f.groupA2.id),
        "别的组任课不该被动");

    // 同一合同的新增分支：没有成员记录时新建；协作任课对应 ASSISTANT。
    const coTeachBody = planBody(f, {
        assignments: [addTeacher(f.groupA2.id, f.math.id, f.t6, "CO_TEACHER")],
    });
    const coPreview = expectPreview(await preview(f, coTeachBody));
    assert.equal(coPreview.canApply, true, `协作任课不该被拦：${JSON.stringify(coPreview.issues)}`);
    expectApplied(await commit(f, coTeachBody, {
        expectedVersion: coPreview.version, expectedEvidence: coPreview.evidence,
    }), "增加协作任课");
    const afterCo = await wholeSnapshot(f);
    const created = membersOf(afterCo.g7, f.groupA2.id).find((row) => row.accountId === f.t6.id);
    assert.ok(created, "协作任课也要拿到成员权限");
    assert.equal(created.role, "ASSISTANT", "协作任课按旧合同新建 ASSISTANT 成员");
    assert.deepEqual(activeAssignmentsOf(afterCo.g7, f.groupA2.id),
        [`${f.t2.id}:PRIMARY`, `${f.t6.id}:CO_TEACHER`].sort(),
        "A2 应保留主讲并加上协作");
});

test("a publication arriving after preview makes the commit stale", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("stale");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const body = planBody(f, {groups: [retire(f.groupA1, f.math.id)]});
    const previewed = expectPreview(await preview(f, body));
    const before = await wholeSnapshot(f);

    const publication = await prisma.publication.create({data: {
        authorAccountId: f.admin.id,
        type: "ASSIGNMENT",
        subjectId: f.math.id,
        content: "预览之后发布的作业",
        status: "PUBLISHED",
        publishAt: new Date(),
    }});
    // 发布要命中本方案正在改的教学班（A1）才会进入 evidence；命中别的班时版本不动，
    // 那不是「影响这份方案」，产品会照常落库。
    await prisma.publicationTarget.create({data: {publicationId: publication.id, workspaceId: f.groupA1.id}});

    const stale = expectNotApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "发布竞态");
    assert.equal(stale.state, "STALE", `发布变化必须让旧预览失效，实际 ${stale.state}`);
    assertNoWrite(before, await wholeSnapshot(f), "发布竞态失败方");

    const refreshed = expectPreview(await preview(f, body));
    assert.notEqual(refreshed.version, previewed.version, "重新预览必须拿到新版本");
    expectApplied(await commit(f, body, {
        expectedVersion: refreshed.version, expectedEvidence: refreshed.evidence,
    }), "按新版本重试");
    assert.equal(groupOf(await gradeSnapshot(f, f.grade7), f.groupA1.id).isActive, false,
        "重试后应完成退休");
});

test("only school managers of this school can read or write", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("perm");
    const other = await seed("perm2");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    failure(await page(f, {token: f.viewerToken}), 403);
    // page() 会把 undefined 兜底成管理员令牌，所以「不带令牌」必须直接走 call。
    const anonymous = failure(await call(null, "GET",
        `${plansPath(f.school.id)}${query({termId: f.term.id, gradeId: f.grade7.id, subjectId: f.math.id})}`), 401);
    assert.match(String(anonymous?.message ?? ""), /token|令牌/i, "缺少令牌必须明确要令牌");
    const otherPage = await call(other.adminToken, "GET",
        `${plansPath(f.school.id)}${query({termId: f.term.id, gradeId: f.grade7.id, subjectId: f.math.id})}`);
    assert.ok([403, 404].includes(otherPage.status), `跨校读取应被拒绝，实际 ${otherPage.status}`);

    const body = planBody(f, {groups: [retire(f.groupA1, f.math.id)]});
    const before = await wholeSnapshot(f);
    failure(await preview(f, body, {token: f.viewerToken}), 403);
    // 用合法的 64 位版本串，让请求走到授权检查，而不是先被参数校验挡下。
    const crossWrite = await call(other.adminToken, "POST", plansPath(f.school.id), {
        ...body, requestId: randomUUID(), expectedVersion: "0".repeat(64), expectedEvidence: [],
    });
    assert.ok([403, 404].includes(crossWrite.status), `跨校写入应被拒绝，实际 ${crossWrite.status}`);
    assertNoWrite(before, await wholeSnapshot(f), "权限拒绝");

    // 会话撤销：access token 由 generateTokenPair 签发并绑定 AccountSession，
    // 撤销该会话后同一令牌立即失效，而管理员自己的另一个会话不受影响。
    const extra = await tokenPairFor(f.admin);
    data(await page(f, {token: extra.accessToken}));
    await prisma.accountSession.update({where: {id: extra.sessionId}, data: {revokedAt: new Date()}});
    const revoked = failure(await page(f, {token: extra.accessToken}), 401);
    assert.match(String(revoked?.message ?? ""), /token|令牌|验证/i, "会话撤销后必须落到令牌校验失败");
    data(await page(f));
});

test("receipts are replayable, isolated per actor, and a reused id with other content conflicts", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("receipt");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const body = planBody(f, {groups: [retire(f.groupA1, f.math.id)]});
    const previewed = expectPreview(await preview(f, body));
    const requestId = randomUUID();
    const first = expectApplied(await commit(f, body, {
        requestId, expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "首次提交");

    const stored = data(await call(f.adminToken, "GET", receiptPath(f.school.id, requestId)));
    const receipt = stored.receipt ?? stored;
    assert.equal(receipt.requestId, requestId, "回执按请求编号读取");
    assert.equal(receipt.termId, f.term.id, "回执学期对位");
    assert.equal(receipt.gradeId, f.grade7.id, "回执年级对位");
    assert.equal(receipt.subjectId, f.math.id, "回执学科对位");

    const afterFirst = await wholeSnapshot(f);
    // 重放要原样重发同一份请求（同 draft + 同 expectedVersion），回执才认得出来；
    // 重新预览后再提交会换版本号，变成 409 GRADE_PLAN_REQUEST_CONFLICT。
    const replay = expectApplied(await commit(f, body, {
        requestId, expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "同编号重放");
    assert.deepEqual(replay.receipt, first.receipt, "重放要回同一份回执");
    assert.deepEqual(await wholeSnapshot(f), afterFirst, "重放不得再写任何行");

    const otherBody = planBody(f, {groups: [retire(f.groupA2, f.math.id)]});
    const otherPreview = expectPreview(await preview(f, otherBody));
    const conflict = await commit(f, otherBody, {
        requestId, expectedVersion: otherPreview.version, expectedEvidence: otherPreview.evidence,
    });
    expectNotApplied(conflict, "同编号换载荷");
    assert.equal(groupOf(await gradeSnapshot(f, f.grade7), f.groupA2.id).isActive, true,
        "换载荷冲突后不得改动另一组");

    const foreign = await call(f.admin2Token, "GET", receiptPath(f.school.id, requestId));
    assert.equal(foreign.status, 404, `别的管理员不应读到这份回执，实际 ${foreign.status}`);
});

test("what the plan writes is what the legacy academic structure reads", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("legacy");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const body = planBody(f, {groups: [retire(f.groupA1, f.math.id)]});
    const previewed = expectPreview(await preview(f, body));
    expectApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "新页面退休 A1");

    const structure = data(await call(f.adminToken, "GET", legacyStructurePath(f.school.id)));
    assert.ok(structure.grades.some((row) => row.id === f.grade7.id), "旧网页的学业结构里必须还能看到这个年级");
    const a1 = structure.courseGroups.find((row) => row.id === f.groupA1.id);
    assert.ok(a1, "旧网页必须还能看到 A1 这一行（停用而不是消失）");
    assert.equal(a1.isActive, false, "旧网页要看到 A1 已停用");
    assert.deepEqual(a1.sourceClasses.map((row) => row.administrativeClassId), [f.class71.id],
        "旧网页要看到停用组仍保留来源班");

    // 旧网页恢复，然后新页面的旧预览必须失效。
    data(await call(f.adminToken, "PATCH", legacyGroupPath(f.school.id, f.groupA1.id), {isActive: true}));
    const stale = await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    });
    expectNotApplied(stale, "旧网页恢复后的旧预览");
    assert.equal(groupOf(await gradeSnapshot(f, f.grade7), f.groupA1.id).isActive, true,
        "旧网页的恢复不得被旧预览覆盖");
});

test("the last selectable group of a compulsory subject cannot simply be retired", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("compulsory");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    // 把 C71 的数学改成必修走班：此时 A1 是唯一可选班。
    await prisma.administrativeClassSubject.update({
        where: {administrativeClassId_subjectId: {administrativeClassId: f.class71.id, subjectId: f.math.id}},
        data: {isCompulsory: true},
    });

    const before = await wholeSnapshot(f);
    const retireBody = planBody(f, {groups: [retire(f.groupA1)]});
    const blocked = expectPreview(await preview(f, retireBody));
    assert.equal(blocked.canApply, false, "必修走班没有可选班时不得直接保存");
    assert.ok(blocked.issues.some((row) => row.code === "GRADE_PLAN_COMPULSORY_UNCOVERED"),
        `要明确说出「必修走班没有可选班」：${JSON.stringify(blocked.issues)}`);
    expectNotApplied(await commit(f, retireBody, {
        expectedVersion: blocked.version, expectedEvidence: blocked.evidence,
    }), "直接退休必修走班");
    assertNoWrite(before, await wholeSnapshot(f), "直接退休必修走班");

    // 同方案里改回随班即可保存（另一个合法出口是补一个可选的走班组）。
    const fixedBody = planBody(f, {
        rules: [ruleOf(f, f.class71, "ADMIN_CLASS", true)],
        groups: [retire(f.groupA1)],
    });
    const fixed = expectPreview(await preview(f, fixedBody));
    assert.equal(fixed.canApply, true, `改回随班应能保存：${JSON.stringify(fixed.issues)}`);
    expectApplied(await commit(f, fixedBody, {
        expectedVersion: fixed.version, expectedEvidence: fixed.evidence,
    }), "退休 A1 并改回随班");

    const after = await gradeSnapshot(f, f.grade7);
    assert.equal(groupOf(after, f.groupA1.id).isActive, false, "A1 应停用");
    assert.equal(ruleOfClass(after, f.class71).deliveryMode, "ADMIN_CLASS", "C71 应改回随班");
    assert.equal(ruleOfClass(after, f.class71).isCompulsory, true, "必修标记按提交保存");
});

test("a legacy full rules save after preview makes the plan stale instead of overwriting it", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("legacy-rules");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const body = planBody(f, {groups: [retire(f.groupA1)]});
    const previewed = expectPreview(await preview(f, body));
    assert.equal(previewed.canApply, true, `退休 A1 的预览本该可提交：${JSON.stringify(previewed.issues)}`);
    const before = await wholeSnapshot(f);

    // 旧网页做一次全量规则保存（会把 A1 的来源关系一起清掉），它自己也要过学校锁。
    await saveFullClassRules({
        request: async (method, path, body) => data(await call(f.adminToken, method, path, body)),
        path: legacyRulesPath(f.school.id, f.class71.id), termId: f.term.id,
        changes: [{subjectId: f.math.id, mode: "ADMIN_CLASS", compulsory: true}],
    });

    // commit() 返回的是 HTTP 信封，状态在 data 里；这里用 expectNotApplied 解包后再看 state。
    const stale = expectNotApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "旧网页改规则后的旧预览");
    assert.equal(stale.state, "STALE", `旧网页先改必须让旧预览失效，实际 ${stale.state}`);
    assert.ok(stale.changedKeys.includes(f.groupA1.id),
        `旧网页清掉来源必须让这一行失效：${JSON.stringify(stale.changedKeys)}`);
    assert.ok(stale.changedKeys.includes(`${f.class71.id}:${f.math.id}`),
        `旧网页改规则必须让这个班-科失效：${JSON.stringify(stale.changedKeys)}`);

    const after = await gradeSnapshot(f, f.grade7);
    assert.equal(groupOf(after, f.groupA1.id).isActive, true, "旧预览不得把 A1 停用");
    assert.equal(ruleOfClass(after, f.class71).deliveryMode, "ADMIN_CLASS", "旧网页写下的规则不得被覆盖");
    assert.equal(ruleOfClass(after, f.class71).isCompulsory, true, "旧网页写下的是必修");
    assert.deepEqual(sourcesOf(after, f.groupA1.id), [], "旧网页按 removeConflictingSources 清掉了来源");
    assert.deepEqual(after.assignments, before.g7.assignments, "旧网页改规则不该动任课行");
    assert.deepEqual(assignmentsOf(after, f.groupA1.id), assignmentsOf(before.g7, f.groupA1.id),
        "旧网页改规则不影响组上的任课历史");
});

test("switching the active term after preview rejects the old plan without writing", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("term-switch");
    if (await missing(f)) return t.skip(PLANS_PENDING);

    const body = planBody(f, {groups: [retire(f.groupA1)]});
    const previewed = expectPreview(await preview(f, body));
    assert.equal(previewed.canApply, true, `退休 A1 的预览本该可提交：${JSON.stringify(previewed.issues)}`);
    const before = await wholeSnapshot(f);

    // 启用流程落库后的状态：旧学期归档、新学期 ACTIVE。这里直接写库，
    // 因为本用例要的不是启用流程本身，而是「实际启用学期变了」之后计划怎么反应。
    const nextTerm = await makeTerm(f.school, {status: "DRAFT", year: TERM_YEAR + 1, name: "下一学期"});
    await prisma.$transaction([
        prisma.academicTerm.update({where: {id: f.term.id}, data: {status: "ARCHIVED"}}),
        prisma.academicTerm.update({where: {id: nextTerm.id}, data: {status: "ACTIVE"}}),
    ]);

    // 旧方案的提交必须直接 409，而不是退回 STALE 让前端在同一条路上重试。
    const rejected = failure(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), 409, "GRADE_PLAN_TERM_CHANGED");
    assert.match(String(rejected?.message ?? ""), /学期/, "必须说明是启用学期变了");
    assertNoWrite(before, await wholeSnapshot(f), "切换启用学期后的提交");
    // 被拒绝的计划不该留下回执。这里用原始 SQL 数行，不依赖 prisma.gradeTeachingPlanReceipt
    // 生成委托：产品侧回执也是 raw SQL 写的，测试跟着走同一条路。
    const receipts = await prisma.$queryRaw`
        SELECT count(*)::int AS "count" FROM "GradeTeachingPlanReceipt" WHERE "schoolId" = ${f.school.id}
    `;
    assert.equal(Number(receipts[0].count), 0, "被学期切换拒绝时不得留下回执");

    // 旧学期的页面请求同样失效，Console 只能重新选学期。
    failure(await page(f), 409, "GRADE_PLAN_TERM_CHANGED");

    // 新学期确实 ACTIVE 但还没有年级：目录回显新学期且为空，说明 409 的原因是学期换了，不是没数据。
    const next = data(await call(f.adminToken, "GET", `${plansPath(f.school.id)}${query({termId: nextTerm.id})}`));
    assert.equal(next.termId, nextTerm.id, "目录要回显新的启用学期");
    assert.deepEqual(next.grades, [], "新学期还没建年级");

    // 切回旧学期后，同一份旧预览也不能再用：scope 证据里的学期行已变。
    await prisma.$transaction([
        prisma.academicTerm.update({where: {id: nextTerm.id}, data: {status: "ARCHIVED"}}),
        prisma.academicTerm.update({where: {id: f.term.id}, data: {status: "ACTIVE"}}),
    ]);
    const stale = expectNotApplied(await commit(f, body, {
        expectedVersion: previewed.version, expectedEvidence: previewed.evidence,
    }), "切回旧学期后的旧预览");
    assert.ok(["STALE", "BLOCKED"].includes(stale.state), `切回后旧方案必须失效，实际 ${stale.state}`);
    assertNoWrite(before, await wholeSnapshot(f), "切回旧学期后的提交");
});

/*
 * 走班任课移除/换人的两条入口：旧网页的 DELETE 与 Console 的
 * /current-term/course-groups/:id/teaching-assignments。合同一致：
 *   - 移除只停用（isActive:false），行保留，历史继续挡改科；
 *   - 独立成员权限不收回；
 *   - 同一教师重新分配复用原任课记录 ID。
 */
for (const entry of [
    {name: "legacy DELETE", removal: "legacy"},
    {name: "Console REMOVE", removal: "console"},
]) {
    test(`removing the only group assignment through ${entry.name} keeps it as history`, async (t) => {
        if (!enabled) return t.skip(skip);
        const f = await seed(`remove-${entry.removal}`);
        if (await missing(f)) return t.skip(PLANS_PENDING);

        // 前提：A1 上只有一条任课，没有发布。
        assert.deepEqual(activeAssignmentsOf(await gradeSnapshot(f, f.grade7), f.groupA1.id),
            [`${f.t1.id}:PRIMARY`], "前提是 A1 只有教师一这一条主讲任课");
        assert.equal(await prisma.publicationTarget.count({where: {workspaceId: f.groupA1.id}}), 0,
            "前提是 A1 没有任何发布目标");

        if (entry.removal === "legacy") {
            data(await call(f.adminToken, "DELETE", legacyAssignmentPath(f.school.id, f.assignmentA1.id)));
        } else {
            const removal = {termId: f.term.id, subjectId: f.math.id, classIds: [f.groupA1.id],
                action: "REMOVE", assignmentId: f.assignmentA1.id};
            const previewed = data(await call(f.adminToken, "POST", `${groupTeachingPath(f.school.id, f.groupA1.id)}/preview`, removal));
            assert.equal(previewed.rows[0].state, "REMOVE", `走班任课应可移除：${JSON.stringify(previewed.rows[0])}`);
            const applied = data(await call(f.adminToken, "POST", groupTeachingPath(f.school.id, f.groupA1.id), {
                ...removal, expected: [{classId: f.groupA1.id, version: previewed.rows[0].version}],
            }));
            assert.equal(applied.state, "APPLIED", `Console 移除应生效：${JSON.stringify(applied)}`);
        }

        // 行必须还在、只是停用：删掉行就丢掉教学班的学科身份，改科会被解锁。
        const kept = await prisma.teachingAssignment.findUnique({where: {id: f.assignmentA1.id}});
        assert.ok(kept, "移除走班任课不能删行，要留作历史");
        assert.equal(kept.isActive, false, "移除走班任课应停用而不是删除");
        assert.deepEqual(activeAssignmentsOf(await gradeSnapshot(f, f.grade7), f.groupA1.id), [],
            "移除后当前任课为空");

        // 与任课无关的独立成员权限不收回。
        const member = await prisma.workspaceMember.findUnique({
            where: {workspaceId_accountId: {workspaceId: f.groupA1.id, accountId: f.t1.id}},
        });
        assert.ok(member, "移除任课不得收回独立成员权限");
        assert.equal(member.role, "TEACHER", "独立成员权限的角色不变");

        // 历史继续挡改科：只剩一条停用记录也足够锁住 RECLASSIFY。
        const lockedBody = planBody(f, {
            rules: [ruleOf(f, f.class71, "COURSE_GROUP", false, f.physics.id)],
            groups: [reclassify(f.groupA1, f.math.id, f.physics.id, [f.class71.id])],
        });
        const before = await wholeSnapshot(f);
        const locked = expectPreview(await preview(f, lockedBody));
        assert.equal(locked.canApply, false, `停用的任课也必须挡住改科：${JSON.stringify(locked.issues)}`);
        assert.ok(locked.issues.some((row) => row.code === "COURSE_GROUP_SUBJECT_LOCKED"),
            `要给出可核对的锁住代码：${JSON.stringify(locked.issues)}`);
        expectNotApplied(await commit(f, lockedBody, {
            expectedVersion: locked.version, expectedEvidence: locked.evidence,
        }), "移除任课后的改科");
        assertNoWrite(before, await wholeSnapshot(f), "移除任课后的改科");

        // 另建仍然可行：新组没有历史，落在新学科。
        const createBody = planBody(f, {
            rules: [ruleOf(f, f.class73, "COURSE_GROUP", false, f.physics.id)],
            groups: [createGroup({key: "a3", subjectId: f.physics.id, name: "初一物理 A3",
                code: "A3", sourceClassIds: [f.class73.id]})],
        });
        const created = expectPreview(await preview(f, createBody));
        assert.equal(created.canApply, true, `另建新组不该被历史拦住：${JSON.stringify(created.issues)}`);
        const applied = expectApplied(await commit(f, createBody, {
            expectedVersion: created.version, expectedEvidence: created.evidence,
        }), "移除任课后另建");
        const newId = applied.receipt.createdGroups[0].id;
        assert.equal(groupOf(await gradeSnapshot(f, f.grade7), newId).subjectId, f.physics.id,
            "新组落在物理");

        // 同一教师重新分配：唯一键 upsert 必须复用原记录 ID，并重新置为启用。
        const again = data(await call(f.adminToken, "PUT", legacyAssignmentsPath(f.school.id), {
            workspaceId: f.groupA1.id, subjectId: f.math.id, accountId: f.t1.id, position: "PRIMARY",
        }));
        assert.equal(again.id, f.assignmentA1.id, "重新分配同一教师必须复用原任课记录 ID");
        assert.equal(again.isActive, true, "复用后应重新启用");
        assert.deepEqual(activeAssignmentsOf(await gradeSnapshot(f, f.grade7), f.groupA1.id),
            [`${f.t1.id}:PRIMARY`], "A1 的当前任课恢复为一人");
    });
}
