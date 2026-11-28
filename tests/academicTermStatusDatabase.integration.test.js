// 学期状态（DRAFT/ACTIVE/ARCHIVED）的真实数据库回归：读目录、预览、提交、回执。
// 覆盖：三状态目录、权限、按班级代码改绑大屏、只读回执、陈旧预览、双管理员抢先、归档保留大屏、强制启用不恢复停用账号。
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {randomUUID} from "node:crypto";

const RUN = process.env.RUN_DATABASE_TESTS === "true" &&
    /^\/npclassworks_test(?:_[a-z0-9_]+)?$/.test(new URL(process.env.DATABASE_URL ?? "postgresql:///none").pathname ?? "");

const {prisma} = RUN ? await import("../utils/prisma.js") : {prisma: null};
const academicAdminRouter = RUN ? (await import("../routes/v2/academic-admin.js")).default : null;
const academicCatalogRouter = RUN ? (await import("../routes/v2/academic-catalog.js")).default : null;
const academicMeRouter = RUN ? (await import("../routes/v2/academic-me.js")).default : null;
const errorHandler = RUN ? (await import("../middleware/errorHandler.js")).default : null;

const later = RUN ? await import("../utils/tokenManager.js") : null;
const {generateTokenPair} = later ?? {};
const {hashLocalPin} = RUN ? await import("../services/localAccountService.js") : {hashLocalPin: () => null};

const PREFIX = `ATS${Date.now().toString(36).slice(-6).toUpperCase()}`;
const localProviderId = (schoolCode, username) => `${schoolCode}:${username}`;
const app = express();
let server = null;
let origin = null;

function data(response) {
    assert.ok(response.status >= 200 && response.status < 300, `期望 2xx，实际 ${response.status}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body?.success, true, `信封 success 应为 true: ${JSON.stringify(response.body)}`);
    return response.body.data;
}

function failure(response, status, code) {
    assert.equal(response.status, status, `期望 ${status}，实际 ${response.status}: ${JSON.stringify(response.body)}`);
    const body = response.body ?? {};
    const actual = body.code ?? body.error?.code ?? body.error?.status;
    if (code) assert.equal(actual, code, `期望错误码 ${code}，实际 ${actual}: ${JSON.stringify(body)}`);
    return body;
}

const call = async (actor, method, path, body) => {
    const headers = {};
    if (actor?.accessToken) headers.authorization = `Bearer ${actor.accessToken}`;
    let payload;
    if (body !== undefined) {
        headers["content-type"] = "application/json";
        payload = JSON.stringify(body);
    }
    const response = await fetch(`${origin}${path}`, {method, headers, body: payload});
    const text = await response.text();
    let parsed = text;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        // 保留原始文本，便于错误信息里看到产品返回。
    }
    return {status: response.status, body: parsed, headers: response.headers};
};

const makeSchool = (suffix) => prisma.school.create({
    data: {code: `${PREFIX}${suffix}`, name: `学期状态测试学校 ${suffix}`},
});

const makeAccount = async (school, username, role) => {
    const account = await prisma.account.create({
        data: {
            provider: "school-local",
            providerId: localProviderId(school.code, username),
            name: `${username} 老师`,
            localUsername: username,
            localPasswordHash: await hashLocalPin("4825"),
            email: `${PREFIX}.${username}@example.test`.toLowerCase(),
        },
    });
    await prisma.schoolMember.create({
        data: {school: {connect: {id: school.id}}, account: {connect: {id: account.id}}, role},
    });
    account.accessToken = (await generateTokenPair(account)).accessToken;
    return account;
};

const makeTerm = (school, academicYear, name, status) => prisma.academicTerm.create({
    data: {schoolId: school.id, name, academicYear, semester: 1, status},
});

const makeGrade = (term, code, name) => prisma.grade.create({
    data: {term: {connect: {id: term.id}}, code, name, sortOrder: 1},
});

const makeClass = (term, code, name) => prisma.workspace.create({
    data: {term: {connect: {id: term.id}}, name, code, type: "ADMIN_CLASS", isActive: true, isStudentSelectable: true},
});

const makeScreen = (school, classroom, name, creator) => prisma.classroomScreenBinding.create({
    data: {
        school: {connect: {id: school.id}},
        administrativeClass: {connect: {id: classroom.id}},
        createdBy: {connect: {id: creator.id}},
        name,
        loginCode: `${PREFIX}${randomUUID().slice(0, 8)}`.slice(0, 32),
        tokenHash: `token-${randomUUID()}`,
        isActive: true,
        npepBindingRevision: 1,
    },
});

const statusPreviewPath = (schoolId, termId) => `/api/v2/admin/schools/${schoolId}/term-preparation/terms/${termId}/status-preview`;
const statusPath = (schoolId, termId) => `/api/v2/admin/schools/${schoolId}/term-preparation/terms/${termId}/status`;
const receiptPath = (schoolId, requestId) => `/api/v2/admin/schools/${schoolId}/term-preparation/status-receipts/${requestId}`;

const previewStatus = async (actor, school, termId, input) => data(await call(actor, "POST", statusPreviewPath(school.id, termId), input));

const commitStatus = async (actor, school, termId, input) => {
    const body = {action: input.action, rebindScreens: input.rebindScreens ?? true};
    const preview = await previewStatus(actor, school, termId, body);
    const requestId = randomUUID();
    const response = await call(actor, "POST", statusPath(school.id, termId), {
        ...body, requestId, proof: preview.proof, force: input.force === true,
    });
    return {preview, requestId, response};
};

const termStatuses = async (school) => {
    const rows = await prisma.academicTerm.findMany({where: {schoolId: school.id}, orderBy: {academicYear: "asc"}});
    return new Map(rows.map((row) => [row.academicYear, row.status]));
};

test("academic term status database guard", async (t) => {
    if (!RUN) {
        t.skip("未设置 RUN_DATABASE_TESTS=true（或 DATABASE_URL 不是 npclassworks_test 库），跳过学期状态回归");
        return;
    }
    if (!prisma) {
        t.skip("数据库客户端不可用");
        return;
    }

    app.use(express.json({limit: "4mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use("/api/v2/catalog", academicCatalogRouter);
    app.use("/api/v2/me", academicMeRouter);
    app.use(errorHandler);
    server = await new Promise((resolve) => {
        const started = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    process.env.FRONTEND_URL ??= "https://school.example.test/";

    let school = null;
    let owner;
    let admin;
    let viewer;
    let activeTerm;
    let archivedTerm;
    let draftTerm;
    let activeClass;
    let activeClassB;
    let draftClass;
    let draftClassB;
    let screenA;
    let screenB;

    const reset = async () => {
        if (!school) return;
        await prisma.classroomScreenBinding.deleteMany({where: {schoolId: school.id}});
        await prisma.gradeLeadership.deleteMany({where: {grade: {term: {schoolId: school.id}}}});
        await prisma.administrativeClassLeadership.deleteMany({where: {administrativeClass: {term: {schoolId: school.id}}}});
        await prisma.workspace.deleteMany({where: {term: {schoolId: school.id}}});
        await prisma.grade.deleteMany({where: {term: {schoolId: school.id}}});
        await prisma.academicTerm.deleteMany({where: {schoolId: school.id}});
        await prisma.schoolMember.deleteMany({where: {schoolId: school.id}});
        await prisma.account.deleteMany({where: {providerId: {startsWith: `${school.code}:`}}});
        await prisma.school.deleteMany({where: {id: school.id}});
    };

    t.after(async () => {
        if (server) await new Promise((resolve) => server.close(resolve));
        try {
            await reset();
        } catch {
            // 清理失败不影响断言结果。
        }
        await prisma.$disconnect();
    });

    school = await makeSchool("A");
    owner = await makeAccount(school, "owner", "OWNER");
    const listing = await call(owner, "GET", `/api/v2/admin/schools/${school.id}/term-preparation`);
    assert.ok(Array.isArray(data(listing).terms));

    admin = await makeAccount(school, "admin", "ADMIN");
    viewer = await makeAccount(school, "viewer", "VIEWER");
    activeTerm = await makeTerm(school, 2099, "2026-2027 学年第一学期", "ACTIVE");
    archivedTerm = await makeTerm(school, 2098, "2025-2026 学年第二学期", "ARCHIVED");
    draftTerm = await makeTerm(school, 2100, "2026-2027 学年第二学期", "DRAFT");
    await makeGrade(activeTerm, `${PREFIX}-G7`, "高一");
    await makeGrade(draftTerm, `${PREFIX}-G7`, "高一");
    activeClass = await makeClass(activeTerm, `${PREFIX}-C71`, "高一（7）班");
    activeClassB = await makeClass(activeTerm, `${PREFIX}-C72`, "高一（8）班");
    draftClass = await makeClass(draftTerm, `${PREFIX}-C71`, "高一（7）班");
    draftClassB = await makeClass(draftTerm, `${PREFIX}-C72`, "高一（8）班");
    screenA = await makeScreen(school, activeClass, "高一（7）班 主屏", owner);
    screenB = await makeScreen(school, activeClassB, "高一（8）班 主屏", owner);

    await t.test("the listing shows terms in every state", async () => {
        const value = data(await call(owner, "GET", `/api/v2/admin/schools/${school.id}/term-preparation`));
        assert.equal(value.terms.length, 3);
        const byYear = new Map(value.terms.map((row) => [row.academicYear, row]));
        assert.equal(byYear.get(2099).status, "ACTIVE");
        assert.equal(byYear.get(2098).status, "ARCHIVED");
        assert.equal(byYear.get(2100).status, "DRAFT");
        assert.equal(byYear.get(2099).name, "2026-2027 学年第一学期");
    });

    await t.test("only school managers may preview a status change", async () => {
        failure(await call(viewer, "POST", statusPreviewPath(school.id, draftTerm.id), {action: "ACTIVATE", rebindScreens: true}),
            403, "SCHOOL_ADMIN_REQUIRED");
        failure(await call(null, "POST", statusPreviewPath(school.id, draftTerm.id), {action: "ACTIVATE", rebindScreens: true}), 401);
    });

    await t.test("activating the draft term rebinds screens by class code", async () => {
        const preview = await previewStatus(owner, school, draftTerm.id, {action: "ACTIVATE", rebindScreens: true});
        assert.equal(preview.term.id, draftTerm.id);
        assert.equal(preview.activeTerm.id, activeTerm.id);
        assert.equal(preview.nextActiveTerm.id, draftTerm.id);
        assert.equal(preview.screens.length, 2);
        const byBinding = new Map(preview.screens.map((row) => [row.bindingId, row]));
        assert.equal(byBinding.get(screenA.id).targetClass.id, draftClass.id);
        assert.equal(byBinding.get(screenA.id).rebound, true);
        assert.ok(preview.proof?.version, "预览应带 proof");

        const requestId = randomUUID();
        const response = await call(owner, "POST", statusPath(school.id, draftTerm.id),
            {action: "ACTIVATE", rebindScreens: true, requestId, proof: preview.proof, force: false});
        const value = data(response);
        assert.equal(value.state, "APPLIED");
        assert.equal(value.receipt.operation, "ACTIVATE");
        assert.equal(value.receipt.requestId, requestId);
        assert.equal(value.receipt.reboundScreens, 2);
        assert.equal(value.activeTerm.id, draftTerm.id);

        const statuses = await termStatuses(school);
        assert.equal(statuses.get(2099), "ARCHIVED");
        assert.equal(statuses.get(2100), "ACTIVE");

        const receipt = data(await call(owner, "GET", receiptPath(school.id, requestId)));
        assert.equal(receipt.receipt.requestId, requestId);
        failure(await call(admin, "GET", receiptPath(school.id, requestId)), 404, "TERM_STATUS_RECEIPT_NOT_FOUND");
    });

    await t.test("a preview that is no longer current reads back as stale instead of writing", async () => {
        const preview = await previewStatus(owner, school, draftTerm.id, {action: "ARCHIVE", rebindScreens: false});
        assert.equal(preview.term.id, draftTerm.id);
        await prisma.workspace.update({where: {id: draftClass.id}, data: {name: "高一（7）班（改名）"}});
        const requestId = randomUUID();
        const response = await call(owner, "POST", statusPath(school.id, draftTerm.id),
            {action: "ARCHIVE", rebindScreens: false, requestId, proof: preview.proof, force: false});
        assert.equal(response.status, 200);
        const value = data(response);
        assert.equal(value.state, "STALE");
        assert.ok(Array.isArray(value.changes) && value.changes.length > 0);
        assert.ok(value.preview, "陈旧响应应带新的预览");
        assert.equal((await termStatuses(school)).get(2100), "ACTIVE");
    });

    await t.test("two managers racing one activation leave exactly one applied receipt", async () => {
        const first = await previewStatus(owner, school, draftTerm.id, {action: "ARCHIVE", rebindScreens: false});
        const second = await previewStatus(admin, school, draftTerm.id, {action: "ARCHIVE", rebindScreens: false});
        const [a, b] = await Promise.all([
            call(owner, "POST", statusPath(school.id, draftTerm.id), {
                action: "ARCHIVE", rebindScreens: false, requestId: randomUUID(), proof: first.proof, force: false,
            }),
            call(admin, "POST", statusPath(school.id, draftTerm.id), {
                action: "ARCHIVE", rebindScreens: false, requestId: randomUUID(), proof: second.proof, force: false,
            }),
        ]);
        const states = [a, b].map((response) => data(response).state).sort();
        assert.deepEqual(states, ["APPLIED", "STALE"]);
        assert.equal((await termStatuses(school)).get(2100), "ARCHIVED");
        const activeCount = (await prisma.academicTerm.count({where: {schoolId: school.id, status: "ACTIVE"}}));
        assert.equal(activeCount, 0);
    });

    await t.test("activating without rebinding keeps every screen where it is", async () => {
        const statuses = await termStatuses(school);
        assert.equal(statuses.get(2100), "ARCHIVED");
        const before = new Map((await prisma.classroomScreenBinding.findMany({where: {schoolId: school.id}}))
            .map((row) => [row.id, row.administrativeClassId]));
        const preview = await previewStatus(owner, school, draftTerm.id, {action: "ACTIVATE", rebindScreens: false});
        assert.equal(preview.screens.every((row) => row.intentionallyRetained === true), true);
        const requestId = randomUUID();
        const value = data(await call(owner, "POST", statusPath(school.id, draftTerm.id), {
            action: "ACTIVATE", rebindScreens: false, requestId, proof: preview.proof, force: false,
        }));
        assert.equal(value.state, "APPLIED");
        assert.equal(value.receipt.reboundScreens, 0);
        const screens = await prisma.classroomScreenBinding.findMany({where: {schoolId: school.id}, orderBy: {name: "asc"}});
        assert.deepEqual(new Map(screens.map((row) => [row.id, row.administrativeClassId])), before);
        assert.equal((await termStatuses(school)).get(2100), "ACTIVE");
    });

    await t.test("forcing past a disabled homeroom keeps that account disabled", async () => {
        const blockedTerm = await makeTerm(school, 2101, "2027-2028 学年第一学期", "DRAFT");
        await makeGrade(blockedTerm, `${PREFIX}-G8`, "高二");
        const blockedClass = await makeClass(blockedTerm, `${PREFIX}-C81`, "高二（1）班");
        await makeClass(blockedTerm, `${PREFIX}-C71`, "高一（7）班");
        await makeClass(blockedTerm, `${PREFIX}-C72`, "高一（8）班");
        const disabled = await makeAccount(school, "disabled", "VIEWER");
        assert.equal((await call(disabled, "GET", "/api/v2/me/schools")).status, 200);
        await prisma.account.update({where: {id: disabled.id}, data: {localDisabled: true, tokenVersion: {increment: 1}}});
        await prisma.administrativeClassLeadership.create({
            data: {administrativeClass: {connect: {id: blockedClass.id}}, account: {connect: {id: disabled.id}}, position: "HEAD_TEACHER"},
        });

        const preview = await previewStatus(owner, school, blockedTerm.id, {action: "ACTIVATE", rebindScreens: false});
        const codes = preview.blockingDiagnostics.map((row) => row.code);
        assert.ok(codes.includes("DISABLED_HOMEROOM"), `阻断码应含 DISABLED_HOMEROOM：${codes.join(",")}`);
        assert.equal(preview.canForce, true);

        const requestId = randomUUID();
        failure(await call(owner, "POST", statusPath(school.id, blockedTerm.id), {
            action: "ACTIVATE", rebindScreens: false, requestId: randomUUID(), proof: preview.proof, force: false,
        }), 409, "TERM_NOT_READY");
        const applied = data(await call(owner, "POST", statusPath(school.id, blockedTerm.id), {
            action: "ACTIVATE", rebindScreens: false, requestId, proof: preview.proof, force: true,
        }));
        assert.equal(applied.state, "APPLIED");

        const after = await prisma.account.findUnique({where: {id: disabled.id}});
        assert.equal(after.localDisabled, true);
        const access = await call({accessToken: disabled.accessToken}, "GET", "/api/v2/me/schools");
        assert.equal(access.status, 401);
    });

    await t.test("explicit exceptions describe the real student choice and cannot bypass a mixed hard blocker", async () => {
        const target = await makeTerm(school, 2102, "必修与选修走班检查", "DRAFT");
        await makeGrade(target, `${PREFIX}-W`, "高二");
        const room = await makeClass(target, `${PREFIX}-W7`, "高二（7）班");
        const [required, optional] = await Promise.all(["必修", "选修"].map(name => prisma.subject.create({data: {
            schoolId: school.id, code: `${PREFIX}${name === "必修" ? "REQ" : "OPT"}`, name,
        }})));
        await prisma.administrativeClassSubject.createMany({data: [required, optional].map(subject => ({administrativeClassId: room.id,
            subjectId: subject.id, deliveryMode: "COURSE_GROUP", isCompulsory: subject.id === required.id}))});
        const selection = {action: "ACTIVATE", rebindScreens: false};
        const review = () => previewStatus(owner, school, target.id, selection);
        const submit = (plan, force) => call(owner, "POST", statusPath(school.id, target.id),
            {...selection, proof: plan.proof, requestId: randomUUID(), force});
        const onlyExceptions = await review();
        assert.equal(onlyExceptions.canForce, true);
        const descriptions = new Map(onlyExceptions.blockingDiagnostics.map(row => [row.subjectId, row.consequence]));
        assert.match(descriptions.get(required.id), /无法提交完整选课/);
        assert.match(descriptions.get(optional.id), /不修读/);
        const legacyReadiness = data(await call(owner, "GET", `/api/v2/admin/terms/${target.id}/transition-readiness`));
        const unsafeLegacyBody = {force: true, rebindScreens: false,
            expectedVersion: legacyReadiness.activationVersion, expectedProof: legacyReadiness.activationProof};
        const legacyPath = `/api/v2/admin/terms/${target.id}/activate`;
        failure(await call(owner, "POST", legacyPath, unsafeLegacyBody), 428, "TERM_STATUS_PREVIEW_REQUIRED");
        const optionalRule = {administrativeClassId_subjectId: {administrativeClassId: room.id, subjectId: optional.id}};
        await prisma.administrativeClassSubject.update({where: optionalRule, data: {isCompulsory: true}});
        failure(await call(owner, "POST", legacyPath, {...unsafeLegacyBody, rebindScreens: true}), 428, "TERM_STATUS_PREVIEW_REQUIRED");
        assert.equal(data(await submit(onlyExceptions, true)).state, "STALE");
        await prisma.administrativeClassSubject.update({where: optionalRule, data: {isCompulsory: false}});
        const invalid = await prisma.teachingAssignment.create({data: {workspaceId: room.id, subjectId: required.id,
            accountId: viewer.id, position: "PRIMARY"}});
        assert.equal(data(await submit(onlyExceptions, true)).state, "STALE");
        const mixed = await review();
        assert.ok(mixed.blockingDiagnostics.some(row => row.code === "TEACHING_ASSIGNMENT_SUBJECT_CONFLICT"));
        assert.equal(mixed.canForce, false);
        failure(await submit(mixed, true), 409, "TERM_NOT_READY");
        assert.equal((await termStatuses(school)).get(2102), "DRAFT");
        await prisma.teachingAssignment.delete({where: {id: invalid.id}});
        assert.equal(data(await submit(await review(), true)).state, "APPLIED");
        const student = failure(await call(null, "POST", `/api/v2/catalog/administrative-classes/${room.id}/student-selection/validate`,
            {courseGroupIds: {}, declinedSubjectIds: [optional.id]}), 422, "STUDENT_SELECTION_INVALID").data;
        assert.equal(student.valid, false);
        assert.deepEqual(student.normalized.declinedSubjectIds, [optional.id]);
        assert.deepEqual(student.issues.map(row => [row.code, row.subjectId]), [["COMPULSORY_COURSE_GROUP_REQUIRED", required.id]]);
    });

    await t.test("a cached web form cannot archive a term someone else just enabled", async () => {
        const term = await makeTerm(school, 2103, "原网页仍显示草稿", "DRAFT");
        await makeGrade(term, `${PREFIX}-CACHE`, "高一");
        const room = await makeClass(term, `${PREFIX}-CACHE`, "高一（5）班");
        const newScreen = await makeScreen(school, room, "刚启用班的大屏", owner);
        const oldPath = `/api/v2/admin/terms/${term.id}/status`;
        const observed = data(await call(owner, "GET", `/api/v2/admin/schools/${school.id}/term-preparation`));
        assert.equal(observed.terms.find(row => row.id === term.id).status, "DRAFT");
        assert.equal(data((await commitStatus(admin, school, term.id, {action: "ACTIVATE", rebindScreens: false})).response).state, "APPLIED");
        const before = await prisma.classroomScreenBinding.findUniqueOrThrow({where: {id: newScreen.id}});
        failure(await call(owner, "POST", oldPath, {status: "ARCHIVED"}), 428, "TERM_STATUS_PREVIEW_REQUIRED");
        failure(await call(owner, "POST", oldPath, {status: "DRAFT"}), 428, "TERM_STATUS_PREVIEW_REQUIRED");
        assert.equal(data(await call(null, "GET", `/api/v2/catalog/terms/current?schoolId=${school.id}`)).id, term.id);
        assert.deepEqual(await prisma.classroomScreenBinding.findUniqueOrThrow({where: {id: newScreen.id}}), before);

        const input = {action: "ARCHIVE", rebindScreens: false};
        const plan = await previewStatus(owner, school, term.id, input);
        const result = data(await call(owner, "POST", statusPath(school.id, term.id), {...input, requestId: randomUUID(), proof: plan.proof}));
        assert.equal(result.state, "APPLIED");
        assert.equal(result.activeTerm, null);
        assert.equal(data(await call(owner, "POST", oldPath, {status: "ARCHIVED"})).status, "ARCHIVED");
    });
});
