/**
 * 归档学期批量更正（organization-import / teacher-allocation 的归档上下文）
 * 真实 PostgreSQL + HTTP 回归。接口未落盘时明确报 pending（exit 2），不用 skip 冒充通过。
 *
 * 这件事的用途：学期已经归档，旧网页仍能在没有证明的情况下改组织与任课。
 * 现在把这类写入收进显式上下文：请求必须自己声明「我在改归档学期」（GET 用
 * query archivedCorrection=true，写入用 body archivedCorrection:true + termStatus=ARCHIVED）。
 * 只有显式上下文才允许写，而且只写点名的对象。
 *
 * 本文件钉住的语义（码以实际落盘为准）：
 *   1. 无 flag 的归档 GET → 409 ORG_IMPORT_TERM_CHANGED；无 flag 的旧 org POST →
 *      428 ARCHIVED_ORGANIZATION_REVIEW_REQUIRED；无 flag 的旧教师 POST →
 *      428 ARCHIVED_TEACHER_ACCESS_REVIEW_REQUIRED，且都零写入。
 *   2. 显式上下文：预览回显 termStatus=ARCHIVED，提交 APPLIED；写体缺 termStatus 必须拒绝。
 *   3. 同码隔离：归档学期与启用学期都有 G7/C01/MATH，更正归档学期不得动启用学期。
 *   4. 旧证明：两位管理员各自预览，后者先提交后，前者的旧版本提交 STALE 且不覆盖。
 *   5. 教师更正只认「已存在的本校普通 accountId + 该学期历史 workspaceId」的直接 ACCESS；
 *      SET 生效、REMOVE 删除明确的非特殊直接成员，且不动启用学期的同名成员关系。
 *   6. 教师更正不得建号、不得提交 username/email/PIN、不得用外校账号、不得扩到 OWNER。
 *
 * 运行（隔离库，不要指向共享 5432）：
 *   $env:DATABASE_URL='postgresql://…/archive_correction_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   node tests/archiveBatchCorrection.integration.test.js
 */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {appendFileSync} from "node:fs";
import express from "express";

import academicAdminRouter from "../routes/v2/academic-admin.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {localProviderId} from "../domain/localAccount.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const PREFIX = `AC${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const ARCHIVED_YEAR = 2096;
const ACTIVE_YEAR = 2097;
// 证据日志：沙箱里 stdout 不能重定向进文件，只有进程自己写得进去。
const evidenceLog = process.env.NPEP_TEST_LOG || null;

function note(line) {
    console.log(line);
    if (evidenceLog) appendFileSync(evidenceLog, `${line}\n`);
}

let server = null;
let origin = "";
const created = {schools: []};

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

function ok(response) {
    assert.equal(response.status >= 200 && response.status < 300, true,
        `预期成功，实际 ${response.status} ${response.body?.code || ""} ${response.body?.message || ""}`);
    assert.equal(response.body?.success, true, "响应缺少 success:true 信封");
    return response.body.data;
}

/** 精确断言拒绝：状态码 + code；失败时把实际响应打全，方便对契约。 */
function rejected(response, status, code) {
    assert.equal(response.body?.success, false, `拒绝响应仍是 success:true：${JSON.stringify(response.body).slice(0, 200)}`);
    if (status !== undefined) {
        assert.equal(response.status, status,
            `预期 ${status}，实际 ${response.status} ${response.body?.code || ""} ${response.body?.message || ""}`);
    } else {
        assert.ok(response.status >= 400 && response.status < 500,
            `预期 4xx 可读拒绝，实际 ${response.status} ${JSON.stringify(response.body).slice(0, 200)}`);
    }
    if (code !== undefined) {
        assert.equal(response.body?.code, code,
            `拒绝码不符：期望 ${code}，实际 ${response.body?.code}`);
    }
    return response.body;
}

/** 预览层的「拒绝」：要么 4xx，要么 200 但 canApply=false。 */
function refused(response, label) {
    if (response.status >= 400) return rejected(response, undefined, undefined);
    const data = ok(response);
    assert.equal(data?.canApply, false, `${label}：预期预览不可应用，实际 canApply=${data?.canApply}`);
    return data;
}

const importPath = (schoolId, query = "") => `/api/v2/admin/schools/${schoolId}/organization-import${query}`;
const allocationPath = (schoolId, query = "") => `/api/v2/admin/schools/${schoolId}/teacher-allocation${query}`;

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix) {
    const school = await prisma.school.create({data: {
        code: `${PREFIX}${suffix}`.toUpperCase(),
        name: `归档更正回归学校 ${suffix}`,
    }});
    created.schools.push(school.id);
    return school;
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

async function makeTerm(school, {status, year, semester = 1, name}) {
    return prisma.academicTerm.create({data: {schoolId: school.id, name, academicYear: year, semester, status}});
}

async function makeGrade(term, {code, name, sortOrder = 1}) {
    return prisma.grade.create({data: {termId: term.id, code, name, sortOrder}});
}

async function makeSubject(school, {code, name}) {
    return prisma.subject.create({data: {schoolId: school.id, code, name, category: "CORE"}});
}

async function makeClass(term, grade, {code, name}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive: true,
    }});
}

/**
 * 归档更正的写入体（真实 DTO）：学期、年级、班级都按既有记录点名，
 * 年级用 targetGradeId 指定，不新建年级。
 */
function orgBody(f, {requestId = randomUUID(), classCode = "C01", className = "七年级（1）班"} = {}) {
    return {
        requestId,
        termId: f.archived.id,
        termStatus: "ARCHIVED",
        archivedCorrection: true,
        targetGradeId: f.archivedGrade.id,
        declaration: {
            schoolCode: f.school.code,
            termName: f.archived.name,
            academicYear: f.archived.academicYear,
            semester: f.archived.semester,
            gradeCode: "G7",
            gradeName: "七年级",
        },
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        subjects: [{code: "MATH", name: "数学", category: "CORE"}],
        administrativeClasses: [{
            code: classCode,
            name: className,
            subjectRules: [{subjectCode: "MATH", deliveryMode: "ADMIN_CLASS", isCompulsory: true}],
            isStudentSelectable: false,
            replaceSubjectRules: true,
        }],
        courseGroups: [],
    };
}

/** 教师更正的写入体（真实 DTO）：只按 accountId + workspaceId 点名。 */
function allocationBody(f, {requestId = randomUUID(), teachers} = {}) {
    return {
        requestId,
        mode: f.authMode,
        termId: f.archived.id,
        termStatus: "ARCHIVED",
        gradeId: f.archivedGrade.id,
        archivedCorrection: true,
        teachers: teachers ?? [{
            accountId: f.teacher.id,
            access: [{workspaceId: f.archivedClass.id, operation: "SET", role: "TEACHER"}],
        }],
    };
}

async function snapshot(schoolId, termId) {
    const [grades, spaces, rules, sources] = await Promise.all([
        prisma.grade.findMany({where: {termId}, select: {code: true, name: true}, orderBy: {code: "asc"}}),
        prisma.workspace.findMany({where: {termId},
            select: {id: true, code: true, type: true, isActive: true, isStudentSelectable: true},
            orderBy: {code: "asc"}}),
        prisma.administrativeClassSubject.findMany({
            where: {administrativeClass: {termId}},
            select: {administrativeClassId: true, deliveryMode: true, isCompulsory: true},
        }),
        prisma.workspaceSourceClass.findMany({
            where: {workspace: {termId}},
            select: {workspaceId: true, administrativeClassId: true},
        }),
    ]);
    const code = new Map(spaces.map((row) => [row.id, row.code]));
    return {
        grades,
        spaces: spaces.map(({id, ...rest}) => ({...rest, id: code.get(id)})),
        rules: rules.map((row) => ({class: code.get(row.administrativeClassId),
            mode: row.deliveryMode, compulsory: row.isCompulsory}))
            .sort((a, b) => a.class.localeCompare(b.class)),
        sources: sources.map((row) => ({group: code.get(row.workspaceId),
            source: code.get(row.administrativeClassId)}))
            .sort((a, b) => `${a.group}:${a.source}`.localeCompare(`${b.group}:${b.source}`)),
    };
}

/** 旧网页的组织导入文档（与 organization-import 不是同一套 DTO）。 */
function legacyOrgDocument(f) {
    return {organization: {
        school: {code: f.school.code, name: f.school.name},
        term: {academicYear: f.archived.academicYear, semester: f.archived.semester,
            status: "ARCHIVED", name: f.archived.name},
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        subjects: [{code: "MATH", name: "数学", category: "CORE"}],
        administrativeClasses: [{code: "C01", name: "七年级（1）班", gradeCode: "G7",
            subjectRules: {MATH: {deliveryMode: "ADMIN_CLASS", isCompulsory: true}}}],
        courseGroups: [],
    }};
}

/**
 * 归档学期 + 启用学期的同名现场：两边都有 G7/C01/MATH 与同一个普通教师。
 * 「按代码定位」若漏了 termId，就会误改启用学期（用例 3 抓这个）。
 */
async function seed(suffix) {
    const school = await makeSchool(suffix);
    const admin = await makeAccount(school, {name: "归档管理员", username: `admin-${suffix}`, role: "ADMIN"});
    const other = await makeAccount(school, {name: "另一位管理员", username: `other-${suffix}`, role: "ADMIN"});
    const teacher = await makeAccount(school, {name: "普通教师", username: `teacher-${suffix}`, role: "VIEWER"});

    const archived = await makeTerm(school, {status: "ARCHIVED", year: ARCHIVED_YEAR, name: "归档学期"});
    const active = await makeTerm(school, {status: "ACTIVE", year: ACTIVE_YEAR, name: "启用学期"});

    const archivedGrade = await makeGrade(archived, {code: "G7", name: "七年级"});
    const activeGrade = await makeGrade(active, {code: "G7", name: "七年级"});
    const math = await makeSubject(school, {code: "MATH", name: "数学"});
    const archivedClass = await makeClass(archived, archivedGrade, {code: "C01", name: "七年级（1）班"});
    const activeClass = await makeClass(active, activeGrade, {code: "C01", name: "七年级（1）班"});

    await prisma.administrativeClassSubject.create({data: {administrativeClassId: archivedClass.id,
        subjectId: math.id, deliveryMode: "ADMIN_CLASS", isCompulsory: true}});
    await prisma.workspaceMember.create({data: {workspaceId: archivedClass.id, accountId: teacher.id, role: "VIEWER"}});
    await prisma.workspaceMember.create({data: {workspaceId: activeClass.id, accountId: teacher.id, role: "VIEWER"}});

    const adminToken = await tokenFor(admin);
    const catalogPath = allocationPath(school.id,
        `?termId=${archived.id}&gradeId=${archivedGrade.id}&archivedCorrection=true`);
    const catalog = ok(await call(adminToken, "GET", catalogPath));

    return {
        school, admin, other, teacher,
        archived, active, archivedGrade, activeGrade, math,
        archivedClass, activeClass,
        authMode: catalog.mode,
        adminToken,
        otherToken: await tokenFor(other),
        teacherToken: await tokenFor(teacher),
    };
}

/* ------------------------------------------------------------------ 探针 */

const PENDING = "ARCHIVE_CORRECTION_PENDING：归档更正上下文尚未落盘"
    + "（GET 需接受 archivedCorrection=true 并把选中学期标成 ARCHIVED）。";

async function probe(f) {
    const response = await call(f.adminToken, "GET",
        importPath(f.school.id, `?termId=${f.archived.id}&archivedCorrection=true`));
    if (response.status >= 500) {
        throw new Error(`organization-import GET 返回 ${response.status}：${JSON.stringify(response.body).slice(0, 300)}`);
    }
    if (response.status !== 200) return false;
    const data = response.body?.data;
    const selected = (data?.terms ?? []).find((term) => term.id === data?.termId);
    return selected?.status === "ARCHIVED";
}

/* ------------------------------------------------------------------ 用例 */

const steps = [];
function step(label, fn) {
    steps.push({label, fn});
}

step("无证明的归档读写都必须是可读拒绝，且零写入", async (f) => {
    const read = await call(f.adminToken, "GET", importPath(f.school.id, `?termId=${f.archived.id}`));
    rejected(read, 409, "ORG_IMPORT_TERM_CHANGED");

    const before = await snapshot(f.school.id, f.archived.id);
    const legacyOrg = await call(f.adminToken, "POST", "/api/v2/admin/organization/import", legacyOrgDocument(f));
    rejected(legacyOrg, 428, "ARCHIVED_ORGANIZATION_REVIEW_REQUIRED");

    const legacyTeacher = await call(f.adminToken, "POST", "/api/v2/admin/workspace-memberships/import", {
        schoolId: f.school.id,
        termId: f.archived.id,
        assignmentPlan: {assignments: [{email: "legacy@example.test", role: "TEACHER", workspaceCodes: ["C01"]}]},
    });
    rejected(legacyTeacher, 428, "ARCHIVED_TEACHER_ACCESS_REVIEW_REQUIRED");

    assert.deepEqual(await snapshot(f.school.id, f.archived.id), before, "无证明的写入不得改任何行");
});

step("显式归档上下文：预览回显 ARCHIVED，写体缺 termStatus 就拒绝", async (f) => {
    const before = await snapshot(f.school.id, f.archived.id);
    const preview = ok(await call(f.adminToken, "POST",
        importPath(f.school.id, `/preview?termId=${f.archived.id}&archivedCorrection=true`), orgBody(f)));
    assert.equal(preview.termStatus, "ARCHIVED", "预览应回显归档学期");
    assert.equal(typeof preview.version, "string");
    assert.ok(Array.isArray(preview.evidence) && preview.evidence.length > 0, "预览应带证据");

    const missing = orgBody(f);
    delete missing.termStatus;
    rejected(await call(f.adminToken, "POST",
        importPath(f.school.id, `/preview?termId=${f.archived.id}&archivedCorrection=true`), missing),
    422, "ORG_IMPORT_TARGET_INVALID");

    assert.deepEqual(await snapshot(f.school.id, f.archived.id), before, "缺字段的预览不得写");
});

step("同码隔离：更正归档学期不得动启用学期的同名年级/班/学科", async (f) => {
    const activeBefore = await snapshot(f.school.id, f.active.id);
    const body = orgBody(f, {classCode: "C02", className: "七年级（2）班"});
    const preview = ok(await call(f.adminToken, "POST",
        importPath(f.school.id, `/preview?termId=${f.archived.id}&archivedCorrection=true`), body));
    assert.equal(preview.termStatus, "ARCHIVED", "预览应回显归档学期");
    assert.equal(preview.canApply, true, `预览应可应用：${JSON.stringify(preview.changes).slice(0, 300)}`);

    const committed = ok(await call(f.adminToken, "POST",
        importPath(f.school.id, `?termId=${f.archived.id}&archivedCorrection=true`),
        {...body, expectedVersion: preview.version, expectedEvidence: preview.evidence}));
    assert.equal(committed.state, "APPLIED", `提交状态：${committed.state}`);

    const added = await prisma.workspace.findFirst({where: {termId: f.archived.id, code: "C02"}});
    assert.ok(added, "归档学期应新增 C02");
    assert.deepEqual(await snapshot(f.school.id, f.active.id), activeBefore,
        "启用学期被归档更正误改（代码定位漏了 termId）");
});

step("旧证明：别人先提交后，用旧版本的提交是 STALE 且不覆盖", async (f) => {
    const mine = orgBody(f, {classCode: "C03", className: "先到者的名字"});
    const theirs = orgBody(f, {classCode: "C03", className: "后来者的名字"});
    const minePreview = ok(await call(f.adminToken, "POST",
        importPath(f.school.id, `/preview?termId=${f.archived.id}&archivedCorrection=true`), mine));
    const theirsPreview = ok(await call(f.otherToken, "POST",
        importPath(f.school.id, `/preview?termId=${f.archived.id}&archivedCorrection=true`), theirs));
    ok(await call(f.otherToken, "POST",
        importPath(f.school.id, `?termId=${f.archived.id}&archivedCorrection=true`),
        {...theirs, expectedVersion: theirsPreview.version, expectedEvidence: theirsPreview.evidence}));

    const before = await snapshot(f.school.id, f.archived.id);
    const late = await call(f.adminToken, "POST",
        importPath(f.school.id, `?termId=${f.archived.id}&archivedCorrection=true`),
        {...mine, expectedVersion: minePreview.version, expectedEvidence: minePreview.evidence});
    const data = ok(late);
    assert.equal(data.state, "STALE", `陈旧提交应回 data.state=STALE，实际 ${data.state}`);
    assert.ok(Array.isArray(data.changedKeys) && data.changedKeys.includes("class:C03"),
        `陈旧提交应点名变化键：${JSON.stringify(data.changedKeys)}`);
    assert.deepEqual(await snapshot(f.school.id, f.archived.id), before, "陈旧提交不得写");
    const kept = await prisma.workspace.findFirst({where: {termId: f.archived.id, code: "C03"}});
    assert.equal(kept.name, "后来者的名字", "陈旧提交覆盖了别人的新名字");
});

step("教师更正：只认已有本校账号与历史 workspace 的直接 ACCESS", async (f) => {
    const set = allocationBody(f);
    const preview = ok(await call(f.adminToken, "POST",
        allocationPath(f.school.id, `/preview?termId=${f.archived.id}&gradeId=${f.archivedGrade.id}&archivedCorrection=true`), set));
    assert.equal(preview.canApply, true, `教师预览应可应用：${JSON.stringify(preview).slice(0, 300)}`);
    const committed = ok(await call(f.adminToken, "POST",
        allocationPath(f.school.id, `?termId=${f.archived.id}&gradeId=${f.archivedGrade.id}&archivedCorrection=true`),
        {...set, expectedVersion: preview.version, expectedEvidence: preview.evidence}));
    assert.equal(committed.state, "APPLIED", `教师提交状态：${committed.state}`);
    const member = await prisma.workspaceMember.findFirst({
        where: {workspaceId: f.archivedClass.id, accountId: f.teacher.id}, select: {role: true},
    });
    assert.equal(member.role, "TEACHER", "直接 ACCESS 未生效");

    const activeMemberBefore = await prisma.workspaceMember.findFirst({
        where: {workspaceId: f.activeClass.id, accountId: f.teacher.id}, select: {role: true},
    });
    const remove = allocationBody(f, {teachers: [{accountId: f.teacher.id,
        access: [{workspaceId: f.archivedClass.id, operation: "REMOVE"}]}]});
    const removePreview = ok(await call(f.adminToken, "POST",
        allocationPath(f.school.id, `/preview?termId=${f.archived.id}&gradeId=${f.archivedGrade.id}&archivedCorrection=true`), remove));
    ok(await call(f.adminToken, "POST",
        allocationPath(f.school.id, `?termId=${f.archived.id}&gradeId=${f.archivedGrade.id}&archivedCorrection=true`),
        {...remove, expectedVersion: removePreview.version, expectedEvidence: removePreview.evidence}));
    const removed = await prisma.workspaceMember.findFirst({
        where: {workspaceId: f.archivedClass.id, accountId: f.teacher.id},
    });
    assert.equal(removed, null, "REMOVE 应删除这条明确的直接成员");
    assert.deepEqual(await prisma.workspaceMember.findFirst({
        where: {workspaceId: f.activeClass.id, accountId: f.teacher.id}, select: {role: true},
    }), activeMemberBefore, "启用学期的成员关系被误改");
});

step("教师更正不得建号、不得带 username/email/PIN、不得扩到 OWNER", async (f) => {
    const previewPath = allocationPath(f.school.id,
        `/preview?termId=${f.archived.id}&gradeId=${f.archivedGrade.id}&archivedCorrection=true`);
    const accountCount = () => prisma.account.count({where: {localUsername: {contains: PREFIX.toLowerCase()}}});
    const before = await accountCount();

    for (const extra of [{username: `new-${f.school.code}`.toLowerCase()}, {email: "new@example.test"}, {pin: "123456"}]) {
        const data = refused(await call(f.adminToken, "POST", previewPath, allocationBody(f, {teachers: [{
            accountId: f.teacher.id,
            access: [{workspaceId: f.archivedClass.id, operation: "SET", role: "TEACHER"}],
            ...extra,
        }]})), `${Object.keys(extra)[0]} 不应被受理`);
        assert.match(JSON.stringify(data), /不受理新账号|accountId/, "拒绝说明应指向「只认已存在账号」");
    }
    assert.equal(await accountCount(), before, "不允许借归档更正建号");

    const foreignSchool = await makeSchool("X");
    const foreign = await makeAccount(foreignSchool, {name: "外校教师", username: `foreign-${f.school.code}`, role: null});
    refused(await call(f.adminToken, "POST", previewPath, allocationBody(f, {teachers: [{
        accountId: foreign.id,
        access: [{workspaceId: f.archivedClass.id, operation: "SET", role: "TEACHER"}],
    }]})), "外校账号不应被受理");

    const owner = refused(await call(f.adminToken, "POST", previewPath, allocationBody(f, {teachers: [{
        accountId: f.teacher.id,
        access: [{workspaceId: f.archivedClass.id, operation: "SET", role: "OWNER"}],
    }]})), "OWNER 角色不应被受理");
    assert.match(JSON.stringify(owner), /角色|role/, "拒绝说明应指向角色");

    refused(await call(f.adminToken, "POST", previewPath, allocationBody(f, {teachers: [{
        accountId: f.teacher.id,
        access: [{workspaceId: f.activeClass.id, operation: "SET", role: "TEACHER"}],
    }]})), "启用学期的 workspaceId 不能当历史目标");
});

step("回执：本人可读、别人 404；教师旧版本提交 STALE 且不落回执", async (f) => {
    // 组织侧：提交后拿到的是「本人那次提交」的原载荷，别人拿不到。
    const seen = orgBody(f, {classCode: "C05", className: "七年级（5）班"});
    const seenPreview = ok(await call(f.adminToken, "POST",
        importPath(f.school.id, `/preview?termId=${f.archived.id}&archivedCorrection=true`), seen));
    const seenDone = ok(await call(f.adminToken, "POST",
        importPath(f.school.id, `?termId=${f.archived.id}&archivedCorrection=true`),
        {...seen, expectedVersion: seenPreview.version, expectedEvidence: seenPreview.evidence}));
    assert.equal(seenDone.state, "APPLIED", `组织提交状态：${seenDone.state}`);

    const mine = ok(await call(f.adminToken, "GET", importPath(f.school.id, `/receipts/${seen.requestId}`)));
    assert.equal(mine.requestId, seen.requestId, "本人应能读回自己的导入回执");
    assert.equal(mine.termId, f.archived.id, "回执应保留目标学期");
    assert.equal(mine.termStatus, "ARCHIVED", "回执应保留归档学期状态");
    rejected(await call(f.otherToken, "GET", importPath(f.school.id, `/receipts/${seen.requestId}`)),
        404, "ORG_IMPORT_RECEIPT_NOT_FOUND");

    // 教师侧：我的预览被别人的提交作废后，旧版本提交只能 STALE，且不产生回执。
    const previewPath = allocationPath(f.school.id,
        `/preview?termId=${f.archived.id}&gradeId=${f.archivedGrade.id}&archivedCorrection=true`);
    const commitPath = allocationPath(f.school.id,
        `?termId=${f.archived.id}&gradeId=${f.archivedGrade.id}&archivedCorrection=true`);
    const target = allocationBody(f, {teachers: [{accountId: f.teacher.id,
        access: [{workspaceId: f.archivedClass.id, operation: "SET", role: "ASSISTANT"}]}]});
    const minePreview = ok(await call(f.adminToken, "POST", previewPath, target));

    const theirs = allocationBody(f, {teachers: [{accountId: f.teacher.id,
        access: [{workspaceId: f.archivedClass.id, operation: "SET", role: "TEACHER"}]}]});
    const theirsPreview = ok(await call(f.otherToken, "POST", previewPath, theirs));
    ok(await call(f.otherToken, "POST", commitPath,
        {...theirs, expectedVersion: theirsPreview.version, expectedEvidence: theirsPreview.evidence}));

    const stale = ok(await call(f.adminToken, "POST", commitPath,
        {...target, expectedVersion: minePreview.version, expectedEvidence: minePreview.evidence}));
    assert.equal(stale.state, "STALE", `陈旧教师提交应 STALE，实际 ${stale.state}`);
    assert.ok(Array.isArray(stale.changedKeys) && stale.changedKeys.length > 0,
        `陈旧教师提交应点名变化键：${JSON.stringify(stale.changedKeys)}`);
    rejected(await call(f.adminToken, "GET", allocationPath(f.school.id, `/receipts/${target.requestId}`)),
        404, "TEACHER_ALLOCATION_RECEIPT_NOT_FOUND");
    assert.equal(await prisma.schoolTeacherAllocationReceipt.count({where: {requestId: target.requestId}}), 0,
        "STALE 提交不应落回执");

    const kept = await prisma.workspaceMember.findFirst({
        where: {workspaceId: f.archivedClass.id, accountId: f.teacher.id}, select: {role: true},
    });
    assert.equal(kept.role, "TEACHER", "陈旧提交不得覆盖别人刚写的角色");
});

/* ------------------------------------------------------------------- 运行 */

async function cleanup() {
    for (const schoolId of created.schools) {
        await prisma.school.delete({where: {id: schoolId}}).catch(() => {});
    }
}

async function main() {
    if (!enabled) {
        console.log("skip: 需要 RUN_DATABASE_TESTS=true 与隔离数据库");
        return;
    }

    const app = express();
    app.use(express.json({limit: "8mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use(errorHandler);
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;

    let failures = 0;
    let passed = 0;
    try {
        const fixtures = await seed("A");
        if (!(await probe(fixtures))) {
            console.error(PENDING);
            process.exitCode = 2;
            return;
        }
        for (const {label, fn} of steps) {
            try {
                await fn(fixtures);
                passed += 1;
                note(`ok - ${label}`);
            } catch (error) {
                failures += 1;
                note(`not ok - ${label}`);
                note(String(error?.stack || error));
            }
        }
        note(`# passed ${passed} / ${steps.length}`);
        process.exitCode = failures === 0 ? 0 : 1;
    } finally {
        await cleanup();
        await prisma.$disconnect();
        if (server) await new Promise((resolve) => server.close(resolve));
    }
}

main().catch((error) => {
    console.error(String(error?.stack || error));
    process.exitCode = 1;
});
