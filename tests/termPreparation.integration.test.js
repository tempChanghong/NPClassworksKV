/**
 * 新学期草稿与启用前检查（/api/v2/admin/schools/:schoolId/term-preparation）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「从当前学期复制出一份 DRAFT、哪些行会跟着走、谁来认领回执、
 * 并发与预览后改数据是否会写出半个学期、启用前检查如何逐条列出大屏」钉在
 * 数据库与真实路由上，而不是只对服务函数做形状断言。
 *
 * 运行（隔离库）：
 *   $env:DATABASE_URL='postgresql://…/term_preparation_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/termPreparation.integration.test.js
 *
 * 路由尚未上线时，requireApi() 会用中文报错指出缺哪几个端点，而不是刷一屏 404。
 *
 * 其中三处断言是对契约的读法，产品落地后如需调整请改这里并说明：
 *   1. preview.counts 是「这份草稿会复制多少行」，随 carry 选项变化；默认不复制未接受的邀请，
 *      所以默认预览里 pendingInvitations 为 0，只有显式 carryPendingInvitations=true 才等于源学期行数；
 *   2. commit 后 receipt.counts 与目标学期（DRAFT）里的真实行数逐项相等；
 *   3. 启用前检查的 nativeImpact 按「有没有落点、有没有同部署的有效设备」判定：
 *      targetClass 为 null → NO_REBIND；有目标班且存在匹配的 ACTIVE 设备 → REPAIR_REQUIRED；否则 VERIFY。
 *      本文件在 NPEP 关闭下运行，只钉住 NO_REBIND 与 VERIFY 这两种确定性结果。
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

const PREFIX = `TP${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const TARGET_YEAR = 2101;
const TARGET_SEMESTER = 1;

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
const receiptPath = (schoolId, requestId) => `${basePath(schoolId)}/receipts/${requestId}`;
const checkPath = (schoolId, termId) => `${basePath(schoolId)}/drafts/${termId}/check`;

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix, name = `草稿回归学校 ${suffix}`) {
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`, name}});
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

async function makeTerm(school, {status = "ACTIVE", year = 2099, semester = 2, name = "当前学期"} = {}) {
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

async function makeGroup(term, grade, subject, {code, name, selectable = true}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, subjectId: subject.id, code, name,
        type: "COURSE_GROUP", isStudentSelectable: selectable,
    }});
}

async function makeSubject(school, {code, name}) {
    return prisma.subject.create({data: {schoolId: school.id, code, name}});
}

async function makeRule(adminClass, subject, mode = "ADMIN_CLASS") {
    // upsert：同一个班的同一门科先建成随班、之后转成走班是真实操作顺序，夹具要允许这样改。
    return prisma.administrativeClassSubject.upsert({
        where: {administrativeClassId_subjectId: {administrativeClassId: adminClass.id, subjectId: subject.id}},
        update: {deliveryMode: mode},
        create: {administrativeClassId: adminClass.id, subjectId: subject.id, deliveryMode: mode},
    });
}

async function makeMember(workspace, account, role = "TEACHER") {
    return prisma.workspaceMember.create({data: {workspaceId: workspace.id, accountId: account.id, role}});
}

async function makeAssignment(workspace, subject, account, {position = "PRIMARY", active = true} = {}) {
    return prisma.teachingAssignment.create({data: {
        workspaceId: workspace.id, subjectId: subject.id, accountId: account.id, position, isActive: active,
    }});
}

async function makeClassLeadership(adminClass, account, {position = "HEAD_TEACHER", active = true} = {}) {
    return prisma.administrativeClassLeadership.create({data: {
        administrativeClassId: adminClass.id, accountId: account.id, position, isActive: active,
    }});
}

async function makeGradeLeadership(grade, account, {position = "PRIMARY", active = true} = {}) {
    return prisma.gradeLeadership.create({data: {
        gradeId: grade.id, accountId: account.id, position, isActive: active,
    }});
}

async function makeInvitation(workspace, invitedByAccountId, {email, claimed = false} = {}) {
    return prisma.workspaceMemberInvite.create({data: {
        workspaceId: workspace.id,
        email,
        normalizedEmail: email.toLowerCase(),
        role: "TEACHER",
        invitedByAccountId,
        ...(claimed ? {claimedAt: new Date()} : {}),
    }});
}

async function makeScreen(school, adminClass, createdByAccountId, {name, active = true} = {}) {
    return prisma.classroomScreenBinding.create({data: {
        schoolId: school.id,
        administrativeClassId: adminClass.id,
        name,
        tokenHash: randomUUID().replace(/-/g, ""),
        isActive: active,
        createdByAccountId,
    }});
}

/** 一个当前学期：3 个行政班、2 门学科、A1/A2 两个走班、成员/任课/职责/邀请各一份。 */
async function seed(suffix) {
    const school = await makeSchool(suffix);
    const admin = await makeAccount(school, {name: "学校管理员", username: `admin-${suffix}`, role: "ADMIN"});
    const admin2 = await makeAccount(school, {name: "另一位管理员", username: `admin2-${suffix}`, role: "ADMIN"});
    const teacher = await makeAccount(school, {name: "陈老师", username: `chen-${suffix}`});
    const head = await makeAccount(school, {name: "周老师", username: `zhou-${suffix}`});
    const term = await makeTerm(school);
    const grade = await makeGrade(term);
    const math = await makeSubject(school, {code: "MATH", name: "数学"});
    const phy = await makeSubject(school, {code: "PHY", name: "物理"});

    const classes = [];
    for (let index = 7; index <= 9; index += 1) {
        const room = await makeClass(term, grade, {code: `C0${index}`, name: `高一（${index}）班`});
        await makeRule(room, math);
        await makeRule(room, phy);
        classes.push(room);
    }
    const [class7, class8, class9] = classes;

    const groupA1 = await makeGroup(term, grade, math, {code: "MATH-A1", name: "数学 A1"});
    const groupA2 = await makeGroup(term, grade, math, {code: "MATH-A2", name: "数学 A2"});
    await makeRule(class7, math, "COURSE_GROUP");
    await makeRule(class8, math, "COURSE_GROUP");
    await prisma.workspaceSourceClass.createMany({data: [
        {workspaceId: groupA1.id, administrativeClassId: class7.id},
        {workspaceId: groupA2.id, administrativeClassId: class8.id},
    ]});
    await makeAssignment(groupA1, math, teacher);
    await makeAssignment(class9, phy, head);

    await makeMember(class7, teacher);
    await makeMember(class8, head, "ASSISTANT");
    await makeClassLeadership(class7, head);
    await makeGradeLeadership(grade, head);
    await makeInvitation(class7, admin.id, {email: `pending-${suffix}@example.test`});

    const screen = await makeScreen(school, class7, admin.id, {name: "高一（7）班 大屏"});

    return {
        school, admin, admin2, teacher, head, term, grade, math, phy,
        class7, class8, class9, groupA1, groupA2, screen,
        adminToken: await tokenFor(admin),
        admin2Token: await tokenFor(admin2),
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

function previewBody(f, overrides = {}, carry) {
    // carry 四个开关属于 target（服务 validateDraft 读的就是 target.carry*），
    // 不是请求体顶层的独立字段。
    return {sourceTermId: f.term.id, target: {...targetTerm(overrides), ...(carry ?? {})}};
}

async function preview(f, overrides = {}, carry) {
    return call(f.adminToken, "POST", previewPath(f.school.id), previewBody(f, overrides, carry));
}

async function commit(f, {previewValue, body, carry, requestId = randomUUID(), token} = {}) {
    const draft = previewValue ?? data(await preview(f, {}, carry));
    const payload = body ?? {...previewBody(f, {}, carry), requestId, expectedVersion: draft.version};
    return call(token ?? f.adminToken, "POST", basePath(f.school.id), payload);
}

/** 目标学期里的真实行数，用数据库核对回执而不是相信响应。 */
async function rowsOf(termId) {
    const [grades, classes, groups, members, assignments, gradeLeads, classLeads, invites, links] = await Promise.all([
        prisma.grade.count({where: {termId}}),
        prisma.workspace.count({where: {termId, type: "ADMIN_CLASS"}}),
        prisma.workspace.count({where: {termId, type: "COURSE_GROUP"}}),
        prisma.workspaceMember.count({where: {workspace: {termId}}}),
        prisma.teachingAssignment.count({where: {workspace: {termId}, isActive: true}}),
        prisma.gradeLeadership.count({where: {grade: {termId}, isActive: true}}),
        prisma.administrativeClassLeadership.count({where: {administrativeClass: {termId}, isActive: true}}),
        prisma.workspaceMemberInvite.count({where: {workspace: {termId}, claimedAt: null}}),
        prisma.workspaceSourceClass.count({where: {workspace: {termId}}}),
    ]);
    return {
        grades, administrativeClasses: classes, courseGroups: groups, workspaces: classes + groups,
        workspaceMembers: members, teachingAssignments: assignments, gradeLeaderships: gradeLeads,
        classLeaderships: classLeads, pendingInvitations: invites, sourceLinks: links,
    };
}

const termsOf = (schoolId, status) => prisma.academicTerm.count({where: {schoolId, ...(status ? {status} : {})}});

/** 探针：产品未接入时给出可执行提示，而不是一屏 404 断言噪音。 */
async function requireApi(f) {
    const probe = await call(f.adminToken, "GET", basePath(f.school.id));
    if (probe.status === 404) {
        throw new Error(
            "term-preparation 接口尚未接入：GET 返回 404。"
            + "请在 routes/v2/academic-admin.js 挂载 /schools/:schoolId/term-preparation"
            + "（GET、POST /preview、POST 根路径、GET /receipts/:requestId、GET /drafts/:termId/check）后重跑本文件。",
        );
    }
    assert.equal(probe.status, 200, `学期草稿目录不可用：${probe.status} ${probe.body?.code || ""}`);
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
        // 大屏绑定对创建者是必填关系，删学前先清掉，否则后面的账号删除会被外键拦住。
        await prisma.classroomScreenBinding.deleteMany({where: {schoolId: {in: ids}}}).catch(() => {});
        await prisma.$executeRawUnsafe(`DELETE FROM "School" WHERE "id" = ANY($1::text[])`, ids).catch(() => {});
    }
    await prisma.account.deleteMany({where: {providerId: {startsWith: PREFIX}}});
    await prisma.account.deleteMany({where: {name: {contains: PREFIX}}});
});

/* ------------------------------------------------------------------ 用例 */

test("the catalog separates the active term from drafts", {skip}, async () => {
    const f = await seed("A");
    await requireApi(f);

    const value = data(await call(f.adminToken, "GET", basePath(f.school.id)));
    assert.equal(value.schoolId, f.school.id);
    assert.equal(value.activeTerm?.id, f.term.id);
    assert.equal(value.activeTerm?.status, "ACTIVE");
    assert.deepEqual(value.drafts, []);
    assert.equal(value.hasAnyTerm, true);
    assert.match(value.adminUrl, /classworks-admin$/);
    assert.equal(typeof value.setupUrl, "string");
    assert.ok(value.setupUrl.length > 0);

    const archived = await makeTerm(f.school, {status: "ARCHIVED", year: 2098, semester: 1, name: "旧学期"});
    const draft = await makeTerm(f.school, {status: "DRAFT", year: 2100, semester: 1, name: "已经建好的草稿"});
    const after = data(await call(f.adminToken, "GET", basePath(f.school.id)));
    assert.deepEqual(after.drafts.map((term) => term.id), [draft.id]);
    assert.ok(after.drafts.every((term) => term.status === "DRAFT"));
    assert.ok(!after.drafts.some((term) => term.id === archived.id), "归档学期不能出现在草稿列表");
    for (const key of ["id", "name", "academicYear", "semester", "status", "startsAt", "endsAt"]) {
        assert.ok(Object.hasOwn(after.drafts[0], key), `学期摘要缺少 ${key}`);
    }

    const loner = await makeSchool("EMPTY");
    const lonerAdmin = await makeAccount(loner, {name: "空校管理员", username: "empty-admin", role: "ADMIN"});
    const empty = data(await call(await tokenFor(lonerAdmin), "GET", basePath(loner.id)));
    assert.equal(empty.activeTerm, null);
    assert.deepEqual(empty.drafts, []);
    assert.equal(empty.hasAnyTerm, false);
});

test("a preview reports exactly the rows the draft would copy", {skip}, async () => {
    const f = await seed("B");
    await requireApi(f);
    const expected = await rowsOf(f.term.id);

    const value = data(await preview(f, {}, {
        carryWorkspaceMembers: true, carryTeachingAssignments: true,
        carryLeaderships: true, carryPendingInvitations: true,
    }));
    assert.equal(value.source.id, f.term.id);
    assert.equal(value.target.academicYear, TARGET_YEAR);
    assert.equal(value.target.semester, TARGET_SEMESTER);
    assert.match(value.version, /^[0-9a-f]{64}$/);
    for (const key of ["workspaceMembers", "teachingAssignments", "leaderships", "pendingInvitations"]) {
        assert.equal(typeof value.carry[key], "boolean", `carry.${key} 必须是布尔`);
    }
    assert.deepEqual(value.counts, expected, `预览计数应与源学期实际行数一致：${JSON.stringify(value.counts)}`);
    assert.ok(Array.isArray(value.workspaces) && value.workspaces.length >= 5);
    assert.ok(Array.isArray(value.gradeDuties));
    assert.ok(value.workspaces.some((row) => row.type === "COURSE_GROUP"));
});

test("the defaults keep members, assignments and duties but not invitations", {skip}, async () => {
    const f = await seed("C");
    await requireApi(f);
    const value = data(await preview(f));
    assert.equal(value.carry.workspaceMembers, true);
    assert.equal(value.carry.teachingAssignments, true);
    assert.equal(value.carry.leaderships, true);
    assert.equal(value.carry.pendingInvitations, false, "默认不把未接受的邀请带进新学期");

    const committed = data(await commit(f, {previewValue: value}));
    assert.equal(committed.state, "APPLIED");
    const rows = await rowsOf(committed.receipt.termId);
    assert.ok(rows.workspaceMembers > 0);
    assert.ok(rows.teachingAssignments > 0);
    assert.ok(rows.gradeLeaderships + rows.classLeaderships > 0);
    assert.equal(rows.pendingInvitations, 0);
    assert.deepEqual(committed.receipt.counts, rows, "回执计数必须等于目标学期里真实写入的行数");
});

test("turning assignments off still keeps members and duties", {skip}, async () => {
    const f = await seed("D");
    await requireApi(f);
    const carry = {
        carryWorkspaceMembers: true, carryTeachingAssignments: false,
        carryLeaderships: true, carryPendingInvitations: false,
    };
    const value = data(await preview(f, {}, carry));

    const committed = data(await commit(f, {previewValue: value, carry}));
    assert.equal(committed.state, "APPLIED");
    const rows = await rowsOf(committed.receipt.termId);
    assert.equal(rows.teachingAssignments, 0, "关掉任课复制后不应再写任课行");
    assert.ok(rows.workspaceMembers > 0, "任课关掉不等于成员关掉");
    assert.ok(rows.administrativeClasses === 3 && rows.courseGroups === 2);
});

test("inactive rows and claimed invitations never reach the draft", {skip}, async () => {
    const f = await seed("E");
    await requireApi(f);
    const ghost = await makeAccount(f.school, {name: "离任教师", username: "ghost-e"});
    await makeAssignment(f.class9, f.phy, ghost, {position: "CO_TEACHER", active: false});
    await makeClassLeadership(f.class8, ghost, {position: "CO_HEAD_TEACHER", active: false});
    await makeInvitation(f.class8, f.admin.id, {email: "claimed-e@example.test", claimed: true});

    const carry = {
        carryWorkspaceMembers: true, carryTeachingAssignments: true,
        carryLeaderships: true, carryPendingInvitations: true,
    };
    const value = data(await preview(f, {}, carry));
    const committed = data(await commit(f, {previewValue: value, carry}));
    assert.equal(committed.state, "APPLIED");

    const targetId = committed.receipt.termId;
    const copiedAssignments = await prisma.teachingAssignment.findMany({
        where: {workspace: {termId: targetId}}, select: {accountId: true, isActive: true},
    });
    assert.ok(copiedAssignments.every((row) => row.isActive), "停用的任课不能被复制");
    assert.ok(!copiedAssignments.some((row) => row.accountId === ghost.id));

    const copiedDuties = await prisma.administrativeClassLeadership.findMany({
        where: {administrativeClass: {termId: targetId}}, select: {accountId: true, isActive: true},
    });
    assert.ok(copiedDuties.every((row) => row.isActive));
    assert.ok(!copiedDuties.some((row) => row.accountId === ghost.id));

    const invites = await prisma.workspaceMemberInvite.findMany({
        where: {workspace: {termId: targetId}}, select: {normalizedEmail: true},
    });
    assert.deepEqual(invites.map((row) => row.normalizedEmail), [`pending-e@example.test`]);
});

test("both course groups keep their sources, remapped to the new classes", {skip}, async () => {
    const f = await seed("F");
    await requireApi(f);
    const committed = data(await commit(f));
    assert.equal(committed.state, "APPLIED");
    const targetId = committed.receipt.termId;

    const groups = await prisma.workspace.findMany({
        where: {termId: targetId, type: "COURSE_GROUP"}, select: {id: true, code: true, subjectId: true},
        orderBy: {code: "asc"},
    });
    assert.deepEqual(groups.map((row) => row.code), ["MATH-A1", "MATH-A2"]);
    assert.ok(groups.every((row) => row.id !== f.groupA1.id && row.id !== f.groupA2.id));

    const targetClasses = await prisma.workspace.findMany({
        where: {termId: targetId, type: "ADMIN_CLASS"}, select: {id: true, code: true},
    });
    const byCode = new Map(targetClasses.map((row) => [row.code, row.id]));
    for (const [source, code] of [[f.groupA1, "C07"], [f.groupA2, "C08"]]) {
        const links = await prisma.workspaceSourceClass.findMany({
            where: {workspace: {termId: targetId, code: source.code}}, select: {administrativeClassId: true},
        });
        assert.deepEqual(links.map((row) => row.administrativeClassId), [byCode.get(code)],
            `${source.code} 的来源必须指向新学期的 ${code}，而不是旧学期 id`);
    }
    const rules = await prisma.administrativeClassSubject.findMany({
        where: {administrativeClass: {termId: targetId}, subjectId: f.math.id},
        select: {administrativeClass: {select: {code: true}}, deliveryMode: true},
    });
    assert.equal(rules.filter((row) => row.deliveryMode === "COURSE_GROUP").length, 2);
});

test("a class with no roster copies every old reference intact", {skip}, async () => {
    const f = await seed("G");
    await requireApi(f);
    const students = await prisma.administrativeClassStudent.count({where: {administrativeClass: {termId: f.term.id}}});
    assert.equal(students, 0, "夹具本来就没有名单");

    const committed = data(await commit(f));
    const targetId = committed.receipt.termId;
    const target = await prisma.workspace.findFirstOrThrow({
        where: {termId: targetId, type: "ADMIN_CLASS", code: "C07"},
        select: {id: true, isActive: true, isStudentSelectable: true, gradeId: true},
    });
    const source = await prisma.workspace.findUniqueOrThrow({
        where: {id: f.class7.id}, select: {isActive: true, isStudentSelectable: true, grade: {select: {code: true}}},
    });
    assert.equal(target.isActive, source.isActive);
    assert.equal(target.isStudentSelectable, source.isStudentSelectable);
    const targetGrade = await prisma.grade.findUniqueOrThrow({where: {id: target.gradeId}});
    assert.equal(targetGrade.code, source.grade.code);
    const roster = await prisma.administrativeClassStudent.count({where: {administrativeClassId: target.id}});
    assert.equal(roster, 0, "没有名单时也不该凭空造学生");
    const links = await prisma.workspaceSourceClass.count({where: {workspace: {termId: targetId}}});
    assert.equal(links, 2, "两条走班来源都要跟着过去");
});

test("an existing target term is refused with its identifier", {skip}, async () => {
    const f = await seed("H");
    await requireApi(f);
    const existing = await makeTerm(f.school, {status: "DRAFT", year: TARGET_YEAR, semester: TARGET_SEMESTER, name: "同名草稿"});
    const body = failure(await preview(f), 409, "TARGET_TERM_EXISTS");
    assert.equal(body.details?.termId, existing.id);
    assert.equal(await prisma.academicTerm.count({where: {schoolId: f.school.id, academicYear: TARGET_YEAR}}), 1);
});

test("changing the source after preview refuses the save and writes nothing", {skip}, async () => {
    const f = await seed("I");
    await requireApi(f);
    const value = data(await preview(f));

    // 另一路（旧网页的建班端点）在预览之后加了一个班：源学期已经不是预览时的样子。
    const legacy = await call(f.adminToken, "POST", `/api/v2/admin/schools/${f.school.id}/administrative-classes`, {
        termId: f.term.id, gradeId: f.grade.id, code: "C10", name: "高一（10）班", isStudentSelectable: true,
    });
    assert.equal(legacy.status, 201, `旧建班端点应保持可用：${legacy.status} ${legacy.body?.code || ""}`);

    const before = await prisma.academicTerm.count({where: {schoolId: f.school.id}});
    const rejected = await call(f.adminToken, "POST", basePath(f.school.id), {
        ...previewBody(f), requestId: randomUUID(), expectedVersion: value.version,
    });
    // 契约：POST 落盘走正常 200 信封，STALE 也是成功响应里的 data.state。
    const stale = data(rejected);
    assert.equal(stale.state, "STALE", "源学期变化后不能 APPLIED");
    assert.ok(stale.preview?.version, "STALE 必须回一份新预览，客户端才能重确认");
    assert.notEqual(stale.preview.version, value.version, "新预览版本必须与旧版本不同");
    assert.equal(await prisma.academicTerm.count({where: {schoolId: f.school.id}}), before, "拒绝时不能留下半个学期");

    // 重新预览拿到新版本后应能正常保存，且把新班一起带过去。
    const fresh = data(await preview(f));
    const committed = data(await commit(f, {previewValue: fresh}));
    assert.equal(committed.state, "APPLIED");
    assert.equal(await prisma.workspace.count({where: {termId: committed.receipt.termId, type: "ADMIN_CLASS"}}), 4);
});

test("two administrators racing on one version create exactly one draft", {skip}, async () => {
    const f = await seed("J");
    await requireApi(f);
    const value = data(await preview(f));
    const payload = (requestId) => ({...previewBody(f), requestId, expectedVersion: value.version});

    const [left, right] = await Promise.all([
        call(f.adminToken, "POST", basePath(f.school.id), payload(randomUUID())),
        call(f.admin2Token, "POST", basePath(f.school.id), payload(randomUUID())),
    ]);
    const states = [left, right].map((response) => {
        if (response.status === 409) {
            // Serializable 事务在真实竞争下可能先被判定为源配置变化，同样不许写入。
            assert.equal(response.body?.code, "TERM_DRAFT_SOURCE_CHANGED", `并发被拒时必须是该业务码：${response.body?.code}`);
            return "STALE";
        }
        assert.equal(response.status, 200, `并发提交应返回 200 或 409：${response.status} ${response.body?.code || ""}`);
        return data(response).state;
    }).sort();
    assert.deepEqual(states, ["APPLIED", "STALE"], `并发结果必须是 APPLIED + STALE，实际 ${states}`);
    assert.equal(await prisma.academicTerm.count({where: {schoolId: f.school.id, status: "DRAFT"}}), 1);
});

test("a receipt belongs to the administrator who prepared the draft", {skip}, async () => {
    const f = await seed("K");
    await requireApi(f);
    const requestId = randomUUID();
    const value = data(await preview(f));
    const committed = data(await commit(f, {previewValue: value, requestId}));
    assert.equal(committed.state, "APPLIED");
    assert.equal(committed.receipt.requestId, requestId);
    assert.ok(committed.receipt.termId);

    const mine = data(await call(f.adminToken, "GET", receiptPath(f.school.id, requestId)));
    assert.equal(mine.requestId, requestId);
    assert.equal(mine.termId, committed.receipt.termId);

    failure(await call(f.admin2Token, "GET", receiptPath(f.school.id, requestId)), 404);

    const other = await seed("K2");
    failure(await call(other.adminToken, "GET", receiptPath(other.school.id, requestId)), 404);

    // 同编号同载荷重放：还回同一份回执，且不再建第二个学期。
    const replay = data(await call(f.adminToken, "POST", basePath(f.school.id), {
        ...previewBody(f), requestId, expectedVersion: value.version,
    }));
    assert.equal(replay.receipt.termId, committed.receipt.termId);
    assert.equal(await prisma.academicTerm.count({where: {schoolId: f.school.id, status: "DRAFT"}}), 1);
});

test("one request number carries exactly one intent", {skip}, async () => {
    const f = await seed("K3");
    await requireApi(f);
    const requestId = randomUUID();
    const value = data(await preview(f));
    data(await commit(f, {previewValue: value, requestId}));

    // 同一个编号换了目标名称：不是重放，必须冲突且不建第二个学期。
    failure(await call(f.adminToken, "POST", basePath(f.school.id), {
        ...previewBody(f, {name: "另一个名字"}), requestId, expectedVersion: value.version,
    }), 409, "TERM_DRAFT_REQUEST_CONFLICT");
    assert.equal(await prisma.academicTerm.count({where: {schoolId: f.school.id, status: "DRAFT"}}), 1);

    // 编号格式与版本长度都必须先被校验，而不是先落库再报错。
    failure(await call(f.adminToken, "POST", basePath(f.school.id), {
        ...previewBody(f), requestId: "not-a-uuid", expectedVersion: value.version,
    }), 422, "TERM_DRAFT_REQUEST_INVALID");
    failure(await call(f.adminToken, "POST", basePath(f.school.id), {
        ...previewBody(f), requestId: randomUUID(), expectedVersion: "abc",
    }), 422, "TERM_DRAFT_REQUEST_INVALID");
    failure(await call(f.adminToken, "GET", receiptPath(f.school.id, "not-a-uuid")), 422, "TERM_DRAFT_REQUEST_INVALID");
});

test("another school's same-name draft never blocks this one", {skip}, async () => {
    const f = await seed("L");
    const g = await seed("L2");
    await requireApi(f);
    const committed = data(await commit(f));
    const second = data(await commit(g));
    assert.notEqual(committed.receipt.termId, second.receipt.termId);
    const sameYear = await prisma.academicTerm.count({
        where: {academicYear: TARGET_YEAR, semester: TARGET_SEMESTER, name: "目标学期", schoolId: {in: [f.school.id, g.school.id]}},
    });
    assert.equal(sameYear, 2, "两所学校各有一份同年同季草稿，互不占用");
});

test("cross-school and missing sources are refused", {skip}, async () => {
    const f = await seed("M");
    const g = await seed("M2");
    await requireApi(f);

    // 源学期必须是本校当前启用的那一个：拿别人的学期编号只会得到「源已变化」，不许建出学期。
    failure(await call(g.adminToken, "POST", previewPath(g.school.id), {
        sourceTermId: f.term.id, target: targetTerm({name: "越校草稿"}),
    }), 409, "TERM_DRAFT_SOURCE_CHANGED");

    failure(await call(f.adminToken, "POST", previewPath(f.school.id), {
        sourceTermId: "nonexistent-term", target: targetTerm({name: "无源"}),
    }), 409, "TERM_DRAFT_SOURCE_CHANGED");

    assert.equal(await prisma.academicTerm.count({where: {schoolId: f.school.id, name: "越校草稿"}}), 0);
    assert.equal(await prisma.academicTerm.count({where: {schoolId: g.school.id, name: "越校草稿"}}), 0);
});

test("the pre-activation check walks every active screen once and never moves it", {skip}, async () => {
    const f = await seed("N");
    await requireApi(f);
    const second = await makeScreen(f.school, f.class7, f.admin.id, {name: "高一（7）班 后排大屏"});
    const retired = await makeScreen(f.school, f.class8, f.admin.id, {name: "已退役大屏", active: false});
    const committed = data(await commit(f));
    const targetId = committed.receipt.termId;

    const snapshot = await prisma.classroomScreenBinding.findMany({
        where: {schoolId: f.school.id}, orderBy: {id: "asc"},
        select: {id: true, administrativeClassId: true, isActive: true, npepBindingRevision: true, updatedAt: true},
    });

    const value = data(await call(f.adminToken, "GET", checkPath(f.school.id, targetId)));
    assert.equal(value.schoolId, f.school.id);
    assert.equal(value.term.id, targetId);
    assert.equal(value.activeTerm?.id, f.term.id);
    assert.ok(Array.isArray(value.blockingDiagnostics));
    assert.ok(Array.isArray(value.reminders));
    const ids = value.screens.map((row) => row.bindingId);
    assert.equal(new Set(ids).size, ids.length, "同一块大屏不能重复出现");
    assert.ok(!ids.includes(retired.id), "已停用的大屏不在启用前检查里");
    assert.deepEqual(ids.sort(), [f.screen.id, second.id].sort(), "全校当前活跃绑定必须逐条列出");

    const screen = value.screens.find((row) => row.bindingId === f.screen.id);
    assert.equal(screen.name, "高一（7）班 大屏");
    assert.equal(screen.fromClass.id, f.class7.id);
    assert.equal(screen.fromClass.code, "C07");
    assert.equal(screen.fromClass.termId, f.term.id);
    assert.equal(typeof screen.fromClass.termName, "string");
    assert.equal(screen.targetClass?.code, "C07");
    assert.equal(screen.nativeImpact, "VERIFY",
        "有目标班、但没有同部署的有效设备时，只能标为待核实");
    assert.equal(value.screens.find((row) => row.bindingId === second.id).nativeImpact, "VERIFY");

    const after = await prisma.classroomScreenBinding.findMany({
        where: {schoolId: f.school.id}, orderBy: {id: "asc"},
        select: {id: true, administrativeClassId: true, isActive: true, npepBindingRevision: true, updatedAt: true},
    });
    assert.deepEqual(after, snapshot, "生成草稿和启用前检查都不许改绑定本身");
});

test("a screen whose class is missing from the draft is reported as unbound", {skip}, async () => {
    const f = await seed("O");
    await requireApi(f);
    const committed = data(await commit(f));
    const targetId = committed.receipt.termId;

    // 目标学期里的同名班被删掉：这块大屏在启用后将没有落点，只能报 NO_REBIND。
    await prisma.workspace.deleteMany({where: {termId: targetId, type: "ADMIN_CLASS", code: "C07"}});
    const value = data(await call(f.adminToken, "GET", checkPath(f.school.id, targetId)));
    const screen = value.screens.find((row) => row.bindingId === f.screen.id);
    assert.equal(screen.targetClass, null);
    assert.equal(screen.nativeImpact, "NO_REBIND", "没有目标班的绑定没有可重绑的落点");
    assert.equal(screen.fromClass.code, "C07", "来源信息仍要给出，便于定位");

    // 原绑定保持原样，检查本身不修也不删。
    const binding = await prisma.classroomScreenBinding.findUniqueOrThrow({where: {id: f.screen.id}});
    assert.equal(binding.administrativeClassId, f.class7.id);
    assert.equal(binding.isActive, true);
});

test("the overview only offers the term-preparation entry when asked", {skip}, async () => {
    // 没有任何启用学期：这是 Console 唯一能看到「去准备新学期」的位置。
    const school = await makeSchool("P");
    await makeTerm(school, {status: "DRAFT", year: 2098, semester: 1, name: "高一上学期草稿"});
    const admin = await makeAccount(school, {name: "管理员", username: "admin-P", role: "ADMIN"});
    const token = await tokenFor(admin);
    const overviewPath = (query = "") =>
        `/api/v2/admin/schools/${school.id}/management-overview/current${query}`;

    const plain = data(await call(token, "GET", overviewPath()));
    assert.equal(plain.term, null);
    assert.equal(plain.tasks.length, 1, "没有启用学期时只留一条总览待办");
    assert.equal(plain.tasks[0].code, "NO_ACTIVE_TERM");
    assert.equal(plain.tasks[0].action, "OPEN_WEB", "旧 Console 必须继续拿到网页动作");
    assert.equal(plain.tasks[0].targetTab, "terms");

    const opted = data(await call(token, "GET", overviewPath("?termPreparation=1")));
    assert.equal(opted.tasks[0].code, "NO_ACTIVE_TERM");
    assert.equal(opted.tasks[0].action, "OPEN_TERM_PREPARATION", "协商后改成 Console 内入口");
    assert.equal(opted.tasks[0].targetTab, "terms");
    assert.notEqual(opted.tasks[0].message, plain.tasks[0].message, "文案要指向草稿与初始化，而不是「去网页」");

    // 有启用学期的学校不该出现这条待办（协商不能凭空造出学期入口）。
    const active = await seed("P2");
    const busy = data(await call(active.adminToken, "GET",
        `/api/v2/admin/schools/${active.school.id}/management-overview/current?termPreparation=1`));
    assert.ok(busy.term, "有启用学期时 term 不该是 null");
    assert.equal(busy.tasks.some((task) => task.code === "NO_ACTIVE_TERM"), false);
    assert.equal(busy.tasks.some((task) => task.action === "OPEN_TERM_PREPARATION"), false);
});

test("the legacy transition preview keeps its shape and shares the new plan", {skip}, async () => {
    const f = await seed("R");
    await requireApi(f);
    const legacyPath = `/api/v2/admin/terms/${f.term.id}/transition/preview`;

    const legacy = data(await call(f.adminToken, "POST", legacyPath, targetTerm()));
    assert.equal(legacy.source.id, f.term.id);
    assert.equal(legacy.source.status, "ACTIVE");
    assert.deepEqual(Object.keys(legacy.target).sort(), ["academicYear", "name", "semester"],
        "旧响应只暴露目标的三个标量字段");
    for (const key of ["grades", "administrativeClasses", "courseGroups", "workspaces", "workspaceMembers",
        "teachingAssignments", "gradeLeaderships", "classLeaderships", "pendingInvitations", "sourceLinks", "screens"])
        assert.equal(typeof legacy.counts[key], "number", `旧响应的 counts.${key} 不能消失`);
    assert.equal(legacy.counts.screens, 1, "启用的绑定数照旧给出");
    assert.ok(Array.isArray(legacy.warnings) && legacy.warnings.length === 1, "有大屏时保留旧提示");

    // 同一份共享计划：旧入口与新入口在默认 carry 下必须给出一样的数字。
    const mine = data(await preview(f));
    const {screens, ...shared} = legacy.counts;
    assert.deepEqual(mine.counts, shared, "两个入口必须读同一份复制计划");

    // 旧编辑器只带基础字段时走 transitionMode 默认值：任课/职责跟走、邀请不跟走。
    assert.equal(legacy.counts.pendingInvitations, 0, "未接受的邀请默认不复制");
    assert.ok(legacy.counts.teachingAssignments > 0, "任课默认复制");

    // 显式在目标体里关掉任课，旧入口也要按勾选算。
    const narrowed = data(await call(f.adminToken, "POST", legacyPath,
        {...targetTerm(), carryTeachingAssignments: false}));
    assert.equal(narrowed.counts.teachingAssignments, 0, "旧入口现在也按勾选计算");
    assert.equal(narrowed.counts.workspaceMembers, legacy.counts.workspaceMembers, "关任课不影响成员");

    // counts.screens 是「全校当前启用的绑定数」，不是「属于源学期的绑定数」——
    // 旧网页拿它当分母显示「有多少块屏要迁移」，含其它学期的屏。
    const older = await makeTerm(f.school, {status: "ARCHIVED", year: 2097, semester: 1, name: "旧学期"});
    const olderGrade = await makeGrade(older, {code: "G1", name: "高一"});
    const olderClass = await makeClass(older, olderGrade, {code: "C07", name: "高一（7）班"});
    await makeScreen(f.school, olderClass, f.admin.id, {name: "旧学期遗留大屏"});
    const retired = data(await call(f.adminToken, "POST", legacyPath, targetTerm()));
    assert.equal(retired.counts.screens, 2, "别的学期的绑定也计入 screens");
    assert.deepEqual(retired.counts.grades, legacy.counts.grades, "它不会混进复制行数");
    assert.equal(retired.counts.administrativeClasses, legacy.counts.administrativeClasses);
});
