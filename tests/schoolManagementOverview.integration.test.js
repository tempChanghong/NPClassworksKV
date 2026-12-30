import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID, randomBytes} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {
    getCurrentSchoolManagementOverview,
    getScopedSchoolManagementOverview,
    getSchoolManagementOverview,
} from "../services/schoolManagementOverviewService.js";
import {readDeployment} from "../domain/npep/deployment.js";

// Real PostgreSQL regression for the desktop "学校管理总览与待办" contract.
// It is written to fail on the specific false positives / false negatives that a
// naive join produces: screens keyed by class code across terms, browser login
// evidence counted as a native report, replaced devices shadowing the current one,
// and an archived term leaking into the current overview.
const enabled = process.env.RUN_DATABASE_TESTS === "true";

const NATIVE_STATES = new Set([
    "NOT_APPLICABLE", "AWAITING_PAIRING", "AWAITING_REPORT", "REPORTED", "REPAIR_REQUIRED", "UNKNOWN",
]);
// Documented stable codes. The product may add more, so shape checks only require
// a stable machine token; each scenario below asserts the code it exists to catch.
const STABLE_TASK_CODES = new Set([
    "NO_ACTIVE_TERM", "TERM_WITHOUT_GRADE", "TERM_WITHOUT_ADMIN_CLASS", "ADMIN_CLASS_WITHOUT_SCREEN",
    "SCREEN_AWAITING_PAIRING", "SCREEN_AWAITING_REPORT", "SCREEN_REPAIR_REQUIRED", "SCREEN_NEEDS_VERIFICATION",
]);
const TASK_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const REPAIR_CODES = ["SCREEN_REPAIR_REQUIRED", "SCREEN_AWAITING_PAIRING", "SCREEN_NEEDS_VERIFICATION"];

let IDENTITY = {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()};
const deployment = () => IDENTITY;
const tokenHash = () => randomBytes(32).toString("hex");
const secretHash = () => randomBytes(32).toString("hex");
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A synthetic fixture process can announce the deployment identity it just created, so the
// test does not have to guess it. It still has to match this database exactly: a real
// deployment is never adopted, and the row is never written.
function readExplicitIdentity(raw) {
    if (raw === undefined || raw === "") return null;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error("NPEP_OVERVIEW_TEST_IDENTITY must be a JSON object {serverInstanceId, deploymentEpoch}");
    }
    const {serverInstanceId, deploymentEpoch} = parsed ?? {};
    assert.match(serverInstanceId, UUID_PATTERN, "NPEP_OVERVIEW_TEST_IDENTITY.serverInstanceId must be a UUID");
    assert.match(deploymentEpoch, UUID_PATTERN, "NPEP_OVERVIEW_TEST_IDENTITY.deploymentEpoch must be a UUID");
    return {serverInstanceId, deploymentEpoch};
}
const codes = (overview) => overview.tasks.map((task) => task.code);
const taskFor = (overview, code, screenId) => overview.tasks.find((task) =>
    task.code === code && (screenId === undefined || task.screenId === screenId));

function assertShape(overview) {
    assert.ok(overview, "overview must be returned");
    assert.equal(typeof overview.school?.id, "string");
    assert.equal(typeof overview.school?.name, "string");
    assert.ok(overview.generatedAt instanceof Date, "generatedAt must be a Date");
    if (overview.term !== null) {
        assert.equal(typeof overview.term.id, "string");
        assert.equal(typeof overview.term.name, "string");
        assert.equal(overview.term.schoolId, undefined, "term must stay narrow: {id, name}");
    }
    assert.deepEqual(Object.keys(overview.counts).sort(), ["administrativeClasses", "grades", "screens"]);
    for (const value of Object.values(overview.counts)) assert.equal(Number.isInteger(value) && value >= 0, true);
    assert.ok(Array.isArray(overview.screens));
    assert.equal(overview.counts.screens, overview.screens.length, "counts.screens must equal the listed screens");
    for (const screen of overview.screens) {
        assert.equal(typeof screen.classId, "string");
        assert.equal(typeof screen.className, "string");
        assert.equal(typeof screen.screenId, "string");
        assert.equal(typeof screen.screenName, "string");
        assert.equal(typeof screen.browser?.state, "string");
        assert.ok(screen.browser.state.length > 0, "browser state must be a non-empty token");
        assert.ok(NATIVE_STATES.has(screen.native?.state), `unexpected native state ${screen.native?.state}`);
        for (const value of [screen.browser.lastReportedAt, screen.native.lastReportedAt]) {
            assert.ok(value === null || value instanceof Date, "report timestamps must be Date|null");
        }
    }
    assert.ok(Array.isArray(overview.tasks));
    for (const task of overview.tasks) {
        assert.match(task.code, TASK_CODE_PATTERN, `task code must stay a stable machine token: ${task.code}`);
        assert.equal(typeof task.source, "string");
        assert.ok(task.message.length > 0, "task message must not be empty");
        assert.ok(task.action.length > 0, "task action must not be empty");
        if (task.classId !== undefined) assert.equal(typeof task.classId, "string");
        if (task.screenId !== undefined) assert.equal(typeof task.screenId, "string");
        if (task.targetTab !== undefined) assert.equal(typeof task.targetTab, "string");
    }
}

// Every screen task has to be grounded in an observation the caller can also see, and on
// that screen's class. This is the provenance guarantee behind "the task has a source":
// a code that names a side must agree with that side's published state.
const SCREEN_TASK_EVIDENCE = {
    SCREEN_NOT_ACTIVATED: ["browser", "AWAITING_LOGIN"],
    SCREEN_WEB_AWAITING_HEARTBEAT: ["browser", "AWAITING_HEARTBEAT"],
    SCREEN_OFFLINE: ["browser", "OFFLINE"],
    SCREEN_DEGRADED: ["browser", "DEGRADED"],
    SCREEN_WEB_NEEDS_VERIFICATION: ["browser", "UNKNOWN"],
    SCREEN_AWAITING_PAIRING: ["native", "AWAITING_PAIRING"],
    SCREEN_AWAITING_REPORT: ["native", "AWAITING_REPORT"],
    SCREEN_REPAIR_REQUIRED: ["native", "REPAIR_REQUIRED"],
    SCREEN_NEEDS_VERIFICATION: ["native", "UNKNOWN"],
};

function assertTaskProvenance(overview) {
    const byId = new Map(overview.screens.map((screen) => [screen.screenId, screen]));
    for (const task of overview.tasks) {
        if (task.screenId === undefined) continue;
        const row = byId.get(task.screenId);
        assert.ok(row, `${task.code} references a screen that the payload does not list`);
        assert.equal(task.classId, row.classId, `${task.code} must stay on the screen's class`);
        assert.equal(task.source, "SCREEN", `${task.code} is a screen task`);
        const evidence = SCREEN_TASK_EVIDENCE[task.code];
        if (!evidence) continue;
        const [side, state] = evidence;
        assert.equal(row[side].state, state, `${task.code} must be grounded in ${side}.state=${state}`);
    }
}

async function makeSchool(name = "总览回归学校") {
    const school = await prisma.school.create({data: {code: `OV-${randomUUID()}`, name}});
    const account = await prisma.account.create({data: {provider: "overview-test", providerId: randomUUID()}});
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "ADMIN"}});
    return {school, account};
}

async function makeTerm(f, {status = "ACTIVE", year = 2099, semester = 1, name = "当前学期"} = {}) {
    return prisma.academicTerm.create({data: {schoolId: f.school.id, name, academicYear: year, semester, status}});
}

async function makeGrade(term, {code = "G1", name = "高一"} = {}) {
    return prisma.grade.create({data: {termId: term.id, code, name}});
}

async function makeClass(term, grade, {code = "C1", name = "高一1班", isActive = true} = {}) {
    return prisma.workspace.create({data: {termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive}});
}

// "prepared" is the screen's own NPEP intent (npepPrepared). It is only written when a
// test opts in, so every pre-existing case keeps the column's server default.
async function makeScreen(f, workspace, {name = "教室大屏", enabled = false, loginCode = null,
    activatedAt = null, lastHeartbeatAt = null, revision = 1, prepared = undefined} = {}) {
    return prisma.classroomScreenBinding.create({data: {
        schoolId: f.school.id,
        administrativeClassId: workspace.id,
        name,
        tokenHash: tokenHash(),
        createdByAccountId: f.account.id,
        loginCode,
        activatedAt,
        lastHeartbeatAt,
        npepPairingEnabled: enabled,
        npepBindingRevision: revision,
        ...(prepared === undefined ? {} : {npepPrepared: prepared}),
    }});
}

// A device only counts as native evidence when every identity field matches the
// screen it claims, the binding revision is current and the credential is live.
async function makeDevice(f, screen, {state = "ACTIVE", reportedAt = null, status = null, sequence = 0,
    lastSeenAt = null, bindingRevision = undefined, expiresAt = undefined, identity = IDENTITY,
    statusEpoch = 0, sessionId = null, reportHistoryComplete = true, schoolId = undefined, classId = undefined,
    screenId = undefined, name = "NPEduTools 回归"} = {}) {
    return prisma.npepDevice.create({data: {
        id: randomUUID(),
        installationId: randomUUID(),
        credentialId: randomUUID(),
        secretHash: secretHash(),
        serverInstanceId: identity.serverInstanceId,
        deploymentEpoch: identity.deploymentEpoch,
        schoolId: schoolId ?? f.school.id,
        administrativeClassId: classId ?? screen.administrativeClassId,
        screenBindingId: screenId ?? screen.id,
        bindingRevision: bindingRevision ?? screen.npepBindingRevision,
        deviceName: name,
        state,
        credentialExpiresAt: expiresAt ?? new Date(Date.now() + 3600000),
        statusEpoch,
        sessionId,
        reportHistoryComplete,
        lastSequence: sequence,
        lastSeenAt,
        lastReportedAt: reportedAt,
        status,
    }});
}

const reportedStatus = () => ({appVersion: "test", mode: "IDLE", modePhase: "IDLE"});

async function current(f) {
    const overview = await getCurrentSchoolManagementOverview({
        managerAccountId: f.account.id,
        schoolId: f.school.id,
        deployment,
    });
    assertShape(overview);
    assertTaskProvenance(overview);
    return overview;
}

test("school management overview reflects real PostgreSQL state without false positives", {
    skip: !enabled, timeout: 120000,
}, async t => {
    await t.test("the announced deployment identity is validated, never adopted blindly", () => {
        assert.equal(readExplicitIdentity(undefined), null);
        assert.equal(readExplicitIdentity(""), null);
        assert.throws(() => readExplicitIdentity("{not json"), /NPEP_OVERVIEW_TEST_IDENTITY/);
        assert.throws(() => readExplicitIdentity(JSON.stringify({serverInstanceId: "nope", deploymentEpoch: randomUUID()})),
            /serverInstanceId must be a UUID/);
        assert.throws(() => readExplicitIdentity(JSON.stringify({serverInstanceId: randomUUID()})),
            /deploymentEpoch must be a UUID/);
        const announced = {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()};
        assert.deepEqual(readExplicitIdentity(JSON.stringify(announced)), announced);
    });

    // A synthetic fixture process may announce the identity it just created. It still has to
    // match this database exactly, so the run can never adopt a real deployment or write one.
    const announced = readExplicitIdentity(process.env.NPEP_OVERVIEW_TEST_IDENTITY);
    const deploymentRow = await prisma.npepDeployment.findUnique({where: {id: "current"}});
    if (announced) {
        assert.ok(deploymentRow, "NPEP_OVERVIEW_TEST_IDENTITY was given but this database has no deployment row");
        assert.deepEqual(
            {serverInstanceId: deploymentRow.serverInstanceId, deploymentEpoch: deploymentRow.deploymentEpoch},
            announced,
            "refusing to run: this database belongs to a different deployment",
        );
        IDENTITY = announced;
    } else if (deploymentRow) {
        IDENTITY = {
            serverInstanceId: deploymentRow.serverInstanceId,
            deploymentEpoch: deploymentRow.deploymentEpoch,
        };
    } else {
        await prisma.npepDeployment.create({data: {id: "current", ...IDENTITY}});
    }

    await t.test("empty structure yields exactly the documented structural tasks", async () => {
        const bare = await makeSchool();
        const noTerm = await current(bare);
        assert.equal(noTerm.term, null);
        assert.equal(noTerm.metrics, undefined);
        assert.deepEqual(noTerm.counts, {grades: 0, administrativeClasses: 0, screens: 0});
        assert.deepEqual(noTerm.screens, []);
        assert.deepEqual(codes(noTerm), ["NO_ACTIVE_TERM"]);
        for (const task of noTerm.tasks) assert.ok(STABLE_TASK_CODES.has(task.code), `unexpected ${task.code}`);

        const termOnly = await makeSchool();
        const bareTerm = await makeTerm(termOnly);
        const noGrade = await current(termOnly);
        assert.equal(noGrade.term.id, bareTerm.id);
        assert.ok(codes(noGrade).includes("TERM_WITHOUT_GRADE"));
        // A term with no grades necessarily has no classes either; both are true and worth showing.
        assert.ok(codes(noGrade).includes("TERM_WITHOUT_ADMIN_CLASS"));
        assert.equal(noGrade.counts.grades, 0);

        const gradeOnly = await makeSchool();
        const gradeTerm = await makeTerm(gradeOnly);
        await makeGrade(gradeTerm);
        const noClass = await current(gradeOnly);
        assert.equal(noClass.counts.grades, 1);
        assert.equal(noClass.counts.administrativeClasses, 0);
        assert.ok(codes(noClass).includes("TERM_WITHOUT_ADMIN_CLASS"));
        assert.equal(codes(noClass).includes("TERM_WITHOUT_GRADE"), false);

        const classOnly = await makeSchool();
        const classTerm = await makeTerm(classOnly);
        const classGrade = await makeGrade(classTerm);
        const workspace = await makeClass(classTerm, classGrade);
        const noScreen = await current(classOnly);
        assert.equal(noScreen.counts.administrativeClasses, 1);
        assert.equal(noScreen.counts.screens, 0);
        const missing = taskFor(noScreen, "ADMIN_CLASS_WITHOUT_SCREEN", undefined);
        assert.ok(missing, "a class without any screen must be reported");
        assert.equal(missing.classId, workspace.id);
    });

    await t.test("archived term screens with the same class code never leak into the current term", async () => {
        const f = await makeSchool("同码跨学期学校");
        const oldTerm = await makeTerm(f, {status: "ARCHIVED", year: 2097, semester: 1, name: "旧学期"});
        const oldGrade = await makeGrade(oldTerm);
        const oldClass = await makeClass(oldTerm, oldGrade, {name: "旧高一1班"});
        const oldScreen = await makeScreen(f, oldClass, {name: "旧学期大屏"});
        await makeDevice(f, oldScreen, {reportedAt: new Date(Date.now() - 60000), status: reportedStatus(), sequence: 3,
            lastSeenAt: new Date(Date.now() - 60000)});

        const currentTerm = await makeTerm(f);
        const currentGrade = await makeGrade(currentTerm);
        const currentClass = await makeClass(currentTerm, currentGrade);

        const before = await current(f);
        assert.equal(before.term.id, currentTerm.id);
        assert.equal(before.counts.grades, 1, "archived grades must not be counted");
        assert.equal(before.counts.administrativeClasses, 1, "archived classes must not be counted");
        assert.equal(before.counts.screens, 0, "the old term screen must not satisfy the new class");
        assert.deepEqual(before.screens, []);
        const missing = taskFor(before, "ADMIN_CLASS_WITHOUT_SCREEN");
        assert.equal(missing?.classId, currentClass.id);
        assert.equal(JSON.stringify(before).includes(oldScreen.id), false, "old screen must not appear at all");
        assert.equal(JSON.stringify(before).includes(oldClass.id), false, "old class must not appear at all");

        const currentScreen = await makeScreen(f, currentClass, {name: "本学期大屏"});
        const after = await current(f);
        assert.equal(after.counts.screens, 1);
        assert.equal(after.screens[0].screenId, currentScreen.id);
        assert.equal(after.screens[0].classId, currentClass.id);
        assert.equal(JSON.stringify(after).includes(oldScreen.id), false);
        assert.equal(taskFor(after, "ADMIN_CLASS_WITHOUT_SCREEN"), undefined);
    });

    await t.test("one class with two screens keeps browser and native state independent", async () => {
        const f = await makeSchool("同班多屏学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const workspace = await makeClass(term, grade);

        const webOnly = await makeScreen(f, workspace, {name: "网页大屏", loginCode: "4821",
            activatedAt: new Date(Date.now() - 86400000), lastHeartbeatAt: new Date(Date.now() - 30000)});
        const native = await makeScreen(f, workspace, {name: "原生大屏", enabled: true});
        const reportedAt = new Date(Date.now() - 20000);
        await makeDevice(f, native, {reportedAt, status: reportedStatus(), sequence: 4,
            lastSeenAt: reportedAt});

        const overview = await current(f);
        assert.equal(overview.counts.screens, 2);
        assert.equal(overview.counts.administrativeClasses, 1);
        const webRow = overview.screens.find((screen) => screen.screenId === webOnly.id);
        const nativeRow = overview.screens.find((screen) => screen.screenId === native.id);
        assert.ok(webRow && nativeRow);
        assert.equal(webRow.classId, workspace.id);
        assert.equal(webRow.className, workspace.name);
        assert.equal(nativeRow.classId, workspace.id);

        // Web configuration without NPEP intent is judged by the browser side only.
        assert.equal(webRow.native.state, "NOT_APPLICABLE");
        assert.equal(nativeRow.native.state, "REPORTED");
        assert.equal(nativeRow.native.lastReportedAt.getTime(), reportedAt.getTime());
        assert.equal(taskFor(overview, "ADMIN_CLASS_WITHOUT_SCREEN"), undefined);
        assert.equal(taskFor(overview, "SCREEN_AWAITING_PAIRING", native.id), undefined);
        assert.equal(taskFor(overview, "SCREEN_REPAIR_REQUIRED", native.id), undefined);

        // Legacy activation and heartbeat must never establish a Banjian login.
        // A login code alone is web intent, not a native pairing, so the native side stays out of it.
        const pending = await makeScreen(f, workspace, {name: "仅填登录码大屏", loginCode: "3917"});
        const contrast = await current(f);
        const pendingRow = contrast.screens.find((screen) => screen.screenId === pending.id);
        assert.ok(pendingRow);
        assert.equal(pendingRow.native.state, "NOT_APPLICABLE");
        for (const screen of [webRow, pendingRow]) {
            assert.deepEqual(screen.browser, {state: "NOT_APPLICABLE", lastReportedAt: null});
            assert.equal(screen.banjian.lastReportedAt, null);
            assert.notEqual(screen.banjian.state, "LOGIN_RECORDED");
        }
    });

    await t.test("browser login and heartbeat are never native report evidence", async () => {
        const f = await makeSchool("网页信号学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const workspace = await makeClass(term, grade);
        // This screen was prepared for NPEduTools, so its native side is judged on native
        // evidence alone: web login and heartbeat may never stand in for a device report.
        const screen = await makeScreen(f, workspace, {enabled: true, prepared: true, loginCode: "7788",
            activatedAt: new Date(Date.now() - 3600000), lastHeartbeatAt: new Date()});

        const overview = await current(f);
        const row = overview.screens.find((item) => item.screenId === screen.id);
        assert.equal(row.native.state, "AWAITING_PAIRING");
        assert.equal(row.native.lastReportedAt, null, "web login must not fabricate a native report time");
        assert.notEqual(row.native.state, "REPORTED");
        const task = taskFor(overview, "SCREEN_AWAITING_PAIRING", screen.id);
        assert.ok(task, "an enabled screen without a paired device is awaiting pairing");
        assert.equal(task.classId, workspace.id);
    });

    await t.test("native readiness follows the screen's own NPEP preparation, not web evidence", async () => {
        const f = await makeSchool("接入来源学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const workspace = await makeClass(term, grade);

        // Anonymous screen: no device, no opened password, never prepared.
        const unproven = await makeScreen(f, workspace, {name: "来源不明大屏"});
        // An administrator opened the class pairing password for this binding. That is native
        // intent on its own, even when the screen was registered from the old web page and was
        // never marked as prepared.
        const passwordOnly = await makeScreen(f, workspace, {name: "开放口令大屏", enabled: true});
        // Explicit NPEP intent: the screen was prepared, no device has connected yet.
        const prepared = await makeScreen(f, workspace, {name: "准备过的大屏", prepared: true});

        const pairingTasks = (overview) => overview.tasks
            .filter((task) => task.code === "SCREEN_AWAITING_PAIRING");

        const before = await current(f);
        const first = (id) => before.screens.find((item) => item.screenId === id);

        // No device and no native intent at all => there is no native side to report on.
        assert.equal(first(unproven.id).native.state, "NOT_APPLICABLE");
        assert.equal(first(unproven.id).native.lastReportedAt, null);
        assert.equal(taskFor(before, "SCREEN_AWAITING_PAIRING", unproven.id), undefined);

        // Both an opened password and an explicit preparation mean "waiting for the classroom".
        assert.equal(first(passwordOnly.id).native.state, "AWAITING_PAIRING");
        assert.equal(first(prepared.id).native.state, "AWAITING_PAIRING");
        assert.equal(first(passwordOnly.id).native.lastReportedAt, null);

        // Exactly the two native screens carry the task, each bound to its own screen and class.
        const waiting = pairingTasks(before);
        assert.equal(waiting.length, 2, "only screens with native intent may ask for pairing");
        assert.deepEqual(waiting.map((task) => task.screenId).sort(), [passwordOnly.id, prepared.id].sort());
        for (const task of waiting) {
            assert.equal(task.classId, workspace.id);
            assert.equal(task.source, "SCREEN");
            assert.equal(before.screens.find((item) => item.screenId === task.screenId).classId, workspace.id);
        }

        // Adding a web login code later is web evidence only: it never turns a native side on
        // and never silences the pairing task of a screen that really carries native intent.
        // loginCode is unique per school, so each screen gets its own code.
        await prisma.classroomScreenBinding.update({where: {id: unproven.id}, data: {loginCode: "6051"}});
        await prisma.classroomScreenBinding.update({where: {id: prepared.id}, data: {loginCode: "6052"}});

        const after = await current(f);
        const second = (id) => after.screens.find((item) => item.screenId === id);
        assert.equal(second(unproven.id).browser.state, "NOT_APPLICABLE");
        assert.equal(second(unproven.id).native.state, "NOT_APPLICABLE");
        assert.equal(second(passwordOnly.id).native.state, "AWAITING_PAIRING");
        assert.equal(second(prepared.id).browser.state, "NOT_APPLICABLE");
        assert.equal(second(prepared.id).native.state, "AWAITING_PAIRING",
            "a web login code must never substitute for the missing device");
        assert.equal(taskFor(after, "SCREEN_AWAITING_PAIRING", unproven.id), undefined);
        assert.ok(taskFor(after, "SCREEN_AWAITING_PAIRING", passwordOnly.id));
        assert.ok(taskFor(after, "SCREEN_AWAITING_PAIRING", prepared.id));
        const stillWaiting = pairingTasks(after);
        assert.equal(stillWaiting.length, 2);
        assert.deepEqual(stillWaiting.map((task) => task.screenId).sort(), [passwordOnly.id, prepared.id].sort());
    });

    await t.test("a lone lastSeenAt timestamp never proves a native report", async () => {
        const f = await makeSchool("仅心跳设备学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const workspace = await makeClass(term, grade);
        const ambiguous = await makeScreen(f, workspace, {name: "只握手未上报"});
        await makeDevice(f, ambiguous, {lastSeenAt: new Date(), reportedAt: null, status: null, sequence: 0});
        const silent = await makeScreen(f, workspace, {name: "配对后静默"});
        await makeDevice(f, silent, {reportedAt: null, status: null, sequence: 0});

        const overview = await current(f);
        const ambiguousRow = overview.screens.find((item) => item.screenId === ambiguous.id);
        assert.equal(ambiguousRow.native.state, "UNKNOWN", "a bare handshake cannot settle which side is wrong");
        assert.equal(ambiguousRow.native.lastReportedAt, null);
        assert.ok(taskFor(overview, "SCREEN_NEEDS_VERIFICATION", ambiguous.id));
        const silentRow = overview.screens.find((item) => item.screenId === silent.id);
        assert.equal(silentRow.native.state, "AWAITING_REPORT");
        assert.equal(silentRow.native.lastReportedAt, null);
        assert.ok(taskFor(overview, "SCREEN_AWAITING_REPORT", silent.id));
        for (const screen of [ambiguous, silent]) {
            assert.equal(taskFor(overview, "SCREEN_REPAIR_REQUIRED", screen.id), undefined,
                "an unproven or silent device is not a broken pairing");
        }
    });

    await t.test("a valid reported device wins over invalid and historical devices on the same binding", async () => {
        const f = await makeSchool("历史设备学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const workspace = await makeClass(term, grade);
        const screen = await makeScreen(f, workspace, {enabled: true});

        const validAt = new Date(Date.now() - 30000);
        await makeDevice(f, screen, {reportedAt: validAt, status: reportedStatus(), sequence: 7,
            lastSeenAt: validAt, name: "当前设备"});
        // A replaced device that reported later must not win.
        await makeDevice(f, screen, {state: "INVALIDATED", reportedAt: new Date(Date.now() - 5000),
            status: reportedStatus(), sequence: 99, lastSeenAt: new Date(Date.now() - 5000), name: "旧设备"});
        // A historical device from another deployment epoch must not count either.
        await makeDevice(f, screen, {state: "INVALIDATED", reportedAt: new Date(), status: reportedStatus(), sequence: 100,
            identity: {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()}, name: "别套部署"});

        const overview = await current(f);
        assert.equal(overview.screens.length, 1, "devices must never become extra screen rows");
        const row = overview.screens[0];
        assert.equal(row.native.state, "REPORTED");
        assert.equal(row.native.lastReportedAt.getTime(), validAt.getTime());
        assert.equal(taskFor(overview, "SCREEN_REPAIR_REQUIRED", screen.id), undefined);

        // Pre-migration rows keep a valid status/sequence but no durable lastReportedAt.
        const legacySeenAt = new Date(Date.now() - 20000);
        await prisma.npepDevice.updateMany({where: {screenBindingId: screen.id, state: "ACTIVE"},
            data: {lastReportedAt: null, lastSeenAt: legacySeenAt}});
        const fallback = await current(f);
        const fallbackRow = fallback.screens[0];
        assert.equal(fallbackRow.native.state, "REPORTED", "a valid status/sequence stays usable evidence");
        assert.ok(fallbackRow.native.lastReportedAt, "legacy rows must still show a report time");
        assert.equal(fallbackRow.native.lastReportedAt.getTime(), legacySeenAt.getTime(),
            "the legacy timestamp comes from the session receipt, never from the clock");

        // An ACTIVE device paired under another deployment is not this school's live screen;
        // it must land in re-pair, never in REPORTED (only one ACTIVE device may hold a binding).
        const foreignScreen = await makeScreen(f, workspace, {name: "异部署大屏", enabled: true});
        await makeDevice(f, foreignScreen, {reportedAt: new Date(), status: reportedStatus(), sequence: 5,
            identity: {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()}, name: "异部署设备"});
        const foreign = await current(f);
        const foreignRow = foreign.screens.find((item) => item.screenId === foreignScreen.id);
        assert.equal(foreignRow.native.state, "REPAIR_REQUIRED");
        assert.ok(taskFor(foreign, "SCREEN_REPAIR_REQUIRED", foreignScreen.id));
    });

    await t.test("an invalidated old device surfaces a re-pair task and keeps the binding id", async () => {
        const f = await makeSchool("换机学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const workspace = await makeClass(term, grade);
        const screen = await makeScreen(f, workspace, {enabled: true, name: "教室大屏"});
        await makeDevice(f, screen, {state: "INVALIDATED", reportedAt: new Date(Date.now() - 3600000),
            status: reportedStatus(), sequence: 2, name: "被换下的旧主机"});

        const broken = await current(f);
        assert.equal(broken.screens.length, 1);
        assert.equal(broken.screens[0].screenId, screen.id, "the binding id is the stable screen identity");
        assert.equal(broken.screens[0].native.state, "REPAIR_REQUIRED");
        const repair = taskFor(broken, "SCREEN_REPAIR_REQUIRED", screen.id);
        assert.ok(repair, "an invalidated device must ask for re-pairing");
        assert.match(`${repair.action}${repair.message}`, /配对/, "the task must say re-pairing is required");
        assert.equal(taskFor(broken, "SCREEN_REPAIR_REQUIRED").classId, workspace.id);

        // The same binding, once a fresh device pairs, is reported again without changing ids.
        const repairedAt = new Date(Date.now() - 10000);
        await makeDevice(f, screen, {reportedAt: repairedAt, status: reportedStatus(), sequence: 1,
            lastSeenAt: repairedAt, name: "重新配对的主机"});
        const healed = await current(f);
        assert.equal(healed.screens.length, 1);
        assert.equal(healed.screens[0].screenId, screen.id);
        assert.equal(healed.screens[0].native.state, "REPORTED");
        assert.equal(taskFor(healed, "SCREEN_REPAIR_REQUIRED", screen.id), undefined);

        // An expired credential and a stale binding revision must never be reported.
        const expiredScreen = await makeScreen(f, workspace, {enabled: true, name: "过期设备大屏"});
        await makeDevice(f, expiredScreen, {reportedAt: new Date(), status: reportedStatus(), sequence: 1,
            expiresAt: new Date(Date.now() - 1000), name: "证书过期主机"});
        const staleScreen = await makeScreen(f, workspace, {enabled: true, name: "版本不符大屏"});
        await makeDevice(f, staleScreen, {reportedAt: new Date(), status: reportedStatus(), sequence: 1,
            bindingRevision: staleScreen.npepBindingRevision + 1, name: "绑定版本过期主机"});

        const mixed = await current(f);
        const expiredRow = mixed.screens.find((item) => item.screenId === expiredScreen.id);
        const staleRow = mixed.screens.find((item) => item.screenId === staleScreen.id);
        assert.notEqual(expiredRow.native.state, "REPORTED");
        assert.notEqual(staleRow.native.state, "REPORTED");
        assert.ok(mixed.tasks.some((task) => REPAIR_CODES.includes(task.code) && task.screenId === expiredScreen.id));
        assert.ok(mixed.tasks.some((task) => REPAIR_CODES.includes(task.code) && task.screenId === staleScreen.id));
        assert.equal(mixed.counts.screens, 3);
    });

    await t.test("legacy overview still answers for an explicit historical term and keeps diagnostics shape", async () => {
        const f = await makeSchool("旧学期诊断学校");
        const oldTerm = await makeTerm(f, {status: "ARCHIVED", year: 2096, semester: 2, name: "历史学期"});
        const oldGrade = await makeGrade(oldTerm);
        const withScreen = await makeClass(oldTerm, oldGrade, {code: "C1", name: "有屏班"});
        const withoutScreen = await makeClass(oldTerm, oldGrade, {code: "C2", name: "无屏班"});
        await makeScreen(f, withScreen, {name: "历史大屏"});

        const activeTerm = await makeTerm(f, {year: 2099, semester: 2});
        const activeGrade = await makeGrade(activeTerm);
        const activeClass = await makeClass(activeTerm, activeGrade, {code: "C1", name: "当前班"});
        await makeScreen(f, activeClass, {name: "当前大屏"});
        const subject = await prisma.subject.create({data: {schoolId: f.school.id, code: "PHY", name: "物理"}});
        const activeGroup = await prisma.workspace.create({data: {termId: activeTerm.id, gradeId: activeGrade.id,
            type: "COURSE_GROUP", subjectId: subject.id, code: "A1", name: "物理 A1"}});
        const stoppedGroup = await prisma.workspace.create({data: {termId: activeTerm.id, gradeId: activeGrade.id,
            type: "COURSE_GROUP", subjectId: subject.id, code: "A2", name: "停用 A2", isActive: false}});
        const otherTeacher = await prisma.account.create({data: {provider: "test", providerId: randomUUID(), name: "仅任课于停用组"}});
        await prisma.teachingAssignment.createMany({data: [
            {workspaceId: activeClass.id, subjectId: subject.id, accountId: f.account.id},
            {workspaceId: activeGroup.id, subjectId: subject.id, accountId: f.account.id},
            {workspaceId: stoppedGroup.id, subjectId: subject.id, accountId: otherTeacher.id},
        ]});
        const recent = new Date(Date.now() - 1000);
        const online = await makeScreen(f, activeClass, {name: "网页在线", loginCode: "online", activatedAt: recent, lastHeartbeatAt: recent});
        await prisma.classroomScreenBinding.update({where: {id: online.id}, data: {
            webLoginCredentialVersion: 1, runtimeStatus: {online: true, realtimeConnected: true, pendingUploads: 0},
        }});
        await makeScreen(f, activeClass, {name: "等待首次登录", loginCode: "await"});

        const historical = await getSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id, termId: oldTerm.id, deployment,
        });
        assert.equal(historical.term.id, oldTerm.id);
        assert.equal(historical.school.id, f.school.id);
        assert.ok(historical.generatedAt instanceof Date);
        assert.equal(historical.summary.grades, 1);
        assert.equal(historical.summary.administrativeClasses, 2);
        assert.equal(historical.summary.screens, 1, "only the historical term screen counts");
        const diagnostic = historical.diagnostics.find((item) => item.code === "ADMIN_CLASS_WITHOUT_SCREEN");
        assert.ok(diagnostic, "the historical class without a screen stays diagnosable");
        assert.equal(diagnostic.source, "SCREEN");
        assert.equal(diagnostic.severity, "WARNING");
        assert.equal(diagnostic.targetTab, "screens");
        assert.equal(diagnostic.workspaceId, withoutScreen.id);
        assert.match(diagnostic.message, new RegExp(withoutScreen.name));
        assert.equal(JSON.stringify(historical).includes(activeClass.id), false);

        const implicit = await getSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id, deployment,
        });
        assert.equal(implicit.term.id, activeTerm.id, "no termId still means the ACTIVE term");
        const metricsFrom = ({courseGroups, teachers, onlineScreens, browserScreens, banjianLoginScreens, errors, warnings}) =>
            ({courseGroups, teachers, onlineScreens, browserScreens, banjianLoginScreens, errors, warnings});
        const active = await getCurrentSchoolManagementOverview({managerAccountId: f.account.id, schoolId: f.school.id,
            deployment, screenDuty: true});
        assert.deepEqual(active.metrics, metricsFrom(implicit.summary));
        assert.deepEqual([active.metrics.courseGroups, active.metrics.teachers, active.metrics.onlineScreens, active.metrics.browserScreens],
            [1, 1, 0, 0], "retired browser screens never count as online or in use");
        assert.equal(active.metrics.banjianLoginScreens, 0);
        assert.ok(!active.tasks.some(task => /^SCREEN_(WEB_|OFFLINE|DEGRADED|NOT_ACTIVATED)/.test(task.code)));
        const scoped = await getScopedSchoolManagementOverview({managerAccountId: f.account.id, schoolId: f.school.id,
            termId: oldTerm.id, deployment});
        assert.equal(scoped.term.id, oldTerm.id);
        assert.equal(scoped.activeTerm.id, activeTerm.id);
        assert.deepEqual(scoped.metrics, metricsFrom(historical.summary));
        assert.deepEqual([scoped.metrics.courseGroups, scoped.metrics.teachers, scoped.metrics.browserScreens], [0, 0, 0]);

        const foreign = await makeSchool("别校");
        await assert.rejects(getSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id,
            termId: (await makeTerm(foreign)).id,
        }), (error) => error.code === "TERM_NOT_FOUND");
    });

    await t.test("a closed NPEP gate never turns browser data into native readiness", async () => {
        const f = await makeSchool("门控关闭学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const workspace = await makeClass(term, grade);
        const reportedAt = new Date(Date.now() - 120000);
        const nativeScreen = await makeScreen(f, workspace, {enabled: true, name: "原生大屏"});
        await makeDevice(f, nativeScreen, {reportedAt, status: reportedStatus(), sequence: 2, lastSeenAt: reportedAt,
            name: "原生设备"});
        const webScreen = await makeScreen(f, workspace, {
            name: "网页大屏", loginCode: "5150",
            activatedAt: new Date(Date.now() - 90000), lastHeartbeatAt: new Date(Date.now() - 30000),
        });

        // Same data as a healthy run, but the deployment gate cannot be read: nothing native is proven.
        const gated = () => readDeployment({NPEP_ENABLED: "false"});
        const overview = await getCurrentSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id, deployment: gated,
        });
        assertShape(overview);
        assertTaskProvenance(overview);

        const nativeRow = overview.screens.find((item) => item.screenId === nativeScreen.id);
        assert.equal(nativeRow.native.state, "UNKNOWN", "an unreadable gate must not infer that a screen is ready");
        assert.equal(nativeRow.native.lastReportedAt.getTime(), reportedAt.getTime(),
            "the durable receipt is still reported, at its own time");
        assert.ok(taskFor(overview, "SCREEN_NEEDS_VERIFICATION", nativeScreen.id));
        assert.equal(taskFor(overview, "SCREEN_AWAITING_REPORT", nativeScreen.id), undefined);
        assert.equal(taskFor(overview, "SCREEN_AWAITING_PAIRING", nativeScreen.id), undefined);

        const webRow = overview.screens.find((item) => item.screenId === webScreen.id);
        assert.equal(webRow.native.state, "NOT_APPLICABLE", "a web-only screen gets no native verdict");
        assert.equal(webRow.browser.state, "NOT_APPLICABLE");
        for (const code of ["SCREEN_AWAITING_PAIRING", "SCREEN_AWAITING_REPORT", "SCREEN_NEEDS_VERIFICATION",
            "SCREEN_REPAIR_REQUIRED"]) {
            assert.equal(taskFor(overview, code, webScreen.id), undefined,
                `${code} must not attach to a web-only screen`);
        }
    });

    await t.test("a Host restart keeps the durable receipt but never invents a new one", async () => {
        const f = await makeSchool("主机重启学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const workspace = await makeClass(term, grade);
        const lastReport = new Date(Date.now() - 3 * 3600000);
        const before = await makeScreen(f, workspace, {enabled: true, name: "重启前已上报"});
        // Opening a session clears lastSeenAt/status and bumps statusEpoch; the accepted report stays.
        await makeDevice(f, before, {reportedAt: lastReport, status: reportedStatus(), sequence: 6,
            lastSeenAt: null, statusEpoch: 2, name: "重启前的会话"});

        const durable = await current(f);
        const row = durable.screens.find((item) => item.screenId === before.id);
        assert.equal(row.native.state, "REPORTED", "a receipt accepted earlier stays a receipt");
        assert.equal(row.native.lastReportedAt.getTime(), lastReport.getTime(),
            "the time must stay the receipt's time, not the overview's clock");
        assert.equal(taskFor(durable, "SCREEN_AWAITING_REPORT", before.id), undefined);

        // A restart that never produced an accepted report cannot be read as either outcome when
        // the row predates durable receipts: its history is incomplete, so the state is unproven.
        const legacy = await makeScreen(f, workspace, {enabled: true, name: "重启后未上报"});
        await makeDevice(f, legacy, {reportedAt: null, status: null, sequence: 0, lastSeenAt: null,
            statusEpoch: 2, reportHistoryComplete: false, name: "重启后的旧会话"});
        // A fresh session on a row whose history is complete is simply waiting for its first report.
        const fresh = await makeScreen(f, workspace, {enabled: true, name: "新会话未上报"});
        await makeDevice(f, fresh, {reportedAt: null, status: null, sequence: 0, lastSeenAt: null,
            statusEpoch: 1, reportHistoryComplete: true, name: "新会话"});

        const unproven = await current(f);
        const legacyRow = unproven.screens.find((item) => item.screenId === legacy.id);
        assert.equal(legacyRow.native.state, "UNKNOWN");
        assert.equal(legacyRow.native.lastReportedAt, null);
        assert.ok(taskFor(unproven, "SCREEN_NEEDS_VERIFICATION", legacy.id));
        assert.equal(taskFor(unproven, "SCREEN_AWAITING_REPORT", legacy.id), undefined);
        assert.equal(taskFor(unproven, "SCREEN_REPAIR_REQUIRED", legacy.id), undefined);

        const freshRow = unproven.screens.find((item) => item.screenId === fresh.id);
        assert.equal(freshRow.native.state, "AWAITING_REPORT", "a complete history with no report is a known wait");
        assert.ok(taskFor(unproven, "SCREEN_AWAITING_REPORT", fresh.id));
        assert.equal(taskFor(unproven, "SCREEN_NEEDS_VERIFICATION", fresh.id), undefined);
    });

    await t.test("readers who are not school managers never see the overview", async () => {
        const f = await makeSchool("权限学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        await makeClass(term, grade);
        await prisma.schoolMember.update({
            where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.account.id}},
            data: {role: "VIEWER"},
        });
        await assert.rejects(getCurrentSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id, deployment,
        }), (error) => error.code === "SCHOOL_ADMIN_REQUIRED" && error.statusCode === 403);
        await assert.rejects(getCurrentSchoolManagementOverview({
            managerAccountId: (await makeSchool("旁观学校")).account.id, schoolId: f.school.id, deployment,
        }), (error) => error.code === "SCHOOL_ADMIN_REQUIRED" && error.statusCode === 403);
    });
});
