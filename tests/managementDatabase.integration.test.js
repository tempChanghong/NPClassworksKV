import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";

test("concurrent OWNER demotions keep at least one OWNER in PostgreSQL", {skip: process.env.RUN_DATABASE_TESTS !== "true"}, async () => {
    const [{prisma}, {upsertSchoolMember}] = await Promise.all([
        import("../utils/prisma.js"), import("../services/schoolMembershipService.js"),
    ]);
    const suffix = randomUUID();
    const accounts = [];
    let school;
    try {
        school = await prisma.school.create({data: {code: "OWN-" + suffix, name: "Owner authorization integration"}});
        for (let n = 0; n < 2; n++) {
            const account = await prisma.account.create({data: {provider: "integration-test", providerId: suffix + "-" + n, name: "Owner " + n}});
            accounts.push(account);
            await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "OWNER"}});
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
            await waitForBlocked('SELECT id FROM "Workspace"%FOR UPDATE%');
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
