/**
 * 全校岗位联动规则与师资核对
 * （/api/v2/admin/schools/:schoolId/staff-responsibility-policy）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 这个入口和旧网页的整包保存是两条路：
 *   GET    ?termId=可选      目标学期的规则、学期清单、范围版本、师资提醒
 *   POST   /preview          只改明确字段，回 READY/STALE + 新增/消失提醒 + 版本
 *   PUT    根地址            同 payload + previewVersion + requestId，回 APPLIED/STALE + 回执
 *   GET    /receipts/:id     本人能读回同一份回执
 *   旧网页 PUT 整包          没有预览依据时必须 409 STAFF_POLICY_REVIEW_REQUIRED
 *
 * 要钉住的事：
 *   1. 默认学期 / 指定学期 / 没有启用学期三种读法都能办规则；学期清单永远给全。
 *   2. 提醒域沿用既有诊断：任课、班主任（含副职）、年级组长；成员身份不等于任课；
 *      停用教学空间里的任课不能把提醒消掉；多主讲、缺岗、停用账号的提醒要保留。
 *   3. 提交证明只绑定「所选学期 + 本次改的字段 + 这些字段的新增/消失提醒」：
 *      异字段并发都能成；同字段第二个必须 STALE 且整次零写入。
 *   4. 学期或证据变了要重新预览；旧预览提交只能 STALE。
 *   5. 回执按学校与本人；别的管理员、别的学校都读不到。
 *   6. 规则本身不产生权限副作用（教师入口的成员/角色投影不变）。
 *
 * 运行（隔离库，绝不要指向共享 5432 上的开发库）：
 *   psql "<admin url>" -c 'CREATE DATABASE npclassworks_test_staffpolicy OWNER classworks_debug'
 *   psql "<db url>" -f .artifacts/staff-policy/apply.sql
 *   psql "<db url>" -c 'GRANT USAGE ON SCHEMA public TO classworks_debug; GRANT ALL ON ALL TABLES IN SCHEMA public TO classworks_debug; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO classworks_debug;'
 *   $env:DATABASE_URL='postgresql://…/npclassworks_test_staffpolicy'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   node tests/staffResponsibilityPolicy.integration.test.js
 *
 * 路由还没挂载时：本文件打印 `STAFF_POLICY_ROUTES_PENDING` 并 exit 2，不用 skip 冒充通过。
 * 只想验证夹具能不能建库：STAFF_POLICY_SEED_ONLY=true。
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

const enabled = process.env.RUN_DATABASE_TESTS === "true";
if (!enabled) {
    console.log("skip: 需要 RUN_DATABASE_TESTS=true 与隔离数据库");
    process.exit(0);
}

const PREFIX = `SP${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;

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

const policyPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/staff-responsibility-policy`;
const previewPath = (schoolId) => `${policyPath(schoolId)}/preview`;
const receiptPath = (schoolId, requestId) => `${policyPath(schoolId)}/receipts/${requestId}`;
const workspacesPath = "/api/v2/me/workspaces";

function query(params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
    const text = search.toString();
    return text ? `?${text}` : "";
}

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix) {
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`, name: `岗位联动规则 ${suffix}`}});
}

async function makeAccount(school, {name, username, role = "VIEWER", localDisabled = false}) {
    const normalized = username.toLowerCase();
    const account = await prisma.account.create({data: {
        provider: "school-local",
        providerId: localProviderId(school.code, normalized),
        localUsername: normalized,
        name,
        localDisabled,
    }});
    if (role) await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
    return account;
}

async function tokenFor(account) {
    return (await generateTokenPair(account)).accessToken;
}

async function makeTerm(school, {status, year, name = "秋季学期"}) {
    return prisma.academicTerm.create({data: {schoolId: school.id, name, academicYear: year, semester: 2, status}});
}

async function makeGrade(term, {code = "G7", name = "初一"} = {}) {
    return prisma.grade.create({data: {termId: term.id, code, name}});
}

async function makeClass(term, grade, {code, name, isActive = true}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive,
    }});
}

async function makeGroup(term, grade, subject, {code = "A1", name = "初一数学 A1"} = {}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, subjectId: subject.id,
        code, name, type: "COURSE_GROUP", isActive: true, isStudentSelectable: true,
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
 * 夹具刻意把每种提醒都摆出来（默认三条规则都是 true，所以一读就有提醒）：
 *   teach7      在 C1–C7 任课、同时当 C8 班主任 → 任课满足规则，不该有班主任提醒
 *   deputyOk    C6 副班主任 + C2 任课 → 副职同规则，也不该有提醒
 *   deputyOnly  C5 副班主任、没有任课 → 副职缺任课要提醒
 *   homeroomOnly C4 班主任，只有成员身份没有任课；另在「停用班」有任课
 *               → 成员身份与停用空间的任课都不能消掉提醒
 *   gradeNoTeach 年级组长、没有任课 → 年级组长提醒
 *   disabledHm  C3 班主任，账号被停用 → 提醒仍保留（不因账号停用而消失）
 *   memberOnly  C2 的普通成员，没有岗位也没有任课 → 不该产生任何提醒
 *   C1          没有班主任 → 缺岗提醒（accountId 为 null）
 *   group A1    两个主讲同时存在 → 独立的多主讲提醒
 *   classOff    停用教学空间（isActive=false），homeroomOnly 在里面有任课
 */
async function seed() {
    const school = await makeSchool("A");
    const other = await makeSchool("B");

    const admin = await makeAccount(school, {name: "学校管理员", username: `admin-${PREFIX}`, role: "ADMIN"});
    const admin2 = await makeAccount(school, {name: "另一位管理员", username: `admin2-${PREFIX}`, role: "ADMIN"});
    const viewer = await makeAccount(school, {name: "只读成员", username: `viewer-${PREFIX}`, role: "VIEWER"});
    const otherAdmin = await makeAccount(other, {name: "外校管理员", username: `other-${PREFIX}`, role: "ADMIN"});

    const teach7 = await makeAccount(school, {name: "任课七班", username: `teach7-${PREFIX}`});
    const deputyOk = await makeAccount(school, {name: "副班主任甲", username: `deputy-${PREFIX}`});
    const deputyOnly = await makeAccount(school, {name: "副班主任乙", username: `deputy2-${PREFIX}`});
    const homeroomOnly = await makeAccount(school, {name: "只当班主任", username: `hm-${PREFIX}`});
    const gradeNoTeach = await makeAccount(school, {name: "年级组长", username: `gl-${PREFIX}`});
    const disabledHm = await makeAccount(school, {name: "停用班主任", username: `dis-${PREFIX}`, localDisabled: true});
    const memberOnly = await makeAccount(school, {name: "普通成员", username: `mem-${PREFIX}`});
    const multiA = await makeAccount(school, {name: "主讲甲", username: `multi1-${PREFIX}`});
    const multiB = await makeAccount(school, {name: "主讲乙", username: `multi2-${PREFIX}`});

    const past = await makeTerm(school, {status: "ARCHIVED", year: 2097});
    const draft = await makeTerm(school, {status: "DRAFT", year: 2098});
    const active = await makeTerm(school, {status: "ACTIVE", year: 2099});

    const gradePast = await makeGrade(past);
    const gradeActive = await makeGrade(active);

    const math = await prisma.subject.create({data: {schoolId: school.id, code: "MATH", name: "数学"}});
    const physics = await prisma.subject.create({data: {schoolId: school.id, code: "PHY", name: "物理"}});

    const classes = {};
    for (let index = 1; index <= 8; index += 1) {
        classes[`c${index}`] = await makeClass(active, gradeActive, {
            code: `C0${index}`, name: `初一（0${index}）班`,
        });
    }
    const classOff = await makeClass(active, gradeActive, {code: "C09", name: "初一（09）班", isActive: false});
    const classPast = await makeClass(past, gradePast, {code: "C71", name: "初一（1）班"});

    // C1–C7 任课，C8 当班主任：任课跨班一律算满足。
    for (let index = 1; index <= 7; index += 1) {
        await makeAssignment(classes[`c${index}`], math, teach7);
    }
    await makeClassLeader(classes.c8, teach7);

    // 副职两例：满足规则 / 缺任课。
    await makeClassLeader(classes.c6, deputyOk, "CO_HEAD_TEACHER");
    await makeAssignment(classes.c2, math, deputyOk);
    await makeClassLeader(classes.c5, deputyOnly, "CO_HEAD_TEACHER");

    // 只有成员身份、另在停用空间任课：两种「像任课」的情况都不该满足规则。
    await makeClassLeader(classes.c4, homeroomOnly);
    await makeMember(classes.c4, homeroomOnly, "TEACHER");
    await makeAssignment(classOff, math, homeroomOnly);

    // 年级组长没有任课。
    await makeGradeLeader(gradeActive, gradeNoTeach);

    // 账号停用的班主任。
    await makeClassLeader(classes.c3, disabledHm);

    // 普通成员：不该产生任何提醒。
    await makeMember(classes.c2, memberOnly, "VIEWER");

    // 独立的多主讲：一个教学班里两位 PRIMARY。
    const group = await makeGroup(active, gradeActive, math, {code: "A1", name: "初一数学 A1"});
    await prisma.workspaceSourceClass.create({data: {workspaceId: group.id, administrativeClassId: classes.c1.id}});
    await makeAssignment(group, math, multiA);
    await makeAssignment(group, math, multiB);

    // 另一个学期也放一个班，用来验证学期切换后的提醒与范围版本。
    await makeClassLeader(classPast, teach7);

    return {
        school, other, admin, admin2, viewer, otherAdmin,
        teach7, deputyOk, deputyOnly, homeroomOnly, gradeNoTeach, disabledHm, memberOnly, multiA, multiB,
        past, draft, active, gradePast, gradeActive, math, physics, classes, classOff, classPast, group,
        adminToken: await tokenFor(admin),
        admin2Token: await tokenFor(admin2),
        viewerToken: await tokenFor(viewer),
        otherToken: await tokenFor(otherAdmin),
        teachToken: await tokenFor(teach7),
    };
}

/* ------------------------------------------------------------ 断言小工具 */

const ACTIONS = new Set(["TEACHING", "CLASS_STAFF", "GRADE_STAFF"]);

function checkIssueShape(issues, label) {
    assert.ok(Array.isArray(issues), `${label}：issues 不是数组`);
    const keys = new Set();
    for (const issue of issues) {
        assert.equal(typeof issue.key, "string", `${label}：issue 缺少 key`);
        assert.ok(issue.key.length > 0, `${label}：issue.key 为空`);
        assert.ok(!keys.has(issue.key), `${label}：issue.key 重复 ${issue.key}`);
        keys.add(issue.key);
        assert.equal(typeof issue.code, "string", `${label}：${issue.key} 缺少 code`);
        assert.match(issue.code, /^[A-Z][A-Z0-9_]*$/, `${label}：${issue.key} 的 code 不像诊断码 ${issue.code}`);
        assert.equal(typeof issue.severity, "string", `${label}：${issue.key} 缺少 severity`);
        assert.equal(typeof issue.message, "string", `${label}：${issue.key} 缺少 message`);
        assert.ok(issue.message.length > 0, `${label}：${issue.key} 的 message 为空`);
        assert.ok(ACTIONS.has(issue.action), `${label}：${issue.key} 的 action 不在约定枚举里 ${issue.action}`);
        for (const field of ["gradeId", "gradeName", "classId", "className", "accountId", "teacherName", "teacherLabel"]) {
            assert.ok(field in issue, `${label}：${issue.key} 缺少字段 ${field}`);
            assert.ok(issue[field] === null || typeof issue[field] === "string",
                `${label}：${issue.key} 的 ${field} 既不是 null 也不是字符串`);
        }
    }
    return issues;
}

function match(issues, predicate) {
    return issues.filter(predicate);
}

function assertPresent(issues, predicate, label) {
    const hit = match(issues, predicate);
    assert.ok(hit.length > 0, `${label}：没有对应提醒。现有提醒：${JSON.stringify(issues).slice(0, 900)}`);
    return hit;
}

function assertAbsent(issues, predicate, label) {
    const hit = match(issues, predicate);
    assert.equal(hit.length, 0, `${label}：不该出现提醒。命中：${JSON.stringify(hit).slice(0, 600)}`);
}

function checkPage(page, label) {
    assert.equal(typeof page.schoolId, "string", `${label}：缺少 schoolId`);
    assert.ok(page.policies && typeof page.policies === "object", `${label}：缺少 policies`);
    for (const key of ["gradeLeaderMustBeHomeroom", "gradeLeaderMustTeach", "homeroomMustTeach"]) {
        assert.equal(typeof page.policies[key], "boolean", `${label}：policies.${key} 不是布尔`);
    }
    assert.ok(Array.isArray(page.terms), `${label}：terms 不是数组`);
    for (const term of page.terms) {
        for (const key of ["id", "name", "status", "academicYear", "semester"]) {
            assert.ok(key in term, `${label}：terms 行缺少 ${key}`);
        }
    }
    if (page.term !== null) {
        for (const key of ["id", "name", "status", "academicYear", "semester"]) {
            assert.ok(key in page.term, `${label}：term 缺少 ${key}`);
        }
    }
    assert.equal(typeof page.scopeVersion, "string", `${label}：缺少 scopeVersion`);
    assert.match(page.scopeVersion, /^[0-9a-f]{64}$/, `${label}：scopeVersion 不是 64 位 hex`);
    checkIssueShape(page.issues, label);
    return page;
}

/* --------------------------------------------------------------- runner */

let failures = 0;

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

function withBody(response) {
    return (error) => {
        error.detail = response.body;
        return error;
    };
}

/* ------------------------------------------------------------- 规则写入 */

function changeBody(page, changes, {termId = page.term?.id ?? null} = {}) {
    const expected = {};
    for (const key of Object.keys(changes)) expected[key] = page.policies[key];
    return {termId, scopeVersion: page.scopeVersion, changes, expected};
}

async function readPage(f, termId, token) {
    return call(token ?? f.adminToken, "GET", `${policyPath(f.school.id)}${query({termId})}`);
}

async function preview(f, body, token) {
    return call(token ?? f.adminToken, "POST", previewPath(f.school.id), body);
}

async function commit(f, body, {previewVersion, requestId = randomUUID(), token} = {}) {
    return call(token ?? f.adminToken, "PUT", policyPath(f.school.id),
        {...body, previewVersion, requestId});
}

/* ------------------------------------------------------------------ main */

async function main() {
    const app = express();
    app.use(express.json({limit: "2mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use("/api/v2/me", academicMeRouter);
    app.use(errorHandler);
    server = app.listen(0);
    origin = `http://127.0.0.1:${server.address().port}`;

    const f = await seed();

    if (process.env.STAFF_POLICY_SEED_ONLY === "true") {
        console.log("SEED OK " + JSON.stringify({
            school: f.school.id,
            terms: {past: f.past.id, draft: f.draft.id, active: f.active.id},
            classes: Object.fromEntries(Object.entries(f.classes).map(([key, row]) => [key, row.id])),
        }));
        return;
    }

    /* 路由探针：还没挂载就明确报出来，不 skip。 */
    const probe = await readPage(f, null);
    if (typeof probe.body === "string" || probe.status === 404) {
        console.error("STAFF_POLICY_ROUTES_PENDING: 岗位联动规则接口尚未挂载。");
        console.error("  期望：GET/PUT " + policyPath(":schoolId"));
        console.error("  以及：POST " + previewPath(":schoolId") + "、GET " + receiptPath(":schoolId", ":requestId"));
        console.error("  探针实际返回：" + String(JSON.stringify(probe.body)).slice(0, 300));
        process.exitCode = 2;
        return;
    }
    if (probe.status >= 500) {
        throw new Error(`规则 GET 直接 5xx：${probe.status} ${String(JSON.stringify(probe.body)).slice(0, 500)}`);
    }

    await step("默认学期：给规则、学期清单、范围版本和沿用诊断域的提醒", async () => {
        const response = await readPage(f, null);
        const page = checkPage(ok(response, "默认学期规则"), "默认学期");
        assert.equal(page.schoolId, f.school.id, "默认学期页的 schoolId 不对");
        assert.equal(page.term?.id, f.active.id, `默认学期应是当前启用学期，实际 ${page.term?.id}`);
        assert.equal(page.term?.status, "ACTIVE", "默认学期状态不是 ACTIVE");
        const ids = page.terms.map((term) => term.id).sort();
        assert.deepEqual(ids, [f.past.id, f.draft.id, f.active.id].sort(), "学期清单没有给全");
        assert.equal(page.policies.homeroomMustTeach, true, "默认 homeroomMustTeach 应为 true");

        const issues = page.issues;
        // 任课跨班满足班主任规则：teach7 在 C1–C7 任课、C8 当班主任，不该被提醒。
        assertAbsent(issues, (row) => row.code === "HOMEROOM_NOT_TEACHING" && row.accountId === f.teach7.id,
            "七班任课应满足八班班主任规则");
        // 副职同规则：满足的不报，不满足的报。
        assertAbsent(issues, (row) => row.accountId === f.deputyOk.id, "副班主任已有任课不该被提醒");
        assertPresent(issues, (row) => row.code === "HOMEROOM_NOT_TEACHING" && row.accountId === f.deputyOnly.id,
            "副班主任缺任课应有提醒");
        // 成员身份不等于任课；停用空间的任课也不等于任课。
        assertPresent(issues, (row) => row.code === "HOMEROOM_NOT_TEACHING" && row.accountId === f.homeroomOnly.id,
            "只有成员身份 + 停用空间任课的班主任仍应被提醒");
        // 年级组长两条规则同时命中同一位教师。
        assertPresent(issues, (row) => row.code === "GRADE_LEADER_NOT_TEACHING" && row.accountId === f.gradeNoTeach.id,
            "年级组长缺任课应有提醒");
        assertPresent(issues, (row) => row.code === "GRADE_LEADER_NOT_HOMEROOM" && row.accountId === f.gradeNoTeach.id,
            "年级组长没当班主任应有提醒");
        // 停用账号不消提醒。
        assertPresent(issues, (row) => row.code === "DISABLED_HOMEROOM" && row.accountId === f.disabledHm.id,
            "账号停用的班主任提醒不该消失");
        assertPresent(issues, (row) => row.code === "HOMEROOM_NOT_TEACHING" && row.accountId === f.disabledHm.id,
            "停用账号的班主任缺任课仍要提醒");
        // 缺岗：C1 没有班主任，accountId 为 null。
        assertPresent(issues, (row) => row.code === "CLASS_WITHOUT_HOMEROOM" && row.classId === f.classes.c1.id,
            "没有班主任的班应有缺岗提醒");
        // 多主讲属于教学班任课域，不在岗位联动规则的提醒里（实测确认，报告里单独说明）。
        assertAbsent(issues, (row) => row.code === "MULTIPLE_PRIMARY_TEACHERS", "岗位规则域不该出多主讲提醒");
        // 普通成员不该产生提醒。
        assertAbsent(issues, (row) => row.accountId === f.memberOnly.id, "普通成员不该产生提醒");
        note(`       提醒 ${issues.length} 条，码：${[...new Set(issues.map((row) => row.code))].sort().join(",")}`);
    });

    await step("指定学期：按 id 读历史学期，范围版本与默认学期不同", async () => {
        const current = checkPage(ok(await readPage(f, null), "默认学期"), "默认学期");
        const past = checkPage(ok(await readPage(f, f.past.id), "历史学期规则"), "历史学期");
        assert.equal(past.term?.id, f.past.id, "指定 termId 没生效");
        assert.equal(past.term?.status, "ARCHIVED", "历史学期状态不对");
        assert.notEqual(past.scopeVersion, current.scopeVersion, "不同学期的 scopeVersion 不该相同");
        assert.equal(past.policies.homeroomMustTeach, current.policies.homeroomMustTeach, "规则是全校的，不该按学期变");
        assert.deepEqual(past.terms.map((row) => row.id).sort(), current.terms.map((row) => row.id).sort(),
            "学期清单不该随查询变化");
        assertAbsent(past.issues, (row) => row.classId === f.classes.c1.id, "历史学期不该出现本期班的提醒");
    });

    await step("没有启用学期：term 为 null，但规则仍可读可办", async () => {
        await prisma.academicTerm.update({where: {id: f.active.id}, data: {status: "ARCHIVED"}});
        try {
            const page = checkPage(ok(await readPage(f, null), "无启用学期"), "无启用学期");
            assert.equal(page.term, null, "没有启用学期时 term 应为 null");
            assert.ok(page.terms.length >= 3, "没有启用学期时仍要给学期清单");
            assert.equal(typeof page.scopeVersion, "string", "没有启用学期时也要给范围版本");

            const body = changeBody(page, {homeroomMustTeach: false}, {termId: null});
            const previewed = ok(await preview(f, body), "无启用学期预览");
            assert.equal(previewed.state, "READY", `无启用学期预览应 READY，实际 ${previewed.state}`);
        } finally {
            await prisma.academicTerm.update({where: {id: f.active.id}, data: {status: "ACTIVE"}});
        }
    });

    await step("预览 → 提交 APPLIED + 回执；本人可读，他人与别校读不到", async () => {
        const page = checkPage(ok(await readPage(f, null), "默认学期"), "默认学期");
        const body = changeBody(page, {homeroomMustTeach: false});
        const previewed = ok(await preview(f, body), "预览");
        assert.equal(previewed.state, "READY", `预览应 READY，实际 ${previewed.state}`);
        assert.equal(typeof previewed.version, "string", "预览没给版本");
        assert.deepEqual(previewed.changedFields, ["homeroomMustTeach"], "changedFields 不对");
        assert.ok(Array.isArray(previewed.added) && Array.isArray(previewed.removed), "added/removed 必须是数组");
        // 关掉一条规则只会让提醒消失，不会凭空新增。
        assert.equal(previewed.added.length, 0, `关规则不该新增提醒：${JSON.stringify(previewed.added).slice(0, 600)}`);
        assert.ok(previewed.removed.length > 0, "关掉班主任任课规则后应有提醒消失");
        checkIssueShape(previewed.added, "预览 added");
        checkIssueShape(previewed.removed, "预览 removed");
        assert.equal(previewed.current.policies.homeroomMustTeach, true, "预览不该提前写库");

        const requestId = randomUUID();
        const applied = ok(await commit(f, body, {previewVersion: previewed.version, requestId}), "提交");
        assert.equal(applied.state, "APPLIED", `提交应 APPLIED，实际 ${applied.state}`);
        assert.deepEqual(applied.changedFields, ["homeroomMustTeach"], "提交的 changedFields 不对");
        assert.equal(applied.current.policies.homeroomMustTeach, false, "规则没真正写入");
        assert.ok(applied.receipt, "APPLIED 应该给回执");
        assert.equal(applied.receipt.requestId, requestId, "回执的 requestId 不对");
        assert.equal(applied.receipt.schoolId, f.school.id, "回执的 schoolId 不对");
        assert.deepEqual(applied.receipt.changedFields, ["homeroomMustTeach"], "回执的 changedFields 不对");
        assert.equal(applied.receipt.policies.homeroomMustTeach, false, "回执里的规则不是写入后的值");
        assert.equal(typeof applied.receipt.savedAt, "string", "回执缺 savedAt");

        const reread = ok(await call(f.adminToken, "GET", receiptPath(f.school.id, requestId)), "读回执");
        assert.deepEqual(reread, applied.receipt, "回执读回不一致");

        rejected(await call(f.admin2Token, "GET", receiptPath(f.school.id, requestId)), 404, "他人读回执");
        rejected(await call(f.otherToken, "GET", receiptPath(f.other.id, requestId)), 404, "别校读回执");
    });

    await step("异字段并发：两份预览各自成立", async () => {
        const page = checkPage(ok(await readPage(f, null), "默认学期"), "并发前");
        const bodyA = changeBody(page, {gradeLeaderMustTeach: false});
        const bodyB = changeBody(page, {gradeLeaderMustBeHomeroom: false});
        const previewA = ok(await preview(f, bodyA), "并发预览 A");
        const previewB = ok(await preview(f, bodyB), "并发预览 B");
        assert.equal(previewA.state, "READY", "并发预览 A 不是 READY");
        assert.equal(previewB.state, "READY", "并发预览 B 不是 READY");

        const appliedA = ok(await commit(f, bodyA, {previewVersion: previewA.version}), "并发提交 A");
        assert.equal(appliedA.state, "APPLIED", `并发提交 A 应 APPLIED，实际 ${appliedA.state}`);
        const appliedB = ok(await commit(f, bodyB, {previewVersion: previewB.version}), "并发提交 B");
        assert.equal(appliedB.state, "APPLIED", `异字段的第二次提交也应 APPLIED，实际 ${appliedB.state}`);

        const after = checkPage(ok(await readPage(f, null), "并发后"), "并发后");
        assert.equal(after.policies.gradeLeaderMustTeach, false, "字段 A 没写入");
        assert.equal(after.policies.gradeLeaderMustBeHomeroom, false, "字段 B 没写入");
    });

    await step("异字段并发：共用同一位受影响教师也各自保存，不互相作废", async () => {
        const page = checkPage(ok(await readPage(f, null), "共用教师前"), "共用教师前");
        // 两条年级规则先都打开，才能看到同一位年级组长的两条提醒。
        const enable = {};
        if (!page.policies.gradeLeaderMustTeach) enable.gradeLeaderMustTeach = true;
        if (!page.policies.gradeLeaderMustBeHomeroom) enable.gradeLeaderMustBeHomeroom = true;
        let base = page;
        if (Object.keys(enable).length > 0) {
            const body = changeBody(page, enable);
            const previewed = ok(await preview(f, body), "打开两条年级规则预览");
            assert.equal(previewed.state, "READY", `打开年级规则应 READY，实际 ${previewed.state}`);
            ok(await commit(f, body, {previewVersion: previewed.version}), "打开两条年级规则提交");
            base = checkPage(ok(await readPage(f, null), "共用教师前重读"), "共用教师前重读");
        }
        assertPresent(base.issues, (row) => row.code === "GRADE_LEADER_NOT_TEACHING" && row.accountId === f.gradeNoTeach.id,
            "年级组长缺任课应被提醒");
        assertPresent(base.issues, (row) => row.code === "GRADE_LEADER_NOT_HOMEROOM" && row.accountId === f.gradeNoTeach.id,
            "年级组长没当班主任应被提醒");

        const bodyA = changeBody(base, {gradeLeaderMustTeach: false});
        const bodyB = changeBody(base, {gradeLeaderMustBeHomeroom: false});
        const previewA = ok(await preview(f, bodyA), "共用教师预览 A");
        const previewB = ok(await preview(f, bodyB), "共用教师预览 B");
        assert.equal(previewA.state, "READY", "共用教师预览 A 不是 READY");
        assert.equal(previewB.state, "READY", "共用教师预览 B 不是 READY");

        // 两份预览动的都是同一位教师的两条提醒。
        const touchedA = [...previewA.added, ...previewA.removed];
        const touchedB = [...previewB.added, ...previewB.removed];
        assert.ok(touchedA.length > 0 && touchedA.every((row) => row.accountId === f.gradeNoTeach.id),
            `预览 A 的影响对象应只有年级组长：${JSON.stringify(touchedA).slice(0, 400)}`);
        assert.ok(touchedB.length > 0 && touchedB.every((row) => row.accountId === f.gradeNoTeach.id),
            `预览 B 的影响对象应只有年级组长：${JSON.stringify(touchedB).slice(0, 400)}`);

        const appliedA = ok(await commit(f, bodyA, {previewVersion: previewA.version}), "共用教师提交 A");
        assert.equal(appliedA.state, "APPLIED", `共用教师提交 A 应 APPLIED，实际 ${appliedA.state}`);
        const appliedB = ok(await commit(f, bodyB, {previewVersion: previewB.version}), "共用教师提交 B");
        assert.equal(appliedB.state, "APPLIED", `共用教师的第二次提交也应 APPLIED，实际 ${appliedB.state}`);

        const after = checkPage(ok(await readPage(f, null), "共用教师后"), "共用教师后");
        assert.equal(after.policies.gradeLeaderMustTeach, false, "字段 A 没写入");
        assert.equal(after.policies.gradeLeaderMustBeHomeroom, false, "字段 B 没写入");
    });

    await step("同字段并发：影响对象从甲换成乙、数量相同，旧 previewVersion 也必须 STALE", async () => {
        let base = checkPage(ok(await readPage(f, null), "换对象前"), "换对象前");
        if (!base.policies.homeroomMustTeach) {
            const body = changeBody(base, {homeroomMustTeach: true});
            const previewed = ok(await preview(f, body), "打开班主任规则预览");
            assert.equal(previewed.state, "READY", `打开班主任规则应 READY，实际 ${previewed.state}`);
            ok(await commit(f, body, {previewVersion: previewed.version}), "打开班主任规则提交");
            base = checkPage(ok(await readPage(f, null), "换对象前重读"), "换对象前重读");
        }
        assert.equal(base.policies.homeroomMustTeach, true, "班主任任课规则应为 true");

        const beforeAffected = base.issues.filter((row) => row.code === "HOMEROOM_NOT_TEACHING").map((row) => row.accountId);
        const body = changeBody(base, {homeroomMustTeach: false});
        const previewed = ok(await preview(f, body), "换对象预览");
        assert.equal(previewed.state, "READY", `换对象预览应 READY，实际 ${previewed.state}`);
        assert.ok(previewed.removed.length > 0, "关规则应该让已有提醒消失");

        // 影响对象换人、数量不变：给缺任课的副班主任补任课（其提醒消失），
        // 同时让一位普通成员当上另一个班的班主任（新增一条同类提醒）。
        const addedAssignment = await makeAssignment(f.classes.c7, f.math, f.deputyOnly);
        const addedLeader = await makeClassLeader(f.classes.c7, f.memberOnly);
        try {
            const requestId = randomUUID();
            const stale = ok(await commit(f, body, {previewVersion: previewed.version, requestId}), "换对象提交");
            assert.equal(stale.state, "STALE", `影响对象换了必须 STALE，实际 ${stale.state}`);
            assert.equal(stale.receipt, null, "STALE 不该给回执");

            const after = checkPage(ok(await readPage(f, null), "换对象后"), "换对象后");
            assert.equal(after.policies.homeroomMustTeach, true, "STALE 不得写入");
            const afterAffected = after.issues.filter((row) => row.code === "HOMEROOM_NOT_TEACHING").map((row) => row.accountId);
            assert.equal(afterAffected.length, beforeAffected.length,
                `影响对象换了但数量应相同（前 ${beforeAffected.length}、后 ${afterAffected.length}）`);
            assert.notDeepEqual(afterAffected.sort(), beforeAffected.sort(), "换对象后受影响的教师集合应发生变化");
            assert.ok(!afterAffected.includes(f.deputyOnly.id), "补了任课的副班主任不该再被提醒");
            assert.ok(afterAffected.includes(f.memberOnly.id), "新班主任缺任课应被提醒");
            rejected(await call(f.adminToken, "GET", receiptPath(f.school.id, requestId)), 404, "STALE 的回执");
        } finally {
            await prisma.administrativeClassLeadership.delete({where: {id: addedLeader.id}});
            await prisma.teachingAssignment.delete({where: {id: addedAssignment.id}});
        }
    });

    await step("回执保留当次保存值；没发 POST 的编号即使后来同值也读不到", async () => {
        const page = checkPage(ok(await readPage(f, null), "回执前"), "回执前");
        const target = !page.policies.gradeLeaderMustTeach;
        const body = changeBody(page, {gradeLeaderMustTeach: target});
        const previewed = ok(await preview(f, body), "回执预览");
        assert.equal(previewed.state, "READY", `回执预览应 READY，实际 ${previewed.state}`);
        const requestId = randomUUID();
        const applied = ok(await commit(f, body, {previewVersion: previewed.version, requestId}), "回执提交");
        assert.equal(applied.state, "APPLIED", "回执提交应 APPLIED");

        // 另一位管理员把值改回去：本人回执仍要保留当次保存的值。
        const currentPage = checkPage(ok(await readPage(f, null), "改回前"), "改回前");
        const backBody = changeBody(currentPage, {gradeLeaderMustTeach: !target});
        const backPreview = ok(await preview(f, backBody), "改回预览");
        const backApplied = ok(await commit(f, backBody, {previewVersion: backPreview.version, token: f.admin2Token}), "改回提交");
        assert.equal(backApplied.state, "APPLIED", "另一位管理员改回应 APPLIED");

        const receipt = ok(await call(f.adminToken, "GET", receiptPath(f.school.id, requestId)), "读回执");
        assert.equal(receipt.policies.gradeLeaderMustTeach, target, "回执应保留当次保存的值");
        assert.equal(receipt.requestId, requestId, "回执编号不对");
        const current = checkPage(ok(await readPage(f, null), "读当前"), "读当前");
        assert.equal(current.policies.gradeLeaderMustTeach, !target, "当前页应是后来改回的值");
        assert.notEqual(receipt.policies.gradeLeaderMustTeach, current.policies.gradeLeaderMustTeach,
            "回执与当前值此时应当不同");

        // 没发过 POST 的编号，即使别人把它改成同一值，也读不到本人回执。
        rejected(await call(f.adminToken, "GET", receiptPath(f.school.id, randomUUID())), 404, "未保存过的编号");
        rejected(await call(f.admin2Token, "GET", receiptPath(f.school.id, requestId)), 404, "他人读本人的回执");
    });

    await step("同字段并发：第二次 200 STALE、整次零写入、不给回执", async () => {
        const page = checkPage(ok(await readPage(f, null), "默认学期"), "同字段前");
        const before = {...page.policies};
        const target = !page.policies.homeroomMustTeach;
        const body = changeBody(page, {homeroomMustTeach: target});
        const previewA = ok(await preview(f, body), "同字段预览 A");
        const previewB = ok(await preview(f, body), "同字段预览 B");
        const appliedA = ok(await commit(f, body, {previewVersion: previewA.version}), "同字段提交 A");
        assert.equal(appliedA.state, "APPLIED", "同字段第一次提交应 APPLIED");

        const requestB = randomUUID();
        const responseB = await commit(f, body, {previewVersion: previewB.version, requestId: requestB});
        const appliedB = ok(responseB, "同字段提交 B");
        assert.equal(appliedB.state, "STALE", `同字段第二次应 STALE，实际 ${appliedB.state}`);
        assert.equal(appliedB.receipt, null, "STALE 不该给回执");
        assert.equal(appliedB.current.policies.homeroomMustTeach, target, "STALE 回包应显示服务器当前值");

        const after = checkPage(ok(await readPage(f, null), "同字段后"), "同字段后");
        assert.equal(after.policies.homeroomMustTeach, target, "第二次提交不该改变规则");
        assert.equal(after.policies.gradeLeaderMustTeach, before.gradeLeaderMustTeach, "第二次提交动了别的字段");
        rejected(await call(f.adminToken, "GET", receiptPath(f.school.id, requestB)), 404, "STALE 的回执");
    });

    await step("旧网页整包保存：没有预览依据必须 409 STAFF_POLICY_REVIEW_REQUIRED 且零写入", async () => {
        const before = checkPage(ok(await readPage(f, null), "默认学期"), "旧网页前");
        const response = await call(f.adminToken, "PUT", policyPath(f.school.id), {homeroomMustTeach: false});
        const body = rejected(response, 409, "旧网页整包保存");
        assert.equal(body.code, "STAFF_POLICY_REVIEW_REQUIRED", `错误码不对：${body.code}`);
        const after = checkPage(ok(await readPage(f, null), "旧网页后"), "旧网页后");
        assert.deepEqual(after.policies, before.policies, "被拒绝的整包保存改了规则");
    });

    await step("学期变了：旧预览提交只能 STALE，切回来也不复用", async () => {
        const page = checkPage(ok(await readPage(f, null), "默认学期"), "切换前");
        const body = changeBody(page, {gradeLeaderMustBeHomeroom: true});
        const previewed = ok(await preview(f, body), "预览");
        assert.equal(previewed.state, "READY", "预览不是 READY");

        await prisma.academicTerm.update({where: {id: f.active.id}, data: {status: "ARCHIVED"}});
        await prisma.academicTerm.update({where: {id: f.draft.id}, data: {status: "ACTIVE"}});
        try {
            const applied = ok(await commit(f, body, {previewVersion: previewed.version}), "切学期后提交");
            assert.equal(applied.state, "STALE", `切学期后应 STALE，实际 ${applied.state}`);
            assert.equal(applied.receipt, null, "STALE 不该给回执");
        } finally {
            await prisma.academicTerm.update({where: {id: f.draft.id}, data: {status: "DRAFT"}});
            await prisma.academicTerm.update({where: {id: f.active.id}, data: {status: "ACTIVE"}});
        }

        // 切回来也不该让旧预览复活。
        const again = ok(await commit(f, body, {previewVersion: previewed.version}), "切回后提交");
        assert.equal(again.state, "STALE", `切回后旧预览仍应 STALE，实际 ${again.state}`);

        // 过期 scopeVersion 的预览不报 409，而是明确 STALE、带服务器当前值、没有版本。
        const stale = ok(await preview(f, {...body, scopeVersion: "0".repeat(64)}), "过期 scopeVersion 预览");
        assert.equal(stale.state, "STALE", `过期 scopeVersion 应 STALE，实际 ${stale.state}`);
        assert.equal(stale.version, null, "STALE 预览不该给版本");
    });

    await step("证据变了：改任课让提醒变化，旧预览提交只能 STALE 且零写入", async () => {
        // 先把规则都打开：这时 deputyOnly / homeroomOnly 都该被提醒。
        const page = checkPage(ok(await readPage(f, null), "默认学期"), "证据前");
        const enableChanges = {};
        if (!page.policies.homeroomMustTeach) enableChanges.homeroomMustTeach = true;
        if (!page.policies.gradeLeaderMustTeach) enableChanges.gradeLeaderMustTeach = true;
        if (Object.keys(enableChanges).length > 0) {
            const enable = changeBody(page, enableChanges);
            const enablePreview = ok(await preview(f, enable), "打开规则预览");
            assert.equal(enablePreview.state, "READY", `打开规则预览应 READY，实际 ${enablePreview.state}`);
            ok(await commit(f, enable, {previewVersion: enablePreview.version}), "打开规则提交");
        }

        const before = checkPage(ok(await readPage(f, null), "打开后"), "打开后");
        assertPresent(before.issues, (row) => row.accountId === f.deputyOnly.id, "打开规则后应有副班主任提醒");

        const target = !before.policies.homeroomMustTeach;
        const body = changeBody(before, {homeroomMustTeach: target});
        const previewed = ok(await preview(f, body), "证据前预览");
        assert.equal(previewed.state, "READY", "预览不是 READY");

        // 预览之后改证据：给原来缺任课的副班主任补一条任课，提醒会消失。
        const added = await makeAssignment(f.classes.c7, f.math, f.deputyOnly);
        try {
            const applied = ok(await commit(f, body, {previewVersion: previewed.version}), "证据变了再提交");
            assert.equal(applied.state, "STALE", `证据变了应 STALE，实际 ${applied.state}`);
            const after = checkPage(ok(await readPage(f, null), "证据后"), "证据后");
            assert.equal(after.policies.homeroomMustTeach, before.policies.homeroomMustTeach,
                "STALE 不应写入任何字段");
        } finally {
            await prisma.teachingAssignment.delete({where: {id: added.id}});
        }
    });

    await step("权限副作用：规则变化不动教师入口的成员/角色投影", async () => {
        const before = ok(await call(f.teachToken, "GET", workspacesPath), "教师入口前");
        const page = checkPage(ok(await readPage(f, null), "默认学期"), "副作用前");
        const body = changeBody(page, {gradeLeaderMustBeHomeroom: !page.policies.gradeLeaderMustBeHomeroom});
        const previewed = ok(await preview(f, body), "副作用预览");
        assert.equal(previewed.state, "READY", `副作用预览应 READY，实际 ${previewed.state}`);
        ok(await commit(f, body, {previewVersion: previewed.version}), "副作用提交");
        const after = ok(await call(f.teachToken, "GET", workspacesPath), "教师入口后");
        assert.deepEqual(after, before, "改岗位联动规则改变了教师入口");
    });

    await step("权限与隔离：VIEWER 403、匿名 401、外校 403/404", async () => {
        rejected(await call(f.viewerToken, "GET", policyPath(f.school.id)), 403, "VIEWER 读规则");
        rejected(await call(null, "GET", policyPath(f.school.id)), 401, "匿名读规则");
        const foreign = await call(f.otherToken, "GET", policyPath(f.school.id));
        assert.ok(foreign.status === 403 || foreign.status === 404, `外校读规则应 403/404，实际 ${foreign.status}`);

        const page = checkPage(ok(await readPage(f, null), "默认学期"), "隔离前");
        const body = changeBody(page, {gradeLeaderMustTeach: !page.policies.gradeLeaderMustTeach});
        const previewed = ok(await preview(f, body), "隔离预览");
        assert.equal(previewed.state, "READY", `隔离预览应 READY，实际 ${previewed.state}`);
        const foreignWrite = await call(f.otherToken, "PUT", policyPath(f.school.id),
            {...body, previewVersion: previewed.version, requestId: randomUUID()});
        assert.ok(foreignWrite.status === 403 || foreignWrite.status === 404,
            `外校写规则应 403/404，实际 ${foreignWrite.status}`);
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
