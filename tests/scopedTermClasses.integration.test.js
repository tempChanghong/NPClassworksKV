// 指定学期的年级、行政班与学生名单——真实 PostgreSQL/HTTP 回归（独立脚本，便于在沙箱里直接看结果）。
//
// 合同（用户 m10708 / m10733）：
//   * `scopeVersion` 只随「目标学期自身」的状态变化（含切换实际启用学期、含 ABA）；学期内建年级/建班/改名单不改变它。
//   * 年级/班级并发用 `expectedUpdatedAt`；名单用 `expectedRevision` + `expectedClassVersion`；批量建班靠唯一约束 + 回执。
//   * 回执：`GET /classes/receipts/:requestId?gradeId=` → `data.id`（无归属 null）；`GET /classes/batch/:requestId?gradeId=` → `data.classes`（无归属 null）；
//     `GET /grades/receipts/:requestId` → `data.grade`。本人可反复只读，他人无内容。
//
// 接口未落盘时明确失败，不用 skip 冒充通过。

import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import {randomUUID} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import academicAdminRouter from "../routes/v2/academic-admin.js";
import errorHandler from "../middleware/errorHandler.js";

const run = process.env.RUN_DATABASE_TESTS === "true";
const databaseUrl = process.env.DATABASE_URL ?? "";
function isIsolatedDatabase() {
    try {
        const url = new URL(databaseUrl);
        return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
            && /^\/npclassworks_test(?:_[a-z0-9_]+)?$/i.test(url.pathname);
    } catch {
        return false;
    }
}
const PREFIX = `SCT${randomUUID().replaceAll("-", "").slice(0, 8)}`;

let server;
let base;
const passed = [];

const say = (text) => {
    console.log(text);
};

function api(...parts) {
    if (parts[1] === "academic-terms" && parts[3] !== "structure") parts.splice(3, 0, "structure");
    return "/api/v2/admin/schools/" + parts.join("/");
}

function decode(body) {
    if (typeof body !== "string") return body;
    try {
        return JSON.parse(body);
    } catch {
        return body;
    }
}

async function call(actor, method, suffix, body) {
    const response = await fetch(base + suffix, {
        method,
        headers: {
            "content-type": "application/json",
            "x-request-id": randomUUID(),
            ...(actor ? {authorization: `Bearer ${actor.accessToken}`} : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {status: response.status, body: decode(await response.text())};
}

const data = (response) => {
    assert.ok(response.status >= 200 && response.status < 300, `期望成功，实际 ${response.status} / ${JSON.stringify(response.body).slice(0, 240)}`);
    return response.body?.data ?? response.body;
};

function expect(response, status, code, label) {
    assert.equal(response.status, status, `${label}：期望 ${status}，实际 ${response.status} / ${JSON.stringify(response.body).slice(0, 240)}`);
    if (code) assert.equal(response.body?.code, code, `${label}：错误码 ${response.body?.code} ≠ ${code}`);
}

async function makeAccount(schoolId, code, role, suffix) {
    const username = `${PREFIX.toLowerCase()}-${suffix}`;
    const account = await prisma.account.create({
        data: {provider: "school-local", providerId: `${code}:${username}`, localUsername: username, name: `${suffix} 老师`},
    });
    await prisma.schoolMember.create({data: {schoolId, accountId: account.id, role}});
    account.accessToken = (await generateTokenPair(account)).accessToken;
    return account;
}

async function step(label, body) {
    const started = Date.now();
    await body();
    passed.push(label);
    say(String(passed.length) + "/6 组通过");
}

async function main() {
    const app = express();
    app.use(express.json({limit: "2mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;

    const school = await prisma.school.create({data: {code: `${PREFIX}MAIN`, name: `${PREFIX} 中学`}});
    const other = await prisma.school.create({data: {code: `${PREFIX}OTHER`, name: `${PREFIX} 另一校`}});
    const owner = await makeAccount(school.id, school.code, "OWNER", "owner");
    const admin = await makeAccount(school.id, school.code, "ADMIN", "admin");
    const viewer = await makeAccount(school.id, school.code, "VIEWER", "viewer");
    const foreign = await makeAccount(other.id, other.code, "OWNER", "foreign");

    const makeTerm = (status, year) => prisma.academicTerm.create({data: {schoolId: school.id, status, academicYear: year, semester: 1, name: "春季学期"}});
    const archived = await makeTerm("ARCHIVED", 2097);
    const draft = await makeTerm("DRAFT", 2098);
    const active = await makeTerm("ACTIVE", 2099);

    const gradeOf = (termId, code, name, sortOrder) => prisma.grade.create({data: {termId, code, name, sortOrder}});
    const roomOf = (termId, gradeId, code, name) => prisma.workspace.create({data: {termId, gradeId, code, name, type: "ADMIN_CLASS", isActive: true, isStudentSelectable: true}});

    const grade7 = await gradeOf(active.id, "G7", "七年级", 1);
    const grade8 = await gradeOf(draft.id, "G8", "八年级", 1);
    const class71 = await roomOf(active.id, grade7.id, "G7-C01", "高一（1）班");
    await roomOf(draft.id, grade8.id, "G8-C01", "八年级（1）班");
    await prisma.administrativeClassStudent.create({data: {administrativeClassId: class71.id, studentNumber: "001", name: "张三", isActive: true}});

    const structure = async (termId, actor = admin) => data(await call(actor, "GET", api(school.id, "academic-terms", termId, "structure")));
    const gradeCodes = body => (body?.grades ?? []).map(row => row.code);
    const classCodes = body => (body?.classes ?? []).map(row => row.code);


    const changeStatus = async (termId, action, rebindScreens = false) => {
        const previewPath = api(school.id, "term-preparation", "terms", termId, "status-preview");
        const preview = data(await call(owner, "POST", previewPath, {action, rebindScreens}));
        return call(owner, "POST", api(school.id, "term-preparation", "terms", termId, "status"), {action, rebindScreens, force: false, requestId: randomUUID(), proof: preview?.proof});
    };
    const probe = await call(admin, "GET", api(school.id, "academic-terms", active.id, "structure"));
    assert.equal(probe.status, 200, `结构接口必须就绪，实际 ${probe.status} / ${JSON.stringify(probe.body).slice(0, 200)}`);

    await step("三学期同名按 id 区分", async () => {
        const current = await structure(active.id);
        assert.equal(current.term.id, active.id);
        assert.equal(current.term.status, "ACTIVE");
        assert.ok(current.scopeVersion, "scopeVersion 必须存在");
        assert.deepEqual(gradeCodes(current), ["G7"]);
        assert.equal((current.classes ?? []).find(row => row.id === class71.id)?.gradeName, "七年级");
        assert.deepEqual(gradeCodes(await structure(draft.id)), ["G8"]);
        expect(await call(foreign, "GET", api(other.id, "academic-terms", active.id, "structure")), 404, null, "外校按 id 取学期");
    });

    await step("scopeVersion 只随学期自身状态变化", async () => {
        const before = await structure(draft.id);
        expect(await call(admin, "POST", api(school.id, "academic-terms", draft.id, "grades"), {requestId: randomUUID(), code: "G9", name: "九年级", sortOrder: 3, expectedScope: before.scopeVersion}), 201, null, "学期内建年级");
        assert.equal((await structure(draft.id)).scopeVersion, before.scopeVersion, "建年级不得改变 scopeVersion");
        expect(await call(admin, "POST", api(school.id, "academic-terms", draft.id, "classes"), {requestId: randomUUID(), gradeId: grade8.id, code: "G8-C02", name: "八年级（2）班", isStudentSelectable: true, expectedScope: before.scopeVersion}), 201, null, "学期内建班");
        assert.equal((await structure(draft.id)).scopeVersion, before.scopeVersion, "建班不得改变 scopeVersion");

        expect(await changeStatus(draft.id, "ACTIVATE"), 200, null, "启用草稿学期");
        const afterActivate = await structure(draft.id);
        assert.notEqual(afterActivate.scopeVersion, before.scopeVersion, "学期自身状态变化必须改变 scopeVersion");
        expect(await call(admin, "POST", api(school.id, "academic-terms", draft.id, "classes"), {requestId: randomUUID(), gradeId: grade8.id, code: "G8-C03", name: "八年级（3）班", isStudentSelectable: true, expectedScope: before.scopeVersion}), 409, "TERM_STRUCTURE_SCOPE_CHANGED", "旧 scope 写班");
        assert.ok(!classCodes(await structure(draft.id)).includes("G8-C03"), "被拒的写不得落库");

        expect(await changeStatus(draft.id, "ARCHIVE"), 200, null, "归档");
        expect(await changeStatus(draft.id, "DRAFT"), 200, null, "改回草稿");
        const afterAba = await structure(draft.id);
        assert.notEqual(afterAba.scopeVersion, afterActivate.scopeVersion, "ABA 也必须改变 scopeVersion");
        expect(await call(admin, "POST", api(school.id, "academic-terms", draft.id, "classes"), {requestId: randomUUID(), gradeId: grade8.id, code: "G8-C04", name: "八年级（4）班", isStudentSelectable: true, expectedScope: afterActivate.scopeVersion}), 409, "TERM_STRUCTURE_SCOPE_CHANGED", "ABA 后旧 scope");
    });

    await step("年级按 expectedUpdatedAt，code 学期内唯一", async () => {
        const current = await structure(active.id);
        const mine = (current.grades ?? []).find(row => row.id === grade7.id);
        expect(await call(admin, "POST", api(school.id, "academic-terms", active.id, "grades"), {requestId: randomUUID(), code: "G7", name: "重复", sortOrder: 9, expectedScope: current.scopeVersion}), 409, null, "重复 code");
        expect(await call(admin, "PATCH", api(school.id, "academic-terms", active.id, "grades", grade7.id), {name: "七年级（改）", expectedUpdatedAt: mine.updatedAt, expectedScope: current.scopeVersion}), 200, null, "用自己的 updatedAt 改名");
        expect(await call(admin, "PATCH", api(school.id, "academic-terms", active.id, "grades", grade7.id), {name: "旧值", expectedUpdatedAt: mine.updatedAt, expectedScope: current.scopeVersion}), 409, null, "旧 updatedAt");
        expect(await call(admin, "PATCH", api(school.id, "academic-terms", active.id, "grades", grade8.id), {name: "跨学期", expectedUpdatedAt: mine.updatedAt, expectedScope: current.scopeVersion}), 404, null, "跨学期 gradeId");
    });

    await step("单班/批量/年级回执：本人可读、无归属为 null", async () => {
        const current = await structure(active.id);
        const one = data(await call(admin, "POST", api(school.id, "academic-terms", active.id, "classes"), {requestId: randomUUID(), gradeId: grade7.id, code: "G7-C02", name: "高一（2）班", isStudentSelectable: true, expectedScope: current.scopeVersion}));
        assert.ok(one.id);
        assert.equal(data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "classes", "receipts", one.requestId) + `?gradeId=${grade7.id}`)).id, one.id, "本人单班回执");
        assert.equal(data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "classes", "receipts", randomUUID()) + `?gradeId=${grade7.id}`)).id, null, "无归属单班回执为 null");
        expect(await call(viewer, "GET", api(school.id, "academic-terms", active.id, "classes", "receipts", one.requestId) + `?gradeId=${grade7.id}`), 403, null, "VIEWER 读单班回执");

        const batch = data(await call(admin, "POST", api(school.id, "academic-terms", active.id, "classes", "batch"), {requestId: randomUUID(), gradeId: grade7.id, expectedScope: current.scopeVersion, classes: [{code: "G7-C03", name: "高一（3）班", isStudentSelectable: true}, {code: "G7-C04", name: "高一（4）班", isStudentSelectable: true}]}));
        assert.equal(batch.classes.length, 2);
        const replay = await call(admin, "POST", api(school.id, "academic-terms", active.id, "classes", "batch"), {requestId: batch.requestId, gradeId: grade7.id, expectedScope: current.scopeVersion, classes: [{code: "G7-C03", name: "高一（3）班", isStudentSelectable: true}, {code: "G7-C04", name: "高一（4）班", isStudentSelectable: true}]});
        assert.ok([200, 201].includes(replay.status), `同编号重放应回放，实际 ${replay.status}`);
        assert.equal(data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "classes", "batch", batch.requestId) + `?gradeId=${grade7.id}`)).classes.length, 2, "本人批量回执");
        assert.equal(data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "classes", "batch", randomUUID()) + `?gradeId=${grade7.id}`)).classes, null, "无归属批量回执为 null");

        const created = data(await call(admin, "POST", api(school.id, "academic-terms", active.id, "grades"), {requestId: randomUUID(), code: "GA", name: "附中", sortOrder: 5, expectedScope: current.scopeVersion}));
        assert.equal(data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "grades", "receipts", created.requestId))).grade.id, created.grade.id, "年级回执");
        assert.equal(data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "grades", "receipts", randomUUID()))).grade, null, "无归属年级回执");
    });

    await step("名单：001 保留、旧 revision 冲突、停用班只读", async () => {
        const scope = (await structure(active.id)).scopeVersion;
        const read = data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "classes", class71.id, "students")));
        assert.ok(read.revision);
        assert.ok((read.students ?? []).some(row => String(row.studentNumber ?? row.studentId) === "001"), "001 必须原样回读");
        const saved = data(await call(admin, "PUT", api(school.id, "academic-terms", active.id, "classes", class71.id, "students"), {students: [{studentNumber: "001", name: "张三"}, {studentNumber: "002", name: "李四"}], expectedRevision: read.revision, expectedClassVersion: read.classVersion, expectedScope: scope}));
        assert.notEqual(saved.revision, read.revision, "保存后 revision 前进");
        const afterSave = data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "classes", class71.id, "students")));
        expect(await call(admin, "PUT", api(school.id, "academic-terms", active.id, "classes", class71.id, "students"), {students: [], expectedRevision: read.revision, expectedClassVersion: afterSave.classVersion, expectedScope: scope}), 409, "CLASS_ROSTER_CONFLICT", "旧 revision");

        const latest = data(await call(admin, "GET", api(school.id, "academic-terms", active.id, "classes", class71.id, "students")));
        await prisma.workspace.update({where: {id: class71.id}, data: {isActive: false}});
        expect(await call(admin, "PUT", api(school.id, "academic-terms", active.id, "classes", class71.id, "students"), {students: [], expectedRevision: latest.revision, expectedScope: scope}), 409, "CLASS_ROSTER_CLASS_INACTIVE", "停用班写名单");
        await prisma.workspace.update({where: {id: class71.id}, data: {isActive: true}});
        assert.deepEqual(classCodes(await structure(archived.id)), [], "归档学期没有班");
    });

    await step("权限", async () => {
        expect(await call(null, "GET", api(school.id, "academic-terms", active.id, "structure")), 401, null, "匿名");
        const viewerRead = await call(viewer, "GET", api(school.id, "academic-terms", active.id, "structure"));
        // 真实契约：整个指定学期结构面（含 GET）都要求学校管理员，VIEWER 读也 403。
        expect(viewerRead, 403, "SCHOOL_ADMIN_REQUIRED", "VIEWER 读");
        expect(await call(viewer, "POST", api(school.id, "academic-terms", active.id, "grades"), {requestId: randomUUID(), code: "GX", name: "越权", sortOrder: 1, expectedScope: "x"}), 403, "SCHOOL_ADMIN_REQUIRED", "VIEWER 建年级");
        expect(await call(foreign, "POST", api(school.id, "academic-terms", active.id, "grades"), {requestId: randomUUID(), code: "GY", name: "跨校", sortOrder: 1, expectedScope: "x"}), 403, null, "外校写");
    });

    say(String(passed.length) + "/6 组通过");
}

test("scoped term classes via HTTP and PostgreSQL", {skip: !run && "需要 RUN_DATABASE_TESTS=true 与隔离数据库"}, async () => {
    assert.ok(isIsolatedDatabase(), "需要环回隔离库 npclassworks_test*");
    try {
        await main();
    } finally {
        if (server) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        await prisma.$executeRawUnsafe('DELETE FROM "Student" WHERE "workspaceId" IN (SELECT id FROM "Workspace" WHERE "termId" IN (SELECT id FROM "AcademicTerm" WHERE "schoolId" IN (SELECT id FROM "School" WHERE code LIKE $1)))', `${PREFIX}%`).catch(() => {});
        await prisma.$executeRawUnsafe('DELETE FROM "Workspace" WHERE "termId" IN (SELECT id FROM "AcademicTerm" WHERE "schoolId" IN (SELECT id FROM "School" WHERE code LIKE $1))', `${PREFIX}%`).catch(() => {});
        await prisma.$executeRawUnsafe('DELETE FROM "Grade" WHERE "termId" IN (SELECT id FROM "AcademicTerm" WHERE "schoolId" IN (SELECT id FROM "School" WHERE code LIKE $1))', `${PREFIX}%`).catch(() => {});
        await prisma.$executeRawUnsafe('DELETE FROM "AcademicTerm" WHERE "schoolId" IN (SELECT id FROM "School" WHERE code LIKE $1)', `${PREFIX}%`).catch(() => {});
        await prisma.$executeRawUnsafe('DELETE FROM "SchoolMember" WHERE "schoolId" IN (SELECT id FROM "School" WHERE code LIKE $1)', `${PREFIX}%`).catch(() => {});
        await prisma.$executeRawUnsafe('DELETE FROM "Account" WHERE "providerId" LIKE $1', `${PREFIX.toLowerCase()}%`).catch(() => {});
        await prisma.$executeRawUnsafe('DELETE FROM "School" WHERE code LIKE $1', `${PREFIX}%`).catch(() => {});
        await prisma.$disconnect().catch(() => {});
    }
});
