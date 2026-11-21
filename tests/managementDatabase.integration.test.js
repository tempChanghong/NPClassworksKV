import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";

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
