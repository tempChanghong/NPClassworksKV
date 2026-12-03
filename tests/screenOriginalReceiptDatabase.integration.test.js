import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";

import express from "express";

const hashToken = token => createHash("sha256").update(token).digest("hex");

test("screen original receipts stay readable within their recorded binding scope", {
    skip: process.env.RUN_DATABASE_TESTS !== "true",
    timeout: 60_000,
}, async t => {
    const database = new URL(process.env.DATABASE_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname));
    assert.match(database.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
    const [{prisma}, {default: router}, {default: errorHandler}, {purgeExpiredDisabledPublicationRevisions},
        {authenticateClassroomScreen}, {getScreenPublicationReceipt}] =
        await Promise.all([
            import("../utils/prisma.js"),
            import("../routes/v2/classroom-screens.js"),
            import("../middleware/errorHandler.js"),
            import("../services/publicationRevisionCleanupService.js"),
            import("../services/classroomScreenService.js"),
            import("../services/publicationService.js"),
        ]);
    const app = express();
    app.use(express.json(), router, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    t.after(async () => {
        try {
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        } finally {
            await prisma.$disconnect();
        }
    });
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;

    async function fixture(scope) {
        const token = randomUUID();
        let account, school, subject;
        scope.after(async () => {
            if (subject) await prisma.publication.deleteMany({where: {subjectId: subject.id}});
            if (school) await prisma.school.delete({where: {id: school.id}});
            if (account) await prisma.account.delete({where: {id: account.id}});
        });
        account = await prisma.account.create({data: {provider: "integration-test", providerId: randomUUID()}});
        school = await prisma.school.create({data: {code: `ORIGINAL-${randomUUID()}`, name: "原回执回归学校"}});
        const term = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "测试学期", academicYear: 2099, semester: 1, status: "ACTIVE",
        }});
        subject = await prisma.subject.create({data: {schoolId: school.id, code: "math", name: "数学"}});
        const room = await prisma.workspace.create({data: {
            termId: term.id, code: "C1", name: "原行政班", type: "ADMIN_CLASS",
            subjectRules: {create: {subjectId: subject.id, deliveryMode: "ADMIN_CLASS"}},
        }});
        const createScreen = newToken => prisma.classroomScreenBinding.create({data: {
            schoolId: school.id, administrativeClassId: room.id, name: "回执测试大屏",
            tokenHash: hashToken(newToken), createdByAccountId: account.id, lastUsedAt: new Date(),
        }});
        const screen = await createScreen(token);
        const input = {
            clientRequestId: randomUUID(), subjectId: subject.id, targetWorkspaceIds: [room.id],
            boardDate: "2099-01-01", publishAt: "2099-01-01T08:00:00.000Z", content: "完成课本第 12 页。",
        };
        const receiptFields = {
            bindingId: screen.id, schoolId: school.id, termId: term.id, administrativeClassId: room.id,
            subjectId: subject.id, targetWorkspaceId: room.id, boardDate: input.boardDate,
        };
        async function request(path, {method = "GET", body, screenToken = token, revision} = {}) {
            const response = await fetch(base + path, {
                method,
                headers: {
                    "X-Classworks-Screen-Token": screenToken,
                    "X-Classworks-Publication-Terminality": "1",
                    ...(body ? {"Content-Type": "application/json"} : {}),
                    ...(revision ? {"If-Match": `"${revision}"`} : {}),
                },
                body: body ? JSON.stringify(body) : undefined,
            });
            const payload = await response.json();
            return {status: response.status, cache: response.headers.get("Cache-Control"), ...payload};
        }
        return {
            screen, term, subject, room, input, token, receiptFields, createScreen, request,
            post: (body = input) => request("/publications", {method: "POST", body}),
            lookup: (requestId = input.clientRequestId, screenToken = token) =>
                request(`/publication-requests/${requestId}`, {screenToken}),
        };
    }

    function assertReceipt(response, data) {
        assert.equal(response.status, 200, response.code);
        assert.equal(response.cache, "no-store");
        assert.deepEqual(response.data, data);
    }

    await t.test("historical acceptance and explicit rejection are unaffected by current assignment rules", async st => {
        const f = await fixture(st);
        const created = await f.post();
        assert.equal(created.status, 201, created.code);
        const duplicate = {...f.input, clientRequestId: randomUUID()};
        const rejected = await f.post(duplicate);
        assert.equal(rejected.status, 409, rejected.code);
        assert.equal(rejected.code, "SCREEN_PUBLICATION_DUPLICATE_FINAL");
        const accepted = {
            ...f.receiptFields, clientRequestId: f.input.clientRequestId, publicationId: created.data.id, acceptedRevision: 1,
        };
        const refused = {
            ...f.receiptFields, clientRequestId: duplicate.clientRequestId, rejectionCode: "DUPLICATE_ASSIGNMENT_SUSPECTED",
        };
        assertReceipt(await f.lookup(), accepted);
        assertReceipt(await f.lookup(duplicate.clientRequestId), refused);

        await prisma.administrativeClassSubject.update({
            where: {administrativeClassId_subjectId: {administrativeClassId: f.room.id, subjectId: f.subject.id}},
            data: {deliveryMode: "COURSE_GROUP"},
        });
        const freshWrite = await f.post({...f.input, clientRequestId: randomUUID()});
        assert.equal(freshWrite.status, 422, freshWrite.code);
        assert.ok(freshWrite.details?.errors?.some(error => error.code === "COURSE_GROUP_TARGET_REQUIRED"));
        assert.equal(await prisma.publication.count({where: {creationScreenBindingId: f.screen.id}}), 1);
        const otherToken = randomUUID();
        await f.createScreen(otherToken);
        assert.equal((await f.lookup(f.input.clientRequestId, otherToken)).status, 404);
        assert.equal((await f.lookup(duplicate.clientRequestId, otherToken)).status, 404);

        const rotated = randomUUID();
        await prisma.classroomScreenBinding.update({
            where: {id: f.screen.id}, data: {tokenHash: hashToken(rotated), credentialVersion: {increment: 1}},
        });
        assert.equal((await f.lookup()).status, 401);
        const outcomes = await Promise.all([f.input.clientRequestId, duplicate.clientRequestId].map(id => f.lookup(id, rotated)));
        assert.deepEqual(outcomes.map(result => result.status), [200, 200], "原版入库与明确拒绝都能按原编号读回");
        assertReceipt(outcomes[0], accepted);
        assertReceipt(outcomes[1], refused);

        const otherRoom = await prisma.workspace.create({data: {
            termId: f.term.id, code: "C2", name: "换绑行政班", type: "ADMIN_CLASS",
            subjectRules: {create: {subjectId: f.subject.id, deliveryMode: "ADMIN_CLASS"}},
        }});
        await prisma.classroomScreenBinding.update({where: {id: f.screen.id}, data: {administrativeClassId: otherRoom.id}});
        assert.equal((await f.lookup(f.input.clientRequestId, rotated)).status, 404);
        assert.equal((await f.lookup(duplicate.clientRequestId, rotated)).status, 404);
    });

    await t.test("retention clears old content without losing the original acceptance", async st => {
        const f = await fixture(st);
        const input = {...f.input, contentJson: {optionalContent: "选做第 15 题。"}};
        const created = await f.post(input);
        assert.equal(created.status, 201, created.code);
        const id = created.data.id;
        const original = await f.lookup();
        assertReceipt(original, {
            ...f.receiptFields, clientRequestId: f.input.clientRequestId, publicationId: id, acceptedRevision: 1,
        });
        const revisedContent = "教师修订后的作业。";
        const edited = await f.request(`/publications/${id}`, {method: "PATCH", revision: 1, body: {content: revisedContent}});
        assert.equal(edited.status, 200, edited.code);
        assert.equal(edited.data.revision, 2);
        const where = {publicationId_revision: {publicationId: id, revision: 1}};
        const now = new Date();
        const expired = new Date(now.getTime() - 4 * 24 * 60 * 60 * 1000);
        const beforeCleanup = await prisma.publicationRevision.update({where, data: {createdAt: expired}});
        assert.equal(beforeCleanup.snapshot.content, input.content);
        assert.deepEqual(beforeCleanup.snapshot.contentJson, input.contentJson);
        await prisma.workspace.update({where: {id: f.room.id}, data: {isActive: false}});
        assert.equal((await purgeExpiredDisabledPublicationRevisions({now})).purged, 1);
        const historical = await prisma.publicationRevision.findUniqueOrThrow({where});
        assert.ok(historical.purgedAt);
        assert.equal(historical.snapshot.purged, true);
        assert.equal(Object.hasOwn(historical.snapshot, "content"), false);
        assert.equal(Object.hasOwn(historical.snapshot, "contentJson"), false);
        assert.equal((await prisma.publication.findUniqueOrThrow({where: {id}})).content, revisedContent);
        await prisma.workspace.update({where: {id: f.room.id}, data: {isActive: true}});
        assertReceipt(await f.lookup(), original.data);
        const replay = await f.post(input);
        assert.equal(replay.status, 201, replay.code);
        assert.equal(replay.data.id, id);
        assert.equal(replay.data.revision, 2);
        assert.equal(await prisma.publication.count({where: {creationScreenBindingId: f.screen.id}}), 1);
        assert.equal(await prisma.publicationRevision.count({where: {publicationId: id}}), 2);
    });

    await t.test("a historical revision with no proven origin still returns no receipt", async st => {
        const f = await fixture(st);
        const created = await f.post();
        assert.equal(created.status, 201, created.code);
        assert.equal((await f.lookup()).status, 200);
        const where = {publicationId_revision: {publicationId: created.data.id, revision: 1}};
        const revision = await prisma.publicationRevision.findUniqueOrThrow({where});
        const snapshot = {...revision.snapshot};
        delete snapshot.creationScreenScope;
        await prisma.publicationRevision.update({where, data: {snapshot}});
        const response = await f.lookup();
        assert.equal(response.status, 404);
        assert.equal(response.code, "SCREEN_PUBLICATION_RECEIPT_NOT_FOUND");
        assert.equal(response.cache, "no-store");
        assert.equal(await prisma.publication.count({where: {creationScreenBindingId: f.screen.id}}), 1);
    });

    await t.test("credential changes after request authentication are observed before reading a receipt", async st => {
        const f = await fixture(st);
        assert.equal((await f.post()).status, 201);
        const authenticated = await authenticateClassroomScreen(f.token);
        const rotated = randomUUID();
        await prisma.classroomScreenBinding.update({
            where: {id: f.screen.id}, data: {tokenHash: hashToken(rotated), credentialVersion: {increment: 1}},
        });
        await assert.rejects(getScreenPublicationReceipt({
            screenBinding: authenticated, clientRequestId: f.input.clientRequestId,
        }), {code: "SCREEN_TOKEN_INVALID"});
        assert.equal((await f.lookup(f.input.clientRequestId, rotated)).status, 200);
    });
});
