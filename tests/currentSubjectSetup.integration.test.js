import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import pg from "pg";

import {prisma} from "../utils/prisma.js";
import {
    commitCurrentSubjectSetup,
    getCurrentSubjectSetup,
    previewCurrentSubjectSetup,
} from "../services/currentSubjectSetupService.js";
import {
    createManagedCourseGroup,
    updateManagedCourseGroup,
} from "../services/academicStructureManagementService.js";
import {getClassSubjectRules, previewClassSubjectRules, saveClassSubjectRules} from "../services/classSubjectRulesService.js";
import {classRuleDraft, confirmedClassRules} from "./fixtures/classSubjectRuleRequests.js";
import {getCurrentSchoolManagementOverview} from "../services/schoolManagementOverviewService.js";
import {assertCanReadWorkspace} from "../services/publicationAuthorizationService.js";
import {localProviderId} from "../domain/localAccount.js";
import {normalizeWorkspaceCode} from "../domain/academicStructureManagement.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";

// ---------------------------------------------------------------------------
// Fixtures. Every run builds its own school so the test never depends on (or
// disturbs) rows that already live in the database.
// ---------------------------------------------------------------------------

let sequence = 0;
const nextCode = (prefix) => `${prefix}${++sequence}`;

async function makeLocalAccount(school, username, name) {
    return prisma.account.create({data: {
        provider: "school-local",
        providerId: localProviderId(school.code, username),
        localUsername: username,
        name,
    }});
}

async function makeSchool(name = "当前授课科目回归学校") {
    const school = await prisma.school.create({data: {code: `CSS-${randomUUID()}`, name}});
    const account = await makeLocalAccount(school, "manager", "学校管理员");
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "ADMIN"}});
    return {school, account};
}

async function makeTeacher(f, {name = "任课教师", username = nextCode("t")} = {}) {
    const account = await makeLocalAccount(f.school, username, name);
    await prisma.schoolMember.create({data: {schoolId: f.school.id, accountId: account.id, role: "VIEWER"}});
    return account;
}

async function makeViewer(f, name = "只读成员") {
    const account = await makeLocalAccount(f.school, nextCode("v"), name);
    await prisma.schoolMember.create({data: {schoolId: f.school.id, accountId: account.id, role: "VIEWER"}});
    return account;
}

async function makeTerm(f, {status = "ACTIVE", year = 2099, semester = 1, name = "当前学期"} = {}) {
    return prisma.academicTerm.create({data: {
        schoolId: f.school.id, name, academicYear: year, semester, status,
    }});
}

async function makeSubject(f, {code = nextCode("S"), name = "数学"} = {}) {
    return prisma.subject.create({data: {schoolId: f.school.id, code, name}});
}

async function makeGrade(term, {code = "G1", name = "高一"} = {}) {
    return prisma.grade.create({data: {termId: term.id, code, name}});
}

async function makeAdminClass(term, grade, {code = nextCode("C"), name = "高一1班", isActive = true} = {}) {
    return prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS", isActive,
    }});
}

// A rule the class already carries before the setup flow runs.
async function makeRule(workspace, subject, {deliveryMode = "ADMIN_CLASS", isCompulsory = true} = {}) {
    return prisma.administrativeClassSubject.create({data: {
        administrativeClassId: workspace.id,
        subjectId: subject.id,
        deliveryMode,
        isCompulsory,
    }});
}

async function makeAssignment(workspace, subject, account, position = "PRIMARY") {
    const assignment = await prisma.teachingAssignment.create({data: {
        workspaceId: workspace.id, subjectId: subject.id, accountId: account.id, position,
    }});
    await prisma.workspaceMember.create({data: {
        workspaceId: workspace.id,
        accountId: account.id,
        role: position === "PRIMARY" ? "TEACHER" : "ASSISTANT",
    }});
    return assignment;
}

// A walking course group that draws pupils from the given administrative class.
async function makeWalkingSource(term, grade, subject, sourceClass) {
    const group = await prisma.workspace.create({data: {
        termId: term.id,
        gradeId: grade.id,
        subjectId: subject.id,
        code: nextCode("CG"),
        name: `${subject.name}走班`,
        type: "COURSE_GROUP",
    }});
    const link = await prisma.workspaceSourceClass.create({data: {
        workspaceId: group.id, administrativeClassId: sourceClass.id,
    }});
    return {group, link};
}

async function makeRosterStudent(workspace, {name, studentNumber = null, sortOrder = 0}) {
    return prisma.administrativeClassStudent.create({data: {
        administrativeClassId: workspace.id, name, studentNumber, sortOrder,
    }});
}

// ---------------------------------------------------------------------------
// Service wrappers: the manager identity always comes from the fixture, so a
// test can never borrow another school's authorization by accident.
// ---------------------------------------------------------------------------

const catalogue = (f, classId, termId) => getCurrentSubjectSetup({
    managerAccountId: f.account.id, schoolId: f.school.id, classId, termId,
});

const preview = (f, classId, input) => previewCurrentSubjectSetup({
    managerAccountId: f.account.id, schoolId: f.school.id, classId, input,
});

const commit = (f, classId, input) => commitCurrentSubjectSetup({
    managerAccountId: f.account.id, schoolId: f.school.id, classId, input,
});

const setupTasks = (overview, classId, subjectId) => (overview.tasks ?? []).filter((task) =>
    task.code === "ADMIN_CLASS_SUBJECT_WITHOUT_TEACHER"
    && task.classId === classId
    && task.subjectId === subjectId);

const rulesFor = (classId) => prisma.administrativeClassSubject.findMany({
    where: {administrativeClassId: classId},
    orderBy: {subjectId: "asc"},
});

const ruleFor = (classId, subjectId) => prisma.administrativeClassSubject.findUnique({
    where: {administrativeClassId_subjectId: {administrativeClassId: classId, subjectId}},
});

// ---------------------------------------------------------------------------
// Contract assertions.
// ---------------------------------------------------------------------------

const PREVIEW_STATES = new Set(["ADD", "PRESENT", "WALKING_CONFLICT", "INVALID"]);
const WRITE_STATES = new Set(["ADDED", "PRESENT", "WALKING_CONFLICT", "INVALID"]);
// A stale response re-reads the current state without writing, so it can carry
// either vocabulary depending on what the other writer did.
const ALL_STATES = new Set([...PREVIEW_STATES, ...WRITE_STATES]);

function assertRows(response, states) {
    assert.ok(Array.isArray(response.rows), "rows 必须是数组");
    for (const row of response.rows) {
        assert.equal(typeof row.classId, "string", "row.classId 必须是字符串");
        assert.ok(row.classId.length > 0);
        assert.equal(typeof row.className, "string", "row.className 必须是字符串");
        assert.equal(typeof row.subjectId, "string", "row.subjectId 必须是字符串");
        assert.equal(typeof row.subjectName, "string", "row.subjectName 必须是字符串");
        assert.ok(states.has(row.state), `未知的行状态：${row.state}`);
        assert.equal(typeof row.version, "string", "row.version 必须是字符串");
        assert.ok(row.version.length > 0, "row.version 不能为空");
        assert.equal(typeof row.message, "string", "row.message 必须是字符串");
    }
    const keys = response.rows.map((row) => `${row.classId}:${row.subjectId}`);
    assert.equal(new Set(keys).size, keys.length, "同一格子不得出现两行");
    return response;
}

function cellOf(response, classId, subjectId) {
    const row = (response.rows ?? []).find((item) =>
        item.classId === classId && item.subjectId === subjectId);
    assert.ok(row, `响应里缺少格子 ${classId}/${subjectId}`);
    return row;
}

function expectedFrom(response) {
    return response.rows.map((row) => ({
        classId: row.classId, subjectId: row.subjectId, version: row.version,
    }));
}

const cellsOf = (response) => response.rows.map((row) => `${row.classId}:${row.subjectId}`).sort();

async function rejectionOf(run) {
    try {
        await run();
    } catch (error) {
        return error;
    }
    assert.fail("预期被拒绝，实际成功返回");
}

const statusOf = (error) => error?.statusCode ?? error?.status ?? 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every writer for a school takes the same School row lock first. Holding it on
// a second connection parks a request between its pre-checks and its
// transaction, which is exactly the window a concurrent administrator can hit.
async function holdSchoolLock(schoolId) {
    const client = new pg.Client({connectionString: process.env.DATABASE_URL});
    await client.connect();
    await client.query("BEGIN");
    await client.query('SELECT "id" FROM "School" WHERE "id" = $1 FOR UPDATE', [schoolId]);
    return client;
}

// Deterministic replacement for a fixed sleep: wait until the parked request is
// actually blocked by the connection that holds the lock. Statistics views cache
// their snapshot for the transaction, so the snapshot is cleared before every
// poll, and pg_blocking_pids ties the waiter to this very connection instead of
// any unrelated lock wait in the database.
async function waitForSchoolLockWaiter(client, timeout = 5000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
        await client.query("SELECT pg_stat_clear_snapshot()");
        const {rows} = await client.query(
            `SELECT count(*)::int AS waiting
               FROM pg_stat_activity w
              WHERE w.datname = current_database()
                AND w.pid <> pg_backend_pid()
                AND w.wait_event_type = 'Lock'
                AND pg_backend_pid() = ANY (pg_blocking_pids(w.pid))`,
        );
        if (rows[0].waiting > 0) return;
        await sleep(25);
    }
    assert.fail("等待学校行锁的请求未在超时内出现");
}

// A workspace that another administrator created while the request waited. The
// code goes through the same normalization the product applies, because the
// unique index compares the stored spelling: a fixture that writes a raw
// lower-case code would create a different row and quietly pass.
async function insertConcurrentWorkspace({termId, gradeId, code, type = "COURSE_GROUP"}) {
    const normalized = normalizeWorkspaceCode(code);
    const client = new pg.Client({connectionString: process.env.DATABASE_URL});
    await client.connect();
    try {
        await client.query(
            'INSERT INTO "Workspace" ("id","termId","gradeId","name","code","type") VALUES ($1,$2,$3,$4,$5,$6)',
            [`rz${randomUUID().replaceAll("-", "").slice(0, 20)}`, termId, gradeId, "并发创建的教学班", normalized, type],
        );
    } finally {
        await client.end();
    }
    return normalized;
}

test("current subject setup", {skip: !enabled}, async (t) => {
    // -----------------------------------------------------------------------
    // 1. The catalogue only offers classes that could receive the rules.
    // -----------------------------------------------------------------------
    await t.test("the catalogue offers the anchor class and its active siblings only", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term, {code: "G7", name: "高一"});
        const otherGrade = await makeGrade(term, {code: "G8", name: "高二"});
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const eight = await makeAdminClass(term, grade, {code: "C8", name: "高一8班"});
        const nine = await makeAdminClass(term, grade, {code: "C9", name: "高一9班"});
        const retired = await makeAdminClass(term, grade, {code: "C10", name: "高一10班", isActive: false});
        const elsewhere = await makeAdminClass(term, otherGrade, {code: "C11", name: "高二1班"});
        const oldTerm = await makeTerm(f, {status: "ARCHIVED", year: 2098, semester: 2, name: "旧学期"});
        const oldGrade = await makeGrade(oldTerm, {code: "G1", name: "高一"});
        const oldClass = await makeAdminClass(oldTerm, oldGrade, {code: "C7", name: "旧高一7班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const chinese = await makeSubject(f, {code: "CHN", name: "语文"});
        const foreign = await makeSchool("别的学校");
        const foreignSubject = await makeSubject(foreign, {code: "MATH", name: "外校数学"});

        const view = await catalogue(f, seven.id, term.id);
        assert.equal(view.schoolId, f.school.id);
        assert.equal(view.termId, term.id);
        assert.deepEqual(view.classes.map((row) => row.id).sort(), [seven.id, eight.id, nine.id].sort(),
            "目录只含同年级启用班，且不得混入停用班、他年级班或旧学期同码班");
        assert.deepEqual(view.classes.map((row) => row.name).sort(), ["高一7班", "高一8班", "高一9班"].sort());
        const subjectIds = view.subjects.map((row) => row.id);
        assert.ok(subjectIds.includes(math.id) && subjectIds.includes(chinese.id));
        assert.equal(subjectIds.includes(foreignSubject.id), false, "不得混入别校科目");
        assert.ok(!view.classes.some((row) => row.id === retired.id || row.id === elsewhere.id || row.id === oldClass.id));
        for (const subject of view.subjects) {
            assert.equal(typeof subject.code, "string");
            assert.equal(typeof subject.name, "string");
        }
    });

    // -----------------------------------------------------------------------
    // 2. Missing subject -> rule -> todo -> cleared by a real teacher.
    // -----------------------------------------------------------------------
    await t.test("a missing subject becomes a rule and the overview tracks it", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const chinese = await makeSubject(f, {code: "CHN", name: "语文"});
        await makeRule(seven, chinese);

        const before = await getCurrentSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id,
        });
        assert.equal(setupTasks(before, seven.id, math.id).length, 0, "没有规则时不应报缺配");

        const input = {termId: term.id, targets: [{classId: seven.id, subjectId: math.id}]};
        const view = assertRows(await preview(f, seven.id, input), PREVIEW_STATES);
        assert.equal(cellOf(view, seven.id, math.id).state, "ADD");
        assert.equal(cellOf(view, seven.id, math.id).className, "高一7班");
        assert.equal(cellOf(view, seven.id, math.id).subjectName, "数学");
        assert.equal(await ruleFor(seven.id, math.id), null, "预览不得写入");

        const committed = assertRows(
            await commit(f, seven.id, {...input, expected: expectedFrom(view)}), ALL_STATES);
        assert.equal(committed.state, "APPLIED");
        assert.equal(cellOf(committed, seven.id, math.id).state, "ADDED");

        const rule = await ruleFor(seven.id, math.id);
        assert.ok(rule, "提交后应建立随班授课规则");
        assert.equal(rule.deliveryMode, "ADMIN_CLASS", "不得把科目建成走班");
        assert.equal(rule.isCompulsory, false, "新增规则的 isCompulsory 使用默认 false");

        const after = await getCurrentSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id,
        });
        const tasks = setupTasks(after, seven.id, math.id);
        assert.equal(tasks.length, 1, "开科后应出现一条缺配待办");
        assert.equal(tasks[0].source, "TEACHING");
        assert.equal(tasks[0].action, "OPEN_TEACHING");

        // A real teacher makes the todo go away again.
        await makeAssignment(seven, math, await makeTeacher(f, {name: "数学老师"}));
        const covered = await getCurrentSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id,
        });
        assert.equal(setupTasks(covered, seven.id, math.id).length, 0, "任课后待办应消除");
    });

    // -----------------------------------------------------------------------
    // 3. A class that already teaches the subject is never overwritten.
    // -----------------------------------------------------------------------
    await t.test("an existing rule is reported present and repeated commits are no-ops", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const eight = await makeAdminClass(term, grade, {code: "C8", name: "高一8班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const rule = await makeRule(eight, math, {isCompulsory: true});
        const teacher = await makeTeacher(f);
        const assignment = await makeAssignment(eight, math, teacher);

        const snapshot = await ruleFor(eight.id, math.id);
        const input = {termId: term.id, targets: [{classId: eight.id, subjectId: math.id}]};
        const view = assertRows(await preview(f, eight.id, input), PREVIEW_STATES);
        assert.equal(cellOf(view, eight.id, math.id).state, "PRESENT");

        const committed = assertRows(
            await commit(f, eight.id, {...input, expected: expectedFrom(view)}), ALL_STATES);
        assert.equal(committed.state, "APPLIED");
        assert.equal(cellOf(committed, eight.id, math.id).state, "PRESENT");

        const after = await ruleFor(eight.id, math.id);
        assert.equal(after.id, snapshot.id, "已有规则不得被重建");
        assert.equal(after.isCompulsory, true, "不得改写原规则的 isCompulsory");
        assert.equal(after.createdAt.getTime(), snapshot.createdAt.getTime());
        assert.equal(after.updatedAt.getTime(), snapshot.updatedAt.getTime(), "重复提交应 no-op");
        assert.deepEqual((await rulesFor(eight.id)).map((row) => row.subjectId), [math.id]);
        assert.equal((await prisma.teachingAssignment.findUnique({where: {id: assignment.id}})).isActive, true);
        assert.ok(rule.administrativeClassId);

        // Same batch a second time: still nothing to write.
        const again = assertRows(await preview(f, eight.id, input), PREVIEW_STATES);
        assert.equal(cellOf(again, eight.id, math.id).state, "PRESENT");
        const repeat = assertRows(await commit(f, eight.id, {...input, expected: expectedFrom(again)}), ALL_STATES);
        assert.equal(repeat.state, "APPLIED");
        assert.equal(cellOf(repeat, eight.id, math.id).state, "PRESENT");
    });

    // -----------------------------------------------------------------------
    // 4. A walking source link is a conflict: whole batch blocked, then a
    //    precise retry that leaves the conflicting cell out.
    // -----------------------------------------------------------------------
    await t.test("a walking source link blocks the batch until that cell is excluded", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const nine = await makeAdminClass(term, grade, {code: "C9", name: "高一9班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const english = await makeSubject(f, {code: "ENG", name: "英语"});
        const {group} = await makeWalkingSource(term, grade, math, nine);

        const input = {termId: term.id, targets: [
            {classId: seven.id, subjectId: english.id},
            {classId: nine.id, subjectId: math.id},
        ]};
        const view = assertRows(await preview(f, nine.id, input), PREVIEW_STATES);
        assert.equal(cellOf(view, seven.id, english.id).state, "ADD");
        assert.equal(cellOf(view, nine.id, math.id).state, "WALKING_CONFLICT",
            "走班来源班不得顺手转成随班");

        const blocked = assertRows(
            await commit(f, nine.id, {...input, expected: expectedFrom(view)}), ALL_STATES);
        assert.equal(blocked.state, "BLOCKED");
        assert.equal(cellOf(blocked, nine.id, math.id).state, "WALKING_CONFLICT");
        assert.equal(await ruleFor(seven.id, english.id), null, "冲突时整批零写入，合法格也不得落库");
        assert.equal(await ruleFor(nine.id, math.id), null);
        const untouched = await prisma.workspaceSourceClass.findUnique({
            where: {workspaceId_administrativeClassId: {workspaceId: group.id, administrativeClassId: nine.id}},
        });
        assert.ok(untouched, "走班来源关系必须保留");
        assert.equal(untouched.administrativeClassId, nine.id);
        assert.equal((await prisma.workspace.findUnique({where: {id: group.id}})).type, "COURSE_GROUP");

        // Excluding exactly the conflicting cell lets the rest through.
        const narrowed = {termId: term.id, targets: [{classId: seven.id, subjectId: english.id}]};
        const retry = assertRows(await preview(f, seven.id, narrowed), PREVIEW_STATES);
        const applied = assertRows(
            await commit(f, seven.id, {...narrowed, expected: expectedFrom(retry)}), ALL_STATES);
        assert.equal(applied.state, "APPLIED");
        assert.ok(await ruleFor(seven.id, english.id));
        assert.equal(await ruleFor(nine.id, math.id), null, "被排除的格子仍不得落库");
    });

    // -----------------------------------------------------------------------
    // 5. Several subjects in one batch, mixed with an existing rule.
    // -----------------------------------------------------------------------
    await t.test("one batch writes several subjects without touching the existing rule", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const physics = await makeSubject(f, {code: "PHY", name: "物理"});
        const chemistry = await makeSubject(f, {code: "CHM", name: "化学"});
        const existing = await makeRule(seven, math, {isCompulsory: true});

        const input = {termId: term.id, targets: [
            {classId: seven.id, subjectId: math.id},
            {classId: seven.id, subjectId: physics.id},
            {classId: seven.id, subjectId: chemistry.id},
        ]};
        const view = assertRows(await preview(f, seven.id, input), PREVIEW_STATES);
        assert.deepEqual([
            cellOf(view, seven.id, math.id).state,
            cellOf(view, seven.id, physics.id).state,
            cellOf(view, seven.id, chemistry.id).state,
        ], ["PRESENT", "ADD", "ADD"]);

        const committed = assertRows(
            await commit(f, seven.id, {...input, expected: expectedFrom(view)}), ALL_STATES);
        assert.equal(committed.state, "APPLIED");
        assert.equal(cellOf(committed, seven.id, physics.id).state, "ADDED");
        assert.equal(cellOf(committed, seven.id, chemistry.id).state, "ADDED");

        const rules = await rulesFor(seven.id);
        assert.deepEqual(rules.map((row) => row.subjectId).sort(), [math.id, physics.id, chemistry.id].sort());
        assert.equal(rules.find((row) => row.subjectId === math.id).id, existing.id);
        assert.equal((await ruleFor(seven.id, physics.id)).isCompulsory, false);
        assert.equal((await ruleFor(seven.id, chemistry.id)).deliveryMode, "ADMIN_CLASS");
    });

    // -----------------------------------------------------------------------
    // 6. The legacy web page writes the same cell after a preview -> stale.
    // -----------------------------------------------------------------------
    await t.test("a legacy web write after preview makes the commit stale with zero writes", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const eight = await makeAdminClass(term, grade, {code: "C8", name: "高一8班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const physics = await makeSubject(f, {code: "PHY", name: "物理"});
        const chemistry = await makeSubject(f, {code: "CHM", name: "化学"});
        await makeRule(eight, math);

        const input = {termId: term.id, targets: [
            {classId: eight.id, subjectId: physics.id},
            {classId: seven.id, subjectId: chemistry.id},
        ]};
        const view = assertRows(await preview(f, seven.id, input), PREVIEW_STATES);
        assert.equal(cellOf(view, eight.id, physics.id).state, "ADD");
        assert.equal(cellOf(view, seven.id, chemistry.id).state, "ADD");

        // The old page replaces the whole rule set of the same class.
        const args = {managerAccountId: f.account.id, schoolId: f.school.id, classId: eight.id, termId: term.id};
        const inputRules = classRuleDraft(await getClassSubjectRules(args), [
            {subjectId: math.id, mode: "ADMIN_CLASS", compulsory: true},
            {subjectId: physics.id, mode: "ADMIN_CLASS", compulsory: true},
        ]);
        const previewed = await previewClassSubjectRules({...args, input: inputRules});
        const saved = await saveClassSubjectRules({
            ...args, input: confirmedClassRules(inputRules, previewed),
        });
        assert.equal(saved.state, "APPLIED");
        assert.ok(await ruleFor(eight.id, physics.id), "旧网页写入应已生效");

        const stale = assertRows(
            await commit(f, seven.id, {...input, expected: expectedFrom(view)}), ALL_STATES);
        assert.equal(stale.state, "STALE", "预览后目标格被改，必须判为过期");
        const staleCells = cellsOf(stale);
        assert.ok(staleCells.includes(`${eight.id}:${physics.id}`), "过期行应指出变化的格子");
        assert.equal(staleCells.includes(`${seven.id}:${chemistry.id}`), false,
            "未变化的格子不应混入过期行");
        assert.equal(await ruleFor(seven.id, chemistry.id), null, "过期提交必须零写入");
        const legacyRules = await rulesFor(eight.id);
        assert.equal(legacyRules.length, 2, "过期提交不得再往同一班追加规则");
        assert.equal(legacyRules.filter((row) => row.subjectId === physics.id).length, 1);
    });

    // -----------------------------------------------------------------------
    // 7. Adding a rule must not disturb any other identity.
    // -----------------------------------------------------------------------
    await t.test("adding a rule preserves roster, members, teaching and walking identities", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const eight = await makeAdminClass(term, grade, {code: "C8", name: "高一8班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const physics = await makeSubject(f, {code: "PHY", name: "物理"});
        const chinese = await makeSubject(f, {code: "CHN", name: "语文"});
        const rule = await makeRule(eight, math);
        const teacher = await makeTeacher(f);
        const assignment = await makeAssignment(eight, math, teacher);
        // makeAssignment already granted the teaching membership; take that row.
        const member = await prisma.workspaceMember.findUnique({
            where: {workspaceId_accountId: {workspaceId: eight.id, accountId: teacher.id}},
        });
        const first = await makeRosterStudent(eight, {name: "陈一", studentNumber: "01", sortOrder: 1});
        const second = await makeRosterStudent(eight, {name: "陈二", studentNumber: "02", sortOrder: 2});
        // 语文走班：该班是这个走班的后备来源，不得被顺手改写。
        const {group} = await makeWalkingSource(term, grade, chinese, eight);

        const input = {termId: term.id, targets: [{classId: eight.id, subjectId: physics.id}]};
        const view = assertRows(await preview(f, eight.id, input), PREVIEW_STATES);
        const committed = assertRows(
            await commit(f, eight.id, {...input, expected: expectedFrom(view)}), ALL_STATES);
        assert.equal(committed.state, "APPLIED");
        assert.equal(cellOf(committed, eight.id, physics.id).state, "ADDED");

        const students = await prisma.administrativeClassStudent.findMany({
            where: {administrativeClassId: eight.id}, orderBy: {sortOrder: "asc"},
        });
        assert.deepEqual(students.map((row) => row.id), [first.id, second.id], "学生名单必须保持原 ID");
        assert.deepEqual(students.map((row) => row.studentNumber), ["01", "02"]);
        assert.equal(students.every((row) => row.isActive), true);

        const members = await prisma.workspaceMember.findMany({where: {workspaceId: eight.id}});
        assert.ok(members.some((row) => row.id === member.id), "成员记录必须保持原 ID");
        const assignments = await prisma.teachingAssignment.findMany({where: {workspaceId: eight.id}});
        assert.deepEqual(assignments.map((row) => row.id), [assignment.id], "任课记录必须保持原 ID");

        const mathRule = await ruleFor(eight.id, math.id);
        assert.equal(mathRule.id, rule.id, "原规则必须保持原 ID");
        assert.equal(mathRule.isCompulsory, true);

        const sourceLink = await prisma.workspaceSourceClass.findUnique({
            where: {workspaceId_administrativeClassId: {workspaceId: group.id, administrativeClassId: eight.id}},
        });
        assert.ok(sourceLink, "走班来源关系必须保持原记录");
        assert.equal(sourceLink.administrativeClassId, eight.id);
        assert.equal((await prisma.workspace.findUnique({where: {id: group.id}})).subjectId, chinese.id);
        assert.equal(await ruleFor(eight.id, chinese.id), null, "不得把走班科目补成随班规则");

        await assert.doesNotReject(() => assertCanReadWorkspace(teacher.id, eight));
        await assert.doesNotReject(() => catalogue(f, eight.id, term.id));
    });

    // -----------------------------------------------------------------------
    // 8. Switching the active term invalidates the prepared batch.
    // -----------------------------------------------------------------------
    await t.test("switching the active term between preview and commit is rejected untouched", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const biology = await makeSubject(f, {code: "BIO", name: "生物"});

        const input = {termId: term.id, targets: [{classId: seven.id, subjectId: biology.id}]};
        const view = assertRows(await preview(f, seven.id, input), PREVIEW_STATES);
        assert.equal(cellOf(view, seven.id, biology.id).state, "ADD");

        await prisma.academicTerm.update({where: {id: term.id}, data: {status: "ARCHIVED"}});
        const next = await makeTerm(f, {year: 2100, semester: 2, name: "新学期"});
        assert.ok(next.id);

        const error = await rejectionOf(() =>
            commit(f, seven.id, {...input, expected: expectedFrom(view)}));
        assert.equal(statusOf(error), 409, "切学期属于可预期的冲突，应回 409 而不是 5xx 或拒绝写入前就失败");
        assert.equal(await ruleFor(seven.id, biology.id), null, "切学期后必须零写入");
    });

    // -----------------------------------------------------------------------
    // 9. A deactivated class can neither be the anchor nor receive rules.
    // -----------------------------------------------------------------------
    await t.test("a deactivated class is invalid as a target and rejected as the anchor", async () => {
        const f = await makeSchool();
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const nine = await makeAdminClass(term, grade, {code: "C9", name: "高一9班"});
        const history = await makeSubject(f, {code: "HIS", name: "历史"});
        const geography = await makeSubject(f, {code: "GEO", name: "地理"});

        await prisma.workspace.update({where: {id: nine.id}, data: {isActive: false}});
        const input = {termId: term.id, targets: [{classId: nine.id, subjectId: history.id}]};
        const view = assertRows(await preview(f, seven.id, input), PREVIEW_STATES);
        assert.equal(cellOf(view, nine.id, history.id).state, "INVALID", "停用班不能新增规则");
        const blocked = assertRows(
            await commit(f, seven.id, {...input, expected: expectedFrom(view)}), ALL_STATES);
        assert.equal(blocked.state, "BLOCKED");
        assert.equal(await ruleFor(nine.id, history.id), null);

        // The catalogue drops it as soon as it is deactivated, and so does the anchor.
        const afterDeactivation = await catalogue(f, seven.id, term.id);
        assert.equal(afterDeactivation.classes.some((row) => row.id === nine.id), false);

        await prisma.workspace.update({where: {id: seven.id}, data: {isActive: false}});
        const anchorError = await rejectionOf(() => catalogue(f, seven.id, term.id));
        assert.equal(statusOf(anchorError), 409, "停用班的目录请求应被判为班级已变化");
        const previewError = await rejectionOf(() => preview(f, seven.id, {
            termId: term.id, targets: [{classId: seven.id, subjectId: geography.id}],
        }));
        assert.equal(statusOf(previewError), 409, "停用班不得作为锚点预检");
        assert.equal(await ruleFor(seven.id, geography.id), null);
    });

    // -----------------------------------------------------------------------
    // 10. Authorization: another school's class, and a non-manager.
    // -----------------------------------------------------------------------
    await t.test("another school's class and a read-only member are both refused", async () => {
        const f = await makeSchool("本校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const other = await makeSchool("外校");
        const otherTerm = await makeTerm(other);
        const otherGrade = await makeGrade(otherTerm);
        const otherClass = await makeAdminClass(otherTerm, otherGrade, {code: "C1", name: "外校1班"});
        const viewer = await makeViewer(f);

        // The other school's manager cannot borrow this school's manager id.
        const foreignManager = await rejectionOf(() => getCurrentSubjectSetup({
            managerAccountId: other.account.id, schoolId: f.school.id, classId: seven.id, termId: term.id,
        }));
        assert.equal(statusOf(foreignManager), 403, "外校管理员必须被判为无本校管理权限");

        // This school's manager cannot reach the other school's class id.
        const foreignClass = await rejectionOf(() => catalogue(f, otherClass.id, term.id));
        assert.equal(statusOf(foreignClass), 409, "跨校 classId 必须被判为班级已变化");
        const foreignPreview = await rejectionOf(() => preview(f, otherClass.id, {
            termId: term.id, targets: [{classId: otherClass.id, subjectId: math.id}],
        }));
        assert.equal(statusOf(foreignPreview), 409, "跨校目标格必须被拒绝");
        assert.equal(await ruleFor(otherClass.id, math.id), null, "跨校请求不得写库");

        // A plain school member may look at nothing here.
        const viewerError = await rejectionOf(() => getCurrentSubjectSetup({
            managerAccountId: viewer.id, schoolId: f.school.id, classId: seven.id, termId: term.id,
        }));
        assert.equal(statusOf(viewerError), 403, "只读成员不得使用学校管理接口");
        assert.equal(await ruleFor(seven.id, math.id), null);
    });

    // -----------------------------------------------------------------------
    // 11. The old web editor saves the whole rule set for one class. If it read
    //     the class before this incremental add, its version is already stale.
    // -----------------------------------------------------------------------
    await t.test("a full save carrying a version from before an incremental add is refused", async () => {
        const f = await makeSchool("全量保存冲突学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const seven = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        const chemistry = await makeSubject(f, {code: "CHEM", name: "化学"});
        const args = {managerAccountId: f.account.id, schoolId: f.school.id, classId: seven.id, termId: term.id};
        const draft = classRuleDraft(await getClassSubjectRules(args), [{subjectId: chemistry.id, mode: "ADMIN_CLASS", compulsory: false}]);
        const previewed = await previewClassSubjectRules({...args, input: draft});
        assert.equal(previewed.canApply, true);

        const view = assertRows(await preview(f, seven.id, {
            termId: term.id, targets: [{classId: seven.id, subjectId: math.id}],
        }), PREVIEW_STATES);
        const applied = await commit(f, seven.id, {
            termId: term.id,
            targets: [{classId: seven.id, subjectId: math.id}],
            expected: expectedFrom(view),
        });
        assert.equal(applied.state, "APPLIED");

        const staleSave = await saveClassSubjectRules({...args, input: confirmedClassRules(draft, previewed)});
        assert.equal(staleSave.state, "STALE", "旧快照的全量保存必须被判为版本冲突");
        assert.equal(await ruleFor(seven.id, chemistry.id), null);
        assert.ok(await ruleFor(seven.id, math.id), "增量新增的规则不得被旧快照覆盖");
    });

    // -----------------------------------------------------------------------
    // 12. Both course-group entry points check the code before taking the school
    //     lock, so the unique index is the only guard against a code that shows
    //     up while the request waits. That must read as a conflict, not a crash.
    // -----------------------------------------------------------------------
    await t.test("a code created while the school lock is held is reported as a conflict", async () => {
        const f = await makeSchool("走班代码并发学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const source = await makeAdminClass(term, grade, {code: "C7", name: "高一7班"});
        const math = await makeSubject(f, {code: "MATH", name: "数学"});
        await makeRule(source, math, {deliveryMode: "COURSE_GROUP", isCompulsory: false});

        // Creating a course group with a code that appears during the wait. The
        // code keeps a literal lower-case prefix, so the normalized spelling can
        // never coincide with the typed one even when the suffix is all digits.
        const createCode = `cg-${randomUUID().slice(0, 8)}`;
        const createHolder = await holdSchoolLock(f.school.id);
        const pendingCreate = createManagedCourseGroup({
            managerAccountId: f.account.id,
            schoolId: f.school.id,
            termId: term.id,
            gradeId: grade.id,
            code: createCode,
            name: "并发走班",
            subjectId: math.id,
            sourceClassIds: [source.id],
        });
        pendingCreate.catch(() => {});
        let createDuplicate;
        try {
            await waitForSchoolLockWaiter(createHolder);
            createDuplicate = await insertConcurrentWorkspace({termId: term.id, gradeId: grade.id, code: createCode});
        } finally {
            await createHolder.query("ROLLBACK");
            await createHolder.end();
        }
        assert.equal(createDuplicate, normalizeWorkspaceCode(createCode), "并发行必须用产品规范化后的代码写入");
        assert.notEqual(createDuplicate, createCode, "本用例必须真的覆盖一次代码规范化");
        const createError = await rejectionOf(() => pendingCreate);
        assert.equal(statusOf(createError), 409, "重复的教学班代码必须回 409，而不是数据库异常");
        assert.equal(createError.code, "WORKSPACE_CODE_EXISTS");

        // Renaming an existing course group onto a code that appears during the wait.
        const group = await createManagedCourseGroup({
            managerAccountId: f.account.id,
            schoolId: f.school.id,
            termId: term.id,
            gradeId: grade.id,
            code: `CG-${randomUUID().slice(0, 8)}`,
            name: "原走班",
            subjectId: math.id,
            sourceClassIds: [source.id],
        });
        const originalCode = group.code;
        const renameCode = `cg-${randomUUID().slice(0, 8)}`;
        const renameHolder = await holdSchoolLock(f.school.id);
        const pendingRename = updateManagedCourseGroup({
            managerAccountId: f.account.id,
            schoolId: f.school.id,
            courseGroupId: group.id,
            code: renameCode,
        });
        pendingRename.catch(() => {});
        try {
            await waitForSchoolLockWaiter(renameHolder);
            await insertConcurrentWorkspace({termId: term.id, gradeId: grade.id, code: renameCode});
        } finally {
            await renameHolder.query("ROLLBACK");
            await renameHolder.end();
        }
        const renameError = await rejectionOf(() => pendingRename);
        assert.equal(statusOf(renameError), 409, "改名撞上并发代码必须回 409");
        assert.equal(renameError.code, "WORKSPACE_CODE_EXISTS");
        const unchanged = await prisma.workspace.findUnique({where: {id: group.id}, select: {code: true}});
        assert.equal(unchanged.code, originalCode, "失败的改名不得落库");
        assert.notEqual(unchanged.code, normalizeWorkspaceCode(renameCode));
    });
});
