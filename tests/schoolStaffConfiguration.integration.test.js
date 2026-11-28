import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID, randomInt} from "node:crypto";
import bcrypt from "bcrypt";
import {prisma} from "../utils/prisma.js";
import {localProviderId} from "../domain/localAccount.js";
import {importStaffConfiguration} from "../services/staffConfigurationImportService.js";
import {getResponsibilityWorkspaceIds} from "../services/staffAuthorizationService.js";
import {
    previewStaffConfiguration as preview,
    commitStaffConfiguration as save,
    cancelStaffConfiguration as cancel,
    getStaffConfigurationReceipt as read,
} from "../services/schoolStaffConfigurationService.js";

const run = (name, fn) => test(name, {skip: process.env.RUN_DATABASE_TESTS !== "true"}, fn);
const newPin = () => String(randomInt(100000, 1000000));
async function fixture(t, mode = "LOCAL_PIN") {
    const school = await prisma.school.create({
        data: {code: "FS" + randomUUID().slice(0, 8).toUpperCase(), name: "师资专项", teacherAuthMode: mode},
    });
    t.after(async () => {
        await prisma.$executeRaw`DELETE FROM "StaffConfigurationReceipt" WHERE "schoolId"=${school.id}`;
        await prisma.school.delete({where: {id: school.id}});
        await prisma.account.deleteMany({where: {provider: "school-local", providerId: {startsWith: school.code + ":"}}});
    });
    async function person(username, name, role = "VIEWER", other = {}) {
        const account = await prisma.account.create({
            data: {
                provider: "school-local",
                providerId: localProviderId(school.code, username),
                localUsername: username,
                name,
                ...other,
            },
        });
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
        return account;
    }
    const manager = await person("owner", "所有者", "OWNER"),
        second = await person("admin", "管理员", "ADMIN");
    const subject = await prisma.subject.create({data: {schoolId: school.id, name: "物理", code: "PHY"}});
    async function term(status, semester) {
        const term = await prisma.academicTerm.create({
            data: {schoolId: school.id, name: "师资学期", academicYear: 2097, semester, status},
        });
        const grade = await prisma.grade.create({data: {termId: term.id, code: "G2", name: "高二"}});
        const room = await prisma.workspace.create({
            data: {termId: term.id, gradeId: grade.id, name: "八班", code: "C8", type: "ADMIN_CLASS"},
        });
        await prisma.administrativeClassSubject.create({
            data: {administrativeClassId: room.id, subjectId: subject.id, deliveryMode: "ADMIN_CLASS"},
        });
        return {term, grade, room};
    }
    const current = await term("ACTIVE", 1),
        old = await term("ARCHIVED", 2);
    const teacher = (username, name, position = "PRIMARY") => ({
        username,
        name,
        teachingAssignments: [{workspaceCode: "C8", subjectCode: "PHY", position}],
        responsibilities: {
            gradeLeaderships: [{gradeCode: "G2", position: "DEPUTY"}],
            classLeaderships: [{classCode: "C8", position: "CO_HEAD_TEACHER"}],
        },
    });
    const form = (rows, extra = {}) => ({
        termId: current.term.id,
        document: {schemaVersion: 1, schoolCode: school.code, term: {academicYear: 2097, semester: 1}, teachers: rows},
        ...extra,
    });
    const scope = {schoolId: school.id, managerAccountId: manager.id};
    async function reviewed(input) {
        const plan = await preview({...scope, input});
        assert.equal(plan.canApply, true, JSON.stringify(plan.issues.map((i) => i.code)));
        return {...input, requestId: randomUUID(), expectedVersion: plan.version, requestPinDelivery: true};
    }
    async function countReceipts() {
        return Number(
            (await prisma.$queryRaw`SELECT count(*) AS count FROM "StaffConfigurationReceipt" WHERE "schoolId"=${school.id}`)[0]
                .count,
        );
    }
    return {school, person, second, subject, ...current, old, teacher, form, reviewed, scope, countReceipts};
}

run(
    "new and reused namesakes: lock, current term, retained stronger membership, actual assignments/duties, one-time fresh PIN",
    async (t) => {
        const f = await fixture(t),
            original = newPin(),
            typed = original + "1";
        const a = await f.person("first", "周老师", "VIEWER", {
            localPasswordHash: await bcrypt.hash(original, 10),
            tokenVersion: 7,
        });
        await prisma.workspaceMember.create({data: {workspaceId: f.room.id, accountId: a.id, role: "OWNER"}});
        const previous = await prisma.teachingAssignment.create({
            data: {workspaceId: f.room.id, subjectId: f.subject.id, accountId: a.id, position: "CO_TEACHER", isActive: false},
        });
        const draft = f.form([
            {...f.teacher("first", "周老师", "CO_TEACHER"), credential: {mode: "FIXED_PIN", pin: typed}},
            f.teacher("second", "周老师"),
        ]);
        const view = await preview({...f.scope, input: draft});
        assert.equal(view.teachers[0].changes.find((c) => c.kind === "ACCESS").changed, false);
        assert.equal(view.teachers[0].accountId, a.id);
        assert.ok(view.warnings.some((w) => w.code === "KEEP_EXISTING_PIN"));
        assert.ok(!JSON.stringify(view).includes(typed));
        const cmd = await f.reviewed(draft),
            applied = await save({...f.scope, input: cmd});
        const b = applied.receipt.teachers[1].accountId,
            out = applied.appliedPins;
        assert.ok(out.length === 1 && out[0].accountId === b && /^[0-9]{6}$/.test(out[0].pin));
        const stored = await prisma.account.findUniqueOrThrow({where: {id: a.id}});
        assert.ok(stored.tokenVersion === 7 && stored.localPasswordHash === a.localPasswordHash);
        assert.ok(await bcrypt.compare(out[0].pin, (await prisma.account.findUniqueOrThrow({where: {id: b}})).localPasswordHash));
        assert.equal((await prisma.teachingAssignment.findUniqueOrThrow({where: {id: previous.id}})).isActive, true);
        assert.equal(await prisma.teachingAssignment.count({where: {workspaceId: f.room.id, isActive: true}}), 2);
        assert.equal(await prisma.gradeLeadership.count({where: {gradeId: f.grade.id, isActive: true}}), 2);
        assert.equal(
            await prisma.administrativeClassLeadership.count({where: {administrativeClassId: f.room.id, isActive: true}}),
            2,
        );
        assert.equal(await prisma.teachingAssignment.count({where: {workspaceId: f.old.room.id}}), 0);
        assert.equal(
            (
                await prisma.workspaceMember.findUniqueOrThrow({
                    where: {workspaceId_accountId: {workspaceId: f.room.id, accountId: a.id}},
                })
            ).role,
            "OWNER",
        );
        const storedResult = await read({...f.scope, requestId: cmd.requestId});
        assert.deepEqual(storedResult, {state: "APPLIED", receipt: applied.receipt});
        const snapshot = storedResult.receipt.teachers.find((t) => t.accountId === b).changes;
        assert.ok(
            ["ACCOUNT", "ACCESS", "TEACHING", "CLASS_DUTY", "GRADE_DUTY"].every((kind) => snapshot.some((c) => c.kind === kind)),
        );
        assert.ok(snapshot.some((c) => c.kind === "TEACHING" && c.targetId === f.room.id && c.subjectId === f.subject.id));
        assert.ok(snapshot.some((c) => c.kind === "ACCOUNT" && c.targetId === b));
        assert.ok(!JSON.stringify(storedResult).includes(out[0].pin));
        assert.deepEqual(await save({...f.scope, input: cmd}), storedResult);
        assert.equal(await f.countReceipts(), 1);
        const again = await preview({...f.scope, input: draft});
        assert.ok(again.canApply && again.teachers.every((r) => r.changes.every((c) => !c.changed)));
    },
);

run(
    "original UUID delivers only to the transaction that created the teacher, even when a retry supplies a different fixed PIN",
    async (t) => {
        const f = await fixture(t),
            pin = newPin();
        const draft = f.form([{...f.teacher("first", "甲"), credential: {mode: "FIXED_PIN", pin}}]);
        const cmd = await f.reviewed(draft),
            retry = structuredClone(cmd);
        retry.document.teachers[0].credential.pin = pin + "1";
        const results = await Promise.all([save({...f.scope, input: cmd}), save({...f.scope, input: retry})]);
        const fresh = results.filter((r) => r.appliedPins);
        assert.equal(fresh.length, 1);
        assert.deepEqual(results[0].receipt, results[1].receipt);
        assert.equal(await f.countReceipts(), 1);
        const applied = fresh[0].appliedPins[0],
            actual = await prisma.account.findUniqueOrThrow({where: {id: applied.accountId}});
        assert.ok(await bcrypt.compare(applied.pin, actual.localPasswordHash));
        assert.ok(!(await bcrypt.compare(applied.pin === pin ? pin + "1" : pin, actual.localPasswordHash)));
        await assert.rejects(read({...f.scope, managerAccountId: f.second.id, requestId: cmd.requestId}), {statusCode: 404});
        await assert.rejects(save({...f.scope, managerAccountId: f.second.id, input: cmd}), {
            code: "STAFF_CONFIGURATION_REQUEST_CONFLICT",
        });
        const wrong = structuredClone(cmd);
        wrong.document.teachers[0].name = "乙";
        await assert.rejects(save({...f.scope, input: wrong}), {code: "STAFF_CONFIGURATION_REQUEST_CONFLICT"});
    },
);

run("a new primary blocks all proposed accounts/relations and leaves the draft without a receipt", async (t) => {
    const f = await fixture(t),
        cmd = await f.reviewed(f.form([f.teacher("newone", "周老师"), f.teacher("newtwo", "杨老师", "CO_TEACHER")]));
    const rival = await f.person("rival", "周老师");
    await prisma.teachingAssignment.create({
        data: {workspaceId: f.room.id, subjectId: f.subject.id, accountId: rival.id, position: "PRIMARY"},
    });
    await assert.rejects(save({...f.scope, input: cmd}), {code: "STAFF_CONFIGURATION_STALE"});
    assert.equal(
        await prisma.account.count({
            where: {providerId: {in: ["newone", "newtwo"].map((u) => localProviderId(f.school.code, u))}},
        }),
        0,
    );
    assert.equal(await f.countReceipts(), 0);
    assert.equal(await prisma.workspaceMember.count({where: {workspaceId: f.room.id}}), 0);
    const revised = await preview({...f.scope, input: cmd}),
        issue = revised.issues.find((i) => i.code === "OCCUPIED");
    assert.ok(
        !revised.canApply &&
            issue.teacherIndex === 0 &&
            issue.targetId === f.room.id &&
            issue.subjectId === f.subject.id &&
            issue.message.includes("rival") &&
            issue.message.includes(f.room.code) &&
            issue.message.includes(f.subject.name),
    );
});

run("changed term, incorrect school or term declaration, no active term, and revoked administrative role", async (t) => {
    const f = await fixture(t),
        cmd = await f.reviewed(f.form([f.teacher("first", "甲")]));
    const wrong = structuredClone(cmd);
    wrong.document.schoolCode = "OTHER";
    wrong.document.term.semester = 2;
    const blocked = await preview({...f.scope, input: wrong});
    assert.ok(!blocked.canApply && blocked.issues.length >= 2);
    await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: "ARCHIVED"}});
    await assert.rejects(save({...f.scope, input: cmd}), {code: "STAFF_CONFIGURATION_STALE"});
    await assert.rejects(preview({...f.scope, input: cmd}), {code: "STAFF_CONFIGURATION_TERM_CHANGED"});
    await prisma.academicTerm.update({where: {id: f.old.term.id}, data: {status: "ACTIVE"}});
    await assert.rejects(save({...f.scope, input: cmd}), {code: "STAFF_CONFIGURATION_STALE"});
    await prisma.schoolMember.update({
        where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.scope.managerAccountId}},
        data: {role: "VIEWER"},
    });
    await assert.rejects(preview({...f.scope, input: cmd}), {statusCode: 403});
    await assert.rejects(save({...f.scope, input: cmd}), {statusCode: 403});
    assert.equal(await f.countReceipts(), 0);
});

run(
    "existing short-account mismatch, disabled, locked and privileged accounts are blocked; duplicate PIN diagnostics only give row numbers",
    async (t) => {
        const f = await fixture(t);
        await f.person("same", "甲");
        await f.person("disabled", "停用", "VIEWER", {localDisabled: true});
        await f.person("locked", "锁定", "VIEWER", {localLockedUntil: new Date(Date.now() + 3600000)});
        const input = f.form([
            f.teacher("same", "乙"),
            f.teacher("disabled", "停用", "CO_TEACHER"),
            f.teacher("locked", "锁定", "CO_TEACHER"),
            f.teacher("admin", "管理员", "CO_TEACHER"),
        ]);
        const p = await preview({...f.scope, input});
        assert.deepEqual(
            p.issues.map((x) => x.code),
            ["ACCOUNT_NAME_MISMATCH", "ACCOUNT_UNAVAILABLE", "ACCOUNT_UNAVAILABLE", "ACCOUNT_PROTECTED"],
        );
        const pin = newPin();
        input.document.teachers[0].credential = {mode: "FIXED_PIN", pin};
        input.document.teachers[1].credential = {mode: "FIXED_PIN", pin};
        for (const response of [
            await preview({...f.scope, input}),
            await importStaffConfiguration({...f.scope, termId: f.term.id, document: input.document, dryRun: true}),
        ]) {
            const json = JSON.stringify(response);
            assert.ok(!json.includes(pin) && !json.includes('"normalized":'));
            const issue = (response.issues || response.errors).find((e) => e.code === "DUPLICATE_FIXED_PIN");
            assert.ok(issue && issue.message.includes("第 1 行") && issue.message.includes("第 2 行"));
        }
    },
);

run("shared login provisions no personal PIN, guarded email mode, and conflicting main duties cannot be imported", async (t) => {
    const f = await fixture(t, "SHARED_PASSWORD"),
        row = f.teacher("common", "通用");
    row.responsibilities.gradeLeaderships[0].position = "PRIMARY";
    row.responsibilities.classLeaderships[0].position = "HEAD_TEACHER";
    const cmd = await f.reviewed(f.form([row])),
        result = await save({...f.scope, input: cmd});
    assert.ok(!Object.hasOwn(result, "appliedPins"));
    const shared = await prisma.account.findUniqueOrThrow({where: {id: result.receipt.teachers[0].accountId}});
    assert.equal(shared.localPasswordHash, null);
    const next = {...row, username: "other", name: "乙", teachingAssignments: []};
    const p = await preview({...f.scope, input: f.form([next])});
    assert.deepEqual(
        p.issues.map((i) => i.kind),
        ["GRADE_DUTY", "CLASS_DUTY"],
    );
    await prisma.school.update({where: {id: f.school.id}, data: {teacherAuthMode: "OAUTH_EMAIL"}});
    const mail = await preview({...f.scope, input: f.form([next])});
    assert.ok(!mail.canApply && mail.issues.some((i) => i.code === "LOCAL_LOGIN_DISABLED"));
});

run("class duty follows its actual source groups, including equal-count source replacement after preview", async (t) => {
    const f = await fixture(t);
    async function group(code) {
        return prisma.workspace.create({
            data: {code, name: code, termId: f.term.id, gradeId: f.grade.id, subjectId: f.subject.id, type: "COURSE_GROUP"},
        });
    }
    const [a1, a2] = await Promise.all([group("A1"), group("A2")]);
    const source = (workspaceId) => ({workspaceId, administrativeClassId: f.room.id});
    await prisma.workspaceSourceClass.create({data: source(a1.id)});
    const row = f.teacher("classduty", "八班班主任");
    row.teachingAssignments = [];
    row.responsibilities.gradeLeaderships = [];
    const draft = f.form([row]),
        plan = await preview({...f.scope, input: draft});
    assert.ok(plan.teachers[0].changes.some((c) => c.kind === "CLASS_DUTY" && c.label.includes("A1")));
    const cmd = await f.reviewed(draft);
    await prisma.$transaction([
        prisma.workspaceSourceClass.delete({where: {workspaceId_administrativeClassId: source(a1.id)}}),
        prisma.workspaceSourceClass.create({data: source(a2.id)}),
    ]);
    await assert.rejects(save({...f.scope, input: cmd}), {code: "STAFF_CONFIGURATION_STALE"});
    assert.equal(await f.countReceipts(), 0);
    const revised = await preview({...f.scope, input: draft});
    assert.ok(
        revised.teachers[0].changes.some((c) => c.kind === "CLASS_DUTY" && c.label.includes("A2") && !c.label.includes("A1")),
    );
    const result = await save({...f.scope, input: {...cmd, expectedVersion: revised.version}});
    const accountId = result.receipt.teachers[0].accountId;
    assert.equal(await prisma.workspaceMember.count({where: {accountId}}), 0);
    const access = await getResponsibilityWorkspaceIds(accountId, {termId: f.term.id, schoolIds: [f.school.id]});
    assert.deepEqual([...access.readableIds].sort(), [f.room.id, a2.id].sort());
    assert.deepEqual(access.writableIds, [f.room.id]);
});

run("wrong school administrator, malformed relation list, duplicate lead, and 500-row boundary", async (t) => {
    const f = await fixture(t),
        other = await fixture(t),
        base = f.teacher("original", "周老师");
    const draft = f.form([base, f.teacher("second", "王老师")]);
    const conflict = await preview({...f.scope, input: draft});
    assert.ok(!conflict.canApply && conflict.issues.some((i) => i.code === "TWO_PRIMARY" && i.targetId === f.room.id));
    await assert.rejects(preview({...f.scope, managerAccountId: other.scope.managerAccountId, input: draft}), {statusCode: 403});
    const malformed = await preview({...f.scope, input: f.form([{...base, teachingAssignments: {}}])});
    assert.ok(!malformed.canApply && malformed.issues.some((i) => i.code === "INVALID_FIELD"));
    const mixed = structuredClone(draft);
    mixed.document.assignments = [];
    const mixedPlan = await preview({...f.scope, input: mixed});
    assert.ok(!mixedPlan.canApply && mixedPlan.issues.some((i) => i.code === "AMBIGUOUS_DOCUMENT"));
    const mass = Array.from({length: 500}, (_, i) => ({username: "t" + String(i).padStart(3, "0"), name: "教师" + i}));
    const full = await preview({...f.scope, input: f.form(mass)});
    assert.ok(full.canApply && full.teachers.length === 500);
    await assert.rejects(preview({...f.scope, input: f.form([...mass, base])}), {statusCode: 422});
    assert.equal(await f.countReceipts(), 0);
});

run("cancel after a missing receipt fences the delayed valid POST and allows a newly reviewed request", async (t) => {
    const f = await fixture(t);
    const draft = f.form([f.teacher("cancelled", "教师")]),
        cmd = await f.reviewed(draft);
    const args = {...f.scope, requestId: cmd.requestId, input: {termId: f.term.id, expectedVersion: cmd.expectedVersion}};
    await assert.rejects(read(args), {code: "STAFF_CONFIGURATION_RECEIPT_NOT_FOUND"});
    const closed = await cancel(args);
    assert.deepEqual(closed, {state: "CANCELLED", requestId: cmd.requestId, schoolId: f.school.id, termId: f.term.id});
    assert.deepEqual(await cancel(args), closed);
    await assert.rejects(read(args), {code: "STAFF_CONFIGURATION_CANCELLED"});
    await assert.rejects(save({...f.scope, input: cmd}), {code: "STAFF_CONFIGURATION_CANCELLED"});
    await assert.rejects(read({...args, managerAccountId: f.second.id}), {statusCode: 404});
    assert.equal(await prisma.account.count({where: {providerId: localProviderId(f.school.code, "cancelled")}}), 0);
    const next = await f.reviewed(draft);
    const applied = await save({...f.scope, input: next});
    const recovered = await cancel({...args, requestId: next.requestId});
    assert.deepEqual(recovered, {state: "APPLIED", receipt: applied.receipt});
    assert.equal(await f.countReceipts(), 2);
});

run("a manager demoted while queued for the school lock cannot commit the earlier preview", async (t) => {
    const f = await fixture(t, "SHARED_PASSWORD");
    const cmd = await f.reviewed(f.form([f.teacher("queued", "排队导入")]));
    let queued;
    await prisma.$transaction(
        async (tx) => {
            await tx.$queryRaw`SELECT id FROM "School" WHERE id=${f.school.id} FOR UPDATE`;
            queued = save({...f.scope, input: cmd}).then(
                (result) => ({result}),
                (error) => ({error}),
            );
            let waiting = false;
            for (let i = 0; i < 200 && !waiting; i++) {
                const [blocked] = await tx.$queryRaw`SELECT EXISTS (
                SELECT FROM pg_stat_activity activity
                WHERE pg_backend_pid() = ANY(pg_blocking_pids(activity.pid))
                AND activity.datname = current_database()
            ) AS waiting`;
                waiting = blocked.waiting;
                if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.ok(waiting, "the submitted plan is queued behind the original school lock");
            await tx.schoolMember.update({
                where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.scope.managerAccountId}},
                data: {role: "VIEWER"},
            });
        },
        {timeout: 12000},
    );
    assert.equal((await queued).error?.statusCode, 403);
    assert.equal(await f.countReceipts(), 0);
    assert.equal(await prisma.account.count({where: {providerId: localProviderId(f.school.code, "queued")}}), 0);
});

run("competing cancellation and submission have exactly one terminal outcome", async (t) => {
    const f = await fixture(t, "SHARED_PASSWORD");
    const cmd = await f.reviewed(f.form([f.teacher("racing", "教师")]));
    const [result, cancelled] = await Promise.all([
        save({...f.scope, input: cmd}).catch((e) => ({error: e.code})),
        cancel({...f.scope, requestId: cmd.requestId, input: cmd}),
    ]);
    const count = await prisma.account.count({where: {providerId: localProviderId(f.school.code, "racing")}});
    if (cancelled.state === "APPLIED") {
        assert.deepEqual(result.receipt, cancelled.receipt);
        assert.equal(count, 1);
    } else {
        assert.equal(result.error, "STAFF_CONFIGURATION_CANCELLED");
        assert.equal(count, 0);
    }
    assert.equal(await f.countReceipts(), 1);
});
