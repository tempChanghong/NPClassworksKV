/**
 * 当前学期教师职责（年级 / 行政班）——隔离 PostgreSQL + 真实 HTTP 权限回归。
 *
 * 覆盖三件容易出错的事：
 *   1. 版本令牌（expectedVersion）与并发写入：过期的预览绝不能覆盖别人的提交；
 *   2. 职责只是“访问来源之一”：撤掉岗位不能连带撤掉任课产生的成员关系，
 *      但只剩岗位一个来源时，撤掉后必须真的失去该教学空间；
 *   3. 旧网页接口（/grade-leaderships、/class-leaderships）与新事务共用学校行锁，
 *      且旧接口仍可操作已归档学期。
 *
 * 运行方式（自建隔离库，勿连生产）：
 *   DATABASE_URL=... RUN_DATABASE_TESTS=true node tests/currentStaffResponsibilities.integration.test.js
 * 需要数据库已应用 prisma/migrations 下的全部迁移。
 */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {after, before, test} from "node:test";
import express from "express";
import pg from "pg";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/tokenManager.js";
import {localProviderId, normalizeSchoolCode} from "../domain/localAccount.js";
import academicAdminRouter from "../routes/v2/academic-admin.js";
import academicMeRouter from "../routes/v2/academic-me.js";
import errorHandler from "../middleware/errorHandler.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const PREFIX = `SR${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const POSITIONS = {classes: ["HEAD_TEACHER", "CO_HEAD_TEACHER"], grades: ["PRIMARY", "DEPUTY"]};

let server;
let origin;
let adminRouterReady = false;

const version64 = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const staffPath = (schoolId, kind, targetId) =>
    `/api/v2/admin/schools/${schoolId}/current-term/staff-responsibilities/${kind}/${targetId}`;
const overviewPath = (schoolId, query = "") =>
    `/api/v2/admin/schools/${schoolId}/management-overview/current${query}`;

async function call(token, method, path, body) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(origin + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let payload = null;
    try {
        payload = text ? JSON.parse(text) : null;
    } catch {
        payload = null;
    }
    return {status: response.status, body: payload};
}

function data(response) {
    assert.equal(response.body?.success, true, `期望成功响应，实际 ${response.status} ${JSON.stringify(response.body)}`);
    return response.body.data;
}

function failure(response, status, code) {
    assert.equal(response.status, status, `期望 HTTP ${status}，实际 ${response.status} ${JSON.stringify(response.body)}`);
    assert.equal(response.body?.success, false, `期望失败信封，实际 ${JSON.stringify(response.body)}`);
    if (code) assert.equal(response.body.code, code, `期望错误码 ${code}，实际 ${response.body.code}`);
}

// HTTP 层尚未接入时给出唯一、可读的失败原因，而不是十几条 404。
async function requireRoute(token) {
    const probe = await call(token, "GET",
        staffPath(randomUUID(), "classes", randomUUID()) + `?termId=${randomUUID()}`);
    if (probe.status === 404) {
        throw new Error("current-term/staff-responsibilities 接口尚未接入（GET 返回 404），接入 services/currentStaffResponsibilitiesService.js 后重跑。");
    }
    adminRouterReady = true;
}

async function localAccount({school, username, name, role, disabled = false}) {
    const account = await prisma.account.create({
        data: {
            provider: "school-local",
            providerId: localProviderId(school.code, username),
            localUsername: username,
            name,
            localDisabled: disabled,
        },
    });
    const token = (await generateTokenPair(account)).accessToken;
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
    return {account, token};
}

async function oauthAccount({name}) {
    const account = await prisma.account.create({
        data: {provider: "google", providerId: `google:${randomUUID()}`, name},
    });
    const token = (await generateTokenPair(account)).accessToken;
    return {account, token};
}

async function makeScope(label) {
    const code = `${PREFIX}${label}`;
    const school = await prisma.school.create({data: {code, name: `职责回归学校 ${label}`}});
    const term = await prisma.academicTerm.create({
        data: {schoolId: school.id, name: "2026 秋季", academicYear: 2026, semester: 1, status: "ACTIVE"},
    });
    const grade = await prisma.grade.create({data: {termId: term.id, code: "G1", name: "高一"}});
    const classA = await prisma.workspace.create({
        data: {termId: term.id, gradeId: grade.id, type: "ADMIN_CLASS", code: "C1", name: "高一（1）班"},
    });
    const classB = await prisma.workspace.create({
        data: {termId: term.id, gradeId: grade.id, type: "ADMIN_CLASS", code: "C2", name: "高一（2）班"},
    });
    const subject = await prisma.subject.create({
        data: {schoolId: school.id, code: "PHY", name: "物理", category: "CORE", sortOrder: 1},
    });
    const group = await prisma.workspace.create({
        data: {
            termId: term.id, gradeId: grade.id, subjectId: subject.id,
            type: "COURSE_GROUP", code: "PHY-A", name: "物理 A 组",
        },
    });
    await prisma.workspaceSourceClass.create({data: {workspaceId: group.id, administrativeClassId: classA.id}});

    const admin = await localAccount({school, username: "admin", name: "学校管理员", role: "ADMIN"});
    const admin2 = await localAccount({school, username: "admin2", name: "第二管理员", role: "ADMIN"});
    const viewer = await localAccount({school, username: "viewer", name: "只读成员", role: "VIEWER"});
    const t1 = await localAccount({school, username: "t1", name: "甲老师", role: "VIEWER"});
    const t2 = await localAccount({school, username: "t2", name: "乙老师", role: "VIEWER"});
    const t3 = await localAccount({school, username: "t3", name: "丙老师", role: "VIEWER"});

    return {code, school, term, grade, classA, classB, subject, group, admin, admin2, viewer, t1, t2, t3};
}

async function readState(token, scope, kind, targetId, termId = scope.term.id) {
    return call(token, "GET", staffPath(scope.school.id, kind, targetId) + `?termId=${termId}`);
}

async function putAssignments(token, scope, kind, targetId, {version, assignments, termId = scope.term.id}) {
    return call(token, "PUT", staffPath(scope.school.id, kind, targetId), {termId, expectedVersion: version, assignments});
}

const leaderRows = (scope, kind, targetId) => kind === "classes"
    ? prisma.administrativeClassLeadership.findMany({where: {administrativeClassId: targetId}, orderBy: {accountId: "asc"}})
    : prisma.gradeLeadership.findMany({where: {gradeId: targetId}, orderBy: {accountId: "asc"}});

async function myWorkspaceIds(token, termId) {
    const query = termId ? `?termId=${termId}` : "";
    const response = await call(token, "GET", "/api/v2/me/workspaces" + query);
    const rows = data(response);
    return new Map(rows.map((row) => [row.workspace.id, row]));
}

test("default teacher directory excludes future and archived duties; explicit terms retain access", {skip: !enabled}, async () => {
    const {school, t1, term, classA} = await makeScope("DEFAULTWORK");
    const next = async (semester, status) => {
        const target = await prisma.academicTerm.create({
            data: {schoolId: school.id, academicYear: 2027, semester, name: status, status},
        });
        const grade = await prisma.grade.create({data: {termId: target.id, name: "高一", code: "G1"}});
        const room = await prisma.workspace.create({
            data: {termId: target.id, gradeId: grade.id, type: "ADMIN_CLASS", name: classA.name, code: classA.code},
        });
        await prisma.administrativeClassLeadership.create({
            data: {administrativeClassId: room.id, accountId: t1.account.id, position: "HEAD_TEACHER"},
        });
        return {target, room};
    };
    const draft = await next(1, "DRAFT"), archive = await next(2, "ARCHIVED");
    assert.equal((await myWorkspaceIds(t1.token, draft.target.id)).get(draft.room.id)?.role, "TEACHER");
    assert.deepEqual([...await myWorkspaceIds(t1.token, term.id)], []);
    assert.deepEqual([...await myWorkspaceIds(t1.token)], [], "a teacher with only future/history duties has no default class");

    await prisma.workspaceMember.create({
        data: {workspaceId: classA.id, accountId: t1.account.id, role: "TEACHER"},
    });
    assert.deepEqual([...await myWorkspaceIds(t1.token)].map(([id]) => id), [classA.id]);
    assert.equal((await myWorkspaceIds(t1.token, archive.target.id)).get(archive.room.id)?.role, "TEACHER");
});

before(async () => {
    if (!enabled) return;
    const app = express();
    app.use(express.json());
    app.use("/api/v2/admin", academicAdminRouter);
    app.use("/api/v2/me", academicMeRouter);
    app.use(errorHandler);
    server = await new Promise((resolve) => {
        const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    const probe = await makeScope("PROBE");
    await requireRoute(probe.admin.token);
});

after(async () => {
    if (!enabled) return;
    if (server) await new Promise((resolve) => server.close(resolve));
    const schools = await prisma.school.findMany({where: {code: {startsWith: PREFIX}}, select: {id: true}});
    const schoolIds = schools.map((row) => row.id);
    if (schoolIds.length) {
        await prisma.auditLog.deleteMany({where: {schoolId: {in: schoolIds}}});
        await prisma.school.deleteMany({where: {id: {in: schoolIds}}});
    }
    await prisma.account.deleteMany({
        where: {
            OR: [
                {providerId: {startsWith: `${normalizeSchoolCode(PREFIX)}`}},
                {provider: "google", name: {startsWith: "职责"}},
            ],
        },
    });
});

test("the current-term endpoint reports exactly one open scope", {skip: !enabled}, async () => {
    const scope = await makeScope("A");
    const response = await readState(scope.admin.token, scope, "classes", scope.classA.id);
    const state = data(response);
    assert.equal(state.schoolId, scope.school.id);
    assert.equal(state.termId, scope.term.id);
    assert.equal(state.kind, "classes");
    assert.equal(state.targetId, scope.classA.id);
    assert.equal(state.targetName, scope.classA.name);
    assert.equal(state.gradeId, scope.grade.id);
    assert.ok(version64(state.version), "版本必须是 64 位十六进制");
    assert.deepEqual(state.assignments, [], "新班级还没有任何职责");
    assert.ok(Array.isArray(state.diagnostics));
    const ids = state.teachers.map((teacher) => teacher.id);
    for (const teacher of [scope.t1, scope.t2, scope.t3]) assert.ok(ids.includes(teacher.account.id), "本校教师应出现在候选人里");
    for (const teacher of state.teachers) {
        assert.equal(typeof teacher.name, "string");
        assert.ok("localUsername" in teacher && "localDisabled" in teacher && "email" in teacher);
    }

    const gradeState = data(await readState(scope.admin.token, scope, "grades", scope.grade.id));
    assert.equal(gradeState.targetName, "高一");
    assert.equal(gradeState.gradeId, scope.grade.id);
});

test("saving zero primary leaders stays allowed", {skip: !enabled}, async () => {
    const scope = await makeScope("B");
    const before = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const applied = data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: before.version,
        assignments: [{accountId: scope.t1.account.id, position: "CO_HEAD_TEACHER"}],
    }));
    assert.equal(applied.state, "APPLIED");
    const rows = await leaderRows(scope, "classes", scope.classA.id);
    assert.deepEqual(rows.map((row) => row.position), ["CO_HEAD_TEACHER"]);
    assert.ok(version64(applied.current.version));
    assert.notEqual(applied.current.version, before.version);
    assert.equal(applied.current.assignments[0].position, "CO_HEAD_TEACHER");
});

test("a second primary leader is refused before anything is written", {skip: !enabled}, async () => {
    const scope = await makeScope("C");
    const before = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const response = await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: before.version,
        assignments: [
            {accountId: scope.t1.account.id, position: "HEAD_TEACHER"},
            {accountId: scope.t2.account.id, position: "HEAD_TEACHER"},
        ],
    });
    failure(response, 422, "STAFF_MULTIPLE_PRIMARY");
    assert.deepEqual(await leaderRows(scope, "classes", scope.classA.id), []);
    const after = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    assert.equal(after.version, before.version, "被拒绝的提交不得改变版本");
});

test("preview reports the proposal and writes nothing", {skip: !enabled}, async () => {
    const scope = await makeScope("D");
    const before = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const preview = data(await call(scope.admin.token, "POST", staffPath(scope.school.id, "classes", scope.classA.id) + "/preview", {
        termId: scope.term.id,
        expectedVersion: before.version,
        assignments: [
            {accountId: scope.t1.account.id, position: "HEAD_TEACHER"},
            {accountId: scope.t2.account.id, position: "CO_HEAD_TEACHER"},
        ],
    }));
    assert.equal(preview.state, "READY");
    assert.equal(preview.proposed.length, 2);
    assert.ok(Array.isArray(preview.diagnostics));
    assert.deepEqual(await leaderRows(scope, "classes", scope.classA.id), []);
    const after = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    assert.equal(after.version, before.version);
});

test("a stale expected version cancels the write", {skip: !enabled}, async () => {
    const scope = await makeScope("E");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const applied = data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
    }));
    assert.equal(applied.state, "APPLIED");
    const winner = applied.current.version;

    const stale = await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t2.account.id, position: "HEAD_TEACHER"}],
    });
    const staleData = data(stale);
    assert.equal(staleData.state, "STALE");
    assert.equal(staleData.current.version, winner);
    const rows = await leaderRows(scope, "classes", scope.classA.id);
    assert.deepEqual(rows.map((row) => row.accountId), [scope.t1.account.id], "过期提交不得生效");
    assert.deepEqual(rows.map((row) => row.position), ["HEAD_TEACHER"]);

    const stalePreview = data(await call(scope.admin.token, "POST", staffPath(scope.school.id, "classes", scope.classA.id) + "/preview", {
        termId: scope.term.id, expectedVersion: base.version,
        assignments: [{accountId: scope.t2.account.id, position: "HEAD_TEACHER"}],
    }));
    assert.equal(stalePreview.state, "STALE");
    assert.deepEqual(stalePreview.proposed, []);
});

test("two administrators racing on one version leave exactly one winner", {skip: !enabled}, async () => {
    const scope = await makeScope("F");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const [left, right] = await Promise.all([
        putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
            version: base.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
        }),
        putAssignments(scope.admin2.token, scope, "classes", scope.classA.id, {
            version: base.version, assignments: [{accountId: scope.t2.account.id, position: "HEAD_TEACHER"}],
        }),
    ]);
    const states = [data(left).state, data(right).state].sort();
    assert.deepEqual(states, ["APPLIED", "STALE"], `并发结果应恰好一胜一负，实际 ${states}`);
    const rows = await leaderRows(scope, "classes", scope.classA.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].position, "HEAD_TEACHER");
    const current = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    assert.equal(current.assignments.length, 1);
    assert.equal(current.assignments[0].accountId, rows[0].accountId);
});

test("a teacher outside the school is never selectable", {skip: !enabled}, async () => {
    const scope = await makeScope("G");
    const outsider = await oauthAccount({name: "职责外部教师"});
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    failure(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: outsider.account.id, position: "HEAD_TEACHER"}],
    }), 404, "STAFF_ACCOUNT_NOT_FOUND");
    const ids = data(await readState(scope.admin.token, scope, "classes", scope.classA.id)).teachers.map((row) => row.id);
    assert.ok(!ids.includes(outsider.account.id), "外校账号不得出现在候选列表");
});

test("a disabled local teacher is refused with the same not-found code", {skip: !enabled}, async () => {
    const scope = await makeScope("H");
    const disabled = await localAccount({school: scope.school, username: "off", name: "停用教师", role: "VIEWER", disabled: true});
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    failure(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: disabled.account.id, position: "HEAD_TEACHER"}],
    }), 404, "STAFF_ACCOUNT_NOT_FOUND");
    assert.deepEqual(await leaderRows(scope, "classes", scope.classA.id), []);
});

test("a deactivated class leaves the current scope", {skip: !enabled}, async () => {
    const scope = await makeScope("I");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    await prisma.workspace.update({where: {id: scope.classA.id}, data: {isActive: false}});
    failure(await readState(scope.admin.token, scope, "classes", scope.classA.id), 409, "STAFF_TARGET_CHANGED");
    failure(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
    }), 409, "STAFF_TARGET_CHANGED");
});

test("another school can neither read nor write this target", {skip: !enabled}, async () => {
    const scope = await makeScope("J");
    const other = await makeScope("K");
    failure(await readState(other.admin.token, scope, "classes", scope.classA.id), 403, "SCHOOL_ADMIN_REQUIRED");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    failure(await putAssignments(scope.admin.token, scope, "classes", other.classA.id, {
        version: base.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
    }), 409, "STAFF_TARGET_CHANGED");
    assert.deepEqual(await leaderRows(other, "classes", other.classA.id), []);
});

test("read-only members cannot change the table", {skip: !enabled}, async () => {
    const scope = await makeScope("L");
    failure(await readState(scope.viewer.token, scope, "classes", scope.classA.id), 403, "SCHOOL_ADMIN_REQUIRED");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    failure(await putAssignments(scope.viewer.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
    }), 403, "SCHOOL_ADMIN_REQUIRED");
    assert.deepEqual(await leaderRows(scope, "classes", scope.classA.id), []);
});

test("saving leaders never adds or removes memberships or assignments", {skip: !enabled}, async () => {
    const scope = await makeScope("M");
    await prisma.teachingAssignment.create({
        data: {workspaceId: scope.group.id, subjectId: scope.subject.id, accountId: scope.t1.account.id, position: "PRIMARY"},
    });
    await prisma.workspaceMember.create({
        data: {workspaceId: scope.group.id, accountId: scope.t1.account.id, role: "TEACHER"},
    });
    const snapshot = async () => ({
        members: (await prisma.workspaceMember.findMany({where: {workspace: {termId: scope.term.id}}}))
            .map((row) => `${row.workspaceId}:${row.accountId}:${row.role}`).sort(),
        assignments: (await prisma.teachingAssignment.findMany({where: {workspace: {termId: scope.term.id}}}))
            .map((row) => `${row.id}:${row.workspaceId}:${row.accountId}:${row.position}`).sort(),
    });
    const before = await snapshot();
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t2.account.id, position: "HEAD_TEACHER"}],
    }));
    assert.deepEqual(await snapshot(), before);
});

test("removing a class duty withdraws only that source of access", {skip: !enabled}, async () => {
    const scope = await makeScope("N");
    // 甲老师：物理任课（成员）＋班主任务；乙老师：只有班主任务这一个来源。
    await prisma.teachingAssignment.create({
        data: {workspaceId: scope.group.id, subjectId: scope.subject.id, accountId: scope.t1.account.id, position: "PRIMARY"},
    });
    await prisma.workspaceMember.create({
        data: {workspaceId: scope.group.id, accountId: scope.t1.account.id, role: "TEACHER"},
    });
    await prisma.administrativeClassLeadership.create({
        data: {administrativeClassId: scope.classA.id, accountId: scope.t1.account.id, position: "HEAD_TEACHER"},
    });
    await prisma.administrativeClassLeadership.create({
        data: {administrativeClassId: scope.classA.id, accountId: scope.t2.account.id, position: "CO_HEAD_TEACHER"},
    });

    const first = await myWorkspaceIds(scope.t1.token, scope.term.id);
    const second = await myWorkspaceIds(scope.t2.token, scope.term.id);
    assert.ok(first.has(scope.classA.id), "甲老师应通过岗位看到本班");
    assert.ok(first.has(scope.group.id), "甲老师的物理任课应保留");
    assert.ok(second.has(scope.classA.id));
    assert.ok(second.has(scope.group.id), "乙老师通过本班岗位可读来源走班");

    // 只保留甲老师的主任务，撤掉乙老师。
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
    }));

    const secondAfter = await myWorkspaceIds(scope.t2.token, scope.term.id);
    assert.deepEqual([...secondAfter.keys()], [], "岗位被撤掉后，乙老师不应再有该班或来源走班的访问");

    // 甲老师仍有岗位，也有任课；再撤岗位后只应剩下任课这一来源。
    const next = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: next.version, assignments: [],
    }));
    const firstAfter = await myWorkspaceIds(scope.t1.token, scope.term.id);
    assert.ok(!firstAfter.has(scope.classA.id), "岗位撤掉后不应再看到本班");
    assert.ok(firstAfter.has(scope.group.id), "任课产生的访问必须保留");
    assert.equal(firstAfter.get(scope.group.id).responsibilityDerived, undefined);
});

test("grade and class duties keep their existing walking-group semantics", {skip: !enabled}, async () => {
    const scope = await makeScope("O");
    await prisma.gradeLeadership.create({
        data: {gradeId: scope.grade.id, accountId: scope.t3.account.id, position: "PRIMARY"},
    });
    // 现有语义：年级组长管理本年级全部教学空间，包含走班（可写）。
    const byGrade = await myWorkspaceIds(scope.t3.token, scope.term.id);
    assert.equal(byGrade.get(scope.classA.id)?.role, "TEACHER");
    assert.equal(byGrade.get(scope.classB.id)?.role, "TEACHER");
    assert.equal(byGrade.get(scope.group.id)?.role, "TEACHER", "年级组长对本年级走班可写");
    assert.equal(byGrade.get(scope.group.id)?.responsibilityDerived, true);

    // 现有语义：班主任只能“读”由本班来源的走班，不能写。
    await prisma.administrativeClassLeadership.create({
        data: {administrativeClassId: scope.classA.id, accountId: scope.t1.account.id, position: "HEAD_TEACHER"},
    });
    const byClass = await myWorkspaceIds(scope.t1.token, scope.term.id);
    assert.equal(byClass.get(scope.classA.id)?.role, "TEACHER");
    assert.equal(byClass.get(scope.group.id)?.role, "VIEWER", "来源走班对班主任只读");
    assert.equal(byClass.get(scope.group.id)?.responsibilityDerived, true);
    assert.equal(byClass.has(scope.classB.id), false, "班主任看不到别的班");

    const gradeBase = data(await readState(scope.admin.token, scope, "grades", scope.grade.id));
    const applied = data(await putAssignments(scope.admin.token, scope, "grades", scope.grade.id, {
        version: gradeBase.version, assignments: [],
    }));
    assert.equal(applied.state, "APPLIED");
    const classBase = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: classBase.version, assignments: [],
    }));

    assert.deepEqual([...(await myWorkspaceIds(scope.t3.token, scope.term.id)).keys()], [], "撤掉年级职责后三个来源都应消失");
    assert.deepEqual([...(await myWorkspaceIds(scope.t1.token, scope.term.id)).keys()], [], "撤掉班级职责后不应再有来源走班");
});

test("a switched active term closes the old one but the legacy endpoint still reads it", {skip: !enabled}, async () => {
    const scope = await makeScope("P");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
    }));

    await prisma.academicTerm.update({where: {id: scope.term.id}, data: {status: "ARCHIVED"}});
    const nextTerm = await prisma.academicTerm.create({
        data: {schoolId: scope.school.id, name: "2027 春季", academicYear: 2027, semester: 2, status: "ACTIVE"},
    });

    failure(await readState(scope.admin.token, scope, "classes", scope.classA.id), 409, "STAFF_TERM_CHANGED");
    failure(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [],
    }), 409, "STAFF_TERM_CHANGED");

    const legacy = await call(scope.admin.token, "GET",
        `/api/v2/admin/schools/${scope.school.id}/staff-responsibilities?termId=${scope.term.id}`);
    const legacyData = data(legacy);
    assert.equal(legacyData.term.id, scope.term.id, "旧接口仍可显式查询历史学期");
    const legacyClass = legacyData.administrativeClasses.find((room) => room.id === scope.classA.id);
    assert.equal(legacyClass.leaderships.length, 1, "历史学期的岗位应原样保留");

    // 旧写接口不校验学期，仍可对归档学期写入（用于补齐历史数据）。
    const legacyWrite = await call(scope.admin.token, "PUT",
        `/api/v2/admin/schools/${scope.school.id}/class-leaderships`, {
            administrativeClassId: scope.classA.id,
            accountId: scope.t2.account.id,
            position: "CO_HEAD_TEACHER",
        });
    assert.equal(legacyWrite.status, 200, JSON.stringify(legacyWrite.body));
    assert.equal((await leaderRows(scope, "classes", scope.classA.id)).length, 2);

    // 新接口按“当前启用学期”工作：拿旧学期的对象去查新学期，必须是对象已变更。
    failure(await readState(scope.admin.token, scope, "grades", scope.grade.id, nextTerm.id), 409, "STAFF_TARGET_CHANGED");
    const nextGrade = await prisma.grade.create({data: {termId: nextTerm.id, code: "G1", name: "高一"}});
    const fresh = data(await readState(scope.admin.token, scope, "grades", nextGrade.id, nextTerm.id));
    assert.equal(fresh.termId, nextTerm.id);
    assert.equal(fresh.targetId, nextGrade.id);
    assert.deepEqual(fresh.assignments, [], "新学期不继承旧学期的职责");
});

test("old web writes queue behind the same school row lock", {skip: !enabled}, async () => {
    const scope = await makeScope("Q");
    const lock = new pg.Client({connectionString: process.env.DATABASE_URL});
    await lock.connect();
    try {
        await lock.query("BEGIN");
        await lock.query('SELECT "id" FROM "School" WHERE "id" = $1 FOR UPDATE', [scope.school.id]);

        const pending = call(scope.admin.token, "PUT",
            `/api/v2/admin/schools/${scope.school.id}/class-leaderships`, {
                administrativeClassId: scope.classA.id,
                accountId: scope.t1.account.id,
                position: "HEAD_TEACHER",
            });
        const raced = await Promise.race([
            pending.then(() => "done"),
            new Promise((resolve) => setTimeout(() => resolve("pending"), 400)),
        ]);
        assert.equal(raced, "pending", "旧网页写入必须与职责事务共用学校行锁（当前未排队，说明旧接口没有加锁）");

        await lock.query("ROLLBACK");
        const settled = await pending;
        assert.equal(settled.status, 200, JSON.stringify(settled.body));
    } finally {
        await lock.end();
    }
});

test("the new transaction also queues behind the school row lock", {skip: !enabled}, async () => {
    const scope = await makeScope("R");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const lock = new pg.Client({connectionString: process.env.DATABASE_URL});
    await lock.connect();
    try {
        await lock.query("BEGIN");
        await lock.query('SELECT "id" FROM "School" WHERE "id" = $1 FOR UPDATE', [scope.school.id]);
        const pending = putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
            version: base.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
        });
        const raced = await Promise.race([
            pending.then(() => "done"),
            new Promise((resolve) => setTimeout(() => resolve("pending"), 400)),
        ]);
        assert.equal(raced, "pending", "新事务必须取学校行锁");
        await lock.query("ROLLBACK");
        const settled = await pending;
        assert.equal(data(settled).state, "APPLIED");
    } finally {
        await lock.end();
    }
});

test("both duty kinds keep their own position vocabulary", {skip: !enabled}, async () => {
    const scope = await makeScope("S");
    const classBase = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    failure(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: classBase.version, assignments: [{accountId: scope.t1.account.id, position: "PRIMARY"}],
    }), 422, "STAFF_DRAFT_INVALID");

    const gradeBase = data(await readState(scope.admin.token, scope, "grades", scope.grade.id));
    failure(await putAssignments(scope.admin.token, scope, "grades", scope.grade.id, {
        version: gradeBase.version, assignments: [{accountId: scope.t1.account.id, position: "HEAD_TEACHER"}],
    }), 422, "STAFF_DRAFT_INVALID");

    assert.equal(POSITIONS.classes.includes("HEAD_TEACHER"), true);
});

test("the overview offers in-console duty actions only when asked", {skip: !enabled}, async () => {
    const scope = await makeScope("T");

    const plain = data(await call(scope.admin.token, "GET", overviewPath(scope.school.id)));
    const findClass = (overview) => overview.tasks.find(
        (task) => task.code === "CLASS_WITHOUT_HOMEROOM" && task.classId === scope.classA.id);
    const findGrade = (overview) => overview.tasks.find(
        (task) => task.code === "GRADE_WITHOUT_LEADER" && task.gradeId === scope.grade.id);

    const plainClass = findClass(plain);
    const plainGrade = findGrade(plain);
    assert.ok(plainClass, "缺少班主任的班级应出现在待办里");
    assert.ok(plainGrade, "缺少年级组长的年级应出现在待办里");
    assert.equal(plainClass.action, "OPEN_WEB", "旧 Console 严格枚举动作，默认必须继续派网页动作");
    assert.equal(plainGrade.action, "OPEN_WEB");
    assert.equal(plainClass.source, "RESPONSIBILITY");
    assert.equal(plainClass.targetTab, "teachers");

    const opted = data(await call(scope.admin.token, "GET", overviewPath(scope.school.id, "?staffActions=1")));
    const optedClass = findClass(opted);
    const optedGrade = findGrade(opted);
    assert.equal(optedClass.action, "OPEN_CLASS_RESPONSIBILITY", "显式 staffActions=1 才派 Console 班级职责动作");
    assert.equal(optedClass.classId, scope.classA.id);
    assert.equal(optedClass.gradeId, scope.grade.id);
    assert.equal(optedGrade.action, "OPEN_GRADE_RESPONSIBILITY", "显式 staffActions=1 才派 Console 年级职责动作");
    assert.equal(optedGrade.gradeId, scope.grade.id);
    assert.equal(optedGrade.classId, undefined, "年级待办不能带班级 ID，否则 Console 会按班级打开");

    const screenTask = opted.tasks.find((task) => task.code === "ADMIN_CLASS_WITHOUT_SCREEN");
    assert.ok(screenTask, "同一份总览仍应包含大屏待办");
    assert.equal(screenTask.action, "PREPARE_SCREEN", "staffActions 不得改写其它来源的动作");
});

test("another school's local identity never becomes a candidate", {skip: !enabled}, async () => {
    const scope = await makeScope("U");
    const other = await prisma.school.create({data: {code: `${PREFIX}U2`, name: "职责回归学校 U2"}});
    const foreign = await prisma.account.create({
        data: {
            provider: "school-local",
            providerId: localProviderId(other.code, "t9"),
            localUsername: "t9",
            name: "外校教师",
        },
    });
    await prisma.schoolMember.create({data: {schoolId: other.id, accountId: foreign.id, role: "VIEWER"}});
    // 遗留的本校空间成员关系：真实数据里常见（换校、历史名单），不能因此能加职责。
    await prisma.workspaceMember.create({data: {workspaceId: scope.classA.id, accountId: foreign.id, role: "TEACHER"}});

    const state = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    assert.ok(
        !state.teachers.some((teacher) => teacher.id === foreign.id),
        "外校本地身份即使有本校空间成员关系也不得成为候选",
    );
    failure(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: state.version, assignments: [{accountId: foreign.id, position: "HEAD_TEACHER"}],
    }), 404, "STAFF_ACCOUNT_NOT_FOUND");
    assert.deepEqual(await leaderRows(scope, "classes", scope.classA.id), [], "被拒的保存不得写入职责");
});

test("a disabled holder keeps its duty until an administrator removes it", {skip: !enabled}, async () => {
    const scope = await makeScope("V");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const applied = data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t3.account.id, position: "HEAD_TEACHER"}],
    }));
    assert.equal(applied.state, "APPLIED");

    await prisma.account.update({where: {id: scope.t3.account.id}, data: {localDisabled: true}});

    const held = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    assert.equal(held.assignments.length, 1, "停用教师不会自动失去已有职责");
    assert.equal(held.assignments[0].accountId, scope.t3.account.id);
    assert.equal(held.assignments[0].teacher.localDisabled, true);
    assert.ok(
        held.teachers.some((teacher) => teacher.id === scope.t3.account.id && teacher.localDisabled === true),
        "候选项仍需带出停用的现任教师，前端才能解释这一行",
    );

    const overview = data(await call(scope.admin.token, "GET", overviewPath(scope.school.id, "?staffActions=1")));
    const disabledTask = overview.tasks.find(
        (task) => task.code === "DISABLED_HOMEROOM" && task.classId === scope.classA.id);
    assert.ok(disabledTask, "停用的现任班主任应成为待办");
    assert.equal(disabledTask.accountId, scope.t3.account.id);
    assert.equal(disabledTask.severity, "ERROR");
    assert.equal(disabledTask.action, "OPEN_CLASS_RESPONSIBILITY");

    await prisma.account.update({where: {id: scope.t2.account.id}, data: {localDisabled: true}});
    failure(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: held.version, assignments: [
            {accountId: scope.t3.account.id, position: "HEAD_TEACHER"},
            {accountId: scope.t2.account.id, position: "CO_HEAD_TEACHER"},
        ],
    }), 404, "STAFF_ACCOUNT_NOT_FOUND");
    assert.equal((await leaderRows(scope, "classes", scope.classA.id)).length, 1, "被拒的保存不得改动职责");

    // 保留原样仍可保存：不动的停用教师不算“新选的人”。
    const kept = data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: held.version, assignments: [{accountId: scope.t3.account.id, position: "HEAD_TEACHER"}],
    }));
    assert.equal(kept.state, "APPLIED");
    assert.equal(kept.current.assignments.length, 1, "原样保存后停用教师仍保留职责");

    const refreshed = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const removed = data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: refreshed.version, assignments: [],
    }));
    assert.equal(removed.state, "APPLIED");
    assert.deepEqual(await leaderRows(scope, "classes", scope.classA.id), []);
});

test("a disabled holder survives a batch that changes other duties", {skip: !enabled}, async () => {
    // Console 的交接路径：原负责人停用后，管理员改的其实是别人的岗位，
    // 这一行只是原样带过；它必须能存，否则整批都会被 404 挡住。
    const scope = await makeScope("W");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t3.account.id, position: "HEAD_TEACHER"}],
    }));
    await prisma.account.update({where: {id: scope.t3.account.id}, data: {localDisabled: true}});

    const held = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    const assignments = [
        {accountId: scope.t3.account.id, position: "HEAD_TEACHER"},
        {accountId: scope.t1.account.id, position: "CO_HEAD_TEACHER"},
    ];
    const preview = data(await call(scope.admin.token, "POST",
        staffPath(scope.school.id, "classes", scope.classA.id) + "/preview",
        {termId: scope.term.id, expectedVersion: held.version, assignments}));
    assert.equal(preview.state, "READY");
    assert.deepEqual(preview.proposed.map((row) => [row.accountId, row.position]).sort(), assignments
        .map((row) => [row.accountId, row.position]).sort());

    const applied = data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: held.version, assignments,
    }));
    assert.equal(applied.state, "APPLIED");
    const rows = await leaderRows(scope, "classes", scope.classA.id);
    assert.deepEqual(rows.map((row) => [row.accountId, row.position]).sort(), assignments
        .map((row) => [row.accountId, row.position]).sort());
    const disabledRow = applied.current.assignments.find((row) => row.accountId === scope.t3.account.id);
    assert.equal(disabledRow.teacher.localDisabled, true, "回包仍要带出停用状态，界面才能解释这一行");
});

test("moving a disabled holder to another duty is refused without touching the table", {skip: !enabled}, async () => {
    // 界面上停用教师的岗位下拉仍可改：改成别的岗位就是“新选的停用账号”，
    // 服务端 404，且整批零写入——前端要能指出是哪一行。
    const scope = await makeScope("X");
    const base = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    data(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: base.version, assignments: [{accountId: scope.t3.account.id, position: "CO_HEAD_TEACHER"}],
    }));
    await prisma.account.update({where: {id: scope.t3.account.id}, data: {localDisabled: true}});

    const held = data(await readState(scope.admin.token, scope, "classes", scope.classA.id));
    assert.equal(held.assignments[0].position, "CO_HEAD_TEACHER");
    const moved = [{accountId: scope.t3.account.id, position: "HEAD_TEACHER"}];

    failure(await call(scope.admin.token, "POST",
        staffPath(scope.school.id, "classes", scope.classA.id) + "/preview",
        {termId: scope.term.id, expectedVersion: held.version, assignments: moved}),
    404, "STAFF_ACCOUNT_NOT_FOUND");
    failure(await putAssignments(scope.admin.token, scope, "classes", scope.classA.id, {
        version: held.version, assignments: moved,
    }), 404, "STAFF_ACCOUNT_NOT_FOUND");

    const rows = await leaderRows(scope, "classes", scope.classA.id);
    assert.equal(rows.length, 1, "被拒的保存不得改动职责");
    assert.equal(rows[0].position, "CO_HEAD_TEACHER");
});
