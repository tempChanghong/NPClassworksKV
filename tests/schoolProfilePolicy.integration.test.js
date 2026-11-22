import assert from "node:assert/strict";
import {test, before, after} from "node:test";
import {randomBytes, randomUUID} from "node:crypto";
import express from "express";
import {oauthProviders} from "../config/oauth.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/tokenManager.js";
import errorHandler from "../middleware/errorHandler.js";
import {claimWorkspaceInvitations} from "../services/workspaceInvitationClaimService.js";

// 学校基本资料 + 教师登录策略：只在隔离库上跑。
// 契约：GET profile；POST profile/preview（返回 fingerprint 与影响行）；PATCH profile（需有效 fingerprint）；
// GET profile/requests/:requestId（仅本人、需有效会话）。冲突 409，缺依据 428。
const RUN = process.env.RUN_DATABASE_TESTS === "true" &&
    /^\/npclassworks_test(?:_[a-z0-9_]+)?$/.test((() => { try { return new URL(process.env.DATABASE_URL ?? "").pathname; } catch { return ""; } })());
const PREFIX = `SPP${randomBytes(3).toString("hex")}`;

let server, origin, app;
let school, otherSchool, admin, admin2, viewer, localTeacher, oauthTeacher, term, grade;
let workspace, invitation, localToken, oauthToken;

before(async () => {
    if (!RUN) return;
    process.env.FRONTEND_URL = "https://school.example.test/";
    app = express();
    app.use(express.json({limit: "1mb"}));
    const academicAdmin = await import("../routes/v2/academic-admin.js");
    const academicMe = await import("../routes/v2/academic-me.js");
    app.use("/api/v2/admin", academicAdmin.default);
    app.use("/api/v2/me", academicMe.default);
    app.use(errorHandler);
    await new Promise(resolve => {
        server = app.listen(0, "127.0.0.1", () => {
            origin = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });

    const schoolCode = `${PREFIX}M`;
    school = await prisma.school.create({
        data: {code: schoolCode, name: `${PREFIX} 示范中学`, teacherAuthMode: "LOCAL_PIN", allowOAuthTeacherLogin: false}
    });
    otherSchool = await prisma.school.create({
        data: {code: `${PREFIX}X`, name: `${PREFIX} 外校`, teacherAuthMode: "LOCAL_PIN", allowOAuthTeacherLogin: false}
    });
    admin = await makeAccount(school, "admin", `${PREFIX} 管理员`);
    admin2 = await makeAccount(school, "admin2", `${PREFIX} 管理员二`);
    viewer = await makeAccount(school, "viewer", `${PREFIX} 只读`);
    localTeacher = await makeAccount(school, "teacher1", `${PREFIX} 本地教师`);
    oauthTeacher = await makeAccount(school, "oauth1", `${PREFIX} OAuth 教师`, {provider: "hly", email: `${PREFIX.toLowerCase()}-oauth@school.test`});

    await prisma.schoolMember.createMany({
        data: [
            {schoolId: school.id, accountId: admin.id, role: "OWNER"},
            {schoolId: school.id, accountId: admin2.id, role: "ADMIN"},
            {schoolId: school.id, accountId: viewer.id, role: "VIEWER"},
            {schoolId: school.id, accountId: localTeacher.id, role: "VIEWER"},
            {schoolId: school.id, accountId: oauthTeacher.id, role: "VIEWER"},
            {schoolId: otherSchool.id, accountId: oauthTeacher.id, role: "VIEWER"}
        ]
    });

    term = await prisma.academicTerm.create({
        data: {schoolId: school.id, name: `${PREFIX} 2026 秋`, academicYear: 2026, semester: 1, status: "ACTIVE",
            startsAt: new Date("2026-09-01T00:00:00Z"), endsAt: new Date("2027-01-20T00:00:00Z")}
    });
    grade = await prisma.grade.create({data: {termId: term.id, code: "G7", name: "七年级", sortOrder: 1}});
    workspace = await prisma.workspace.create({
        data: {termId: term.id, gradeId: grade.id, name: "七年级（1）班", code: `${PREFIX}C1`, type: "ADMIN_CLASS"}
    });
    await prisma.workspaceMember.createMany({
        data: [
            {workspaceId: workspace.id, accountId: localTeacher.id, role: "TEACHER"},
            {workspaceId: workspace.id, accountId: admin.id, role: "OWNER"}
        ]
    });
    invitation = await prisma.workspaceMemberInvite.create({
        data: {workspaceId: workspace.id, email: oauthTeacher.email, normalizedEmail: oauthTeacher.email,
            role: "TEACHER", invitedByAccountId: admin.id}
    });

    for (const account of [admin, admin2, viewer, localTeacher, oauthTeacher]) {
        account.accessToken = (await generateTokenPair(account)).accessToken;
    }
    localToken = localTeacher.accessToken;
    oauthToken = oauthTeacher.accessToken;

});

after(async () => {
    if (!RUN) return;
    if (server) await new Promise(resolve => server.close(resolve));
    if (school) await prisma.school.deleteMany({where: {id: {in: [school.id, otherSchool.id].filter(Boolean)}}});
    if (school) await prisma.account.deleteMany({where: {providerId: {startsWith: PREFIX}}});
});

const ready = t => {
    if (!RUN) { t.skip("未设置 RUN_DATABASE_TESTS 或库名不是隔离库"); return false; }
    return true;
};

async function makeAccount(target, username, name, extra = {}) {
    const account = await prisma.account.create({
        data: {
            provider: extra.provider ?? "school-local",
            providerId: extra.provider ? `${PREFIX}${extra.provider}:${username}` : `${target.code}:${username}`,
            localUsername: extra.provider ? null : username,
            localPasswordHash: extra.provider ? null : "$2b$12$abcdefghijklmnopqrstuv",
            localDisabled: false,
            name,
            email: extra.email ?? null,
            ...(extra.provider === "hly" ? {providerData: {email: extra.email, email_verified: true}} : {}),
        }
    });
    return account;
}

async function call(actor, method, path, body) {
    const headers = {};
    const token = typeof actor === "string" ? actor : actor?.accessToken;
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const prefix = path.startsWith("/me/") ? "/api/v2" : "/api/v2/admin";
    const response = await fetch(origin + prefix + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
    return {status: response.status, body: payload};
}

const data = (response, label) => {
    assert.ok(response.status >= 200 && response.status < 300, `${label}: ${response.status} ${JSON.stringify(response.body)}`);
    assert.equal(response.body?.success, true, `${label}: success=false`);
    return response.body.data;
};
const failure = (response, status, code) => {
    assert.equal(response.status, status, `${JSON.stringify(response.body)}`);
    if (code) assert.equal(response.body?.code, code, JSON.stringify(response.body));
    return response.body;
};

async function preview(extra = {}) {
    const current = data(await call(admin, "GET", `/schools/${school.id}/profile`), "读取资料");
    const body = Object.assign({expectedUpdatedAt: current.updatedAt, rotateSharedPassword: false}, extra);
    return {current, response: await call(admin, "POST", `/schools/${school.id}/profile/preview`, body), body};
}

async function patch(body) {
    return call(admin, "PATCH", `/schools/${school.id}/profile`, Object.assign({requestId: randomUUID()}, body));
}

test("school profile and teacher login policy", async t => {
    if (!ready(t)) return;

    await t.test("only managers of this school read the profile, and it never leaks the shared hash", async () => {
        const profile = data(await call(admin, "GET", `/schools/${school.id}/profile`), "管理员读资料");
        assert.equal(profile.id, school.id);
        assert.equal(profile.code, school.code);
        assert.equal(profile.teacherAuthMode, "LOCAL_PIN");
        assert.equal(profile.hasSharedTeacherPassword, false);
        assert.equal(profile.teacherSharedPasswordHash, undefined);
        assert.equal(profile.sharedPassword, undefined);
        failure(await call(viewer.accessToken, "GET", `/schools/${school.id}/profile`), 403, "SCHOOL_ADMIN_REQUIRED");
        failure(await call(admin, "GET", `/schools/${otherSchool.id}/profile`), 403);
        failure(await call(localToken, "GET", `/schools/${school.id}/profile`), 403);
        assert.equal((await call(null, "GET", `/schools/${school.id}/profile`)).status, 401);
    });

    await t.test("preview needs a fresh basis and returns a stable fingerprint", async () => {
        const current = data(await call(admin, "GET", `/schools/${school.id}/profile`), "读取资料");
        failure(await call(admin, "POST", `/schools/${school.id}/profile/preview`,
            {teacherAuthMode: "OAUTH_EMAIL", rotateSharedPassword: false}),
            428, "SCHOOL_PROFILE_VERSION_REQUIRED");
        failure(await call(admin, "POST", `/schools/${school.id}/profile/preview`,
            {expectedUpdatedAt: new Date(0).toISOString(), teacherAuthMode: "OAUTH_EMAIL", rotateSharedPassword: false}),
            409, "ORGANIZATION_VERSION_CONFLICT");
        const first = data(await call(admin, "POST", `/schools/${school.id}/profile/preview`,
            {expectedUpdatedAt: current.updatedAt, teacherAuthMode: "OAUTH_EMAIL", rotateSharedPassword: false}), "预览");
        const second = data(await call(admin, "POST", `/schools/${school.id}/profile/preview`,
            {expectedUpdatedAt: current.updatedAt, teacherAuthMode: "OAUTH_EMAIL", rotateSharedPassword: false}), "再次预览");
        assert.equal(first.fingerprint, second.fingerprint, "同样的输入指纹必须稳定");
        assert.match(String(first.fingerprint), /^[a-f0-9]{64}$/i);
        assert.equal(first.profile.id, school.id);
        assert.equal(first.proposed.teacherAuthMode, "OAUTH_EMAIL");
        assert.ok(first.impact.accountCount >= 1, "至少要把本校本地教师列出来");
        assert.ok(Array.isArray(first.impact.rows) && first.impact.rows.length >= 1);
        for (const row of first.impact.rows) assert.ok(row.kind === "ACCOUNT" || row.kind === "INVITATION", JSON.stringify(row));
    });

    await t.test("switching to OAuth is reviewed and lands only with the preview fingerprint", async () => {
        const {response, current} = await preview({teacherAuthMode: "OAUTH_EMAIL"});
        const plan = data(response, "预览");
        assert.equal(plan.requiresReview, true, "改变教师登录方式必须要求复核");
        failure(await patch({expectedUpdatedAt: current.updatedAt, teacherAuthMode: "OAUTH_EMAIL"}),
            428, "SCHOOL_PROFILE_PREVIEW_REQUIRED");
        failure(await patch({expectedUpdatedAt: current.updatedAt, teacherAuthMode: "OAUTH_EMAIL",
            expectedFingerprint: "0".repeat(64)}), 409, "SCHOOL_PROFILE_IMPACT_CHANGED");
        const applied = data(await patch({expectedUpdatedAt: current.updatedAt, teacherAuthMode: "OAUTH_EMAIL",
            expectedFingerprint: plan.fingerprint}), "保存");
        assert.equal(applied.teacherAuthMode, "OAUTH_EMAIL");
        assert.ok(applied.updatedAt && applied.updatedAt !== current.updatedAt);
    });

    await t.test("the receipt is readable only by its author in the same school", async () => {
        const {response, current} = await preview({allowOAuthTeacherLogin: true});
        const plan = data(response, "预览");
        const requestId = randomUUID();
        const body = {requestId, expectedUpdatedAt: current.updatedAt, allowOAuthTeacherLogin: true,
            expectedFingerprint: plan.fingerprint};
        const saved = data(await call(admin, "PATCH", `/schools/${school.id}/profile`, body), "保存");
        assert.equal(saved.receipt?.requestId, requestId);
        const receipt = data(await call(admin, "GET", `/schools/${school.id}/profile/requests/${requestId}`), "读回执");
        assert.equal(receipt.requestId, requestId);
        assert.equal(receipt.profile.allowOAuthTeacherLogin, true);
        assert.equal(receipt.profile.teacherSharedPasswordHash, undefined);
        const replay = data(await call(admin, "PATCH", `/schools/${school.id}/profile`, body), "原样重放");
        assert.equal(replay.replayed, true, "同一编号同一载荷必须回放而不是再写一次");
        failure(await call(admin, "PATCH", `/schools/${school.id}/profile`,
            {...body, name: `${PREFIX} 换了一个名字`}), 409, "SCHOOL_PROFILE_REQUEST_CONFLICT");
        failure(await call(admin2.accessToken, "GET", `/schools/${school.id}/profile/requests/${requestId}`),
            404, "SCHOOL_PROFILE_RECEIPT_NOT_FOUND");
        failure(await call(admin, "GET", `/schools/${school.id}/profile/requests/${randomUUID()}`),
            404, "SCHOOL_PROFILE_RECEIPT_NOT_FOUND");
        failure(await call(admin, "GET", `/schools/${otherSchool.id}/profile/requests/${requestId}`), 403);
    });

    await t.test("local teacher sessions survive a mode change while OAuth-only removes direct class access", async () => {
        const before = await call(localToken, "GET", "/me/schools");
        assert.equal(before.status, 200, "LOCAL_PIN 下本地教师能读自己的学校");
        assert.ok(data(before, "本地教师学校").some(row => row.school?.id === school.id || row.id === school.id));

        const pinToShared = await preview({teacherAuthMode: "SHARED_PASSWORD", rotateSharedPassword: true});
        const plan = data(pinToShared.response, "预览");
        assert.equal(plan.requiresReview, true);
        assert.ok(plan.impact.accountCount >= 1);
        const applied = data(await patch({expectedUpdatedAt: pinToShared.current.updatedAt,
            teacherAuthMode: "SHARED_PASSWORD", sharedPassword: `${PREFIX}-Shared-2026`,
            expectedFingerprint: plan.fingerprint}), "切到通用口令");
        assert.equal(applied.teacherAuthMode, "SHARED_PASSWORD");
        assert.equal(applied.hasSharedTeacherPassword, true);
        const stillIn = await call(localToken, "GET", "/me/schools");
        assert.equal(stillIn.status, 200, "LOCAL_PIN → SHARED_PASSWORD 既有会话仍可访问");

        const toOauth = await preview({teacherAuthMode: "OAUTH_EMAIL", allowOAuthTeacherLogin: true});
        const oauthPlan = data(toOauth.response, "预览切 OAuth");
        data(await patch({expectedUpdatedAt: toOauth.current.updatedAt, teacherAuthMode: "OAUTH_EMAIL",
            allowOAuthTeacherLogin: true, expectedFingerprint: oauthPlan.fingerprint}), "切到 OAuth");
        const after = await call(localToken, "GET", "/me/workspaces");
        assert.equal(after.status, 200);
        const rows = Array.isArray(after.body?.data) ? after.body.data : [];
        assert.ok(!rows.some(row => row?.workspace?.id === workspace.id),
            "OAuth 模式下本地教师不再通过工作空间读取获得访问");
        const members = await prisma.workspaceMember.count({where: {workspaceId: workspace.id, accountId: localTeacher.id}});
        assert.equal(members, 1, "既有关系必须保留");
    });

    await t.test("rotating the shared password does not sign existing sessions out", async () => {
        const current = data(await call(admin, "GET", `/schools/${school.id}/profile`), "读取资料");
        const plan = data(await call(admin, "POST", `/schools/${school.id}/profile/preview`,
            {expectedUpdatedAt: current.updatedAt, teacherAuthMode: "SHARED_PASSWORD", rotateSharedPassword: true}), "预览轮换");
        const requestId = randomUUID();
        const applied = data(await call(admin, "PATCH", `/schools/${school.id}/profile`,
            {requestId, expectedUpdatedAt: current.updatedAt, teacherAuthMode: "SHARED_PASSWORD",
                sharedPassword: `${PREFIX}-Rotated-2026`, expectedFingerprint: plan.fingerprint}), "轮换");
        assert.equal(applied.hasSharedTeacherPassword, true);
        const receipt = data(await call(admin, "GET", `/schools/${school.id}/profile/requests/${requestId}`), "读回执");
        assert.equal(receipt.passwordRotated, true);
        assert.equal(receipt.policyChanged, true);
        const stillIn = await call(localToken, "GET", "/me/schools");
        assert.equal(stillIn.status, 200, "轮换通用口令不需要把教师全部下线");
    });

    await t.test("an invitation with an existing identity follows that account's configured provider", async () => {
        const originalHly = oauthProviders.hly.clientId;
        const originalDlass = {clientId: oauthProviders.dlass.clientId, clientSecret: oauthProviders.dlass.clientSecret};
        const email = `${PREFIX.toLowerCase()}-new@school.test`;
        const newInvite = await prisma.workspaceMemberInvite.create({data: {workspaceId: workspace.id, email,
            normalizedEmail: email, role: "TEACHER", invitedByAccountId: admin.id}});
        try {
            oauthProviders.hly.clientId = undefined;
            Object.assign(oauthProviders.dlass, {clientId: "fixture-other-provider", clientSecret: "fixture-only"});
            const withoutProvider = data((await preview({teacherAuthMode: "OAUTH_EMAIL"})).response, "预览其他提供方已配置");
            const blocked = withoutProvider.impact.rows.find(row => row.id === invitation.id);
            assert.equal(blocked.needsAttention, true);
            assert.match(blocked.nextLogin, /厚浪云.*暂未配置/);
            const unclaimed = withoutProvider.impact.rows.find(row => row.id === newInvite.id);
            assert.equal(unclaimed.needsAttention, false);
            assert.match(unclaimed.nextLogin, /唯一匹配/);
            assert.equal(withoutProvider.impact.rows.filter(row => row.needsAttention).length, withoutProvider.impact.needsAttentionCount);

            oauthProviders.hly.clientId = "fixture-correct-provider";
            const withProvider = data((await preview({teacherAuthMode: "OAUTH_EMAIL"})).response, "预览实际匹配的提供方");
            const ready = withProvider.impact.rows.find(row => row.id === invitation.id);
            assert.equal(ready.needsAttention, false);
            assert.match(ready.nextLogin, /此账号对应的 OAuth 身份/);
            assert.equal(withProvider.impact.rows.filter(row => row.needsAttention).length, withProvider.impact.needsAttentionCount);
            assert.equal(withProvider.impact.needsAttentionCount, withoutProvider.impact.needsAttentionCount - 2,
                "both the matched account and invitation move out of the attention filter");

            await makeAccount(school, "duplicate", `${PREFIX} 重名邮箱`, {provider: "dlass", email: oauthTeacher.email});
            const conflict = data((await preview({teacherAuthMode: "OAUTH_EMAIL"})).response, "预览邮箱重复");
            assert.match(conflict.impact.rows.find(row => row.id === invitation.id).nextLogin, /多个账号/);
            assert.equal(conflict.impact.rows.find(row => row.id === invitation.id).needsAttention, true);
        } finally {
            oauthProviders.hly.clientId = originalHly;
            Object.assign(oauthProviders.dlass, originalDlass);
            await prisma.account.deleteMany({where: {providerId: `${PREFIX}dlass:duplicate`}});
            await prisma.workspaceMemberInvite.delete({where: {id: newInvite.id}});
        }
    });

    await t.test("an OAuth teacher only claims invitations while OAuth is enabled", async () => {
        // 先确保 OAuth 主/备用都关闭，且模式不是 OAUTH_EMAIL。
        const offPlan = await preview({teacherAuthMode: "LOCAL_PIN", allowOAuthTeacherLogin: false});
        const off = data(offPlan.response, "预览关闭 OAuth");
        const offApplied = data(await patch({expectedUpdatedAt: offPlan.current.updatedAt, teacherAuthMode: "LOCAL_PIN",
            allowOAuthTeacherLogin: false, expectedFingerprint: off.fingerprint}), "关闭 OAuth");
        assert.equal(offApplied.allowOAuthTeacherLogin, false);

        const claimOff = await claimWorkspaceInvitations({accountId: oauthTeacher.id, email: oauthTeacher.email});
        assert.equal(claimOff.claimed, 0);

        const onPlan = await preview({teacherAuthMode: "OAUTH_EMAIL", allowOAuthTeacherLogin: true});
        const on = data(onPlan.response, "预览开启");
        const onApplied = data(await patch({expectedUpdatedAt: onPlan.current.updatedAt, teacherAuthMode: "OAUTH_EMAIL",
            allowOAuthTeacherLogin: true, expectedFingerprint: on.fingerprint}), "开启 OAuth");
        assert.equal(onApplied.teacherAuthMode, "OAUTH_EMAIL");

        const pending = await prisma.workspaceMemberInvite.findUnique({where: {id: invitation.id}});
        assert.equal(pending.claimedAt, null, "邀请在认领前保持待处理");
        const claimOn = await claimWorkspaceInvitations({accountId: oauthTeacher.id, email: oauthTeacher.email});
        assert.equal(claimOn.claimed, 1);
        assert.ok(data(await call(oauthToken, "GET", "/me/workspaces"), "已认领班级").some(row => row.workspace?.id === workspace.id));
        const schools = await call(oauthToken, "GET", "/me/schools");
        assert.equal(schools.status, 200, "开启 OAuth 后该教师能看到本校");
    });

    await t.test("administrators are not constrained by the teacher login mode", async () => {
        const profile = data(await call(admin, "GET", `/schools/${school.id}/profile`), "管理员读资料");
        assert.equal(profile.id, school.id);
        const applied = await preview({name: `${PREFIX} 改名后的中学`});
        const plan = data(applied.response, "预览改名");
        const saved = data(await patch({expectedUpdatedAt: applied.current.updatedAt,
            name: `${PREFIX} 改名后的中学`, expectedFingerprint: plan.fingerprint}), "改名");
        assert.equal(saved.name, `${PREFIX} 改名后的中学`);
    });

    await t.test("a manager who lost the role cannot read or write the profile", async () => {
        await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: school.id, accountId: admin2.id}},
            data: {role: "VIEWER"}});
        failure(await call(admin2.accessToken, "GET", `/schools/${school.id}/profile`), 403);
        const previewed = await preview({name: `${PREFIX} 再改名`});
        const plan = data(previewed.response, "预览");
        assert.ok(plan.fingerprint);
        failure(await call(admin2.accessToken, "PATCH", `/schools/${school.id}/profile`,
            {requestId: randomUUID(), expectedUpdatedAt: previewed.current.updatedAt, name: `${PREFIX} 再改名`,
                expectedFingerprint: plan.fingerprint}), 403);
    });
});
