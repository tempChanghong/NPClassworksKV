import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";

import express from "express";

const date = "2099-02-17";
const originalContent = "练习册原版第 12 页。";
const editedContent = "练习册改为第 14 页。";
const hashToken = token => createHash("sha256").update(token).digest("hex");

test("classroom-screen edit requests persist one exact receipt across a split and a lost reply", {
    skip: process.env.RUN_DATABASE_TESTS !== "true",
    timeout: 60_000,
}, async t => {
    const database = new URL(process.env.DATABASE_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname));
    assert.match(database.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
    const [{prisma}, {default: router}, {default: errorHandler}, {createPublication}] = await Promise.all([
        import("../utils/prisma.js"), import("../routes/v2/classroom-screens.js"),
        import("../middleware/errorHandler.js"), import("../services/publicationService.js"),
    ]);

    const app = express();
    const prefix = "/api/v2/classroom-screens";
    let dropped = 0;
    function dropSuccessfulTestReply(request, response, next) {
        if (request.get("X-Test-Drop-Edit-Reply") === "1") {
            const json = response.json.bind(response);
            response.json = body => {
                if (request.method === "PATCH" && response.statusCode === 200 && body.success === true) {
                    dropped++;
                    response.destroy();
                    return response;
                }
                return json(body);
            };
        }
        next();
    }
    app.use(express.json(), dropSuccessfulTestReply);
    app.use(prefix, router, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    t.after(async () => {
        try {
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        } finally {
            await prisma.$disconnect();
        }
    });
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}${prefix}`;

    async function fixture(scope) {
        let account, school, subject;
        scope.after(async () => {
            if (subject) await prisma.publication.deleteMany({where: {subjectId: subject.id}});
            if (school) await prisma.school.delete({where: {id: school.id}});
            if (account) await prisma.account.delete({where: {id: account.id}});
        });
        account = await prisma.account.create({data: {provider: "integration-test", providerId: randomUUID()}});
        school = await prisma.school.create({data: {code: `EDIT-${randomUUID()}`, name: "原编号编辑回归学校"}});
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "OWNER"}});
        const term = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "局部修改试验学期", academicYear: 2099, semester: 1, status: "ACTIVE",
        }});
        subject = await prisma.subject.create({data: {schoolId: school.id, code: "MATH", name: "数学"}});
        const makeRoom = code => prisma.workspace.create({data: {
            code, termId: term.id, name: code, type: "ADMIN_CLASS",
            subjectRules: {create: {subjectId: subject.id, deliveryMode: "ADMIN_CLASS"}},
        }});
        const [room, otherRoom] = await Promise.all([makeRoom("C1"), makeRoom("C2")]);
        async function bind(workspace) {
            const token = randomUUID();
            const screen = await prisma.classroomScreenBinding.create({data: {schoolId: school.id,
                administrativeClassId: workspace.id, name: "试验大屏", tokenHash: hashToken(token),
                createdByAccountId: account.id, lastUsedAt: new Date()}});
            return {token, screen};
        }
        const {token, screen} = await bind(room);
        const publish = (workspaces = [room]) => createPublication({accountId: account.id, input: {
            type: "ASSIGNMENT", status: "PUBLISHED", subjectId: subject.id, boardDate: date,
            title: "巩固练习", content: originalContent, targetWorkspaceIds: workspaces.map(item => item.id),
            contentJson: {submission: "交到讲台"},
        }});
        const editInput = (content = editedContent) => ({clientRequestId: randomUUID(), subjectId: subject.id,
            boardDate: date, targetWorkspaceIds: [room.id], content});

        async function request(path, {method = "GET", body, revision, auth = token, loseReply = false} = {}) {
            const response = await fetch(base + path, {
                method, signal: AbortSignal.timeout(7000),
                headers: {
                    "X-Classworks-Screen-Token": auth,
                    ...(body ? {"Content-Type": "application/json"} : {}),
                    ...(revision ? {"If-Match": `"${revision}"`} : {}),
                    ...(loseReply ? {"X-Test-Drop-Edit-Reply": "1"} : {}),
                },
                body: body ? JSON.stringify(body) : undefined,
            });
            return {...await response.json(), status: response.status, cache: response.headers.get("Cache-Control"),
                etag: response.headers.get("ETag")};
        }
        const patch = (id, body, options = {}) => request(`/publications/${id}`, {method: "PATCH", body, revision: 1, ...options});
        const read = (id, auth = token) => request(`/publication-edit-requests/${id}`, {auth});
        const expected = (input, source, result = source) => ({
            clientRequestId: input.clientRequestId, originalPublicationId: source.id, publicationId: result.id,
            baseRevision: source.revision, acceptedRevision: 2, bindingId: screen.id, schoolId: school.id, termId: term.id,
            administrativeClassId: room.id, boardDate: date, subjectId: subject.id, targetWorkspaceId: room.id,
        });
        const state = id => prisma.publication.findUniqueOrThrow({where: {id},
            select: {content: true, revision: true, targets: {select: {workspaceId: true}}}});
        const count = () => prisma.publication.count({where: {subjectId: subject.id}});
        const versions = id => prisma.publicationRevision.count({where: {publicationId: id}});
        const receipts = () => prisma.classroomScreenPublicationEditReceipt.count({where: {screenBindingId: screen.id}});
        return {school, subject, screen, room, otherRoom, bind, publish, editInput, patch, read, expected, state, count, versions, receipts};
    }

    function assertMissing(reply) {
        assert.equal(reply.status, 404, reply.code);
        assert.equal(reply.code, "SCREEN_PUBLICATION_EDIT_RECEIPT_NOT_FOUND");
        assert.equal(reply.cache, "no-store");
    }

    async function waitForBlockedQuery(pattern) {
        for (let attempt = 0; attempt < 70; attempt++) {
            const [state] = await prisma.$queryRaw`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${pattern}) AS blocked`;
            if (state.blocked) return;
            await delay(50);
        }
        assert.fail(`No waiting PostgreSQL statement matched ${pattern}`);
    }

    const waitForSchoolShare = () => waitForBlockedQuery('%FROM "School" WHERE id = %FOR SHARE%');

    await t.test("a committed split survives response loss and replays against the original publication ID", async st => {
        const f = await fixture(st);
        const source = await f.publish([f.room, f.otherRoom]);
        const input = f.editInput();
        assertMissing(await f.read(input.clientRequestId));
        const before = dropped;
        await assert.rejects(f.patch(source.id, input, {loseReply: true}), {name: "TypeError"});
        assert.equal(dropped, before + 1);

        const originalReceipt = await f.read(input.clientRequestId);
        assert.equal(originalReceipt.status, 200, originalReceipt.code);
        assert.equal(originalReceipt.cache, "no-store");
        const result = {id: originalReceipt.data.publicationId};
        assert.notEqual(result.id, source.id);
        assert.deepEqual(originalReceipt.data, f.expected(input, source, result));
        const replay = await f.patch(source.id, input);
        assert.equal(replay.status, 200, replay.code);
        assert.deepEqual(replay.data, originalReceipt.data);
        assert.deepEqual(await f.state(source.id), {content: originalContent, revision: 2,
            targets: [{workspaceId: f.otherRoom.id}]});
        assert.deepEqual(await f.state(result.id), {content: editedContent, revision: 2,
            targets: [{workspaceId: f.room.id}]});
        assert.equal(await f.count(), 2);
        assert.equal(await f.versions(source.id), 2);
        assert.equal(await f.versions(result.id), 2);
        assert.equal(await f.receipts(), 1);

        const sibling = await f.bind(f.room);
        assertMissing(await f.read(input.clientRequestId, sibling.token));
        const other = await f.bind(f.otherRoom);
        assertMissing(await f.read(input.clientRequestId, other.token));
        assert.equal((await f.patch(result.id, f.editInput(), {auth: other.token, revision: 2})).status, 403);
        const rotated = randomUUID();
        await prisma.classroomScreenBinding.update({where: {id: f.screen.id},
            data: {tokenHash: hashToken(rotated), credentialVersion: {increment: 1}}});
        assert.equal((await f.read(input.clientRequestId)).status, 401);
        assert.deepEqual((await f.read(input.clientRequestId, rotated)).data, originalReceipt.data);
        await prisma.classroomScreenBinding.update({where: {id: f.screen.id}, data: {administrativeClassId: f.otherRoom.id}});
        assertMissing(await f.read(input.clientRequestId, rotated));
    });

    await t.test("concurrent identical edits advance the publication once; stale revisions and changed payloads fail", async st => {
        const f = await fixture(st);
        const source = await f.publish();
        const input = f.editInput();
        const replies = await Promise.all(Array.from({length: 4}, () => f.patch(source.id, input)));
        for (const reply of replies) {
            assert.equal(reply.status, 200, reply.code);
            assert.deepEqual(reply.data, f.expected(input, source));
        }
        const changed = await f.patch(source.id, {...input, content: "同编号其他正文"});
        assert.equal(changed.status, 409, changed.code);
        assert.equal(changed.code, "SCREEN_PUBLICATION_EDIT_REQUEST_CONFLICT");
        const staleInput = f.editInput("用旧版本覆盖的正文");
        const stale = await f.patch(source.id, staleInput);
        assert.equal(stale.status, 409, stale.code);
        assert.equal(stale.code, "PUBLICATION_REVISION_CONFLICT");
        assertMissing(await f.read(staleInput.clientRequestId));
        assert.deepEqual(await f.state(source.id), {content: editedContent, revision: 2,
            targets: [{workspaceId: f.room.id}]});
        assert.equal(await f.count(), 1);
        assert.equal(await f.versions(source.id), 2);
        assert.equal(await f.receipts(), 1);
    });

    await t.test("numbered edits require an explicit target and keep the original assignment scope", async st => {
        const f = await fixture(st);
        const source = await f.publish();
        const input = f.editInput();
        const missingTarget = {...input};
        delete missingTarget.targetWorkspaceIds;
        const missing = await f.patch(source.id, missingTarget);
        assert.equal(missing.status, 422, missing.code);
        assert.equal(missing.code, "SCREEN_PUBLICATION_EDIT_SCOPE_REQUIRED");
        const changed = await f.patch(source.id, {...input, boardDate: "2099-02-18"});
        assert.equal(changed.status, 409, changed.code);
        assert.equal(changed.code, "SCREEN_PUBLICATION_EDIT_SCOPE_CHANGED");
        assertMissing(await f.read(input.clientRequestId));
        assert.deepEqual(await f.state(source.id), {content: originalContent, revision: 1,
            targets: [{workspaceId: f.room.id}]});
        assert.equal(await f.receipts(), 0);
    });

    await t.test("an authenticated edit rechecks teaching rules after waiting on the school lock", async st => {
        const f = await fixture(st);
        const source = await f.publish();
        const input = f.editInput();
        let pending;
        await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "School" WHERE id = ${f.school.id} FOR UPDATE`;
            pending = f.patch(source.id, input).then(result => ({result}), error => ({error}));
            await waitForSchoolShare();
            await tx.administrativeClassSubject.update({where: {administrativeClassId_subjectId: {
                administrativeClassId: f.room.id, subjectId: f.subject.id,
            }}, data: {deliveryMode: "COURSE_GROUP"}});
        }, {timeout: 10_000});
        const {result, error} = await pending;
        if (error) throw error;
        assert.equal(result.status, 422, result.code);
        assert.ok(result.details?.errors?.some(item => item.code === "COURSE_GROUP_TARGET_REQUIRED"));
        assertMissing(await f.read(input.clientRequestId));
        assert.deepEqual(await f.state(source.id), {content: originalContent, revision: 1,
            targets: [{workspaceId: f.room.id}]});
        assert.equal(await f.receipts(), 0);
    });

    await t.test("a same-number lookup waits for the in-flight HTTP edit to commit before it answers", async st => {
        const f = await fixture(st);
        const source = await f.publish();
        const input = f.editInput();
        let writePending, readPending;
        await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "School" WHERE id = ${f.school.id} FOR UPDATE`;
            writePending = f.patch(source.id, input).then(result => ({result}), error => ({error}));
            await waitForSchoolShare();
            readPending = f.read(input.clientRequestId).then(result => ({result}), error => ({error}));
            await waitForBlockedQuery('%pg_advisory_xact_lock%');
        }, {timeout: 10_000});
        for (const pending of [writePending, readPending]) {
            const {result, error} = await pending;
            if (error) throw error;
            assert.equal(result.status, 200, result.code);
            assert.deepEqual(result.data, f.expected(input, source));
        }
        assert.equal(await f.receipts(), 1);
        assert.equal(await f.versions(source.id), 2);
    });

    await t.test("unnumbered legacy edits still return the publication resource", async st => {
        const f = await fixture(st);
        const source = await f.publish();
        const legacy = await f.patch(source.id, {content: editedContent});
        assert.equal(legacy.status, 200, legacy.code);
        assert.equal(legacy.etag, '"2"');
        assert.equal(legacy.data.id, source.id);
        assert.equal(legacy.data.revision, 2);
        assert.equal(legacy.data.content, editedContent);
        assertMissing(await f.read(randomUUID()));
        assert.equal(await f.count(), 1);
        assert.equal(await f.versions(source.id), 2);
        assert.equal(await f.receipts(), 0);
    });
});
