import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";

test("current class batch receipt ownership, atomicity and legacy race in PostgreSQL", {skip: process.env.RUN_DATABASE_TESTS !== "true"}, async () => {
    const [{prisma}, {createCurrentClassBatch, getCurrentClassBatchReceipt, validateCurrentClassBatch},
        {createManagedAdministrativeClassesBatch}] = await Promise.all([
        import("../utils/prisma.js"), import("../services/currentClassBatchService.js"),
        import("../services/academicStructureManagementService.js"),
    ]);
    const suffix = randomUUID();
    const school = await prisma.school.create({data: {code: "BATCH-" + suffix, name: "批量建班测试"}});
    const accounts = [];
    try {
        for (const role of ["ADMIN", "OWNER", "VIEWER"]) {
            const account = await prisma.account.create({data: {provider: "integration-test", providerId: suffix + role}});
            accounts.push(account.id);
            await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
        }
        const term = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "当前学期", academicYear: 2099, semester: 1, status: "ACTIVE",
        }});
        const next = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "新学期", academicYear: 2099, semester: 2, status: "DRAFT",
        }});
        const grade = await prisma.grade.create({data: {termId: term.id, code: "G1", name: "高一"}});
        const makeRow = code => ({code, name: `班级 ${code}`, isStudentSelectable: false});
        const a = {schoolId: school.id, termId: term.id, gradeId: grade.id, managerAccountId: accounts[0],
            requestId: randomUUID(), classes: [makeRow("GA-02"), makeRow("GA-01")]};
        const b = {...a, managerAccountId: accounts[1], requestId: randomUUID()};
        const duplicate = {...a, classes: [makeRow("DUP-X"), makeRow("dup-x")]};
        await assert.rejects(validateCurrentClassBatch(duplicate), error =>
            error.code === "ADMIN_CLASS_BATCH_INVALID" && error.details.rows.map(row => row.row).join() === "1,2");
        await assert.rejects(createCurrentClassBatch({...a, managerAccountId: accounts[2]}), {code: "SCHOOL_ADMIN_REQUIRED"});

        const outcomes = await Promise.allSettled([createCurrentClassBatch(a), createCurrentClassBatch(b)]);
        assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 1);
        const winnerIndex = outcomes.findIndex(item => item.status === "fulfilled");
        const [winner, loser] = winnerIndex === 0 ? [a, b] : [b, a];
        const result = outcomes[winnerIndex].value;
        assert.deepEqual(result.classes.map(row => row.code), ["GA-02", "GA-01"]);
        assert.deepEqual(outcomes[1 - winnerIndex].reason.details.rows.map(row => row.row), [1, 2]);
        assert.equal(outcomes[1 - winnerIndex].reason.code, "WORKSPACE_CODE_EXISTS");
        assert.equal(await getCurrentClassBatchReceipt(loser), null);
        await assert.rejects(getCurrentClassBatchReceipt({...winner, managerAccountId: loser.managerAccountId}),
            {code: "CLASS_BATCH_REQUEST_CONFLICT"});
        await assert.rejects(createCurrentClassBatch({...winner, classes: [makeRow("GA-03")]}),
            {code: "CLASS_BATCH_REQUEST_CONFLICT"});
        assert.deepEqual(await createCurrentClassBatch(winner), {classes: result.classes, replay: true});

        // A legacy writer takes the code after the new batch starts validating.
        const racing = {...a, requestId: randomUUID(), classes: ["GB-01", "GB-02", "GB-03"].map(makeRow)};
        let raced;
        await prisma.$transaction(async legacy => {
            await legacy.workspace.create({data: {termId: term.id, gradeId: grade.id,
                type: "ADMIN_CLASS", ...makeRow("GB-02")}});
            raced = assert.rejects(createCurrentClassBatch(racing), error =>
                error.code === "WORKSPACE_CODE_EXISTS" && error.details.rows.length === 1 && error.details.rows[0].row === 2);
            for (let i = 0; ; i++) {
                const [waiting] = await prisma.$queryRaw`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%Workspace%ON CONFLICT%DO NOTHING%') AS blocked`;
                if (waiting.blocked) break;
                assert.ok(i < 100, "the batch insert should wait on the legacy writer");
                await delay(20);
            }
        }, {timeout: 10000});
        await raced;
        const surviving = await prisma.workspace.findMany({where: {termId: term.id, code: {startsWith: "GB-"}}, select: {code: true}});
        assert.deepEqual(surviving, [{code: "GB-02"}]);
        assert.equal(await getCurrentClassBatchReceipt(racing), null);

        await prisma.$transaction([
            prisma.academicTerm.update({where: {id: term.id}, data: {status: "ARCHIVED"}}),
            prisma.academicTerm.update({where: {id: next.id}, data: {status: "ACTIVE"}}),
        ]);
        await assert.rejects(createCurrentClassBatch(racing), {code: "CLASS_BATCH_TERM_CHANGED"});
        assert.deepEqual(await getCurrentClassBatchReceipt(winner), result.classes);
        assert.equal(await prisma.auditLog.count({where: {entityId: grade.id, action: "ADMIN_CLASSES_BATCH_CREATED", success: true}}), 1);
        const legacy = await createManagedAdministrativeClassesBatch({...a, classes: [
            {...makeRow("LEGACY-01"), gradeId: grade.id}, {...makeRow("LEGACY-02"), gradeId: grade.id},
        ]});
        assert.equal(legacy.count, 2, "the legacy route can still explicitly create in a historical term");
    } finally {
        await prisma.$executeRaw`DELETE FROM "AdministrativeClassBatchCreation" WHERE "schoolId" = ${school.id}`;
        await prisma.school.delete({where: {id: school.id}});
        await prisma.account.deleteMany({where: {id: {in: accounts}}});
        await prisma.$disconnect();
    }
});

test("concurrent OWNER demotions keep at least one OWNER in PostgreSQL", {skip: process.env.RUN_DATABASE_TESTS !== "true"}, async () => {
    const [{prisma}, {upsertSchoolMember}, {loginLocalAccount}, {default: bcrypt}] = await Promise.all([
        import("../utils/prisma.js"), import("../services/schoolMembershipService.js"),
        import("../services/localAccountService.js"), import("bcrypt"),
    ]);
    process.env.JWT_SECRET = "owner-race-isolated-access-secret-at-least-32-characters";
    process.env.REFRESH_TOKEN_SECRET = "owner-race-isolated-refresh-secret-at-least-32-characters";
    const suffix = randomUUID();
    const accounts = [];
    let school;
    try {
        school = await prisma.school.create({data: {code: "OWN" + suffix.replaceAll("-", "").slice(0, 12).toUpperCase(), name: "Owner authorization integration"}});
        for (let n = 0; n < 2; n++) {
            const username = `owner${n}`;
            const account = await prisma.account.create({data: {provider: "school-local", providerId: `${school.code}:${username}`,
                name: `Owner ${n}`, localUsername: username, localPasswordHash: await bcrypt.hash("123456", 10)}});
            accounts.push(account);
            await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "OWNER"}});
            await loginLocalAccount({schoolCode: school.code, username, password: "123456"});
        }
        const results = await Promise.allSettled(accounts.map((account) => upsertSchoolMember({
            managerAccountId: account.id, schoolId: school.id, accountId: account.id, role: "ADMIN",
        })));
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
        const failure = results.find((r) => r.status === "rejected");
        assert.equal(failure.reason.code, "LAST_SCHOOL_OWNER");
        assert.equal(await prisma.schoolMember.count({where: {schoolId: school.id, role: "OWNER"}}), 1);
    } finally {
        if (school) {
            await prisma.schoolMember.deleteMany({where: {schoolId: school.id}});
            await prisma.school.delete({where: {id: school.id}});
        }
        await prisma.accountSession.deleteMany({where: {accountId: {in: accounts.map((a) => a.id)}}});
        await prisma.account.deleteMany({where: {id: {in: accounts.map((a) => a.id)}}});
        await prisma.$disconnect();
    }
});

test("first-screen preparation respects concurrent web registration, retired screens and term changes", {skip: process.env.RUN_DATABASE_TESTS !== "true"}, async () => {
    const [{prisma}, {prepareFirstClassroomScreen}, {schoolManagementRepository}, {createClassroomScreenAccount},
        {lockSchoolManagement}] = await Promise.all([
        import("../utils/prisma.js"), import("../services/npepFirstClassroomScreen.js"), import("../services/npepSchoolManagementService.js"),
        import("../services/classroomScreenService.js"), import("../services/schoolOwnerPolicy.js"),
    ]);
    const suffix = randomUUID();
    const school = await prisma.school.create({data: {code: "SCREEN-" + suffix, name: "大屏登记测试"}});
    const admin = await prisma.account.create({data: {provider: "test", providerId: suffix}});
    try {
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: admin.id, role: "ADMIN"}});
        const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: "秋季", academicYear: 2099, semester: 1, status: "ACTIVE"}});
        const room = await prisma.workspace.create({data: {termId: term.id, name: "一班", code: "C1", type: "ADMIN_CLASS"}});
        const make = (requestId, termId = term.id) => prisma.$transaction(async tx => {
            await lockSchoolManagement(tx, admin.id, school.id);
            return prepareFirstClassroomScreen(tx, schoolManagementRepository, admin.id, school.id, room.id, {requestId, termId});
        });
        async function waitForBlocked(pattern) {
            for (let i = 0; i < 150; i++) {
                const [row] = await prisma.$queryRaw`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                    AND wait_event_type = 'Lock' AND query LIKE ${pattern}) AS blocked`;
                if (row.blocked) return;
                await delay(20);
            }
            assert.fail("Expected concurrent database writer to reach " + pattern);
        }
        let web, desktop;
        await prisma.$transaction(async gate => {
            await gate.$executeRaw`LOCK TABLE "ClassroomScreenBinding" IN SHARE MODE`;
            web = createClassroomScreenAccount({managerAccountId: admin.id, schoolId: school.id,
                administrativeClassId: room.id, loginCode: "SCREEN-1", pin: "123456", name: "网页登记大屏"});
            await waitForBlocked('%INSERT INTO%"ClassroomScreenBinding"%');
            desktop = assert.rejects(make(randomUUID()), {code: "FIRST_SCREEN_EXISTS"});
            await waitForBlocked('SELECT "id" FROM "School"%FOR UPDATE%');
        }, {timeout: 10000});
        const existing = await web;
        await desktop;
        await prisma.classroomScreenBinding.update({where: {id: existing.id}, data: {isActive: false}});
        await assert.rejects(make(randomUUID()), {code: "FIRST_SCREEN_EXISTS"});
        await prisma.classroomScreenBinding.delete({where: {id: existing.id}});
        const requestId = randomUUID();
        const results = await Promise.all([make(requestId), make(requestId)]);
        assert.deepEqual(results.map(r => r.created).sort(), [false, true]);
        assert.equal(results[0].data.screenBindingId, results[1].data.screenBindingId);
        await prisma.classroomScreenBinding.update({where: {id: results[0].data.screenBindingId}, data: {isActive: false}});
        await assert.rejects(make(requestId), {code: "BINDING_CHANGED"});
        await prisma.academicTerm.update({where: {id: term.id}, data: {status: "ARCHIVED"}});
        await assert.rejects(make(randomUUID()), {code: "TERM_NOT_ACTIVE"});
        const records = await prisma.auditLog.findMany({where: {schoolId: school.id, action: "FIRST_CLASSROOM_SCREEN_PREPARED"}});
        assert.equal(records.length, 1);
    } finally {
        await prisma.$executeRaw`DELETE FROM "NpepManagementRequest" WHERE "schoolId" = ${school.id}`;
        await prisma.school.delete({where: {id: school.id}});
        await prisma.account.delete({where: {id: admin.id}});
        await prisma.$disconnect();
    }
});

test("class creation receipts are actor-bound and share code uniqueness with the legacy school manager", {skip: process.env.RUN_DATABASE_TESTS !== "true"}, async () => {
    const [{prisma}, {createCurrentAdministrativeClass, createManagedAdministrativeClass}] = await Promise.all([
        import("../utils/prisma.js"), import("../services/academicStructureManagementService.js"),
    ]);
    const suffix = randomUUID();
    const school = await prisma.school.create({data: {code: "CREATE-" + suffix, name: "建班测试"}});
    const accounts = [];
    try {
        for (const role of ["ADMIN", "OWNER"]) {
            const account = await prisma.account.create({data: {provider: "integration-test", providerId: suffix + role}});
            accounts.push(account.id);
            await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
        }
        const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: "春季", academicYear: 2099, semester: 1, status: "ACTIVE"}});
        const grade = await prisma.grade.create({data: {termId: term.id, name: "高一", code: "G1"}});
        const input = {schoolId: school.id, managerAccountId: accounts[0], termId: term.id, gradeId: grade.id,
            code: "G1-01", name: "一班", isStudentSelectable: false, requestId: randomUUID()};
        const result = await createCurrentAdministrativeClass(input);
        await assert.rejects(createCurrentAdministrativeClass({...input, managerAccountId: accounts[1]}), {code: "CLASS_CREATION_REQUEST_CONFLICT"});
        assert.deepEqual(await createCurrentAdministrativeClass(input), {id: result.id, replay: true});
        const competing = {...input, requestId: randomUUID(), code: "G1-02"};
        const outcomes = await Promise.allSettled([
            createManagedAdministrativeClass(competing), createCurrentAdministrativeClass(competing),
        ]);
        assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
        assert.equal(outcomes.find(x => x.status === "rejected").reason.code, "WORKSPACE_CODE_EXISTS");
        assert.equal(await prisma.workspace.count({where: {termId: term.id, code: competing.code}}), 1);
    } finally {
        await prisma.$executeRaw`DELETE FROM "AdministrativeClassCreation" WHERE "schoolId" = ${school.id}`;
        await prisma.school.delete({where: {id: school.id}});
        await prisma.account.deleteMany({where: {id: {in: accounts}}});
        await prisma.$disconnect();
    }
});

test("grade creation receipts bind the actor, payload and current term in PostgreSQL", {skip: process.env.RUN_DATABASE_TESTS !== "true"}, async () => {
    const [{prisma}, {createCurrentGrade, createManagedGrade, getCurrentGradeCreationResult}] = await Promise.all([
        import("../utils/prisma.js"), import("../services/academicStructureManagementService.js"),
    ]);
    const suffix = randomUUID();
    const school = await prisma.school.create({data: {code: "GRADE-" + suffix, name: "建年级测试"}});
    const accounts = [];
    try {
        for (const role of ["ADMIN", "OWNER", "VIEWER"]) {
            const account = await prisma.account.create({data: {provider: "integration-test", providerId: suffix + role}});
            accounts.push(account.id);
            await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
        }
        const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: "秋季", academicYear: 2099, semester: 1, status: "ACTIVE"}});
        const next = await prisma.academicTerm.create({data: {schoolId: school.id, name: "春季", academicYear: 2099, semester: 2, status: "DRAFT"}});
        const input = {schoolId: school.id, managerAccountId: accounts[0], termId: term.id, code: " first ", name: "高一", requestId: randomUUID()};
        assert.equal(await getCurrentGradeCreationResult(input), null);
        await assert.rejects(createCurrentGrade({...input, managerAccountId: accounts[2]}), {code: "SCHOOL_ADMIN_REQUIRED"});
        const duplicates = await Promise.all([createCurrentGrade(input), createCurrentGrade(input)]);
        assert.deepEqual(duplicates.map(item => item.replay).sort(), [false, true]);
        const grade = duplicates[0].grade;
        assert.equal(grade.code, "FIRST");
        assert.deepEqual(duplicates[1].grade, grade);
        assert.deepEqual(await getCurrentGradeCreationResult(input), grade);
        await assert.rejects(getCurrentGradeCreationResult({...input, managerAccountId: accounts[1]}), {code: "GRADE_CREATION_REQUEST_CONFLICT"});
        await assert.rejects(createCurrentGrade({...input, name: "其他年级"}), {code: "GRADE_CREATION_REQUEST_CONFLICT"});
        const unrecorded = {...input, managerAccountId: accounts[1], requestId: randomUUID()};
        assert.equal(await getCurrentGradeCreationResult(unrecorded), null, "another actor's same-code grade is not a receipt");
        await assert.rejects(createCurrentGrade(unrecorded), {code: "GRADE_CODE_EXISTS"});
        assert.equal(await prisma.auditLog.count({where: {entityId: grade.id, action: "GRADE_CREATED", success: true}}), 1);

        const draft = {...input, termId: next.id, code: "DRAFT", requestId: randomUUID()};
        await assert.rejects(createCurrentGrade(draft), {code: "GRADE_CREATION_TERM_CHANGED"});
        assert.equal((await createManagedGrade({...draft, sortOrder: 20})).sortOrder, 20);
        await prisma.grade.update({where: {id: grade.id}, data: {name: "网页改名"}});
        await assert.rejects(getCurrentGradeCreationResult(input), {code: "GRADE_CREATION_TARGET_CHANGED"});

        const stale = {...input, code: "STALE", requestId: randomUUID()};
        let creating;
        await prisma.$transaction(async switchTerm => {
            await switchTerm.academicTerm.update({where: {id: term.id}, data: {status: "ARCHIVED"}});
            await switchTerm.academicTerm.update({where: {id: next.id}, data: {status: "ACTIVE"}});
            creating = assert.rejects(createCurrentGrade(stale), {code: "GRADE_CREATION_TERM_CHANGED"});
            for (let i = 0; ; i++) {
                const [waiting] = await prisma.$queryRaw`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"AcademicTerm"%FOR SHARE%') AS blocked`;
                if (waiting.blocked) break;
                assert.ok(i < 100, "grade writer should wait on the active term row");
                await delay(20);
            }
        }, {timeout: 10000});
        await creating;
        assert.equal(await prisma.grade.count({where: {termId: term.id, code: "STALE"}}), 0);
        await assert.rejects(getCurrentGradeCreationResult(input), {code: "GRADE_CREATION_TARGET_CHANGED"});
    } finally {
        await prisma.$executeRaw`DELETE FROM "CurrentGradeCreation" WHERE "schoolId" = ${school.id}`;
        await prisma.school.delete({where: {id: school.id}});
        await prisma.account.deleteMany({where: {id: {in: accounts}}});
        await prisma.$disconnect();
    }
});

test("grade rename compares locked versions and refuses a concurrent term switch in PostgreSQL", {skip: process.env.RUN_DATABASE_TESTS !== "true"}, async () => {
    const [{prisma}, {renameCurrentGrade, updateManagedGrade}] = await Promise.all([
        import("../utils/prisma.js"), import("../services/academicStructureManagementService.js"),
    ]);
    const suffix = randomUUID();
    const school = await prisma.school.create({data: {code: "RENAME-" + suffix, name: "改年级测试"}});
    const accounts = [];
    try {
        for (const role of ["ADMIN", "OWNER"]) {
            const account = await prisma.account.create({data: {provider: "integration-test", providerId: suffix + role}});
            accounts.push(account.id);
            await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
        }
        const term = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "原学期", academicYear: 2099, semester: 1, status: "ACTIVE",
        }});
        const next = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "新学期", academicYear: 2099, semester: 2, status: "DRAFT",
        }});
        const {id: gradeId} = await prisma.grade.create({data: {termId: term.id, name: "原年级", code: "G2", sortOrder: 17}});
        // Old database defaults may retain microseconds that Prisma's JSON omits.
        await prisma.$executeRaw`UPDATE "Grade" SET "updatedAt" = '2026-09-01 12:00:00.123456Z' WHERE id = ${gradeId}`;
        const old = await prisma.grade.findUniqueOrThrow({where: {id: gradeId}});
        const input = {managerAccountId: accounts[0], schoolId: school.id, termId: term.id, gradeId,
            expectedUpdatedAt: old.updatedAt.toISOString()};
        await assert.rejects(renameCurrentGrade({...input, name: "测试", expectedUpdatedAt: null}),
            {code: "EXPECTED_UPDATED_AT_INVALID"});
        await assert.rejects(renameCurrentGrade({...input, name: "   "}), {code: "GRADE_INVALID"});
        const outcomes = await Promise.allSettled([
            renameCurrentGrade({...input, name: "并发甲"}),
            renameCurrentGrade({...input, name: "并发乙", managerAccountId: accounts[1]}),
        ]);
        assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 1);
        assert.equal(outcomes.find(item => item.status === "rejected").reason.code, "ORGANIZATION_VERSION_CONFLICT");
        const winner = outcomes.find(item => item.status === "fulfilled").value;
        assert.equal(winner.id, gradeId);
        assert.equal(winner.code, old.code);
        await assert.rejects(updateManagedGrade({...input, name: "旧网页过期版本"}), {code: "ORGANIZATION_VERSION_CONFLICT"});
        const updated = await prisma.grade.findUniqueOrThrow({where: {id: gradeId}});
        assert.deepEqual({...updated, name: old.name, updatedAt: old.updatedAt}, old);
        assert.equal(updated.name, winner.name);

        let renaming;
        await prisma.$transaction(async switching => {
            await switching.academicTerm.update({where: {id: term.id}, data: {status: "ARCHIVED"}});
            await switching.academicTerm.update({where: {id: next.id}, data: {status: "ACTIVE"}});
            renaming = assert.rejects(renameCurrentGrade({...input, name: "旧学期误改", expectedUpdatedAt: winner.updatedAt.toISOString()}),
                {code: "GRADE_RENAME_TERM_CHANGED"});
            for (let i = 0; ; i++) {
                const [waiting] = await prisma.$queryRaw`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"AcademicTerm"%FOR SHARE%') AS blocked`;
                if (waiting.blocked) break;
                assert.ok(i < 100, "rename should wait on the active term row");
                await delay(20);
            }
        }, {timeout: 10000});
        await renaming;
        assert.deepEqual(await prisma.grade.findUniqueOrThrow({where: {id: gradeId}}), updated);
        assert.equal(await prisma.auditLog.count({where: {entityId: gradeId, action: "GRADE_UPDATED", success: true}}), 1);

        const legacy = await updateManagedGrade({...input, expectedUpdatedAt: winner.updatedAt.toISOString(),
            name: "归档学期网页更改", code: "WEB", sortOrder: 23});
        assert.deepEqual([legacy.id, legacy.termId, legacy.name, legacy.code, legacy.sortOrder],
            [gradeId, term.id, "归档学期网页更改", "WEB", 23]);
        const unversioned = await updateManagedGrade({...input, expectedUpdatedAt: undefined, name: "旧版网页"});
        assert.equal(unversioned.name, "旧版网页");
        assert.ok(unversioned.updatedAt > legacy.updatedAt);
    } finally {
        await prisma.school.delete({where: {id: school.id}});
        await prisma.account.deleteMany({where: {id: {in: accounts}}});
        await prisma.$disconnect();
    }
});
