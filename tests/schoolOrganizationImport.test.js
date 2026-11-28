/**
 * 开学组织导入（/api/v2/admin/schools/:schoolId/organization-import）
 * 真实 PostgreSQL + HTTP 回归。
 *
 * 这件事的用途：开学前把「一个年级的班、学科和走班组」按代码一次性导进来，可预览、可确认、
 * 可重放。整份导入只允许改本次声明的范围，别的年级/学科/班组一行不动。
 *
 * 本文件钉住的语义：
 *   1. GET 目录回显学校、学期、已有年级/学科/在办班；带 ?termId= 时落在那个学期。
 *   2. 预览给 version + 逐项 evidence（term/grade/subject:<代码>/class:<代码>/group:<代码>）
 *      + changes（ADD/CHANGE/REMOVE/KEEP/BLOCK）；有 BLOCK 时 canApply=false。
 *   3. 学科按 code 在学校内复用（Subject 唯一键 schoolId+code），不会因为导入再建一份。
 *   4. 教学空间 code 在**同一学期内唯一**（Workspace 唯一键 termId+code），
 *      所以「同码不同年级」是冲突：预览 BLOCK、提交 BLOCKED 且零写入。
 *   5. 省略 subjectRules / sourceClassCodes 表示保留既有关系；只有显式 replaceSubjectRules /
 *      replaceSources 才删除未列出的具体关系，并在 changes 里报 REMOVE。
 *   6. 同一份草稿再导一次全是 KEEP，不产生任何行变化。
 *   7. 停用的班不会被导入复活；有任课/发布历史的走班组不能原地改科。
 *   8. 预览之后别处（含旧网页）改了本次范围里的数据，提交 STALE 或 409，且零写入。
 *   9. 预览之后学期从 DRAFT 变成 ACTIVE，旧草稿 409 ORG_IMPORT_TERM_CHANGED 且零写入。
 *  10. 回执按「操作者 + 学校」隔离：本人可读；同校他人/未知编号 404 ORG_IMPORT_RECEIPT_NOT_FOUND；
 *      别校/只读成员 403。
 *  11. 审计只记已确认的作用域与计数（requestId/termId/gradeId + 三个长度），
 *      导入文件里的口令类字段既不进回执也不进审计；阻断的提交标 success=false。
 *
 * 运行（隔离库，不要指向共享 5432 上的开发库）：
 *   $env:DATABASE_URL='postgresql://…/organization_import_regression'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/schoolOrganizationImport.test.js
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

const PREFIX = `OI${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const TERM_YEAR = 2099;
const TERM_SEMESTER = 1;

const IMPORT_PENDING = "开学组织导入接口尚未挂载："
    + " GET /api/v2/admin/schools/:schoolId/organization-import?termId=… 没有返回 JSON。"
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

const importPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/organization-import`;
const receiptPath = (schoolId, requestId) => `${importPath(schoolId)}/receipts/${requestId}`;
const legacyRulesPath = (schoolId, classId) =>
    `/api/v2/admin/schools/${schoolId}/administrative-classes/${classId}/subject-rules`;

/* ----------------------------------------------------------------- 探针 */

let apiMissing = null;

/**
 * 路由还没挂载时让每个用例 skip 并给出提示；有路由但 5xx 属于产品错误，直接抛出来。
 * 注意：这里把 404 也当「还没挂载」——接口落地后如果出现真实的 404，会在用例断言里暴露。
 */
async function missing(f) {
    if (apiMissing !== null) return apiMissing;
    const response = await call(f.adminToken, "GET", `${importPath(f.school.id)}?termId=${f.term.id}`);
    if (response.status >= 500) {
        throw new Error(`组织导入 GET 返回 ${response.status}：${String(JSON.stringify(response.body)).slice(0, 300)}`);
    }
    apiMissing = typeof response.body === "string" || response.status === 404;
    return apiMissing;
}

/* --------------------------------------------------------------- fixtures */

async function makeSchool(suffix) {
    // 学校代码走 normalizeWorkspaceCode（trim + 大写），声明里的 schoolCode 同样被规范化；
    // 两边必须字面相同，否则每个用例都会先出现 declaration:schoolCode 的 BLOCK。
    return prisma.school.create({data: {code: `${PREFIX}${suffix}`.toUpperCase(), name: `组织导入回归学校 ${suffix}`}});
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

async function makeTerm(school, {status = "DRAFT", year = TERM_YEAR, semester = TERM_SEMESTER, name = "开学导入学期"} = {}) {
    return prisma.academicTerm.create({data: {schoolId: school.id, name, academicYear: year, semester, status}});
}

async function makeGrade(term, {code, name, sortOrder = 0}) {
    return prisma.grade.create({data: {termId: term.id, code, name, sortOrder}});
}

async function makeSubject(school, {code, name, category = "CORE", sortOrder = 0}) {
    return prisma.subject.create({data: {schoolId: school.id, code, name, category, sortOrder}});
}

async function makeClass(term, grade, {code, name, isActive = true}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive,
    }});
}

async function makeGroup(term, grade, subject, {code, name, isActive = true, isStudentSelectable = true}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, subjectId: subject.id, code, name,
        type: "COURSE_GROUP", isActive, isStudentSelectable,
    }});
}

async function makeRule(classRow, subject, {mode = "ADMIN_CLASS", compulsory = true} = {}) {
    return prisma.administrativeClassSubject.create({data: {
        administrativeClassId: classRow.id, subjectId: subject.id,
        deliveryMode: mode, isCompulsory: compulsory,
    }});
}

/**
 * 只留历史版本、没有当前发布目标：产品用 PublicationRevision.snapshot.targetWorkspaceIds
 * 判断「这间教学空间曾经被发布指向过」，所以这类历史同样会锁住改科。
 */
async function seedHistoricalPublication(f, workspaceId, content) {
    const publication = await prisma.publication.create({data: {
        authorAccountId: f.admin.id,
        type: "ASSIGNMENT",
        subjectId: f.physics.id,
        title: "历史作业",
        content,
        status: "PUBLISHED",
        publishAt: new Date(),
    }});
    await prisma.publicationRevision.create({data: {
        publicationId: publication.id,
        revision: 1,
        snapshot: {targetWorkspaceIds: [workspaceId], title: "历史作业"},
        action: "CREATED",
        actorType: "ACCOUNT",
        editorAccountId: f.admin.id,
    }});
    return publication;
}

async function makeSource(group, classRow) {
    return prisma.workspaceSourceClass.create({data: {
        workspaceId: group.id, administrativeClassId: classRow.id,
    }});
}

function codeMap(rows) {
    return new Map(rows.map((row) => [row.id, row.code]));
}

/**
 * 一份可比较的学期快照：年级、教学空间、规则、来源、学校学科。
 * 断言「零写入」时直接 deepEqual 前后两份即可，不靠猜行数。
 */
async function termSnapshot(school, termId) {
    const [grades, spaces, subjects] = await Promise.all([
        prisma.grade.findMany({where: {termId}, select: {id: true, code: true, name: true, sortOrder: true},
            orderBy: {code: "asc"}}),
        prisma.workspace.findMany({where: {termId},
            select: {id: true, code: true, name: true, type: true, isActive: true,
                isStudentSelectable: true, gradeId: true, subjectId: true},
            orderBy: {code: "asc"}}),
        prisma.subject.findMany({where: {schoolId: school.id}, select: {id: true, code: true, name: true},
            orderBy: {code: "asc"}}),
    ]);
    const adminIds = spaces.filter((row) => row.type === "ADMIN_CLASS").map((row) => row.id);
    const groupIds = spaces.filter((row) => row.type === "COURSE_GROUP").map((row) => row.id);
    const subjectCode = codeMap(subjects);
    const [rules, sources] = await Promise.all([
        prisma.administrativeClassSubject.findMany({where: {administrativeClassId: {in: adminIds}},
            select: {administrativeClassId: true, subjectId: true, deliveryMode: true, isCompulsory: true}}),
        prisma.workspaceSourceClass.findMany({where: {workspaceId: {in: groupIds}},
            select: {workspaceId: true, administrativeClassId: true}}),
    ]);
    const classCode = codeMap(spaces);
    return {
        grades: grades.map((row) => ({code: row.code, name: row.name, sortOrder: row.sortOrder})),
        spaces: spaces.map((row) => ({code: row.code, name: row.name, type: row.type, isActive: row.isActive,
            isStudentSelectable: row.isStudentSelectable, grade: row.gradeId ? classCode.get(row.gradeId) : null,
            subject: row.subjectId ? subjectCode.get(row.subjectId) : null})),
        subjects: subjects.map((row) => ({code: row.code, name: row.name})),
        rules: rules.map((row) => ({
            class: classCode.get(row.administrativeClassId),
            subject: subjectCode.get(row.subjectId),
            mode: row.deliveryMode,
            compulsory: row.isCompulsory,
        })).sort((a, b) => `${a.class}:${a.subject}`.localeCompare(`${b.class}:${b.subject}`)),
        sources: sources.map((row) => ({
            group: classCode.get(row.workspaceId),
            source: classCode.get(row.administrativeClassId),
        })).sort((a, b) => `${a.group}:${a.source}`.localeCompare(`${b.group}:${b.source}`)),
    };
}

/**
 * 一个开学现场：草稿学期 + 七年级三个班 + 数学/物理两个学科 + 一个物理走班组。
 * C01/C02 是物理走班组的来源班，所以它们的物理规则必须是 COURSE_GROUP（产品约束）。
 * C08 只随班教数学，用给「旧网页改这里」的用例。
 */
async function seed(suffix, {termStatus = "DRAFT"} = {}) {
    const school = await makeSchool(suffix);
    const admin = await makeAccount(school, {name: "导入管理员", username: `admin-${suffix}`, role: "ADMIN"});
    const admin2 = await makeAccount(school, {name: "另一位管理员", username: `admin2-${suffix}`, role: "ADMIN"});
    const viewer = await makeAccount(school, {name: "只读成员", username: `viewer-${suffix}`, role: "VIEWER"});
    const term = await makeTerm(school, {status: termStatus});
    const grade7 = await makeGrade(term, {code: "G7", name: "七年级", sortOrder: 1});
    const math = await makeSubject(school, {code: "MATH", name: "数学"});
    const physics = await makeSubject(school, {code: "PHY", name: "物理", category: "ELECTIVE", sortOrder: 2});
    const class1 = await makeClass(term, grade7, {code: "C01", name: "七年级（1）班"});
    const class2 = await makeClass(term, grade7, {code: "C02", name: "七年级（2）班"});
    const class8 = await makeClass(term, grade7, {code: "C08", name: "七年级（8）班"});
    await Promise.all([
        makeRule(class1, math),
        makeRule(class1, physics, {mode: "COURSE_GROUP", compulsory: false}),
        makeRule(class2, math),
        makeRule(class2, physics, {mode: "COURSE_GROUP", compulsory: false}),
        makeRule(class8, math),
    ]);
    const group = await makeGroup(term, grade7, physics, {code: "A1", name: "七年级物理 A1"});
    await Promise.all([makeSource(group, class1), makeSource(group, class2)]);

    return {
        school, admin, admin2, viewer, term, grade7, math, physics,
        class1, class2, class8, group,
        adminToken: await tokenFor(admin),
        admin2Token: await tokenFor(admin2),
        viewerToken: await tokenFor(viewer),
    };
}

/* ------------------------------------------------------------ 请求组织 */

function classDraft({code, name, rules, replaceSubjectRules} = {}) {
    return {
        code,
        name,
        ...(replaceSubjectRules === undefined ? {} : {replaceSubjectRules}),
        ...(rules === undefined ? {} : {subjectRules: rules}),
    };
}

function ruleDraft(subjectCode, mode = "ADMIN_CLASS", isCompulsory = true) {
    return {subjectCode, deliveryMode: mode, isCompulsory};
}

/** 默认草稿：新建八年级 G8、C81（数学随班 + 物理随班）、C82（数学走班）、走班组 B1（来源 C82）。 */
function draft(f, overrides = {}) {
    return {
        termId: f.term.id,
        termStatus: "DRAFT",
        grade: {code: "G8", name: "八年级", sortOrder: 2},
        subjects: [],
        administrativeClasses: [
            {code: "C81", name: "八年级（1）班",
                subjectRules: [ruleDraft("MATH"), ruleDraft("PHY", "ADMIN_CLASS", false)]},
            {code: "C82", name: "八年级（2）班", subjectRules: [ruleDraft("MATH", "COURSE_GROUP", false)]},
        ],
        courseGroups: [{
            code: "B1", name: "八年级数学 B1", subjectCode: "MATH",
            isStudentSelectable: true, replaceSources: true, sourceClassCodes: ["C82"],
        }],
        declaration: {schoolCode: f.school.code, termName: "开学导入学期",
            academicYear: TERM_YEAR, semester: TERM_SEMESTER},
        ...overrides,
    };
}

function previewOf(f, body, token) {
    return call(token ?? f.adminToken, "POST", `${importPath(f.school.id)}/preview`, body);
}

function commitOf(f, body, {requestId = randomUUID(), token} = {}) {
    return call(token ?? f.adminToken, "POST", importPath(f.school.id), {...body, requestId});
}

/** 预览并把版本与证据回传，组成可直接提交的请求体。 */
async function prepare(f, body, token) {
    const preview = data(await previewOf(f, body, token));
    return {preview, commit: {expectedVersion: preview.version, expectedEvidence: preview.evidence}};
}

function assertApplied(value) {
    assert.equal(value.state, "APPLIED", `预期 APPLIED，实际 ${value.state}`);
    assert.ok(value.receipt && typeof value.receipt === "object", "APPLIED 必须带回执");
    return value.receipt;
}

test("an archived object rule must explicitly choose compulsory or optional before it can be saved", {skip}, async () => {
    const f = await seed("required-archive", {termStatus: "ARCHIVED"});
    const body = draft(f, {termStatus: "ARCHIVED", archivedCorrection: true, targetGradeId: f.grade7.id,
        grade: {code: f.grade7.code, name: f.grade7.name, sortOrder: f.grade7.sortOrder}, courseGroups: [],
        administrativeClasses: [{code: f.class8.code, name: f.class8.name, subjectRules: [{subjectCode: "MATH", deliveryMode: "ADMIN_CLASS"}]}]});
    const review = data(await previewOf(f, body));
    assert.equal(review.canApply, false);
    assert.ok(review.changes.some(row => row.action === "BLOCK" && row.path.endsWith(".isCompulsory")));
    body.administrativeClasses[0].subjectRules[0].isCompulsory = false;
    const chosen = await prepare(f, body);
    assert.equal(chosen.preview.canApply, true);
    assertApplied(data(await commitOf(f, {...body, ...chosen.commit})));
    const rule = await prisma.administrativeClassSubject.findFirstOrThrow({where: {administrativeClassId: f.class8.id, subjectId: f.math.id}});
    assert.equal(rule.isCompulsory, false);
});

function changeKeys(preview, action) {
    return preview.changes.filter((row) => row.action === action).map((row) => row.key);
}

/* ---------------------------------------------------------------- 审计 */

async function waitForAudit(schoolId, action, predicate, {timeout = 5000} = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
        const rows = await prisma.auditLog.findMany({
            where: {schoolId, action}, orderBy: {createdAt: "desc"}, take: 20,
        });
        const hit = rows.find(predicate);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`等待审计行超时：${action}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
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
    // 尽力清理；隔离库本身就是一次性的，清不掉也不该让整轮变红。
    const schools = await prisma.school.findMany({where: {code: {startsWith: PREFIX}}, select: {id: true}});
    for (const row of schools) {
        await prisma.auditLog.deleteMany({where: {schoolId: row.id}}).catch(() => {});
        await prisma.school.delete({where: {id: row.id}}).catch(() => {});
    }
    await prisma.account.deleteMany({where: {providerId: {startsWith: PREFIX}}}).catch(() => {});
});

/* ------------------------------------------------------------------ 用例 */

test("the catalogue returns this school's terms, grades, subjects and running classes", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("cat");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    const value = data(await call(f.adminToken, "GET", `${importPath(f.school.id)}?termId=${f.term.id}`));
    assert.equal(value.school?.id, f.school.id, "目录要回显学校");
    assert.ok(Array.isArray(value.terms) && value.terms.some((row) => row.id === f.term.id), "目录要列出学期");
    assert.equal(value.termId, f.term.id, "带 ?termId= 时要落在那个学期");
    assert.ok(Array.isArray(value.grades) && value.grades.some((row) => row.code === "G7"), "目录要列出已有年级");
    assert.ok(Array.isArray(value.subjects) && value.subjects.some((row) => row.code === "MATH"),
        "目录要列出学校已有学科");
    assert.deepEqual((value.administrativeClasses || []).map((row) => row.code).sort(),
        ["C01", "C02", "C08"], "目录要列出该学期启用中的行政班");
});

test("the first import creates the grade, reuses subjects, and lands every declared relation", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("first");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    const body = draft(f);
    const {preview, commit} = await prepare(f, body);
    assert.equal(preview.termId, f.term.id);
    assert.equal(preview.termStatus, "DRAFT", "草稿学期要照实回显");
    assert.equal(preview.gradeCode, "G8");
    assert.equal(preview.canApply, true, "只新增、没有冲突时必须可提交");
    assert.match(preview.version, /^[a-f0-9]{64}$/, "版本是 64 位十六进制");
    // 每个新增对象是它自己的行：班本身一行、每条规则一行、走班组本身加每条来源各一行，
    // 所以同一个行键会重复出现；这里只看出现过的键与每个键下的行数。
    // （PHY 在种子里已存在，因此不会出现 subject:PHY 的 ADD。）
    const added = changeKeys(preview, "ADD");
    assert.deepEqual([...new Set(added)].sort(),
        ["class:C81", "class:C82", "grade", "group:B1"],
        "新增项按行键报出");
    const countAdd = (key) => added.filter((row) => row === key).length;
    assert.equal(countAdd("class:C81"), 3, "C81 自己是 1 行，数学与物理规则各 1 行");
    assert.equal(countAdd("class:C82"), 2, "C82 自己是 1 行，走班规则 1 行");
    assert.equal(countAdd("group:B1"), 2, "走班组 1 行，来源 C82 1 行");
    assert.equal(countAdd("grade"), 1);
    const evidenceKeys = preview.evidence.map((row) => row.key);
    assert.deepEqual(evidenceKeys.slice().sort(),
        ["class:C81", "class:C82", "grade", "group:B1", "subject:MATH", "subject:PHY", "term"].sort(),
        "证据键用 class:/group:/subject:/grade/term");

    const receipt = assertApplied(data(await commitOf(f, {...body, ...commit})));
    assert.equal(receipt.termId, f.term.id);
    assert.equal(receipt.termStatus, "DRAFT");
    assert.ok(receipt.gradeId, "回执要给新建年级的 ID");
    // 回执里的 id 必须是真实落库的那一行；已存在的数学能不能出现在回执里没有定论，
    // 但出现了就必须复用原来的学科，而不是悄悄又建一份。
    const receiptSubjects = receipt.subjects || [];
    assert.ok(receiptSubjects.some((row) => row.code === "PHY"), "回执要登记物理");
    for (const row of receiptSubjects) {
        const subject = await prisma.subject.findUnique({where: {id: row.id}, select: {code: true}});
        assert.equal(subject?.code, row.code, `回执里的学科 ${row.code} 必须指向真实的学科行`);
    }
    const receiptMath = receiptSubjects.find((row) => row.code === "MATH");
    if (receiptMath) assert.equal(receiptMath.id, f.math.id, "数学要复用已有学科，不能新建");
    assert.deepEqual((receipt.administrativeClasses || []).map((row) => row.code).sort(), ["C81", "C82"]);
    assert.deepEqual((receipt.courseGroups || []).map((row) => row.code), ["B1"]);

    const snapshot = await termSnapshot(f.school, f.term.id);
    assert.ok(snapshot.grades.some((row) => row.code === "G8"), "年级落库");
    assert.deepEqual(snapshot.spaces.filter((row) => row.type === "ADMIN_CLASS").map((row) => row.code).sort(),
        ["C01", "C02", "C08", "C81", "C82"], "两个新班在七班之外单独存在");
    assert.deepEqual(snapshot.rules.filter((row) => row.class === "C81"),
        [{class: "C81", subject: "MATH", mode: "ADMIN_CLASS", compulsory: true},
            {class: "C81", subject: "PHY", mode: "ADMIN_CLASS", compulsory: false}],
        "班的授课规则按代码落到对应学科");
    assert.deepEqual(snapshot.sources.filter((row) => row.group === "B1").map((row) => row.source),
        ["C82"], "走班组的来源班按代码连上");
    assert.equal(snapshot.subjects.filter((row) => row.code === "MATH").length, 1, "同名学科只有一份");
});

test("re-importing the same draft is all KEEP and writes nothing", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("keep");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    const body = draft(f);
    const {commit} = await prepare(f, body);
    assertApplied(data(await commitOf(f, {...body, ...commit})));
    const before = await termSnapshot(f.school, f.term.id);

    const again = await prepare(f, body);
    assert.equal(again.preview.changes.every((row) => row.action === "KEEP"), true,
        `重复导入只能是 KEEP，实际 ${JSON.stringify(again.preview.changes.map((row) => row.action))}`);
    assert.equal(again.preview.canApply, true, "全是 KEEP 时没有理由阻断");

    const replay = await commitOf(f, {...body, ...again.commit});
    const value = data(replay);
    assert.equal(value.state, "APPLIED", `空改动提交仍是幂等应用，实际 ${value.state}`);
    assert.deepEqual(await termSnapshot(f.school, f.term.id), before, "重复导入不得产生任何写入");
});

test("omitted rules and sources are kept; explicit replace only drops what is missing", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("keeprel");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    // 只改名称、不写 subjectRules：C02 的两条规则（数学随班、物理走班）必须原样保留。
    const touchName = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        administrativeClasses: [classDraft({code: "C02", name: "七年级（2）班（改）"})],
        courseGroups: [],
    });
    const first = await prepare(f, touchName);
    assert.equal(first.preview.canApply, true);
    assertApplied(data(await commitOf(f, {...touchName, ...first.commit})));
    let snapshot = await termSnapshot(f.school, f.term.id);
    assert.deepEqual(snapshot.rules.filter((row) => row.class === "C02"),
        [{class: "C02", subject: "MATH", mode: "ADMIN_CLASS", compulsory: true},
            {class: "C02", subject: "PHY", mode: "COURSE_GROUP", compulsory: false}],
        "省略规则就是保留既有规则");

    // 显式 replaceSubjectRules 只列物理：C08 的数学规则被删，物理规则新建。
    const replaceRules = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        administrativeClasses: [{code: "C08", name: "七年级（8）班", replaceSubjectRules: true,
            subjectRules: [ruleDraft("PHY", "ADMIN_CLASS", false)]}],
        courseGroups: [],
    });
    const second = await prepare(f, replaceRules);
    assert.deepEqual(changeKeys(second.preview, "REMOVE").sort(), ["class:C08"], "被删的规则挂在班级行键上");
    assertApplied(data(await commitOf(f, {...replaceRules, ...second.commit})));
    snapshot = await termSnapshot(f.school, f.term.id);
    assert.deepEqual(snapshot.rules.filter((row) => row.class === "C08"),
        [{class: "C08", subject: "PHY", mode: "ADMIN_CLASS", compulsory: false}], "只有列出的规则还在");

    // 走班组同理：省略 sourceClassCodes 时来源保留；显式 replaceSources 才删。
    const keepSources = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        administrativeClasses: [],
        courseGroups: [{code: "A1", name: "七年级物理 A1", subjectCode: "PHY", isStudentSelectable: true}],
    });
    const third = await prepare(f, keepSources);
    assert.equal(third.preview.canApply, true, `省略来源时不该有阻断：${JSON.stringify(changeKeys(third.preview, "BLOCK"))}`);
    assertApplied(data(await commitOf(f, {...keepSources, ...third.commit})));
    snapshot = await termSnapshot(f.school, f.term.id);
    assert.deepEqual(snapshot.sources.filter((row) => row.group === "A1").map((row) => row.source).sort(),
        ["C01", "C02"], "省略来源就是保留既有来源");

    const replaceSources = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        administrativeClasses: [],
        courseGroups: [{code: "A1", name: "七年级物理 A1", subjectCode: "PHY", isStudentSelectable: true,
            replaceSources: true, sourceClassCodes: ["C01"]}],
    });
    const fourth = await prepare(f, replaceSources);
    assert.deepEqual(changeKeys(fourth.preview, "REMOVE"), ["group:A1"], "被删的来源挂在教学班行键上");
    assertApplied(data(await commitOf(f, {...replaceSources, ...fourth.commit})));
    snapshot = await termSnapshot(f.school, f.term.id);
    assert.deepEqual(snapshot.sources.filter((row) => row.group === "A1").map((row) => row.source), ["C01"],
        "只有列出的来源还在");
});

test("the same class code in another grade is a blocking conflict, not a second class", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("dupcode");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    // C01 在七年级已存在；八年级草稿再用同一个代码。Workspace 的唯一键是 termId+code，
    // 所以这必须是冲突（BLOCK），而不是默默建出第二个 C01。
    const before = await termSnapshot(f.school, f.term.id);
    const body = draft(f, {administrativeClasses: [{code: "C01", name: "八年级（1）班",
        subjectRules: [ruleDraft("MATH")]}], courseGroups: []});
    const {preview, commit} = await prepare(f, body);
    assert.equal(preview.canApply, false, "同码跨年级不能提交");
    assert.deepEqual(changeKeys(preview, "BLOCK"), ["class:C01"], "冲突项要指向那个代码");
    const blocked = preview.changes.find((row) => row.action === "BLOCK");
    assert.ok(String(blocked.message || "").trim().length > 0, "冲突项要有可读原因");

    const response = await commitOf(f, {...body, ...commit});
    const value = data(response);
    assert.equal(value.state, "BLOCKED", "冲突提交按 200 + state=BLOCKED 返回，不是 500");
    assert.deepEqual(await termSnapshot(f.school, f.term.id), before, "冲突提交必须零写入");

    const audit = await waitForAudit(f.school.id, "SCHOOL_ORGANIZATION_IMPORT",
        (row) => row.statusCode === 200 && row.success === false);
    assert.deepEqual(audit.metadata, {}, "阻断的提交没有回执，审计里不记作用域");
});

test("an inactive class stays inactive and is reported as blocked", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("inactive");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    const retired = await makeClass(f.term, f.grade7, {code: "C09", name: "七年级（9）班", isActive: false});
    const before = await termSnapshot(f.school, f.term.id);
    const body = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        administrativeClasses: [{code: "C09", name: "七年级（9）班", subjectRules: [ruleDraft("MATH")]}],
        courseGroups: [],
    });

    const {preview, commit} = await prepare(f, body);
    assert.equal(preview.canApply, false, "导入不能把停用班复活");
    assert.deepEqual(changeKeys(preview, "BLOCK"), ["class:C09"]);
    assert.match(String(preview.changes.find((row) => row.action === "BLOCK").message), /停用/);
    const value = data(await commitOf(f, {...body, ...commit}));
    assert.equal(value.state, "BLOCKED");
    assert.deepEqual(await termSnapshot(f.school, f.term.id), before, "停用班不得被写入");
    const row = await prisma.workspace.findUnique({where: {id: retired.id}, select: {isActive: true}});
    assert.equal(row.isActive, false);
});

test("a course group with assignment history cannot change subject through the import", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("subjectlock");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    await prisma.teachingAssignment.create({data: {workspaceId: f.group.id, subjectId: f.physics.id,
        accountId: f.admin.id, position: "PRIMARY", isActive: true}});
    const before = await termSnapshot(f.school, f.term.id);
    // 把 A1 从物理改成数学；来源班同时补上数学的走班规则，让阻断只剩「改科」这一条。
    const body = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        administrativeClasses: [
            {code: "C01", name: "七年级（1）班", subjectRules: [ruleDraft("MATH", "COURSE_GROUP", false)]},
            {code: "C02", name: "七年级（2）班", subjectRules: [ruleDraft("MATH", "COURSE_GROUP", false)]},
        ],
        courseGroups: [{code: "A1", name: "七年级物理 A1", subjectCode: "MATH", isStudentSelectable: true,
            replaceSources: true, sourceClassCodes: ["C01", "C02"]}],
    });
    const {preview, commit} = await prepare(f, body);
    assert.equal(preview.canApply, false, "有任课历史的组不能改科");
    assert.deepEqual(changeKeys(preview, "BLOCK"), ["group:A1"], "改科冲突挂教学班行键");
    assert.match(String(preview.changes.find((row) => row.action === "BLOCK").message), /更换科目|科目/);
    const value = data(await commitOf(f, {...body, ...commit}));
    assert.equal(value.state, "BLOCKED");
    assert.deepEqual(await termSnapshot(f.school, f.term.id), before, "改科被拒后一行都不写");
});

test("a mismatched declaration only reports the target and writes nothing", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("declaration");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    // 文件声明的学校代码、学期名称、年级都对不上：产品必须只校验目标，不去读也不去规划班/组/学科。
    const body = draft(f, {declaration: {
        schoolCode: `${f.school.code}-X`,
        termName: "别的学期",
        gradeCode: "G1",
        gradeName: "高一年级",
        academicYear: TERM_YEAR,
        semester: TERM_SEMESTER,
    }});
    const before = await termSnapshot(f.school, f.term.id);
    const preview = data(await previewOf(f, body));

    assert.equal(preview.canApply, false, "声明不符时不能提交");
    assert.deepEqual([...new Set(preview.changes.map((row) => row.key))].sort(),
        ["declaration:grade", "declaration:schoolCode", "declaration:termName"], "只有声明类的三行");
    assert.ok(preview.changes.every((row) => row.action === "BLOCK" && /声明/.test(row.message)),
        "声明不符必须逐项 BLOCK 并说明原因");
    // 声明行的 current 必须是所选目标的真实值、after 是文件里的值，Console 才能并排展示给用户。
    const declaredSchool = preview.changes.find((row) => row.key === "declaration:schoolCode");
    assert.deepEqual([declaredSchool.current, declaredSchool.after], [f.school.code, `${f.school.code}-X`]);
    const declaredTerm = preview.changes.find((row) => row.key === "declaration:termName");
    assert.deepEqual([declaredTerm.current, declaredTerm.after], [f.term.name, "别的学期"]);
    const declaredGrade = preview.changes.find((row) => row.key === "declaration:grade");
    assert.deepEqual([declaredGrade.path, declaredGrade.current, declaredGrade.after],
        ["declaration.gradeCode", "八年级 · G8", "高一年级 · G1"], "年级声明按「名称 · 代码」并排");
    assert.match(declaredGrade.message, /所选年级/, "年级不符有专门的说法");
    assert.deepEqual(preview.evidence.map((row) => row.key), ["grade", "term"],
        "只观测目标本身，不观测任何班/组/学科");
    for (const row of preview.changes)
        assert.equal(/C81|C82|B1|MATH/.test(String(row.object) + String(row.path)), false,
            `声明类差异不应牵扯具体对象：${row.path}`);

    const value = data(await commitOf(f, {...body,
        expectedVersion: preview.version, expectedEvidence: preview.evidence}));
    assert.equal(value.state, "BLOCKED");
    assert.deepEqual(await termSnapshot(f.school, f.term.id), before, "声明不符必须零写入");
});

test("history that only exists in an earlier publication revision still locks the subject", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("histonly");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    // 没有当前 PublicationTarget，也没有任何任课：只有一条发布时的快照指向 A1。
    await seedHistoricalPublication(f, f.group.id, "只留在历史版本里的发布");
    const before = await termSnapshot(f.school, f.term.id);
    const body = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        administrativeClasses: [
            {code: "C01", name: "七年级（1）班", subjectRules: [ruleDraft("MATH", "COURSE_GROUP", false)]},
            {code: "C02", name: "七年级（2）班", subjectRules: [ruleDraft("MATH", "COURSE_GROUP", false)]},
        ],
        courseGroups: [{code: "A1", name: "七年级物理 A1", subjectCode: "MATH", isStudentSelectable: true,
            replaceSources: true, sourceClassCodes: ["C01", "C02"]}],
    });
    const {preview, commit} = await prepare(f, body);

    assert.equal(preview.canApply, false, "只有历史发布的教学班同样不能改科");
    assert.deepEqual(changeKeys(preview, "BLOCK"), ["group:A1"]);
    assert.match(String(preview.changes.find((row) => row.action === "BLOCK").message), /历史|科目/);

    const value = data(await commitOf(f, {...body, ...commit}));
    assert.equal(value.state, "BLOCKED");
    assert.deepEqual(await termSnapshot(f.school, f.term.id), before, "被历史锁住时零写入");
});

test("a historical group whose subject was removed cannot be repurposed with a new subject", async (t) => {
    if (!enabled) return t.skip(skip);
    for (const withHistory of [true, false]) {
        const f = await seed(withHistory ? "old-subject-removed" : "no-subject-no-history");
        await prisma.workspace.update({where: {id: f.group.id}, data: {subjectId: null}});
        if (withHistory) await seedHistoricalPublication(f, f.group.id, "原科目已移除的发布历史");
        const body = draft(f, {
            grade: {code: "G7", name: "七年级", sortOrder: 1}, subjects: [{code: "GEO", name: "地理"}],
            administrativeClasses: [{code: "C01", name: "七年级（1）班", subjectRules: [ruleDraft("GEO", "COURSE_GROUP")]}],
            courseGroups: [{code: "A1", name: "七年级地理 A1", subjectCode: "GEO", replaceSources: true, sourceClassCodes: ["C01"]}],
        });
        const before = await termSnapshot(f.school, f.term.id);
        const {preview, commit} = await prepare(f, body);
        const result = data(await commitOf(f, {...body, ...commit}));
        if (withHistory) {
            assert.equal(result.state, "BLOCKED");
            assert.deepEqual(changeKeys(preview, "BLOCK"), ["group:A1"]);
            assert.ok(preview.changes.some(row => row.action === "BLOCK" && row.path === "courseGroups[0].subjectCode"));
            assert.deepEqual(await termSnapshot(f.school, f.term.id), before);
        } else {
            assert.equal(result.state, "APPLIED");
            const group = await prisma.workspace.findUniqueOrThrow({where: {id: f.group.id}});
            assert.equal(group.subjectId, result.receipt.subjects.find(row => row.code === "GEO").id);
            assert.equal(result.receipt.courseGroups[0].id, f.group.id);
        }
    }
});

test("a publication revision added after the preview makes the commit stale", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("histlate");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    // 预览时 A1 只有历史里的「改科」这一件事、没有任何发布记录；预览之后才补上一条历史快照。
    // 产品的证据只在「本次要改科的组」上计算历史发布，所以这条历史恰好会动 group:A1 的证据。
    const body = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        // 把旧科目也写进文件：被阻断的那次观测不会再登记「旧科目」，写进学科表才能让差异键只剩那一组。
        subjects: [{code: "PHY", name: "物理"}],
        administrativeClasses: [
            {code: "C01", name: "七年级（1）班", subjectRules: [ruleDraft("MATH", "COURSE_GROUP", false)]},
            {code: "C02", name: "七年级（2）班", subjectRules: [ruleDraft("MATH", "COURSE_GROUP", false)]},
        ],
        courseGroups: [{code: "A1", name: "七年级物理 A1", subjectCode: "MATH", isStudentSelectable: true,
            replaceSources: true, sourceClassCodes: ["C01", "C02"]}],
    });
    const {preview, commit} = await prepare(f, body);
    assert.equal(preview.canApply, true, "还没有任何发布历史时改科可以提交");
    assert.ok(preview.evidence.some((row) => row.key === "group:A1"), "改科会观测该组");

    await seedHistoricalPublication(f, f.group.id, "预览之后才出现的发布");
    const afterHistory = await termSnapshot(f.school, f.term.id);

    const value = data(await commitOf(f, {...body, ...commit}));
    assert.equal(value.state, "STALE", `预览后新增历史只能 STALE，实际 ${value.state}`);
    assert.deepEqual(value.changedKeys, ["group:A1"], "差异键必须是那间教学班");
    assert.equal(value.preview?.version === preview.version, false, "STALE 要带回新预览");
    assert.deepEqual(await termSnapshot(f.school, f.term.id), afterHistory, "陈旧提交零写入");
});

test("a legacy web edit inside the previewed scope makes the commit stale", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("stale");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    // 草稿要把 C08 的数学改成走班；预览之后旧网页把这条规则改成「非必修随班」。
    const body = draft(f, {
        grade: {code: "G7", name: "七年级", sortOrder: 1},
        administrativeClasses: [{code: "C08", name: "七年级（8）班", replaceSubjectRules: true,
            subjectRules: [ruleDraft("MATH", "COURSE_GROUP", false)]}],
        courseGroups: [],
    });
    const {preview, commit} = await prepare(f, body);
    assert.equal(preview.canApply, true);

    await saveFullClassRules({
        request: async (method, path, body) => data(await call(f.adminToken, method, path, body)),
        path: legacyRulesPath(f.school.id, f.class8.id), termId: f.term.id,
        changes: [{subjectId: f.math.id, mode: "ADMIN_CLASS", compulsory: false}],
    });
    const afterLegacy = await termSnapshot(f.school, f.term.id);

    const value = data(await commitOf(f, {...body, ...commit}));
    assert.equal(value.state, "STALE", `旧网页改过之后只能 STALE，实际 ${value.state}`);
    assert.deepEqual(value.changedKeys, ["class:C08"], "STALE 要指出是哪个行键变了");
    assert.equal(value.preview?.version === preview.version, false, "STALE 要带回新的预览");
    assert.deepEqual(await termSnapshot(f.school, f.term.id), afterLegacy, "过期提交必须零写入");
});

test("activating the term after the preview refuses the old draft with 409", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("termchange");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    const body = draft(f);
    const {commit} = await prepare(f, body);

    await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: "ACTIVE"}});
    const afterActivation = await termSnapshot(f.school, f.term.id);

    failure(await commitOf(f, {...body, ...commit}), 409, "ORG_IMPORT_TERM_CHANGED");
    assert.deepEqual(await termSnapshot(f.school, f.term.id), afterActivation, "学期变化后旧草稿不得写入");

    // 归档后的旧学期同样不能再作为导入目标。
    await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: "ARCHIVED"}});
    failure(await previewOf(f, body), 409, "ORG_IMPORT_TERM_CHANGED");
});

test("the receipt belongs to the operator and the school", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("receipt");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    const body = draft(f);
    const {commit} = await prepare(f, body);
    const requestId = randomUUID();
    const receipt = assertApplied(data(await commitOf(f, {...body, ...commit}, {requestId})));
    assert.equal(receipt.requestId, requestId);

    const mine = data(await call(f.adminToken, "GET", receiptPath(f.school.id, requestId)));
    assert.deepEqual(mine, receipt, "本人读回执要与提交时的回执一致");

    // 回执只属于操作者本人：同校另一位管理员看不到；只读成员、别校管理员都进不来。
    failure(await call(f.admin2Token, "GET", receiptPath(f.school.id, requestId)),
        404, "ORG_IMPORT_RECEIPT_NOT_FOUND");
    failure(await call(f.adminToken, "GET", receiptPath(f.school.id, randomUUID())),
        404, "ORG_IMPORT_RECEIPT_NOT_FOUND");
    const other = await seed("receipt-other");
    failure(await call(other.adminToken, "GET", receiptPath(f.school.id, requestId)), 403);
    failure(await call(f.viewerToken, "GET", receiptPath(f.school.id, requestId)), 403);
});

test("the audit keeps only confirmed ids and counts, never credential fields", async (t) => {
    if (!enabled) return t.skip(skip);
    const f = await seed("audit");
    if (await missing(f)) return t.skip(IMPORT_PENDING);

    // 导入文件里夹带的口令类字段：产品要整份忽略，既不能进回执，也不能进审计。
    const secrets = ["P@ssw0rd-import-4271", "tok-import-4271", "tp-import-4271"];
    const body = {...draft(f), adminPassword: secrets[0], credentials: {token: secrets[1]},
        teacherPassword: secrets[2]};

    const {preview, commit} = await prepare(f, body);
    const requestId = randomUUID();
    const receipt = assertApplied(data(await commitOf(f, {...body, ...commit}, {requestId})));

    const audit = await waitForAudit(f.school.id, "SCHOOL_ORGANIZATION_IMPORT",
        (row) => row.metadata?.requestId === requestId);
    assert.equal(audit.success, true);
    assert.equal(audit.statusCode, 200);
    assert.equal(audit.actorAccountId, f.admin.id);
    assert.match(String(audit.requestPath), /organization-import$/);
    assert.deepEqual(Object.keys(audit.metadata).sort(),
        ["classes", "courseGroups", "gradeId", "requestId", "subjects", "termId"],
        "审计只记已确认 ID 与计数");
    assert.equal(audit.metadata.termId, f.term.id);
    assert.equal(audit.metadata.gradeId, receipt.gradeId);
    assert.equal(audit.metadata.classes, receipt.administrativeClasses.length);
    assert.equal(audit.metadata.courseGroups, receipt.courseGroups.length);
    assert.equal(audit.metadata.subjects, receipt.subjects.length);

    const auditText = `${JSON.stringify(audit.metadata)} ${audit.summary ?? ""}`;
    for (const secret of secrets) {
        assert.equal(auditText.includes(secret), false, `审计里出现了口令类字段：${secret}`);
        assert.equal(JSON.stringify(receipt).includes(secret), false, `回执里出现了口令类字段：${secret}`);
    }
    assert.equal(/password|token|authorization|secret/i.test(auditText), false, "审计里不该出现凭证字段名");

    // 预览也是 POST：它同样只写空的作用域，不落请求体。
    const previewAudit = await waitForAudit(f.school.id, "SCHOOL_ORGANIZATION_IMPORT_PREVIEW",
        (row) => row.statusCode === 200);
    assert.deepEqual(previewAudit.metadata, {}, "预览的审计不落请求体");
    for (const secret of secrets) {
        assert.equal(JSON.stringify(previewAudit.metadata).includes(secret), false);
    }
    assert.ok(preview.evidence.length > 0, "预览本身有效（否则上面的审计行没有意义）");
});
