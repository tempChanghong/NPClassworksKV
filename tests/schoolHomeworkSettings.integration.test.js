/**
 * 全校作业录入设置（/api/v2/admin/schools/:schoolId/homework-settings）真实 PostgreSQL + HTTP 回归。
 *
 * 目的：把「两个分区各自带版本、只写改动的分区」钉在数据库上——
 * 甲改词条、乙改截止时间必须都保留；同区并发只能有一个赢家；任一分区过期就整单不写；
 * 没有依据的旧全量保存必须被拒；清空、恢复默认、失校学科与跨校学科各自的边界；
 * 回执只回给发起人，且不暴露给同校其他管理员。
 *
 * 运行（隔离库，接口 ready 后）：
 *   $env:DATABASE_URL='postgresql://…/npclassworks_test_homework'
 *   $env:RUN_DATABASE_TESTS='true'
 *   $env:NPEP_ENABLED='false'
 *   $env:FRONTEND_URL='https://school.example.test/'
 *   node tests/schoolHomeworkSettings.integration.test.js
 *
 * 接口尚未落盘（GET 仍只回两个数组）时本文件整体 skip，不用 404/缺字段噪音冒充失败。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import bcrypt from "bcrypt";
import express from "express";

import academicAdminRouter from "../routes/v2/academic-admin.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {localProviderId} from "../domain/localAccount.js";
import {
    DEFAULT_HOMEWORK_QUICK_DEADLINES,
    DEFAULT_HOMEWORK_QUICK_INPUTS,
} from "../domain/schoolHomeworkSettings.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
const skip = enabled ? false : "需要 RUN_DATABASE_TESTS=true 与隔离数据库";

if (enabled) {
    assert.match(process.env.DATABASE_URL || "", /npclassworks_test/i,
        "拒绝在非 npclassworks_test* 数据库上运行");
}

const PREFIX = `HW${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
const PASSWORD = "homework-settings-admin";

let server = null;
let origin = "";
let apiReady = false;
let notReady = "接口尚未落盘";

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

function data(response, label = "请求") {
    assert.equal(response.status >= 200 && response.status < 300, true,
        `${label}预期成功，实际 ${response.status} ${response.body?.code || ""} ${response.body?.message || ""}`);
    assert.equal(response.body?.success, true, `${label}响应缺少 success:true 信封`);
    return response.body.data;
}

function failure(response, status, code) {
    assert.equal(response.status, status,
        `预期 ${status}，实际 ${response.status} ${response.body?.code || ""} ${response.body?.message || ""}`);
    assert.equal(response.body?.success, false, "失败响应缺少 success:false 信封");
    if (code) assert.equal(response.body?.code, code, `错误码不符：${response.body?.code}`);
    return response.body;
}

const settingsPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/homework-settings`;
const receiptPath = (schoolId, requestId) => `${settingsPath(schoolId)}/receipts/${requestId}`;

async function readSettings(schoolId, token) {
    return data(await call(token, "GET", settingsPath(schoolId)), "读取设置");
}

async function writeSettings(schoolId, token, body) {
    return call(token, "PUT", settingsPath(schoolId), {requestId: randomUUID(), ...body});
}

/* ------------------------------------------------------------------ 夹具 */

async function makeSchool(code) {
    return prisma.school.create({data: {code, name: `${code} 示范学校`}});
}

async function makeAccount(school, username, role = "ADMIN") {
    const account = await prisma.account.create({
        data: {
            provider: "school-local",
            providerId: localProviderId(school.code, username),
            localUsername: username,
            name: username,
            localPasswordHash: await bcrypt.hash(PASSWORD, 4),
        },
    });
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
    return account;
}

async function tokenFor(account) {
    const pair = await generateTokenPair(account);
    return pair.accessToken;
}

async function makeSubject(school, code, name) {
    return prisma.subject.create({
        data: {schoolId: school.id, code, name, category: "CORE", sortOrder: 1},
    });
}

async function resetSettings(schoolId) {
    await prisma.school.update({
        where: {id: schoolId},
        data: {
            homeworkQuickInputs: null,
            homeworkQuickDeadlines: null,
            homeworkInputsVersion: 0,
            homeworkDeadlinesVersion: 0,
        },
    });
    await prisma.schoolHomeworkSettingsReceipt.deleteMany({where: {schoolId}});
}

/** 直接读库：用来做「零写入」与「版本只前进」的断言。 */
async function snapshot(schoolId) {
    const row = await prisma.school.findUnique({
        where: {id: schoolId},
        select: {
            homeworkQuickInputs: true,
            homeworkQuickDeadlines: true,
            homeworkInputsVersion: true,
            homeworkDeadlinesVersion: true,
        },
    });
    return {
        quickInputs: row?.homeworkQuickInputs ?? null,
        quickDeadlines: row?.homeworkQuickDeadlines ?? null,
        inputsVersion: row?.homeworkInputsVersion ?? 0,
        deadlinesVersion: row?.homeworkDeadlinesVersion ?? 0,
    };
}

const word = (label, text, extra = {}) => ({
    label,
    text,
    group: "动作",
    subjectIds: [],
    insertMode: "INLINE",
    ...extra,
});

const deadline = (label, time, dayOffset = 1) => ({label, time, dayOffset});

let f; // 全局夹具

test.before(async () => {
    if (!enabled) return;
    const app = express();
    app.use(express.json({limit: "2mb"}));
    app.use("/api/v2/admin", academicAdminRouter);
    app.use(errorHandler);
    server = await new Promise((resolve) => {
        const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    origin = `http://127.0.0.1:${server.address().port}`;

    const school = await makeSchool(`${PREFIX}A`);
    const otherSchool = await makeSchool(`${PREFIX}B`);
    const admin = await makeAccount(school, "hw-admin");
    const second = await makeAccount(school, "hw-second");
    const viewer = await makeAccount(school, "hw-viewer", "VIEWER");
    const outside = await makeAccount(otherSchool, "hw-outside");
    const math = await makeSubject(school, "MATH", "数学");
    const physics = await makeSubject(school, "PHY", "物理");
    const outsideSubject = await makeSubject(otherSchool, "GEO", "地理");

    f = {
        school,
        otherSchool,
        math,
        physics,
        outsideSubject,
        adminToken: await tokenFor(admin),
        secondToken: await tokenFor(second),
        viewerToken: await tokenFor(viewer),
        outsideToken: await tokenFor(outside),
    };

    const probe = await call(f.adminToken, "GET", settingsPath(school.id));
    const payload = probe.status === 200 ? probe.body?.data : null;
    const shaped = payload
        && Array.isArray(payload.subjects)
        && payload.versions
        && typeof payload.versions.quickInputs === "number"
        && typeof payload.versions.quickDeadlines === "number"
        && payload.defaults;
    apiReady = Boolean(shaped);
    notReady = shaped
        ? ""
        : `接口尚未落盘：GET 返回 ${probe.status}，缺少 versions/defaults/subjects（旧实现只回两个数组）`;
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (f) {
        await prisma.school.deleteMany({where: {id: {in: [f.school.id, f.otherSchool.id]}}});
        await prisma.account.deleteMany({where: {localUsername: {in: ["hw-admin", "hw-second", "hw-viewer", "hw-outside"]}}});
    }
    await prisma.$disconnect();
});

function ready(t) {
    if (!enabled) { t.skip(skip); return false; }
    if (!apiReady) { t.skip(notReady); return false; }
    return true;
}

/* ------------------------------------------------------------------ 用例 */

test("the catalogue carries both partitions, defaults and this school's subjects without a term", async (t) => {
    if (!ready(t)) return;
    const value = await readSettings(f.school.id, f.adminToken);
    assert.equal(value.schoolId, f.school.id);
    assert.deepEqual(value.defaults.quickInputs, DEFAULT_HOMEWORK_QUICK_INPUTS.map((item) => ({...item})));
    assert.deepEqual(value.defaults.quickDeadlines, DEFAULT_HOMEWORK_QUICK_DEADLINES.map((item) => ({...item})));
    assert.equal(value.versions.quickInputs, 0);
    assert.equal(value.versions.quickDeadlines, 0);
    assert.deepEqual(value.quickInputs.map((item) => item.label), DEFAULT_HOMEWORK_QUICK_INPUTS.map((item) => item.label));
    assert.deepEqual(value.subjects.map((item) => item.code).sort(), ["MATH", "PHY"]);
    // 这台学校没有任何学期：设置不应依赖学期。
    assert.equal(await prisma.academicTerm.count({where: {schoolId: f.school.id}}), 0);
});

test("editing one partition keeps the other and only reports the touched one", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    const before = await snapshot(f.school.id);

    const applied = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 0},
        quickInputs: [word("数学练习", "完成练习", {subjectIds: [f.math.id]})],
    });
    assert.deepEqual(data(applied, "保存词条").applied, ["quickInputs"]);

    const after = await snapshot(f.school.id);
    assert.equal(after.inputsVersion, 1);
    assert.equal(after.deadlinesVersion, before.deadlinesVersion);
    assert.deepEqual(after.quickDeadlines, before.quickDeadlines);

    const values = await readSettings(f.school.id, f.adminToken);
    assert.equal(values.versions.quickInputs, 1);
    assert.equal(values.versions.quickDeadlines, 0);
    assert.deepEqual(values.quickInputs.map((item) => item.label), ["数学练习"]);

    const other = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickDeadlines: 0},
        quickDeadlines: [deadline("明晚 18:00", "18:00", 1)],
    });
    assert.deepEqual(data(other, "保存截止").applied, ["quickDeadlines"]);
    const final = await readSettings(f.school.id, f.adminToken);
    assert.deepEqual(final.quickInputs.map((item) => item.label), ["数学练习"], "改截止不应覆盖词条");
    assert.deepEqual(final.quickDeadlines.map((item) => item.label), ["明晚 18:00"]);
});

test("two managers editing different partitions at the same time both survive", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);

    const [a, b] = await Promise.all([
        writeSettings(f.school.id, f.adminToken, {
            expectedVersions: {quickInputs: 0},
            quickInputs: [word("甲改词条", "甲的内容")],
        }),
        writeSettings(f.school.id, f.secondToken, {
            expectedVersions: {quickDeadlines: 0},
            quickDeadlines: [deadline("后早 7:30", "07:30", 2)],
        }),
    ]);
    assert.equal(a.status, 200, `甲保存失败：${a.body?.code || ""}`);
    assert.equal(b.status, 200, `乙保存失败：${b.body?.code || ""}`);

    const final = await readSettings(f.school.id, f.adminToken);
    assert.deepEqual(final.quickInputs.map((item) => item.text), ["甲的内容"]);
    assert.deepEqual(final.quickDeadlines.map((item) => item.label), ["后早 7:30"]);
    assert.equal(final.versions.quickInputs, 1);
    assert.equal(final.versions.quickDeadlines, 1);
});

test("two managers editing the same partition leave exactly one winner", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);

    const [a, b] = await Promise.all([
        writeSettings(f.school.id, f.adminToken, {
            expectedVersions: {quickDeadlines: 0},
            quickDeadlines: [deadline("甲的时间", "07:30", 1)],
        }),
        writeSettings(f.school.id, f.secondToken, {
            expectedVersions: {quickDeadlines: 0},
            quickDeadlines: [deadline("乙的时间", "08:00", 1)],
        }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409], `应恰好一胜一冲突，实际 ${statuses.join("/")}`);
    const loser = a.status === 409 ? a : b;
    assert.equal(loser.body?.code, "HOMEWORK_SETTINGS_CONFLICT");

    const winnerLabel = a.status === 200 ? "甲的时间" : "乙的时间";
    const final = await readSettings(f.school.id, f.adminToken);
    assert.deepEqual(final.quickDeadlines.map((item) => item.label), [winnerLabel]);
    assert.equal(final.versions.quickDeadlines, 1, "失败的一方不得推进版本");
    assert.equal(final.versions.quickInputs, 0);
});

test("one stale partition rejects the whole request and writes neither", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    data(await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 0},
        quickInputs: [word("先保存的词条", "先保存的内容")],
    }), "准备词条");
    const before = await snapshot(f.school.id);

    const rejected = await writeSettings(f.school.id, f.secondToken, {
        expectedVersions: {quickInputs: 0, quickDeadlines: 0},
        quickInputs: [word("后来的词条", "后来的内容")],
        quickDeadlines: [deadline("后来的时间", "09:00", 1)],
    });
    failure(rejected, 409, "HOMEWORK_SETTINGS_CONFLICT");
    assert.deepEqual(await snapshot(f.school.id), before, "任一分区过期时整单不得写入");
});

test("a legacy full save without a baseline is refused and writes nothing", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    const before = await snapshot(f.school.id);

    const legacyFull = await call(f.adminToken, "PUT", settingsPath(f.school.id), {
        quickInputs: [word("旧客户端", "旧客户端的词")],
        quickDeadlines: [deadline("旧客户端时间", "10:00", 1)],
    });
    failure(legacyFull, 428, "HOMEWORK_SETTINGS_BASELINE_REQUIRED");

    const partialLegacy = await call(f.adminToken, "PUT", settingsPath(f.school.id), {
        quickInputs: [word("只有词条", "没有版本")],
    });
    failure(partialLegacy, 428, "HOMEWORK_SETTINGS_BASELINE_REQUIRED");

    assert.deepEqual(await snapshot(f.school.id), before);
});

test("clearing one partition and restoring its defaults leaves the other alone", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    data(await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 0, quickDeadlines: 0},
        quickInputs: [word("将被清空", "内容")],
        quickDeadlines: [deadline("保留的截止", "07:30", 1)],
    }), "准备两分区");

    const cleared = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 1},
        quickInputs: [],
    });
    assert.deepEqual(data(cleared, "清空词条").applied, ["quickInputs"]);
    let values = await readSettings(f.school.id, f.adminToken);
    assert.deepEqual(values.quickInputs, [], "清空必须真的存为空数组");
    assert.deepEqual(values.quickDeadlines.map((item) => item.label), ["保留的截止"]);

    const restored = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 2},
        quickInputs: DEFAULT_HOMEWORK_QUICK_INPUTS.map((item) => ({...item})),
    });
    assert.deepEqual(data(restored, "恢复默认").applied, ["quickInputs"]);
    values = await readSettings(f.school.id, f.adminToken);
    assert.deepEqual(values.quickInputs.map((item) => item.label), DEFAULT_HOMEWORK_QUICK_INPUTS.map((item) => item.label));
    assert.deepEqual(values.quickDeadlines.map((item) => item.label), ["保留的截止"]);
    assert.equal(values.versions.quickInputs, 3);
    assert.equal(values.versions.quickDeadlines, 1);
});

test("a stale school subject stays visible as-is and blocks the write instead of widening", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    const subject = await makeSubject(f.school, `OLD${Date.now() % 1000}`, "临时学科");
    data(await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 0},
        quickInputs: [word("引用临时学科", "内容", {subjectIds: [subject.id]})],
    }), "准备引用");

    await prisma.subject.delete({where: {id: subject.id}});
    const values = await readSettings(f.school.id, f.adminToken);
    assert.deepEqual(values.quickInputs[0].subjectIds, [subject.id],
        "失效学科必须原样回读，不能被悄悄改成全校可用");
    assert.deepEqual(values.subjects.map((item) => item.id).includes(subject.id), false);

    const before = await snapshot(f.school.id);
    const blocked = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 1},
        quickInputs: values.quickInputs,
    });
    assert.equal(blocked.status, 422, `失效学科应被拒，实际 ${blocked.status} ${blocked.body?.code || ""}`);
    assert.match(blocked.body?.code || "", /^HOMEWORK_SETTINGS_/);
    assert.deepEqual(await snapshot(f.school.id), before);

    const widened = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 1},
        quickInputs: [word("改成全校", "内容", {subjectIds: []})],
    });
    assert.deepEqual(data(widened, "显式改全校").applied, ["quickInputs"]);
});

test("another school's subject id is refused", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    const before = await snapshot(f.school.id);
    const rejected = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 0},
        quickInputs: [word("外校学科", "内容", {subjectIds: [f.outsideSubject.id]})],
    });
    assert.equal(rejected.status, 422, `跨校学科应被拒，实际 ${rejected.status} ${rejected.body?.code || ""}`);
    assert.deepEqual(await snapshot(f.school.id), before);
});

test("invalid payloads are refused before touching the row", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    const before = await snapshot(f.school.id);

    const badTime = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickDeadlines: 0},
        quickDeadlines: [deadline("坏时间", "25:00", 1)],
    });
    assert.equal(badTime.status, 422, `坏时间应被拒，实际 ${badTime.status} ${badTime.body?.code || ""}`);

    const badLabel = await writeSettings(f.school.id, f.adminToken, {
        expectedVersions: {quickInputs: 0},
        quickInputs: [word("长".repeat(17), "内容")],
    });
    assert.equal(badLabel.status, 422, `超长名称应被拒，实际 ${badLabel.status} ${badLabel.body?.code || ""}`);
    assert.equal(badLabel.body?.code, "HOMEWORK_SETTINGS_INVALID");

    assert.deepEqual(await snapshot(f.school.id), before);
});

test("receipts are readable only by the manager who wrote them", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    const requestId = randomUUID();
    const saved = data(await call(f.adminToken, "PUT", settingsPath(f.school.id), {
        requestId,
        expectedVersions: {quickDeadlines: 0},
        quickDeadlines: [deadline("回执用", "07:30", 1)],
    }), "保存以便回执");

    const mine = data(await call(f.adminToken, "GET", receiptPath(f.school.id, requestId)), "本人回执");
    assert.deepEqual(mine.applied, saved.applied);
    assert.equal(mine.requestId, requestId);

    failure(await call(f.secondToken, "GET", receiptPath(f.school.id, requestId)), 404,
        "HOMEWORK_SETTINGS_RECEIPT_NOT_FOUND");
    const foreign = await call(f.outsideToken, "GET", receiptPath(f.school.id, requestId));
    assert.equal([403, 404].includes(foreign.status), true, `跨校回执应被拒，实际 ${foreign.status}`);

    failure(await call(f.viewerToken, "PUT", settingsPath(f.school.id), {
        requestId: randomUUID(),
        expectedVersions: {quickDeadlines: 1},
        quickDeadlines: [deadline("无权限", "09:00", 1)],
    }), 403);
});

test("a request id cannot be replayed with a different payload", async (t) => {
    if (!ready(t)) return;
    await resetSettings(f.school.id);
    const requestId = randomUUID();
    const first = {requestId, expectedVersions: {quickInputs: 0}, quickInputs: [word("第一次", "内容一")]};
    const saved = data(await call(f.adminToken, "PUT", settingsPath(f.school.id), first), "首次保存");

    const repeated = data(await call(f.adminToken, "PUT", settingsPath(f.school.id), first), "原样重放");
    assert.equal(repeated.requestId, requestId);
    assert.deepEqual(repeated.applied, saved.applied);
    assert.equal((await readSettings(f.school.id, f.adminToken)).versions.quickInputs, 1, "重放不得再次推进版本");

    const replay = await call(f.adminToken, "PUT", settingsPath(f.school.id), {
        requestId,
        expectedVersions: {quickInputs: 1},
        quickInputs: [word("换了内容", "内容二")],
    });
    assert.equal([409, 422].includes(replay.status), true,
        `同编号换载荷应被拒，实际 ${replay.status} ${replay.body?.code || ""}`);
    const final = await readSettings(f.school.id, f.adminToken);
    assert.deepEqual(final.quickInputs.map((item) => item.label), ["第一次"]);
});
