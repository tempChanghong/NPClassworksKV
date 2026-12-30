import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";

import {prisma} from "../utils/prisma.js";
import {
    commitCurrentTeachingAssignments,
    previewTeachingBatch, commitTeachingBatch, getTeachingBatchReceipt,
    getCurrentTeachingAssignments,
    previewCurrentTeachingAssignments,
} from "../services/currentTeachingAssignmentsService.js";
import {
    getTeachingRelationshipOverview,
    upsertTeachingAssignmentBatch,
} from "../services/teachingRelationshipService.js";
import {getCurrentSchoolManagementOverview} from "../services/schoolManagementOverviewService.js";
import {assertCanReadWorkspace} from "../services/publicationAuthorizationService.js";
import {assertCanManageTeachingWorkspaces} from "../services/staffAuthorizationService.js";
import {localProviderId} from "../domain/localAccount.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";

// ---------------------------------------------------------------------------
// Fixtures. Everything is scoped to a freshly created school so runs never
// depend on (or disturb) data that already lives in the database.
// ---------------------------------------------------------------------------

let sequence = 0;
const nextCode = (prefix) => `${prefix}${++sequence}`;

async function makeSchool(name = "当前任课回归学校") {
    const school = await prisma.school.create({data: {code: `CTA-${randomUUID()}`, name}});
    const account = await makeLocalAccount(school, "manager", "学校管理员");
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "ADMIN"}});
    return {school, account};
}

// Local accounts are the only accounts that can act as teachers: the school
// local provider decides whether a teacher may enter the school at all.
async function makeLocalAccount(school, username, name) {
    return prisma.account.create({data: {
        provider: "school-local",
        providerId: localProviderId(school.code, username),
        localUsername: username,
        name,
    }});
}

// A teacher is a school-local account holding the ordinary VIEWER membership
// (teachers are not school managers); the teaching role lives on the workspace.
async function makeTeacher(f, {name = "任课教师", username = nextCode("t")} = {}) {
    const account = await makeLocalAccount(f.school, username, name);
    await prisma.schoolMember.create({data: {schoolId: f.school.id, accountId: account.id, role: "VIEWER"}});
    return account;
}

async function makeTerm(f, {status = "ACTIVE", year = 2099, semester = 1, name = "当前学期"} = {}) {
    return prisma.academicTerm.create({data: {schoolId: f.school.id, name, academicYear: year, semester, status}});
}

async function makeSubject(f, {code = nextCode("S"), name = "数学"} = {}) {
    return prisma.subject.create({data: {schoolId: f.school.id, code, name}});
}

async function makeGrade(term, {code = "G1", name = "高一"} = {}) {
    return prisma.grade.create({data: {termId: term.id, code, name}});
}

async function makeAdminClass(term, grade, {code = nextCode("C"), name = "高一1班"} = {}) {
    return prisma.workspace.create({data: {termId: term.id, gradeId: grade.id, code, name, type: "ADMIN_CLASS"}});
}

// A subject can only be assigned inside an administrative class when the class
// declares it as taught by the class itself.
async function makeClassSubject(workspace, subject) {
    return prisma.administrativeClassSubject.create({data: {
        administrativeClassId: workspace.id, subjectId: subject.id, deliveryMode: "ADMIN_CLASS",
    }});
}

async function makeAssignment(workspace, subject, account, position = "PRIMARY") {
    const assignment = await prisma.teachingAssignment.create({data: {
        workspaceId: workspace.id, subjectId: subject.id, accountId: account.id, position,
    }});
    await prisma.workspaceMember.create({data: {
        workspaceId: workspace.id, accountId: account.id, role: position === "PRIMARY" ? "TEACHER" : "ASSISTANT",
    }});
    return assignment;
}

const activeAssignments = (workspace, subject) => prisma.teachingAssignment.findMany({
    where: {workspaceId: workspace.id, subjectId: subject.id, isActive: true},
    orderBy: [{position: "asc"}],
    select: {id: true, accountId: true, position: true},
});

const activeAssignmentFor = (workspace, subject, account) => prisma.teachingAssignment.findFirst({
    where: {workspaceId: workspace.id, subjectId: subject.id, accountId: account.id, isActive: true},
});

// ---------------------------------------------------------------------------
// Service wrappers: the manager identity always comes from the fixture so a
// test can never accidentally borrow another school's authorization.
// ---------------------------------------------------------------------------

const preview = (f, classId, input) => previewCurrentTeachingAssignments({
    managerAccountId: f.account.id, schoolId: f.school.id, classId, input,
});

const commit = (f, classId, input) => commitCurrentTeachingAssignments({
    managerAccountId: f.account.id, schoolId: f.school.id, classId, input,
});

const get = (f, classId, termId) => getCurrentTeachingAssignments({
    managerAccountId: f.account.id, schoolId: f.school.id, classId, termId,
});

function rowOf(response, classId) {
    const row = (response.rows ?? []).find((item) => item.classId === classId);
    assert.ok(row, `响应里缺少班级 ${classId} 的行`);
    return row;
}

const expectedFrom = (response) => (response.rows ?? []).map((row) => ({classId: row.classId, version: row.version}));

// A response row is only trustworthy if its version is present and its state is
// one the contract lists; anything else hides a contract break inside the test.
const ROW_STATES = new Set([
    "ADD", "UNCHANGED", "OTHER_PRIMARY", "EXISTING_ROLE", "CHANGE", "REMOVE", "ALREADY_REMOVED", "INVALID",
]);

function assertRows(response) {
    assert.ok(Array.isArray(response.rows), "响应必须带 rows 数组");
    for (const row of response.rows) {
        assert.equal(typeof row.classId, "string", "每行都要说明是哪个班");
        assert.equal(typeof row.className, "string", "每行都要带班级名称");
        assert.ok(ROW_STATES.has(row.state), `未知的行状态 ${row.state}`);
        assert.ok(row.version !== undefined && row.version !== null, "每行都要带 version 才能乐观提交");
        assert.equal(typeof row.message, "string", "每行都要带可展示的 message");
        assert.ok(Array.isArray(row.assignments), "每行都要带 assignments 数组");
        for (const assignment of row.assignments) {
            assert.equal(typeof assignment.id, "string");
            assert.equal(typeof assignment.accountId, "string");
            assert.ok(assignment.position === "PRIMARY" || assignment.position === "CO_TEACHER");
        }
    }
}

async function previewRows(f, classId, input) {
    const response = await preview(f, classId, input);
    assertRows(response);
    return response;
}

// ---------------------------------------------------------------------------
// Regressions
// ---------------------------------------------------------------------------

test("current teaching assignments never overwrite an existing primary teacher", {
    skip: !enabled, timeout: 120000,
}, async (t) => {
    await t.test("a plain batch assign reports the conflict and blocks the whole batch", async () => {
        const f = await makeSchool("主讲冲突学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const subject = await makeSubject(f);
        const one = await makeAdminClass(term, grade, {code: "C1", name: "高一1班"});
        const two = await makeAdminClass(term, grade, {code: "C2", name: "高一2班"});
        await makeClassSubject(one, subject);
        await makeClassSubject(two, subject);

        const incumbent = await makeTeacher(f, {name: "原主讲"});
        const challenger = await makeTeacher(f, {name: "新老师"});
        const incumbentAssignment = await makeAssignment(one, subject, incumbent, "PRIMARY");

        const input = {
            termId: term.id, subjectId: subject.id, action: "ASSIGN",
            classIds: [one.id, two.id], accountId: challenger.id, position: "PRIMARY",
        };
        const view = await previewRows(f, one.id, input);
        const conflictRow = rowOf(view, one.id);
        const cleanRow = rowOf(view, two.id);
        assert.equal(conflictRow.state, "OTHER_PRIMARY");
        assert.equal(cleanRow.state, "ADD");
        assert.ok(conflictRow.message.length > 0, "冲突行必须说明为什么不能覆盖");
        assert.equal(conflictRow.assignments[0].accountId, incumbent.id);

        // Preview is read-only: nothing may be written for either class.
        assert.equal(await activeAssignmentFor(one, subject, challenger), null);
        assert.equal(await activeAssignmentFor(two, subject, challenger), null);

        const committed = await commit(f, one.id, {...input, expected: expectedFrom(view)});
        assert.equal(committed.state, "BLOCKED");
        assert.equal(rowOf(committed, one.id).state, "OTHER_PRIMARY");
        assert.equal(rowOf(committed, two.id).state, "ADD");

        // A blocked batch writes nothing at all, including the class that looked clean.
        assert.deepEqual(await activeAssignments(one, subject),
            [{id: incumbentAssignment.id, accountId: incumbent.id, position: "PRIMARY"}]);
        assert.equal(await prisma.teachingAssignment.count({where: {workspaceId: two.id}}), 0);
        assert.equal(await prisma.workspaceMember.count({where: {workspaceId: two.id, accountId: challenger.id}}), 0);
    });

    await t.test("a co-teacher joins without touching the existing primary", async () => {
        const f = await makeSchool("协同任课学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const subject = await makeSubject(f);
        const classroom = await makeAdminClass(term, grade, {code: "C1", name: "高一1班"});
        await makeClassSubject(classroom, subject);

        const primary = await makeTeacher(f, {name: "主讲"});
        const coTeacher = await makeTeacher(f, {name: "协同"});
        const primaryAssignment = await makeAssignment(classroom, subject, primary, "PRIMARY");

        const input = {
            termId: term.id, subjectId: subject.id, action: "ASSIGN",
            classIds: [classroom.id], accountId: coTeacher.id, position: "CO_TEACHER",
        };
        const view = await previewRows(f, classroom.id, input);
        assert.equal(rowOf(view, classroom.id).state, "ADD");

        const committed = await commit(f, classroom.id, {...input, expected: expectedFrom(view)});
        assert.equal(committed.state, "APPLIED");
        assert.ok(rowOf(committed, classroom.id).assignments.some(
            (assignment) => assignment.accountId === coTeacher.id && assignment.position === "CO_TEACHER"));

        const rows = await activeAssignments(classroom, subject);
        assert.equal(rows.length, 2);
        assert.deepEqual(
            rows.map((row) => ({accountId: row.accountId, position: row.position})).sort((a, b) => a.position.localeCompare(b.position)),
            [{accountId: coTeacher.id, position: "CO_TEACHER"}, {accountId: primary.id, position: "PRIMARY"}]
                .sort((a, b) => a.position.localeCompare(b.position)),
        );
        // The primary assignment keeps its own identity, it was not replaced by a new row.
        assert.equal(rows.find((row) => row.position === "PRIMARY").id, primaryAssignment.id);

        // Membership roles follow the teaching role and are visible to the real overview.
        const primaryMember = await prisma.workspaceMember.findUnique({
            where: {workspaceId_accountId: {workspaceId: classroom.id, accountId: primary.id}},
        });
        const coMember = await prisma.workspaceMember.findUnique({
            where: {workspaceId_accountId: {workspaceId: classroom.id, accountId: coTeacher.id}},
        });
        assert.equal(primaryMember.role, "TEACHER");
        assert.equal(coMember.role, "ASSISTANT");

        const overview = await getTeachingRelationshipOverview({
            managerAccountId: f.account.id, schoolId: f.school.id, termId: term.id,
        });
        const listed = overview.administrativeClasses.find((item) => item.id === classroom.id);
        assert.ok(listed, "管理总览仍应列出该班");
        const listedAssignment = listed.assignments.find((item) => item.accountId === coTeacher.id);
        assert.equal(listedAssignment.position, "CO_TEACHER");
        assert.equal(listed.assignments.filter((item) => item.position === "PRIMARY").length, 1);
    });

    await t.test("a concurrent edit after preview is stale and writes nothing", async () => {
        const f = await makeSchool("并发冲突学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const subject = await makeSubject(f);
        const classroom = await makeAdminClass(term, grade, {code: "C1", name: "高一1班"});
        await makeClassSubject(classroom, subject);

        const colleague = await makeTeacher(f, {name: "先到一步的老师"});
        const candidate = await makeTeacher(f, {name: "被并发挤掉的老师"});

        const input = {
            termId: term.id, subjectId: subject.id, action: "ASSIGN",
            classIds: [classroom.id], accountId: candidate.id, position: "CO_TEACHER",
        };
        const view = await previewRows(f, classroom.id, input);
        assert.equal(rowOf(view, classroom.id).state, "ADD");

        // Another administrator commits first: the version the preview froze is now old.
        await makeAssignment(classroom, subject, colleague, "CO_TEACHER");

        const committed = await commit(f, classroom.id, {...input, expected: expectedFrom(view)});
        assert.equal(committed.state, "STALE");
        assert.equal(committed.rows.length, 1, "STALE 只应回报真正发生变化的班");
        assert.equal(committed.rows[0].classId, classroom.id);

        assert.equal(await activeAssignmentFor(classroom, subject, candidate), null,
            "过期提交不得写入任何一条任课关系");
        const rows = await activeAssignments(classroom, subject);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].accountId, colleague.id);
        assert.equal(await prisma.workspaceMember.count({
            where: {workspaceId: classroom.id, accountId: candidate.id},
        }), 0);
    });

    await t.test("switching the active term turns the commit into a term conflict", async () => {
        const f = await makeSchool("切学期学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const subject = await makeSubject(f);
        const classroom = await makeAdminClass(term, grade, {code: "C1", name: "高一1班"});
        await makeClassSubject(classroom, subject);
        const teacher = await makeTeacher(f);

        const input = {
            termId: term.id, subjectId: subject.id, action: "ASSIGN",
            classIds: [classroom.id], accountId: teacher.id, position: "PRIMARY",
        };
        const view = await previewRows(f, classroom.id, input);
        assert.equal(rowOf(view, classroom.id).state, "ADD");

        await prisma.academicTerm.update({where: {id: term.id}, data: {status: "ARCHIVED"}});
        const next = await makeTerm(f, {year: 2098, semester: 1, name: "下一学期"});
        assert.equal(next.status, "ACTIVE");

        await assert.rejects(
            () => commit(f, classroom.id, {...input, expected: expectedFrom(view)}),
            (error) => {
                assert.equal(error.code, "TEACHING_TERM_CHANGED");
                assert.equal(error.statusCode, 409);
                return true;
            },
        );
        assert.equal(await prisma.teachingAssignment.count({where: {workspaceId: classroom.id}}), 0);
        assert.equal(await prisma.workspaceMember.count({where: {workspaceId: classroom.id}}), 0);
    });

    await t.test("another school's class is never reachable through this school", async () => {
        const mine = await makeSchool("本校");
        const theirs = await makeSchool("外校");
        const myTerm = await makeTerm(mine);
        const theirTerm = await makeTerm(theirs);
        const theirGrade = await makeGrade(theirTerm);
        const theirClass = await makeAdminClass(theirTerm, theirGrade, {code: "C1", name: "外校1班"});
        const teacher = await makeTeacher(mine);

        // Permission follows the real school-manager guard: a manager of my school is
        // nobody in their school.
        await assert.rejects(
            () => getCurrentTeachingAssignments({
                managerAccountId: mine.account.id, schoolId: theirs.school.id,
                classId: theirClass.id, termId: theirTerm.id,
            }),
            (error) => {
                assert.equal(error.code, "SCHOOL_ADMIN_REQUIRED");
                assert.equal(error.statusCode, 403);
                return true;
            },
        );

        // Same manager, own school: the foreign class must not resolve. The service
        // reports it as a changed class instead of leaking that it exists elsewhere.
        await assert.rejects(
            () => get(mine, theirClass.id, myTerm.id),
            (error) => {
                assert.equal(error.code, "TEACHING_CLASS_CHANGED");
                assert.equal(error.statusCode, 409);
                return true;
            },
        );
        const mySubject = await makeSubject(mine, {code: "S-CROSS", name: "本校科目"});
        const crossView = await previewRows(mine, theirClass.id, {
            termId: myTerm.id, subjectId: mySubject.id, action: "ASSIGN",
            classIds: [theirClass.id], accountId: teacher.id, position: "PRIMARY",
        });
        // Nothing about the other school's class is echoed back: no name, no teacher,
        // no assignment ids, and the row is simply not writable.
        const crossRow = rowOf(crossView, theirClass.id);
        assert.equal(crossRow.state, "INVALID");
        assert.equal(crossRow.className, "原班级");
        assert.deepEqual(crossRow.assignments, []);
    });

    await t.test("removing an assignment deletes only the teaching row and keeps membership", async () => {
        const f = await makeSchool("移除任课学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term);
        const subject = await makeSubject(f);
        const classroom = await makeAdminClass(term, grade, {code: "C1", name: "高一1班"});
        const other = await makeAdminClass(term, grade, {code: "C2", name: "高一2班"});
        await makeClassSubject(classroom, subject);
        await makeClassSubject(other, subject);

        const teacher = await makeTeacher(f, {name: "被移除任课的老师"});
        const assignment = await makeAssignment(classroom, subject, teacher, "PRIMARY");
        const untouched = await makeAssignment(other, subject, teacher, "CO_TEACHER");

        const input = {
            termId: term.id, subjectId: subject.id, action: "REMOVE",
            classIds: [classroom.id], assignmentId: assignment.id,
        };
        const view = await previewRows(f, classroom.id, input);
        assert.equal(rowOf(view, classroom.id).state, "REMOVE");

        const committed = await commit(f, classroom.id, {...input, expected: expectedFrom(view)});
        assert.equal(committed.state, "APPLIED");
        assert.equal(await activeAssignmentFor(classroom, subject, teacher), null);
        // Removal is scoped to the one class that was named.
        const remaining = await activeAssignmentFor(other, subject, teacher);
        assert.equal(remaining.id, untouched.id);

        // Permissions are membership, not teaching: both survive the removal, and the
        // real authorization helpers still let the teacher in.
        assert.ok(await prisma.schoolMember.findUnique({
            where: {schoolId_accountId: {schoolId: f.school.id, accountId: teacher.id}},
        }));
        const member = await prisma.workspaceMember.findUnique({
            where: {workspaceId_accountId: {workspaceId: classroom.id, accountId: teacher.id}},
        });
        assert.ok(member, "移除任课不得连带删除成员权限");
        await assert.doesNotReject(() => assertCanReadWorkspace(teacher.id, classroom));
        await assert.doesNotReject(
            () => assertCanManageTeachingWorkspaces(f.account.id, f.school.id, [classroom.id]));

        // The management overview still answers for the class, now without an assignment.
        const overview = await getTeachingRelationshipOverview({
            managerAccountId: f.account.id, schoolId: f.school.id, termId: term.id,
        });
        const listed = overview.administrativeClasses.find((item) => item.id === classroom.id);
        assert.ok(listed);
        assert.equal(listed.assignments.filter((item) => item.subjectId === subject.id).length, 0);
        assert.ok(Array.isArray(overview.diagnostics));
        await assert.doesNotReject(() => get(f, classroom.id, term.id));

        // Removing it twice reports the state instead of inventing a second write.
        const again = await previewRows(f, classroom.id, input);
        assert.equal(rowOf(again, classroom.id).state, "ALREADY_REMOVED");
    });

    await t.test("a legacy web edit after the preview makes the console commit stale", async () => {
        const f = await makeSchool("旧网页并发学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term, {code: "G7", name: "高二"});
        const subject = await makeSubject(f, {code: "S7", name: "物理"});
        const classroom = await makeAdminClass(term, grade, {code: "C7", name: "高二7班"});
        await makeClassSubject(classroom, subject);
        const chosen = await makeTeacher(f, {name: "Console 选中的老师"});
        const legacy = await makeTeacher(f, {name: "旧网页改的老师"});

        const input = {
            termId: term.id, subjectId: subject.id, action: "ASSIGN",
            classIds: [classroom.id], accountId: chosen.id, position: "CO_TEACHER",
        };
        const view = await previewRows(f, classroom.id, input);
        assert.equal(rowOf(view, classroom.id).state, "ADD");

        // The legacy admin page keeps the same class writable while the console
        // preview is on screen; it writes through teachingRelationshipService.
        await upsertTeachingAssignmentBatch({
            managerAccountId: f.account.id,
            schoolId: f.school.id,
            input: {
                workspaceIds: [classroom.id], subjectId: subject.id,
                accountId: legacy.id, position: "CO_TEACHER",
            },
        });
        assert.deepEqual(
            (await activeAssignments(classroom, subject)).map((item) => item.accountId),
            [legacy.id],
            "旧网页的写入应当已经落到服务器",
        );

        const committed = await commit(f, classroom.id, {...input, expected: expectedFrom(view)});
        assertRows(committed);
        assert.equal(committed.state, "STALE");
        assert.equal(committed.rows.length, 1, "陈旧提交只回报发生变化的班级");
        assert.equal(await activeAssignmentFor(classroom, subject, chosen), null, "陈旧提交不得写入");
        assert.deepEqual(
            (await activeAssignments(classroom, subject)).map((item) => item.accountId),
            [legacy.id],
            "旧网页的写入必须原样保留",
        );
        const member = await prisma.workspaceMember.findUnique({
            where: {workspaceId_accountId: {workspaceId: classroom.id, accountId: chosen.id}},
        });
        assert.equal(member, null, "零写入不得留下成员记录");
    });

    await t.test("removing the last teacher raises the missing-teacher task but keeps access", async () => {
        const f = await makeSchool("缺配待办学校");
        const term = await makeTerm(f);
        const grade = await makeGrade(term, {code: "G8", name: "高三"});
        const subject = await makeSubject(f, {code: "S8", name: "化学"});
        const classroom = await makeAdminClass(term, grade, {code: "C8", name: "高三8班"});
        await makeClassSubject(classroom, subject);
        const teacher = await makeTeacher(f, {name: "唯一任课老师"});
        const assignment = await makeAssignment(classroom, subject, teacher, "PRIMARY");

        const missing = (overview) => overview.tasks.filter((task) =>
            task.code === "ADMIN_CLASS_SUBJECT_WITHOUT_TEACHER" && task.classId === classroom.id);
        const before = await getCurrentSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id,
        });
        assert.equal(missing(before).length, 0, "有任课教师时不应报缺配");

        const input = {
            termId: term.id, subjectId: subject.id, action: "REMOVE",
            classIds: [classroom.id], assignmentId: assignment.id,
        };
        const view = await previewRows(f, classroom.id, input);
        assert.equal(rowOf(view, classroom.id).state, "REMOVE");
        const committed = await commit(f, classroom.id, {...input, expected: expectedFrom(view)});
        assertRows(committed);
        assert.equal(committed.state, "APPLIED");
        assert.deepEqual(await activeAssignments(classroom, subject), []);

        // Only the teaching row goes: the workspace membership and the read path stay.
        const member = await prisma.workspaceMember.findUnique({
            where: {workspaceId_accountId: {workspaceId: classroom.id, accountId: teacher.id}},
        });
        assert.ok(member, "移除任课不得连带删除成员权限");
        await assert.doesNotReject(() => assertCanReadWorkspace(teacher.id, classroom));
        await assert.doesNotReject(() => get(f, classroom.id, term.id));

        // The overview now carries one missing-teacher task for that class and subject.
        const overview = await getCurrentSchoolManagementOverview({
            managerAccountId: f.account.id, schoolId: f.school.id,
        });
        const tasks = missing(overview);
        assert.equal(tasks.length, 1, "移除后应出现一条缺配待办");
        assert.equal(tasks[0].source, "TEACHING");
        assert.equal(tasks[0].action, "OPEN_TEACHING");
        assert.equal(tasks[0].targetTab, "structure");
        assert.equal(tasks[0].subjectId, subject.id);
    });

    await t.test("a stale membership in another school never makes a teacher selectable", async () => {
        const a = await makeSchool("本地教师所属学校");
        const aTerm = await makeTerm(a);
        const aGrade = await makeGrade(aTerm, {code: "G9", name: "本部年级"});
        const aSubject = await makeSubject(a, {code: "S9", name: "本部科目"});
        const aClass = await makeAdminClass(aTerm, aGrade, {code: "C9", name: "本部9班"});
        await makeClassSubject(aClass, aSubject);
        const teacher = await makeTeacher(a, {name: "A 校本地教师"});

        const b = await makeSchool("遗留成员学校");
        const bTerm = await makeTerm(b, {year: 2098});
        const bGrade = await makeGrade(bTerm, {code: "G1", name: "高一"});
        const bSubject = await makeSubject(b, {code: "S1", name: "数学"});
        const bClass = await makeAdminClass(bTerm, bGrade, {code: "C1", name: "高一1班"});
        await makeClassSubject(bClass, bSubject);

        // The local credential names school A; a leftover membership in B proves nothing.
        await prisma.workspaceMember.create({data: {
            workspaceId: bClass.id, accountId: teacher.id, role: "TEACHER",
        }});

        const bView = await get(b, bClass.id, bTerm.id);
        assert.equal(bView.teachers.some((row) => row.id === teacher.id), false,
            "B 校候选里不得出现 A 校本地教师");

        const draft = {
            termId: bTerm.id, subjectId: bSubject.id, action: "ASSIGN",
            classIds: [bClass.id], accountId: teacher.id, position: "CO_TEACHER",
        };
        const view = await previewRows(b, bClass.id, draft);
        assert.equal(rowOf(view, bClass.id).state, "INVALID");
        const committed = await commit(b, bClass.id, {...draft, expected: expectedFrom(view)});
        assertRows(committed);
        assert.equal(committed.state, "BLOCKED");
        assert.equal(await activeAssignmentFor(bClass, bSubject, teacher), null, "跨校教师不得被写入任课");
        assert.equal(await prisma.workspaceMember.count({
            where: {workspaceId: bClass.id, accountId: teacher.id},
        }), 1, "遗留的成员行既不能删也不能增");

        // The same teacher stays a legitimate candidate in their own school.
        const aView = await get(a, aClass.id, aTerm.id);
        assert.equal(aView.teachers.some((row) => row.id === teacher.id), true, "本校候选必须包含该教师");
        const aDraft = {
            termId: aTerm.id, subjectId: aSubject.id, action: "ASSIGN",
            classIds: [aClass.id], accountId: teacher.id, position: "CO_TEACHER",
        };
        const aPreview = await previewRows(a, aClass.id, aDraft);
        assert.equal(rowOf(aPreview, aClass.id).state, "ADD");
        const aCommitted = await commit(a, aClass.id, {...aDraft, expected: expectedFrom(aPreview)});
        assert.equal(aCommitted.state, "APPLIED");
        assert.deepEqual(
            (await activeAssignments(aClass, aSubject)).map((item) => item.accountId),
            [teacher.id],
        );

        // Federated accounts are still scoped by their real membership.
        const federated = await prisma.account.create({data: {
            provider: "google", providerId: randomUUID(), name: "联盟教师",
            email: `alliance-${randomUUID()}@example.test`,
        }});
        await prisma.schoolMember.create({data: {
            schoolId: b.school.id, accountId: federated.id, role: "VIEWER",
        }});
        const bAgain = await get(b, bClass.id, bTerm.id);
        assert.equal(bAgain.teachers.some((row) => row.id === federated.id), true, "联盟账号按真实成员关系出现");
        assert.equal(bAgain.teachers.some((row) => row.id === teacher.id), false);

        // The prefix alone is never enough: a local account that has left the school has no
        // membership left and must stay out of the list even though its prefix still matches.
        const departed = await makeLocalAccount(a.school, "departed", "已退出教师");
        const aAfterLeave = await get(a, aClass.id, aTerm.id);
        assert.equal(aAfterLeave.teachers.some((row) => row.id === departed.id), false,
            "已退出的本地账号不得留在候选里");
        const departedView = await previewRows(a, aClass.id, {...aDraft, accountId: departed.id});
        assert.equal(rowOf(departedView, aClass.id).state, "INVALID");

        // A workspace membership inside the school is still real membership evidence.
        const spaceOnly = await makeLocalAccount(a.school, "space-only", "仅班级成员教师");
        await prisma.workspaceMember.create({data: {
            workspaceId: aClass.id, accountId: spaceOnly.id, role: "TEACHER",
        }});
        const aWithSpaceMember = await get(a, aClass.id, aTerm.id);
        assert.equal(aWithSpaceMember.teachers.some((row) => row.id === spaceOnly.id), true,
            "本校空间成员应出现在候选里");
    });
});

test("cross-grade teaching batches are atomic and receipts belong to the original manager", {
    skip: !enabled, timeout: 120000,
}, async (t) => {
    const f = await makeSchool();
    const term = await makeTerm(f);
    const a = await makeGrade(term), b = await makeGrade(term, {code: "G2"});
    const one = await makeAdminClass(term, a), two = await makeAdminClass(term, b);
    const math = await makeSubject(f), physics = await makeSubject(f, {name: "物理"});
    await makeClassSubject(one, math);
    await makeClassSubject(one, physics);
    await makeClassSubject(two, physics);
    const teacher = await makeTeacher(f), other = await makeTeacher(f);
    const actor = {schoolId: f.school.id, managerAccountId: f.account.id};
    const assign = (room, subject) => ({gradeId: room.gradeId, classId: room.id, subjectId: subject.id,
        accountId: teacher.id, action: "ASSIGN", position: "PRIMARY"});
    const items = [assign(one, math), assign(two, physics)];
    const review = async entries => {
        const input = {termId: term.id, items: entries};
        const {rows} = await previewTeachingBatch({...actor, input});
        return {rows, input: {...input, requestId: randomUUID(),
            items: entries.map((item, i) => ({...item, version: rows[i].version}))}};
    };
    const save = input => commitTeachingBatch({...actor, input});

    await t.test("one stale or blocked row prevents every assignment, membership and receipt", async () => {
        const {input} = await review(items);
        const incumbent = await makeAssignment(two, physics, other);
        assert.equal((await save(input)).state, "STALE");
        assert.equal((await save((await review(items)).input)).state, "BLOCKED");
        assert.deepEqual(await activeAssignments(one, math), []);
        assert.equal(await prisma.workspaceMember.count({where: {accountId: teacher.id}}), 0);
        assert.equal(await prisma.teachingBatchReceipt.count({where: {schoolId: f.school.id}}), 0);
        await prisma.teachingAssignment.update({where: {id: incumbent.id}, data: {isActive: false}});
    });

    await t.test("simultaneous requests, normalized replay, request collision and receipt isolation", async () => {
        const {input} = await review(items);
        const args = {...actor, requestId: input.requestId};
        await assert.rejects(getTeachingBatchReceipt(args), {code: "TEACHING_RECEIPT_NOT_FOUND"});
        const [left, right] = await Promise.all([save(input), save(input)]);
        assert.equal(left.state, "APPLIED");
        assert.deepEqual(left, right);
        assert.deepEqual(await save({...input, items: input.items.map(i => ({...i, assignmentId: null}))}), left);
        assert.deepEqual(await getTeachingBatchReceipt(args), left);
        assert.equal(await prisma.teachingBatchReceipt.count({where: {schoolId: f.school.id}}), 1);
        await assert.rejects(save({...input, items: input.items.slice().reverse()}), {code: "TEACHING_BATCH_MISMATCH"});
        await assert.rejects(getTeachingBatchReceipt({...args, managerAccountId: other.id}), {code: "SCHOOL_ADMIN_REQUIRED"});
        await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: f.school.id, accountId: other.id}},
            data: {role: "ADMIN"}});
        await assert.rejects(getTeachingBatchReceipt({...args, managerAccountId: other.id}), {code: "TEACHING_RECEIPT_NOT_FOUND"});
        await assert.rejects(commitTeachingBatch({...actor, input, managerAccountId: other.id}), {code: "TEACHING_BATCH_MISMATCH"});
    });

    await t.test("two subjects in one class share membership upgrades, changes and removals retain access", async () => {
        const first = await activeAssignmentFor(one, math, teacher);
        const second = await activeAssignmentFor(two, physics, teacher);
        const {input, rows} = await review([
            {...items[0], action: "CHANGE", assignmentId: first.id, accountId: other.id, position: "CO_TEACHER"},
            {...assign(one, physics), accountId: other.id},
            {...items[1], action: "REMOVE", assignmentId: second.id},
        ]);
        assert.deepEqual(rows.map(r => [r.memberRole, r.nextRole]), [[null, "ASSISTANT"], ["ASSISTANT", "TEACHER"], [null, null]]);
        assert.equal((await save(input)).state, "APPLIED");
        assert.equal((await activeAssignmentFor(one, math, other)).position, "CO_TEACHER");
        assert.deepEqual(await activeAssignments(two, physics), []);
        assert.equal(await prisma.workspaceMember.count({where: {workspaceId: one.id, accountId: other.id, role: "TEACHER"}}), 1);
        assert.equal(await prisma.workspaceMember.count({where: {accountId: teacher.id, role: "TEACHER"}}), 2);
    });

    await t.test("accept 64 distinct edits, reject a 65th before writes", async () => {
        const entries = [];
        for (let n = 0; n < 64; n++) {
            const room = await makeAdminClass(term, n % 2 ? a : b);
            await makeClassSubject(room, math);
            entries.push(assign(room, math));
        }
        await assert.rejects(review([...entries, items[0]]), {code: "TEACHING_DRAFT_INVALID"});
        const {input} = await review(entries);
        const result = await save(input);
        assert.equal(result.changes.length, 64);
        assert.equal(await prisma.teachingAssignment.count({where: {workspaceId: {in: entries.map(i => i.classId)},
            accountId: teacher.id, isActive: true}}), 64);
    });
});
