import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import express from "express";

test("teacher publication creation is idempotent and supports account-scoped receipt recovery", {
    skip: process.env.RUN_DATABASE_TESTS !== "true",
}, async () => {
    const {prisma} = await import("../utils/prisma.js");
    const {generateAccessToken} = await import("../utils/tokenManager.js");
    const {default: publicationsRouter} = await import("../routes/v2/publications.js");
    const {default: errorHandler} = await import("../middleware/errorHandler.js");

    const suffix = randomUUID();
    let school;
    let teacherA;
    let teacherB;
    let server;
    try {
        teacherA = await prisma.account.create({data: {provider: "school-local", providerId: `a-${suffix}`, name: "教师A", tokenVersion: 1}});
        teacherB = await prisma.account.create({data: {provider: "school-local", providerId: `b-${suffix}`, name: "教师B", tokenVersion: 1}});
        school = await prisma.school.create({data: {code: `TEACHER-IDEM-${suffix}`, name: "教师幂等测试学校"}});
        await prisma.schoolMember.createMany({data: [
            {schoolId: school.id, accountId: teacherA.id, role: "OWNER"},
            {schoolId: school.id, accountId: teacherB.id, role: "OWNER"},
        ]});
        const term = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "测试学期", academicYear: 2099, semester: 1, status: "ACTIVE",
        }});
        const subject = await prisma.subject.create({data: {schoolId: school.id, code: "math", name: "数学"}});
        const workspace = await prisma.workspace.create({data: {
            termId: term.id, code: "C1", name: "测试班", type: "ADMIN_CLASS",
            subjectRules: {create: {subjectId: subject.id, deliveryMode: "ADMIN_CLASS"}},
        }});

        const app = express();
        app.use(express.json());
        app.use("/api/v2/publications", publicationsRouter, errorHandler);
        server = app.listen(0, "127.0.0.1");
        await once(server, "listening");
        const base = `http://127.0.0.1:${server.address().port}/api/v2/publications`;

        const tokenFor = (account) => generateAccessToken({id: account.id, provider: account.provider, tokenVersion: account.tokenVersion});
        const request = async (account, path, options = {}) => {
            const response = await fetch(`${base}${path}`, {
                method: options.body ? "POST" : "GET",
                headers: {
                    Authorization: `Bearer ${tokenFor(account)}`,
                    ...(options.body ? {"Content-Type": "application/json"} : {}),
                },
                body: options.body ? JSON.stringify(options.body) : undefined,
            });
            return {status: response.status, cache: response.headers.get("cache-control"), body: await response.json()};
        };

        const now = Date.now();
        const noticeRequestId = `notice-${randomUUID()}`;
        const noticeInput = {
            clientRequestId: noticeRequestId,
            type: "NOTICE",
            status: "PUBLISHED",
            priority: "NORMAL",
            title: "调课通知",
            content: "下午第三节自习改为数学答疑。",
            publishAt: new Date(now - 60_000).toISOString(),
            expiresAt: new Date(now + 86_400_000).toISOString(),
            targetWorkspaceIds: [workspace.id],
        };

        // Concurrent double-POST from teacherA creates only one publication and one revision.
        const [first, concurrent] = await Promise.all([
            request(teacherA, "/", {body: noticeInput}),
            request(teacherA, "/", {body: noticeInput}),
        ]);
        assert.equal(first.status, 201);
        assert.equal(concurrent.status, 201);
        assert.equal(concurrent.body.data.id, first.body.data.id);

        // Simulated manual retry after a dropped response returns the same publication without creating a second.
        const manualRetry = await request(teacherA, "/", {body: noticeInput});
        assert.equal(manualRetry.status, 201);
        assert.equal(manualRetry.body.data.id, first.body.data.id);
        assert.equal(await prisma.publication.count({where: {creationAccountId: teacherA.id, creationRequestId: noticeRequestId}}), 1);
        assert.equal(await prisma.publicationRevision.count({where: {publicationId: first.body.data.id}}), 1);

        const feed = await request(teacherA, `/feed?workspaceIds=${workspace.id}`);
        assert.equal(feed.status, 200);
        assert.equal(feed.body.data.items.filter(item => item.id === first.body.data.id).length, 1);
        assert.equal(feed.body.data.items.length, 1);

        // Receipt endpoint recovers original publication only for the creating teacher account.
        const receipt = await request(teacherA, `/receipts/${noticeRequestId}`);
        assert.equal(receipt.status, 200);
        assert.equal(receipt.cache, "no-store");
        assert.equal(receipt.body.data.publicationId, first.body.data.id);
        assert.equal(receipt.body.data.publication.id, first.body.data.id);

        assert.equal((await request(teacherB, `/receipts/${noticeRequestId}`)).status, 404);
        assert.equal((await request(teacherA, `/receipts/${randomUUID()}`)).status, 404);

        // Reusing the same clientRequestId for different content is rejected with 409.
        const conflict = await request(teacherA, "/", {body: {...noticeInput, content: "另一条完全不同的通知"}});
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.code, "PUBLICATION_REQUEST_CONFLICT");

        // Another teacher account using the same clientRequestId is isolated and succeeds independently.
        const bCreated = await request(teacherB, "/", {body: noticeInput});
        assert.equal(bCreated.status, 201);
        assert.notEqual(bCreated.body.data.id, first.body.data.id);
        assert.equal((await request(teacherB, `/receipts/${noticeRequestId}`)).body.data.publicationId, bCreated.body.data.id);

        // Duplicate-assignment confirmation keeps the same clientRequestId after a 409 DUPLICATE_ASSIGNMENT_SUSPECTED failure.
        const assignmentInput = {
            clientRequestId: `hw-${randomUUID()}`,
            type: "ASSIGNMENT",
            status: "PUBLISHED",
            subjectId: subject.id,
            title: "幂等作业",
            content: "下午第三节自习改为数学答疑。",
            boardDate: "2099-01-03",
            publishAt: "2099-01-03T08:00:00.000Z",
            targetWorkspaceIds: [workspace.id],
        };
        const firstHw = await request(teacherA, "/", {body: {...assignmentInput, clientRequestId: `seed-${randomUUID()}`}});
        assert.equal(firstHw.status, 201);
        const dupWarning = await request(teacherA, "/", {body: assignmentInput});
        assert.equal(dupWarning.status, 409);
        assert.equal(dupWarning.body.code, "DUPLICATE_ASSIGNMENT_SUSPECTED");
        assert.equal((await request(teacherA, `/receipts/${assignmentInput.clientRequestId}`)).status, 404);

        const confirmedHw = await request(teacherA, "/", {body: {...assignmentInput, allowDuplicate: true}});
        assert.equal(confirmedHw.status, 201);
        assert.equal((await request(teacherA, `/receipts/${assignmentInput.clientRequestId}`)).body.data.publicationId, confirmedHw.body.data.id);

        // Legacy requests without clientRequestId continue to work.
        const legacy = await request(teacherA, "/", {body: {
            type: "NOTICE",
            status: "DRAFT",
            content: "旧客户端草稿",
            publishAt: "2099-01-01T08:00:00.000Z",
            targetWorkspaceIds: [workspace.id],
        }});
        assert.equal(legacy.status, 201);
        assert.equal(legacy.body.data.status, "DRAFT");
    } finally {
        if (server) {
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        }
        if (school) {
            await prisma.publication.deleteMany({where: {targets: {some: {workspace: {term: {schoolId: school.id}}}}}});
            await prisma.school.delete({where: {id: school.id}});
        }
        if (teacherA || teacherB) {
            await prisma.account.deleteMany({where: {id: {in: [teacherA?.id, teacherB?.id].filter(Boolean)}}});
        }
        await prisma.$disconnect();
    }
});
