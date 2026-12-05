import assert from "node:assert/strict";
import {before, after, beforeEach, test, mock} from "node:test";
import express from "express";
import {createHmac, createHash} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {generateAccessToken} from "../utils/tokenManager.js";
import adminRouter from "../routes/v2/academic-admin.js";
import screenRouter from "../routes/v2/classroom-screens.js";
import meRouter from "../routes/v2/academic-me.js";
import setupRouter from "../routes/v2/setup.js";

let server, origin, members, school, writes, screenActive, verifiedOwners;
const restore = [];
function stub(object, method, implementation) {
    const original = object[method];
    object[method] = mock.fn(implementation);
    restore.push(() => { object[method] = original; });
}
const accounts = new Map(["owner", "admin", "teacher", "outsider"].map((id) =>
    [id, {id, name: id, provider: "school-local", providerId: "TEST:" + id, localPasswordHash: "original-hash", tokenVersion: 1}]));
const token = (id) => generateAccessToken(accounts.get(id), `session:${id}`);
const key = (schoolId, accountId) => schoolId + ":" + accountId;
const screenTokenHash = createHash("sha256").update("screen-token").digest("hex");
const classroom = id => ({
    id, termId: "term", gradeId: "grade", type: "ADMIN_CLASS", code: "G1-C1",
    isActive: true, subjectRules: [], term: {schoolId: "school-a", status: "ACTIVE"},
});
const screen = () => ({
    id: "screen-a", administrativeClassId: "class-a", schoolId: "school-a", isActive: screenActive,
    tokenHash: screenTokenHash, credentialVersion: 1, lastUsedAt: new Date(),
    administrativeClass: classroom("class-a"),
});

before(async () => {
    stub(prisma.account, "findUnique", async ({where}) => where.id ? accounts.get(where.id) || null : [...accounts.values()].find((a) => a.providerId === where.provider_providerId?.providerId) || null);
    stub(prisma.accountSession, "findUnique", async ({where}) => {
        const accountId = where.id.slice("session:".length);
        return where.id === `session:${accountId}` && accounts.has(accountId)
            ? {accountId, expiresAt: new Date(Date.now() + 60_000), revokedAt: null} : null;
    });
    stub(prisma.schoolMember, "findUnique", async ({where}) => {
        const {schoolId, accountId} = where.schoolId_accountId;
        return members.get(key(schoolId, accountId)) || null;
    });
    stub(prisma.schoolMember, "findMany", async ({where, include}) =>
        [...members.values()].filter((m) => (!where.schoolId || m.schoolId === where.schoolId) && (!where.accountId || m.accountId === where.accountId))
            .map((m) => include?.school ? {...m, school: {...school, terms: []}} : m));
    stub(prisma.schoolMember, "findFirst", async ({where}) => [...members.values()].find(
        m => m.accountId === where.accountId && where.role.in.includes(m.role)) || null);
    stub(prisma.schoolMember, "count", async ({where}) =>
        [...members.values()].filter((m) => m.schoolId === where.schoolId && m.role === where.role).length);
    stub(prisma.schoolMember, "upsert", async ({where, update, create}) => {
        writes++;
        const k = key(where.schoolId_accountId.schoolId, where.schoolId_accountId.accountId);
        const m = members.has(k) ? {...members.get(k), ...update} : create;
        members.set(k, m); return m;
    });
    stub(prisma.schoolMember, "delete", async ({where}) => {
        writes++; members.delete(key(where.schoolId_accountId.schoolId, where.schoolId_accountId.accountId));
    });
    stub(prisma.school, "findUnique", async ({where}) => where.id === "school-a" ? school : null);
    stub(prisma.school, "update", async ({data}) => { writes++; Object.assign(school, data); return school; });
    stub(prisma.auditLog, "create", async () => ({}));
    stub(prisma, "$transaction", async (fn) => fn(prisma));
    stub(prisma, "$queryRaw", async (sql, schoolId) => {
        const query = sql.join("?");
        if (query.includes('FROM "SchoolMember" m JOIN "Account"')) {
            return [...members.values()].filter(m => m.schoolId === schoolId && m.role === "OWNER")
                .map(m => ({accountId: m.accountId, role: m.role, hasCredentials: true,
                    localDisabled: false, verifiedAt: verifiedOwners.has(m.accountId) ? new Date() : null}));
        }
        if (query.includes('FROM "ClassroomScreenBinding"') && schoolId === "screen-a") return [screen()];
        return [];
    });
    stub(prisma, "$executeRaw", async () => 1);
    stub(prisma.classroomScreenBinding, "findUnique", async ({where}) => where.tokenHash === screenTokenHash ? screen() : null);
    stub(prisma.administrativeClassStudent, "findMany", async ({where}) => [{id: "student", administrativeClassId: where.administrativeClassId}]);
    stub(prisma.workspace, "findMany", async ({where}) =>
        ["class-a", "class-b"].filter(id => !where?.id?.in || where.id.in.includes(id)).map(classroom));
    stub(prisma.academicTerm, "findFirst", async () => ({id: "term", name: "测试学期"}));
    stub(prisma.account, "upsert", async () => { writes++; return accounts.get("owner"); });
    const app = express();
    app.use(express.json());
    app.use("/api/v2/admin", adminRouter);
    app.use("/api/v2/classroom-screens", screenRouter);
    app.use("/api/v2/setup", setupRouter);
    app.use("/api/v2/me", meRouter);
    app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({code: error.code, message: error.message}));
    server = await new Promise((done) => { const s = app.listen(0, "127.0.0.1", () => done(s)); });
    origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => { if (server) await new Promise((done) => server.close(done)); restore.reverse().forEach((fn) => fn()); });
beforeEach(() => {
    writes = 0; screenActive = true; verifiedOwners = new Set(["owner"]);
    members = new Map([["owner", "OWNER"], ["admin", "ADMIN"], ["teacher", "VIEWER"]].map(([accountId, role]) =>
        [key("school-a", accountId), {schoolId: "school-a", accountId, role}]));
    school = {id: "school-a", name: "测试学校", code: "TEST", teacherAuthMode: "LOCAL_PIN", teacherSharedPasswordHash: "private-hash", updatedAt: new Date()};
});
async function request(path, {actor, headers = {}, method = "GET", body} = {}) {
    return fetch(origin + path, {method, headers: {...(actor ? {Authorization: "Bearer " + token(actor)} : {}),
        "Content-Type": "application/json", ...headers}, ...(body ? {body: JSON.stringify(body)} : {})});
}
const profile = "/api/v2/admin/schools/school-a/profile";
test("management HTTP rejects anonymous, invalid and screen credentials", async () => {
    for (const headers of [{}, {Authorization: "Bearer invalid"}, {"X-Classworks-Screen-Token": "screen-token"},
        {Authorization: "Screen screen-token"}, {Authorization: "Bearer screen-token"}]) {
        assert.equal((await request(profile, {headers})).status, 401);
    }
    assert.equal(writes, 0);
});
test("teacher and another school's administrator cannot read or mutate school administration", async () => {
    members.set(key("school-b", "outsider"), {schoolId: "school-b", accountId: "outsider", role: "ADMIN"});
    for (const actor of ["teacher", "outsider"]) {
        for (const path of [profile, "/api/v2/admin/schools/school-a/members", "/api/v2/admin/schools/school-a/local-accounts",
            "/api/v2/admin/schools/school-a/classroom-screens", "/api/v2/admin/schools/school-a/audit-logs"]) {
            const res = await request(path, {actor});
            assert.equal(res.status, 403, actor + " " + path);
            assert.equal((await res.json()).code, "SCHOOL_ADMIN_REQUIRED");
        }
        assert.equal((await request(profile, {actor, method: "PATCH", body: {name: "unauthorized"}})).status, 403);
    }
    assert.equal(writes, 0); assert.equal(school.name, "测试学校");
});
test("school ADMIN and OWNER can read management profile without receiving password hashes", async () => {
    for (const actor of ["admin", "owner"]) {
        const res = await request(profile, {actor});
        assert.equal(res.status, 200);
        const {data} = await res.json();
        assert.equal(data.hasSharedTeacherPassword, true);
        assert.equal(data.teacherSharedPasswordHash, undefined);
    }
    const expectedUpdatedAt = school.updatedAt.toISOString();
    assert.equal((await request(profile, {actor: "admin", method: "PATCH",
        body: {name: "authorized", expectedUpdatedAt}})).status, 200);
    assert.equal(school.name, "authorized");
});
test("ADMIN cannot grant OWNER, demote OWNER or delete OWNER", async () => {
    const path = "/api/v2/admin/schools/school-a/members";
    for (const body of [{accountId: "teacher", role: "OWNER"}, {accountId: "owner", role: "VIEWER"}]) {
        const res = await request(path, {actor: "admin", method: "PUT", body});
        assert.equal(res.status, 403);
        assert.equal((await res.json()).code, "SCHOOL_OWNER_REQUIRED");
    }
    assert.equal((await request(path + "/owner", {actor: "admin", method: "DELETE"})).status, 403);
    assert.equal(members.get(key("school-a", "owner")).role, "OWNER"); assert.equal(writes, 0);
});
test("last OWNER cannot demote or delete themselves; adding a successor enables demotion", async () => {
    const path = "/api/v2/admin/schools/school-a/members";
    assert.equal((await request(path, {actor: "owner", method: "PUT", body: {accountId: "owner", role: "ADMIN"}})).status, 409);
    assert.equal((await request(path + "/owner", {actor: "owner", method: "DELETE"})).status, 409);
    assert.equal(writes, 0);
    assert.equal((await request(path, {actor: "owner", method: "PUT", body: {accountId: "admin", role: "OWNER"}})).status, 200);
    const stillBlocked = await request(path, {actor: "owner", method: "PUT", body: {accountId: "owner", role: "ADMIN"}});
    assert.equal(stillBlocked.status, 409);
    assert.equal((await stillBlocked.json()).code, "OWNER_SUCCESSOR_NOT_READY");
    verifiedOwners.add("admin");
    assert.equal((await request(path, {actor: "owner", method: "PUT", body: {accountId: "owner", role: "ADMIN"}})).status, 200);
});
test("account credentials cannot substitute for a screen binding", async () => {
    assert.equal((await request("/api/v2/classroom-screens/session", {actor: "admin"})).status, 401);
});
test("setup endpoints reject tokens signed with an empty key when setup key is unconfigured", async () => {
    const previous = process.env.BOOTSTRAP_SETUP_KEY;
    delete process.env.BOOTSTRAP_SETUP_KEY;
    try {
        const body = Buffer.from(JSON.stringify({purpose: "classworks-instance-setup", exp: Math.floor(Date.now() / 1000) + 600})).toString("base64url");
        const signature = createHmac("sha256", "").update(body).digest("base64url");
        const res = await request("/api/v2/setup/organization/template", {headers: {"X-Classworks-Setup-Token": body + "." + signature}});
        assert.equal(res.status, 503);
        assert.equal((await res.json()).code, "SETUP_KEY_NOT_CONFIGURED");
    } finally { if (previous === undefined) delete process.env.BOOTSTRAP_SETUP_KEY; else process.env.BOOTSTRAP_SETUP_KEY = previous; }
});

test("valid screen reads only its bound roster and cannot publish to another classroom", async () => {
    const headers = {"X-Classworks-Screen-Token": "screen-token"};
    const res = await request("/api/v2/classroom-screens/students?administrativeClassId=class-b", {headers});
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data[0].administrativeClassId, "class-a");
    const denied = await request("/api/v2/classroom-screens/publications", {headers, method: "POST", body: {targetWorkspaceIds: ["class-b"], content: "forbidden"}});
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "SCREEN_TARGET_FORBIDDEN");
    assert.equal(writes, 0);
    screenActive = false;
    assert.equal((await request("/api/v2/classroom-screens/students", {headers})).status, 401);
});

test("ADMIN cannot overwrite an existing OWNER through administrator creation or teacher import", async () => {
    const create = await request("/api/v2/admin/schools/school-a/local-admins", {actor: "admin", method: "POST",
        body: {username: "owner", name: "attempt", pin: "123456", role: "ADMIN"}});
    assert.equal(create.status, 403);
    assert.equal((await create.json()).code, "SCHOOL_OWNER_REQUIRED");
    const imported = await request("/api/v2/admin/local-teachers/import", {actor: "admin", method: "POST",
        body: {schoolId: "school-a", assignmentPlan: {assignments: [{username: "owner", name: "attempt", pin: "123456", workspaceCodes: ["G1-C1"]}]}}});
    assert.equal(imported.status, 403);
    assert.equal((await imported.json()).code, "SCHOOL_OWNER_REQUIRED");
    assert.equal(writes, 0);
    assert.equal(accounts.get("owner").localPasswordHash, "original-hash");
});
test("VIEWER school context never returns shared password hashes", async () => {
    const res = await request("/api/v2/me/schools", {actor: "teacher"});
    assert.equal(res.status, 200);
    const {data} = await res.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].school.id, "school-a");
    assert.equal(Object.hasOwn(data[0].school, "teacherSharedPasswordHash"), false);
});

test("school status requires a current school administrator for every refresh", async () => {
    const path = "/api/v2/me/server-status";
    const anonymous = await request(path);
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get("cache-control"), /no-store/);
    for (const role of ["VIEWER", "MANAGER"]) {
        members.get(key("school-a", "teacher")).role = role;
        const denied = await request(path, {actor: "teacher"});
        assert.equal(denied.status, 403);
        assert.equal((await denied.json()).code, "SCHOOL_ADMIN_REQUIRED");
    }
    members.delete(key("school-a", "admin"));
    assert.equal((await request(path, {actor: "admin"})).status, 403);
    assert.equal(writes, 0);
});
