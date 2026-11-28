/**
 * 当前学期走班开设与任课（/api/v2/admin/schools/:schoolId/current-term/course-groups）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「哪些班能转成走班、转的时候谁被拦下、落库以后规则/教学班/来源怎么合并、
 * 任课与成员权限从哪来、旧网页并发会不会把预览的版本冲掉」钉在数据库与真实路由上，
 * 而不是只对服务函数做形状断言。同时走一遍学生公开选课入口，
 * 确认走班选项真的出现在来源班级里、非来源班级仍然是随班授课。
 *
 * 运行（隔离库）：
 *   $env:DATABASE_URL='postgresql://…/course_groups_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   node tests/currentCourseGroups.integration.test.js
 *
 * 路由尚未上线时，requireApi() 会用中文报错指出缺哪几个端点，而不是刷一屏 404。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import express from "express";

import academicAdminRouter from "../routes/v2/academic-admin.js";
import academicMeRouter from "../routes/v2/academic-me.js";
import academicCatalogRouter from "../routes/v2/academic-catalog.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {localProviderId} from "../domain/localAccount.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const skip = enabled ? false : "需要 RUN_DATABASE_TESTS=true 与隔离数据库";

const PREFIX = `CG${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;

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

/** 只关心「被拒绝」的用例用这个：不钉死码，但钉死它不许成功。 */
function rejected(response, statuses) {
    assert.ok(statuses.includes(response.status),
        `预期被拒绝（${statuses.join("/")}），实际 ${response.status} ${response.body?.code || ""}`);
    assert.equal(response.body?.success, false, "拒绝响应仍是 success:true");
    return response.body;
}

const dirPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/current-term/course-groups`;
const overviewPath = (schoolId, query = "") =>
    `/api/v2/admin/schools/${schoolId}/management-overview/current${query}`;
const receiptPath = (schoolId, requestId) =>
    `/api/v2/admin/schools/${schoolId}/current-term/course-groups/receipts/${requestId}`;
const groupTeachingPath = (schoolId, groupId) =>
    `/api/v2/admin/schools/${schoolId}/current-term/course-groups/${groupId}/teaching-assignments`;
const legacyPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/course-groups`;

function issuesOf(response) {
    return response.body?.data?.issues ?? response.body?.issues ?? [];
}

/**
 * 非法来源的两种合法表达：422 拒绝，或 200 + canApply:false（issues 或某一行 blocked）。
 * 两者都要求「一组都没写」，所以调用方随后还要比对快照。
 */
function expectRejectedPlan(response) {
    if (response.status === 200) {
        const value = data(response);
        assert.equal(value.canApply, false, "非法来源必须让预览不可提交");
        assert.ok(issuesOf(response).length > 0 || value.rows.some((row) => row.blocked),
            "预览拒绝时必须给出 issues 或标出 blocked 的行");
        return value;
    }
    const body = rejected(response, [422]);
    assert.ok((body.data?.issues ?? body.issues ?? []).length > 0 || body.code,
        "拒绝响应缺少 issues 或 code");
    return null;
}

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix) {
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`, name: `走班回归学校 ${suffix}`}});
}

async function makeAccount(school, {name, username, role = "VIEWER"}) {
    const normalized = username.toLowerCase();
    const account = await prisma.account.create({data: {
        provider: "school-local",
        providerId: localProviderId(school.code, normalized),
        localUsername: normalized,
        name,
    }});
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
    return account;
}

async function tokenFor(account) {
    const tokens = await generateTokenPair(account);
    return tokens.accessToken;
}

async function makeTerm(school, {status = "ACTIVE", year = 2099, semester = 1, name = "当前学期"} = {}) {
    return prisma.academicTerm.create({data: {schoolId: school.id, name, academicYear: year, semester, status}});
}

async function makeGrade(term, {code = "G1", name = "高一"} = {}) {
    return prisma.grade.create({data: {termId: term.id, code, name}});
}

async function makeClass(term, grade, {code, name, active = true}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive: active,
    }});
}

async function makeSubject(school, {code, name}) {
    return prisma.subject.create({data: {schoolId: school.id, code, name}});
}

async function makeRule(adminClass, subject, mode = "ADMIN_CLASS") {
    return prisma.administrativeClassSubject.create({data: {
        administrativeClassId: adminClass.id, subjectId: subject.id, deliveryMode: mode,
    }});
}

async function makeAssignment(workspace, subject, teacher, position = "PRIMARY") {
    const assignment = await prisma.teachingAssignment.create({data: {
        workspaceId: workspace.id, subjectId: subject.id, accountId: teacher.id, position,
    }});
    await prisma.workspaceMember.create({data: {
        workspaceId: workspace.id, accountId: teacher.id, role: position === "PRIMARY" ? "TEACHER" : "ASSISTANT",
    }});
    return assignment;
}

/** 一个可用的走班场景：高一三个班、数学与物理都按随班授课。 */
async function seed(suffix, {classCount = 3} = {}) {
    const school = await makeSchool(suffix);
    const admin = await makeAccount(school, {name: "学校管理员", username: `admin-${suffix}`, role: "ADMIN"});
    const term = await makeTerm(school);
    const grade = await makeGrade(term);
    const math = await makeSubject(school, {code: "MATH", name: "数学"});
    const phy = await makeSubject(school, {code: "PHY", name: "物理"});

    const classes = [];
    for (let index = 1; index <= classCount; index += 1) {
        const room = await makeClass(term, grade, {
            code: `C0${index + 6}`, name: `高一（${index + 6}）班`,
        });
        await makeRule(room, math);
        await makeRule(room, phy);
        classes.push(room);
    }

    const teacher = await makeAccount(school, {name: "陈老师", username: `chen-${suffix}`});
    const headTeacher = await makeAccount(school, {name: "周老师", username: `zhou-${suffix}`});

    return {
        school, admin, term, grade, math, phy, teacher, headTeacher,
        class7: classes[0], class8: classes[1], class9: classes[2],
        adminToken: await tokenFor(admin),
        teacherToken: await tokenFor(teacher),
        headToken: await tokenFor(headTeacher),
    };
}

/** 用真实接口开一次走班，返回后端认识的教学班 id。 */
async function createGroup(f, {gradeId, subjectId, name, code, sourceClassIds, termId, isStudentSelectable = true}) {
    const preview = data(await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: termId ?? f.term.id, groupId: null, gradeId, subjectId, name, code,
        isStudentSelectable, sourceClassIds,
    }));
    assert.equal(preview.canApply, true,
        `预览不可提交：${JSON.stringify(preview.rows?.map((row) => [row.className, row.change, row.message]))}`);
    const requestId = randomUUID();
    const committed = data(await call(f.adminToken, "POST", dirPath(f.school.id), {
        termId: termId ?? f.term.id, groupId: null, gradeId, subjectId, name, code,
        isStudentSelectable, sourceClassIds, requestId, expectedVersion: preview.version,
    }));
    assert.equal(committed.state, "APPLIED", `提交未生效：${committed.state}`);
    assert.equal(committed.receipt.requestId, requestId);
    return {groupId: committed.receipt.groupId, preview, committed, requestId};
}

const rulesOf = (f) => prisma.administrativeClassSubject.findMany({
    where: {administrativeClass: {term: {schoolId: f.school.id}}},
    select: {administrativeClassId: true, subjectId: true, deliveryMode: true, isCompulsory: true},
    orderBy: [{administrativeClassId: "asc"}, {subjectId: "asc"}],
});

const groupsOf = (f) => prisma.workspace.findMany({
    where: {term: {schoolId: f.school.id}, type: "COURSE_GROUP"},
    select: {id: true, code: true, name: true, subjectId: true, isActive: true, isStudentSelectable: true},
    orderBy: [{code: "asc"}, {id: "asc"}],
});

const linksOf = (groupId) => prisma.workspaceSourceClass.findMany({
    where: {workspaceId: groupId}, select: {administrativeClassId: true}, orderBy: {administrativeClassId: "asc"},
});

async function snapshot(f) {
    const [rules, groups, links] = await Promise.all([rulesOf(f), groupsOf(f), prisma.workspaceSourceClass.count({
        where: {workspace: {term: {schoolId: f.school.id}}},
    })]);
    return JSON.stringify({rules, groups, links});
}

/** 探针：产品未接入时给出可执行提示，而不是一屏 404 断言噪音。 */
async function requireApi(f) {
    const probe = await call(f.adminToken, "GET", dirPath(f.school.id));
    if (probe.status === 404) {
        throw new Error(
            "current-term/course-groups 接口尚未接入：GET 返回 404。"
            + "请在 routes/v2/academic-admin.js 挂载 /schools/:schoolId/current-term/course-groups"
            + "（GET、POST /preview、POST、GET /receipts/:requestId）"
            + "与 /schools/:schoolId/current-term/course-groups/:groupId/teaching-assignments 后重跑本文件。",
        );
    }
    assert.equal(probe.status, 200, `走班目录不可用：${probe.status} ${probe.body?.code || ""}`);
}

/* ---------------------------------------------------------------- 全局钩子 */

test.before(async () => {
    const app = express();
    app.use(express.json({limit: "2mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use("/api/v2/me", academicMeRouter);
    app.use("/api/v2/catalog", academicCatalogRouter);
    app.use(errorHandler);
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    if (!enabled) return;
    await requireApi(await seed("PROBE"));
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (!enabled) return;
    const schools = await prisma.school.findMany({where: {code: {startsWith: PREFIX}}, select: {id: true}});
    if (schools.length) {
        // 新表随产品落地，名字可能不同；探不到就跳过（隔离库随后整体删除）。
        for (const table of ["CourseGroupRequest", "CourseGroupReceipt", "CurrentCourseGroupRequest"]) {
            try {
                await prisma.$executeRawUnsafe(
                    `DELETE FROM "${table}" WHERE "schoolId" IN (SELECT id FROM "School" WHERE code LIKE $1)`,
                    `${PREFIX}%`,
                );
            } catch {
                // 表还不存在
            }
        }
        await prisma.auditLog.deleteMany({where: {schoolId: {in: schools.map((row) => row.id)}}});
        await prisma.school.deleteMany({where: {id: {in: schools.map((row) => row.id)}}});
    }
    await prisma.account.deleteMany({where: {provider: "school-local", providerId: {startsWith: PREFIX}}});
});

/* ------------------------------------------------------------------- 用例 */

test("the directory lists the current term, classes and existing groups", {skip}, async () => {
    const f = await seed("DIR");

    const directory = data(await call(f.adminToken, "GET", `${dirPath(f.school.id)}?termId=${f.term.id}`));

    assert.equal(directory.schoolId, f.school.id);
    assert.equal(directory.termId, f.term.id);
    assert.equal(typeof directory.termName, "string");
    assert.deepEqual(directory.grades.map((row) => row.code), ["G1"]);
    assert.deepEqual(directory.subjects.map((row) => row.code).sort(), ["MATH", "PHY"]);
    assert.equal(directory.classes.length, 3);
    assert.ok(directory.classes.every((row) => row.gradeId === f.grade.id));
    // 每个班带着该科的授课方式和任课，前端据此判断「能不能转走班」。
    const class7 = directory.classes.find((row) => row.id === f.class7.id);
    assert.equal(class7.rules.find((rule) => rule.subjectId === f.math.id).mode, "ADMIN_CLASS");
    assert.deepEqual(directory.groups, [], "还没有走班时应返回空组列表");

    // 普通教师看不了管理目录：走的是既有管理员鉴权。
    rejected(await call(f.teacherToken, "GET", dirPath(f.school.id)), [403]);
});

test("a preview plans the split without writing anything", {skip}, async () => {
    const f = await seed("PREV");
    const before = await snapshot(f);

    const preview = data(await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: f.term.id, groupId: null, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class7.id, f.class8.id],
    }));

    assert.equal(preview.canApply, true);
    assert.match(preview.version, /^[0-9a-f]{64}$/, "版本指纹必须是 64 位小写十六进制");
    assert.deepEqual(preview.issues, []);
    const rows = new Map(preview.rows.map((row) => [row.classId, row]));
    assert.deepEqual([...rows.keys()].sort(), [f.class7.id, f.class8.id].sort(),
        "预览只覆盖本次涉及的班级");
    assert.equal(rows.get(f.class7.id).change, "ADD", "7 班将从随班转为走班");
    assert.equal(rows.get(f.class7.id).mode, "ADMIN_CLASS", "预览要报告当前的授课方式");
    assert.equal(rows.get(f.class7.id).blocked, false, "没有任课的班不应被阻塞");
    assert.equal(rows.get(f.class8.id).change, "ADD");
    assert.match(rows.get(f.class7.id).message, /走班/);
    assert.deepEqual(rows.get(f.class7.id).groups, [], "还没有任何走班时不应列出组");

    assert.equal(await snapshot(f), before, "预览不得写入任何规则、教学班或来源");
});

test("a commit merges the class rules, the teaching group and its sources", {skip}, async () => {
    const f = await seed("COMMIT");
    const roster = await prisma.administrativeClassStudent.create({data: {
        administrativeClassId: f.class7.id, name: "学生甲", studentNumber: "0001",
    }});
    const member = await prisma.workspaceMember.create({data: {
        workspaceId: f.class7.id, accountId: f.teacher.id, role: "TEACHER",
    }});
    const keptRule = await prisma.administrativeClassSubject.findFirst({
        where: {administrativeClassId: f.class7.id, subjectId: f.phy.id},
    });

    const {groupId, committed} = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "M-A1",
        sourceClassIds: [f.class7.id, f.class8.id],
    });

    assert.deepEqual(committed.receipt.termId, f.term.id);
    assert.equal(committed.receipt.groupId, groupId);

    const group = await prisma.workspace.findUniqueOrThrow({where: {id: groupId}});
    assert.equal(group.type, "COURSE_GROUP");
    assert.equal(group.subjectId, f.math.id);
    assert.equal(group.gradeId, f.grade.id);
    assert.equal(group.isStudentSelectable, true);

    const rules = await rulesOf(f);
    const ruleFor = (classId, subjectId) =>
        rules.find((rule) => rule.administrativeClassId === classId && rule.subjectId === subjectId);
    assert.equal(ruleFor(f.class7.id, f.math.id).deliveryMode, "COURSE_GROUP", "来源班的该科改为走班");
    assert.equal(ruleFor(f.class8.id, f.math.id).deliveryMode, "COURSE_GROUP");
    assert.equal(ruleFor(f.class9.id, f.math.id).deliveryMode, "ADMIN_CLASS", "非来源班仍是随班");
    assert.deepEqual(
        {mode: ruleFor(f.class7.id, f.phy.id).deliveryMode, compulsory: ruleFor(f.class7.id, f.phy.id).isCompulsory},
        {mode: keptRule.deliveryMode, compulsory: keptRule.isCompulsory},
        "其他科目规则必须原样保留",
    );

    assert.deepEqual(
        new Set((await linksOf(groupId)).map((row) => row.administrativeClassId)),
        new Set([f.class7.id, f.class8.id]),
    );

    // 班级、名单、成员按原 ID 保留，走班不搬动这些记录。
    assert.ok(await prisma.workspace.findUnique({where: {id: f.class7.id}}));
    assert.equal(await prisma.administrativeClassStudent.count({
        where: {id: roster.id, administrativeClassId: f.class7.id},
    }), 1);
    assert.ok(await prisma.workspaceMember.findUnique({
        where: {workspaceId_accountId: {workspaceId: f.class7.id, accountId: f.teacher.id}},
    }));
});

test("two groups on the same class stay independent", {skip}, async () => {
    const f = await seed("TWO");
    const a1 = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "M-A1",
        sourceClassIds: [f.class7.id, f.class8.id],
    });
    const a2 = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A2 层", code: "M-A2",
        sourceClassIds: [f.class7.id],
    });
    assert.notEqual(a1.groupId, a2.groupId);

    const directory = data(await call(f.adminToken, "GET", dirPath(f.school.id)));
    const math = directory.groups.filter((group) => group.subjectId === f.math.id);
    assert.equal(math.length, 2);
    const byId = new Map(math.map((group) => [group.id, group]));
    assert.deepEqual(byId.get(a1.groupId).sourceClassIds.sort(), [f.class7.id, f.class8.id].sort());
    assert.deepEqual(byId.get(a2.groupId).sourceClassIds, [f.class7.id]);
    assert.equal(await prisma.workspaceSourceClass.count({where: {workspaceId: a1.groupId}}), 2,
        "A2 不得改动 A1 的来源");
});

test("a class still teaching the subject itself blocks the split and names the teacher", {skip}, async () => {
    const f = await seed("BLOCK");
    await makeAssignment(f.class9, f.math, f.teacher);
    const before = await snapshot(f);

    const previewResponse = await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: f.term.id, groupId: null, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class9.id],
    });

    let version = null;
    if (previewResponse.status === 200) {
        const preview = data(previewResponse);
        assert.equal(preview.canApply, false, "已有有效任课的班级不得直接转走班");
        version = preview.version;
        const blockedRow = preview.rows.find((row) => row.classId === f.class9.id);
        assert.equal(blockedRow.blocked, true);
        assert.equal(blockedRow.assignments.length, 1, "阻塞行必须带上当前任课，供界面点名");
        assert.equal(blockedRow.assignments[0].teacherName, "陈老师");
        assert.match(blockedRow.message, /任课/, "阻塞原因要指向「已有任课」");
    } else {
        const body = rejected(previewResponse, [409, 422]);
        assert.match(JSON.stringify(body), /任课/);
    }

    if (version) {
        const commit = await call(f.adminToken, "POST", dirPath(f.school.id), {
            termId: f.term.id, groupId: null, gradeId: f.grade.id, subjectId: f.math.id,
            name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
            sourceClassIds: [f.class9.id], requestId: randomUUID(), expectedVersion: version,
        });
        assert.equal(data(commit).state, "BLOCKED", "阻塞计划被提交时必须回 BLOCKED 而不是成功");
    }

    assert.equal(await snapshot(f), before, "被阻塞的计划不得写入任何行");
});

test("a stale preview is refused after the old web page edits the same group", {skip}, async () => {
    const f = await seed("STALE");
    const {groupId} = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "M-A1",
        sourceClassIds: [f.class7.id, f.class8.id],
    });

    const preview = data(await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: f.term.id, groupId, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class7.id],
    }));
    assert.equal(preview.canApply, true);

    // 旧网页在两次点击之间改了同一个教学班（不改来源，只改名）。
    data(await call(f.adminToken, "PATCH", `${legacyPath(f.school.id)}/${groupId}`, {
        name: "高一数学 A1 层（旧网页改名）", code: "M-A1",
        sourceClassIds: [f.class7.id, f.class8.id],
    }));

    const commit = await call(f.adminToken, "POST", dirPath(f.school.id), {
        termId: f.term.id, groupId, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class7.id], requestId: randomUUID(), expectedVersion: preview.version,
    });
    const body = data(commit);
    assert.equal(body.state, "STALE", `版本已过期应返回 STALE，实际 ${body.state}`);
    assert.ok(body.preview, "STALE 必须带回最新预览，界面据此重画");
    assert.equal(await prisma.workspaceSourceClass.count({where: {workspaceId: groupId}}), 2,
        "STALE 不得写入来源");
    const group = await prisma.workspace.findUniqueOrThrow({where: {id: groupId}});
    assert.equal(group.name, "高一数学 A1 层（旧网页改名）", "旧网页的写入不能被覆盖");
});

test("a receipt belongs to the request that created it", {skip}, async () => {
    const f = await seed("RECEIPT");
    const {groupId, requestId, preview} = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "M-A1",
        sourceClassIds: [f.class7.id],
    });

    const receipt = data(await call(f.adminToken, "GET", receiptPath(f.school.id, requestId)));
    assert.equal(receipt.requestId, requestId);
    assert.equal(receipt.termId, f.term.id);
    assert.equal(receipt.groupId, groupId);

    // 同校另一名管理员看不到这次回执；外校管理员连学校都进不去。
    const otherAdmin = await makeAccount(f.school, {name: "另一名管理员", username: "admin2", role: "ADMIN"});
    rejected(await call(await tokenFor(otherAdmin), "GET", receiptPath(f.school.id, requestId)), [404]);
    rejected(await call(f.adminToken, "GET", receiptPath(f.school.id, randomUUID())), [404]);

    const other = await seed("RECEIPT-X");
    rejected(await call(other.adminToken, "GET", receiptPath(f.school.id, requestId)), [403, 404]);

    // 同一请求编号、同一载荷再提交一次：只能回到同一教学班。
    const replay = await call(f.adminToken, "POST", dirPath(f.school.id), {
        termId: f.term.id, groupId: null, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class7.id], requestId, expectedVersion: preview.version,
    });
    assert.ok([200, 201].includes(replay.status), `重放应成功，实际 ${replay.status}`);
    assert.equal(data(replay).receipt.groupId, groupId, "重放不得另建教学班");
    assert.equal(await prisma.workspace.count({
        where: {term: {schoolId: f.school.id}, type: "COURSE_GROUP"},
    }), 1);
});

test("switching the active term refuses the plan but the old entry still maintains it", {skip}, async () => {
    const f = await seed("TERM");
    // 旧网页先把这个班的该科改成走班，才能在归档学期里继续维护该组。
    await prisma.administrativeClassSubject.updateMany({
        where: {administrativeClassId: f.class7.id, subjectId: f.math.id},
        data: {deliveryMode: "COURSE_GROUP"},
    });
    const oldGroup = data(await call(f.adminToken, "POST", legacyPath(f.school.id), {
        termId: f.term.id, gradeId: f.grade.id, subjectId: f.math.id,
        name: "历史走班", code: "M-OLD", sourceClassIds: [f.class7.id], isStudentSelectable: true,
    }));

    await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: "ARCHIVED"}});
    const next = await makeTerm(f.school, {year: 2099, semester: 2, name: "下一学期"});

    const rejectedPreview = rejected(await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: f.term.id, groupId: null, gradeId: f.grade.id, subjectId: f.math.id,
        name: "不该生效", code: "M-NO", isStudentSelectable: true, sourceClassIds: [f.class7.id],
    }), [409]);
    assert.equal(rejectedPreview.code, "COURSE_GROUP_TERM_CHANGED",
        `错误码不符：${rejectedPreview.code}`);

    // 旧版入口仍可按指定学期维护历史教学班。
    const updated = data(await call(f.adminToken, "PATCH", `${legacyPath(f.school.id)}/${oldGroup.id}`, {
        name: "历史走班（改名）", code: "M-OLD", sourceClassIds: [f.class7.id],
    }));
    assert.equal(updated.name, "历史走班（改名）");
    assert.equal(next.id !== f.term.id, true);
});

test("illegal sources are refused before anything is written", {skip}, async () => {
    const f = await seed("BAD");
    const otherGrade = await makeGrade(f.term, {code: "G2", name: "高二"});
    const otherClass = await makeClass(f.term, otherGrade, {code: "C21", name: "高二（1）班"});
    await makeRule(otherClass, f.math);
    const before = await snapshot(f);

    // 跨年级的行政班不能作为同一走班的来源。
    expectRejectedPlan(await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: f.term.id, groupId: null, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class7.id, otherClass.id],
    }));

    // 停用的行政班也不行。
    const stopped = await makeClass(f.term, f.grade, {code: "C99", name: "高一（9）班旧", active: false});
    await makeRule(stopped, f.math);
    const afterInactive = await snapshot(f);
    expectRejectedPlan(await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: f.term.id, groupId: null, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class7.id, stopped.id],
    }));
    assert.equal(await snapshot(f), afterInactive, "非法来源不得写入");

    // 走班自己不能当来源。
    const {groupId} = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "M-A1",
        sourceClassIds: [f.class7.id],
    });
    const afterCreate = await snapshot(f);
    expectRejectedPlan(await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: f.term.id, groupId: null, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A2 层", code: "M-A2", isStudentSelectable: true,
        sourceClassIds: [groupId],
    }));
    assert.equal(await snapshot(f), afterCreate, "把走班当来源不得写入");

    assert.notEqual(before, afterCreate, "前面的合法创建应当写入了数据");
});

test("removing a class from one group keeps the other group and the walking rule", {skip}, async () => {
    const f = await seed("REMOVE");
    const a1 = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "M-A1",
        sourceClassIds: [f.class7.id, f.class8.id],
    });
    await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A2 层", code: "M-A2",
        sourceClassIds: [f.class7.id],
    });

    const preview = data(await call(f.adminToken, "POST", `${dirPath(f.school.id)}/preview`, {
        termId: f.term.id, groupId: a1.groupId, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class7.id],
    }));
    assert.equal(preview.canApply, true);
    const removed = data(await call(f.adminToken, "POST", dirPath(f.school.id), {
        termId: f.term.id, groupId: a1.groupId, gradeId: f.grade.id, subjectId: f.math.id,
        name: "高一数学 A1 层", code: "M-A1", isStudentSelectable: true,
        sourceClassIds: [f.class7.id], requestId: randomUUID(), expectedVersion: preview.version,
    }));
    assert.equal(removed.state, "APPLIED");
    assert.deepEqual(await linksOf(a1.groupId), [{administrativeClassId: f.class7.id}]);

    const rules = await rulesOf(f);
    const ruleFor = (classId) => rules.find((rule) => rule.administrativeClassId === classId
        && rule.subjectId === f.math.id);
    assert.equal(ruleFor(f.class8.id).deliveryMode, "COURSE_GROUP",
        "移出 A1 不自动把 8 班改回随班，规则要由管理员显式处理");
    assert.equal(ruleFor(f.class7.id).deliveryMode, "COURSE_GROUP");
    assert.equal(await prisma.workspace.count({
        where: {term: {schoolId: f.school.id}, type: "COURSE_GROUP"},
    }), 2, "另一个教学班必须原样保留");
});

test("a group carries its own teaching assignments and access", {skip}, async () => {
    const f = await seed("TEACH");
    const {groupId} = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "M-A1",
        sourceClassIds: [f.class7.id],
    });

    const snapshot = data(await call(f.adminToken, "GET", `${groupTeachingPath(f.school.id, groupId)}?termId=${f.term.id}`));
    assert.equal(snapshot.termId, f.term.id);
    assert.equal(snapshot.classroom?.id ?? snapshot.classId, groupId, "任课契约以这个教学班为主体");
    assert.ok(snapshot.subjects.some((subject) => subject.id === f.math.id), "教学组只有自己那一科");

    const preview = data(await call(f.adminToken, "POST", `${groupTeachingPath(f.school.id, groupId)}/preview`, {
        termId: f.term.id, subjectId: f.math.id, classIds: [groupId],
        action: "ASSIGN", accountId: f.teacher.id, position: "PRIMARY",
    }));
    assert.equal(preview.rows.length, 1);
    assert.equal(preview.rows[0].state, "ADD", `预览未就绪：${preview.rows[0].state} ${preview.rows[0].message}`);
    const applied = data(await call(f.adminToken, "POST", groupTeachingPath(f.school.id, groupId), {
        termId: f.term.id, subjectId: f.math.id, classIds: [groupId],
        action: "ASSIGN", accountId: f.teacher.id, position: "PRIMARY",
        expected: [{classId: groupId, version: preview.rows[0].version}],
    }));
    assert.equal(applied.state, "APPLIED");

    // 任课只能在教学组自己的空间里，不能顺手改到行政班。
    expectRejectedPlanOrCode(await call(f.adminToken, "POST", `${groupTeachingPath(f.school.id, groupId)}/preview`, {
        termId: f.term.id, subjectId: f.math.id, classIds: [groupId, f.class7.id],
        action: "ASSIGN", accountId: f.teacher.id, position: "PRIMARY",
    }), ["TEACHING_CLASS_CHANGED", "TEACHING_DRAFT_INVALID", "TEACHING_SCOPE_CHANGED"]);

    // 任课教师从教学组拿到访问；来源班的班主任只能读；额外成员按原成员关系看。
    await prisma.administrativeClassLeadership.create({data: {
        administrativeClassId: f.class7.id, accountId: f.headTeacher.id, position: "HEAD_TEACHER",
    }});
    const member = await makeAccount(f.school, {name: "教研成员", username: "member"});
    await prisma.workspaceMember.create({data: {workspaceId: groupId, accountId: member.id, role: "VIEWER"}});

    const teacherSpaces = data(await call(f.teacherToken, "GET", `/api/v2/me/workspaces?termId=${f.term.id}`));
    const teacherGroup = teacherSpaces.find((row) => row.workspace.id === groupId);
    assert.ok(teacherGroup, "任课教师必须能看到这个教学组");
    assert.equal(teacherGroup.role, "TEACHER");

    const headSpaces = data(await call(f.headToken, "GET", `/api/v2/me/workspaces?termId=${f.term.id}`));
    const headGroup = headSpaces.find((row) => row.workspace.id === groupId);
    assert.ok(headGroup, "来源班班主任应能看到该教学组");
    assert.equal(headGroup.role, "VIEWER", "班主任对走班只读");
    assert.equal(headGroup.responsibilityDerived, true);

    const memberToken = await tokenFor(member);
    const memberSpaces = data(await call(memberToken, "GET", `/api/v2/me/workspaces?termId=${f.term.id}`));
    assert.ok(memberSpaces.some((row) => row.workspace.id === groupId), "既有成员关系必须保留访问");
});

test("the student entry offers the group to its source classes only", {skip}, async () => {
    const f = await seed("STUDENT");
    await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "M-A1",
        sourceClassIds: [f.class7.id, f.class8.id],
    });

    const split = data(await call(null, "GET",
        `/api/v2/catalog/administrative-classes/${f.class7.id}/course-options`));
    const splitMath = split.subjects.find((item) => item.subject.id === f.math.id);
    assert.equal(splitMath.deliveryMode, "COURSE_GROUP");
    assert.equal(splitMath.followsAdministrativeClass, false);
    assert.equal(splitMath.requiresCourseGroupSelection, true);
    assert.deepEqual(splitMath.courseGroups.map((group) => group.name).sort(), ["高一数学 A1 层"]);

    const walking = data(await call(null, "GET",
        `/api/v2/catalog/administrative-classes/${f.class9.id}/course-options`));
    const walkingMath = walking.subjects.find((item) => item.subject.id === f.math.id);
    assert.equal(walkingMath.deliveryMode, "ADMIN_CLASS", "9 班仍随班");
    assert.equal(walkingMath.followsAdministrativeClass, true);
    assert.deepEqual(walkingMath.courseGroups, [], "非来源班不应看到该走班");
});

test("the overview offers course-group actions only when asked", {skip}, async () => {
    const f = await seed("OVW");
    const {groupId} = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A1 层", code: "OVW-A1",
        sourceClassIds: [f.class7.id],
    });
    // 9 班该科设为走班，但没有任何教学组覆盖它。
    await prisma.administrativeClassSubject.update({
        where: {administrativeClassId_subjectId: {administrativeClassId: f.class9.id, subjectId: f.math.id}},
        data: {deliveryMode: "COURSE_GROUP"},
    });

    const plain = data(await call(f.adminToken, "GET", overviewPath(f.school.id)));
    const plainTeaching = plain.tasks.filter((task) => task.code === "COURSE_GROUP_WITHOUT_TEACHER");
    assert.equal(plainTeaching.length, 1);
    assert.equal(plainTeaching[0].action, "OPEN_WEB", "未协商时保持网页动作，旧 Console 不受影响");
    assert.equal(plainTeaching[0].courseGroupId, undefined, "未协商时不应出现教学班 id 字段");
    assert.equal(plainTeaching[0].classId, undefined, "旧动作也不应混用行政班 id");
    const plainSource = plain.tasks.find((task) => task.code === "WALKING_SUBJECT_WITHOUT_GROUP");
    assert.equal(plainSource.action, "OPEN_WEB");
    assert.equal(plainSource.classId, f.class9.id, "缺走班覆盖是行政班的待办");

    const opted = data(await call(f.adminToken, "GET", overviewPath(f.school.id, "?courseGroupActions=1")));
    const teaching = opted.tasks.find((task) => task.code === "COURSE_GROUP_WITHOUT_TEACHER");
    assert.equal(teaching.action, "OPEN_COURSE_GROUP_TEACHING");
    assert.equal(teaching.courseGroupId, groupId, "组任课待办必须带上教学班 id");
    assert.equal(teaching.classId, undefined, "教学班 id 不得混进行政班 classId");
    const source = opted.tasks.find((task) => task.code === "WALKING_SUBJECT_WITHOUT_GROUP");
    assert.equal(source.action, "OPEN_COURSE_GROUP_SOURCE");
    assert.equal(source.classId, f.class9.id);
    assert.equal(source.courseGroupId, undefined, "行政班待办不得带教学班 id");

    await prisma.teachingAssignment.createMany({data: [f.teacher.id, f.headTeacher.id].map(accountId => ({
        workspaceId: groupId, subjectId: f.math.id, accountId, position: "PRIMARY",
    }))});
    const multiple = data(await call(f.adminToken, "GET", overviewPath(f.school.id, "?courseGroupActions=1")));
    const primaryConflict = multiple.tasks.find(task => task.code === "MULTIPLE_PRIMARY_TEACHERS" && task.courseGroupId === groupId);
    assert.equal(primaryConflict?.action, "OPEN_COURSE_GROUP_TEACHING");
    // 协商开科动作不能顺手改掉别的来源的动作。
    assert.ok(opted.tasks.every((task) => task.code !== "ADMIN_CLASS_SUBJECT_WITHOUT_TEACHER"
        || task.action === "OPEN_TEACHING"));
});

test("a group missing sources or contradicting its sources points at the group", {skip}, async () => {
    const f = await seed("OVWG");
    const {groupId} = await createGroup(f, {
        gradeId: f.grade.id, subjectId: f.math.id, name: "高一数学 A2 层", code: "OVWG-A2",
        sourceClassIds: [f.class7.id],
    });

    // 来源被旧网页改回随班：组与来源冲突，冲突点仍是那个行政班。
    await prisma.administrativeClassSubject.update({
        where: {administrativeClassId_subjectId: {administrativeClassId: f.class7.id, subjectId: f.math.id}},
        data: {deliveryMode: "ADMIN_CLASS"},
    });
    const conflict = data(await call(f.adminToken, "GET", overviewPath(f.school.id, "?courseGroupActions=1")));
    const conflictTask = conflict.tasks.find((task) => task.code === "COURSE_GROUP_SOURCE_CONFLICT");
    assert.ok(conflictTask, "改回随班后必须报出来源冲突");
    assert.equal(conflictTask.action, "OPEN_COURSE_GROUP_SOURCE");
    assert.equal(conflictTask.courseGroupId, groupId);
    assert.equal(conflictTask.classId, f.class7.id, "冲突行要指回那个行政班");

    // 组完全没有来源：待办指向组本身，没有行政班可指。
    await prisma.workspaceSourceClass.deleteMany({where: {workspaceId: groupId}});
    await prisma.administrativeClassSubject.update({
        where: {administrativeClassId_subjectId: {administrativeClassId: f.class7.id, subjectId: f.math.id}},
        data: {deliveryMode: "COURSE_GROUP"},
    });
    const orphan = data(await call(f.adminToken, "GET", overviewPath(f.school.id, "?courseGroupActions=1")));
    const noSource = orphan.tasks.find((task) => task.code === "COURSE_GROUP_WITHOUT_SOURCE"
        && task.courseGroupId === groupId);
    assert.ok(noSource, "没有来源的组必须报 COURSE_GROUP_WITHOUT_SOURCE");
    assert.equal(noSource.action, "OPEN_COURSE_GROUP_SOURCE");
    assert.equal(noSource.classId, undefined, "没有来源时不应虚构一个行政班");
});

/** 有些边界产品可能用 422 也可能用 409，用这个只钉「必须被拒绝 + 码在集合里」。 */
function expectRejectedPlanOrCode(response, codes) {    const statuses = [400, 409, 422];
    if (response.status === 200) {
        const value = data(response);
        assert.equal(value.canApply, false, "该请求必须被拒绝");
        return;
    }
    const body = rejected(response, statuses);
    if (codes?.length) assert.ok(codes.includes(body.code), `错误码 ${body.code} 不在预期集合内`);
}
