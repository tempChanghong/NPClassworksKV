import assert from "node:assert/strict";
import express from "express";
import {once} from "node:events";
import {createHash, randomUUID} from "node:crypto";
import test from "node:test";

test("homework trash isolates deliveries, serializes conflicting writes and expires by school date", {
    skip: process.env.RUN_DATABASE_TESTS !== "true",
}, async t => {
    const db = new URL(process.env.DATABASE_URL);
    assert.ok(["127.0.0.1", "localhost"].includes(db.hostname) && /^\/npclassworks_test(?:_[a-z0-9_]+)?$/.test(db.pathname));
    const {prisma} = await import("../utils/prisma.js");
    const pub = await import("../services/publicationService.js");
    const {trashHomework, restoreHomework, listTrash, trashReceipt, nextMidnight} =
        await import("../services/homeworkTrash.js");
    const {purgeTrash} = await import("../services/homeworkTrashCleanup.js");
    const suffix = randomUUID();
    const account = await prisma.account.create({data: {provider: "school-local", providerId: suffix}});
    const school = await prisma.school.create({data: {code: "TRASH-" + suffix, name: "回收站测试"}});
    const teacher = {accountId: account.id};
    const previous = process.env.HOMEWORK_TRASH_ENABLED;
    let subject, screen;
    try {
        await prisma.schoolMember.create({data: {...teacher, schoolId: school.id, role: "OWNER"}});
        const term = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "学期", academicYear: 2099, semester: 1, status: "ACTIVE",
        }});
        subject = await prisma.subject.create({data: {schoolId: school.id, code: "math", name: "数学"}});
        const makeClass = code => prisma.workspace.create({data: {
            termId: term.id, code, name: code, type: "ADMIN_CLASS",
            subjectRules: {create: {subjectId: subject.id, deliveryMode: "ADMIN_CLASS"}},
        }});
        const a = await makeClass("A"), b = await makeClass("B");
        screen = await prisma.classroomScreenBinding.create({data: {
            schoolId: school.id, administrativeClassId: a.id, tokenHash: createHash("sha256").update(suffix).digest("hex"), name: "大屏", createdByAccountId: account.id,
        }});
        const device = {screenBinding: {...screen, administrativeClass: a}};
        const scope = {workspaceId: a.id, subjectId: subject.id, boardDate: "2026-12-29"};
        const input = {subjectId: subject.id, content: "数学作业", boardDate: scope.boardDate,
            publishAt: "2026-12-29T02:00:00.000Z", targetWorkspaceIds: [a.id], clientRequestId: randomUUID()};
        const command = row => ({...device, ...scope, publicationId: row.id, expectedRevision: row.revision, clientRequestId: randomUUID()});
        const undo = row => ({...device, workspaceId: a.id, trashId: row.trashId, expectedRevision: row.deletedRevision, clientRequestId: randomUUID()});
        const list = () => listTrash({...device, workspaceId: a.id});
        t.mock.timers.enable({apis: ["Date"], now: new Date("2026-12-29T15:59:30Z")});
        assert.equal(nextMidnight(new Date()).toISOString(), "2026-12-29T16:00:00.000Z");
        delete process.env.HOMEWORK_TRASH_ENABLED;
        assert.deepEqual(await list(), []);
        // A stale deployment setting must not disable any part of the trash lifecycle.
        process.env.HOMEWORK_TRASH_ENABLED = "false";
        assert.deepEqual(await list(), []);
        const {default: router} = await import("../routes/v2/classroom-screens.js");
        const {default: errorHandler} = await import("../middleware/errorHandler.js");
        const server = express().use(express.json(), router, errorHandler).listen(0, "127.0.0.1");
        t.after(() => server.close());
        await once(server, "listening");
        const http = async (path, body) => {
            const res = await fetch("http://127.0.0.1:" + server.address().port + "/publications/" + path, {
                method: body ? "POST" : "GET",
                headers: {"X-Classworks-Screen-Token": suffix, "Content-Type": "application/json"},
                body: JSON.stringify(body),
            });
            assert.equal(res.headers.get("cache-control"), "no-store");
            return {status: res.status, ...await res.json()};
        };
        const first = await pub.createScreenPublication({...device, input});
        const feed = async () => (await pub.listPublishedFeed({workspaceIds: [a.id], boardDate: scope.boardDate})).items;
        assert.deepEqual((await feed()).map(row => row.id), [first.id]);
        const remove = command(first);
        await assert.rejects(trashHomework({...remove, expectedRevision: null}), {statusCode: 428});
        await assert.rejects(trashHomework({...remove, boardDate: "2026-12-30"}), {statusCode: 409});
        await assert.rejects(trashHomework({...remove, workspaceId: b.id}), {statusCode: 403});
        await assert.rejects(trashHomework({...remove, expectedRevision: 2}), {statusCode: 409});
        const [one, retry] = await Promise.all([trashHomework(remove), trashHomework(remove)]);
        assert.deepEqual(one, retry);
        assert.deepEqual(await feed(), []);
        await assert.rejects(pub.clonePublication({...teacher, publicationId: first.id}), {statusCode: 404});
        await assert.rejects(pub.restoreScreenPublicationRevision({...device, publicationId: first.id,
            expectedRevision: one.deletedRevision, sourceRevision: 1}), {statusCode: 404});
        assert.deepEqual(await trashReceipt({...device, clientRequestId: remove.clientRequestId}), one);
        await assert.rejects(trashHomework({...remove, expectedRevision: 2}), {statusCode: 409});
        assert.equal((await list()).length, 1);
        await assert.rejects(pub.getPublication({...teacher, publicationId: first.id}), {statusCode: 404});
        assert.deepEqual((await http("trash-requests/" + remove.clientRequestId)).data, one);
        assert.equal((await http("trash?workspaceId=" + a.id)).data[0].trashId, one.trashId);
        assert.equal((await listTrash({...teacher, workspaceId: a.id}))[0].trashId, one.trashId);
        await assert.rejects(listTrash({workspaceId: a.id, screenBinding: {...screen, credentialVersion: 99}}),
            {code: "SCREEN_TOKEN_INVALID"});
        const replacement = await pub.createScreenPublication({...device, input: {...input, content: "新作业", clientRequestId: randomUUID()}});
        const restore = undo(one);
        const path = "trash/" + one.trashId + "/restore";
        const attempt = {workspaceId: a.id, clientRequestId: randomUUID(), revision: one.deletedRevision};
        const review = await http(path, attempt);
        assert.equal(review.code, "HOMEWORK_TRASH_CONFLICT");
        assert.equal(review.details.current[0].id, replacement.id);
        const copy = await pub.createScreenPublication({...device, input: {...input, clientRequestId: randomUUID()}});
        await assert.rejects(restoreHomework({...restore, reviewToken: review.details.reviewToken}),
            {code: "DUPLICATE_ASSIGNMENT_SUSPECTED"});
        await trashHomework(command(copy));
        assert.equal((await list()).length, 2);
        const page = (cursor = "") => http("trash-page?limit=1&afterId=" + encodeURIComponent(cursor));
        const left = (await page()).data;
        assert.equal(left.items.length, 1);
        assert.equal(left.nextAfterId, left.items[0].trashId);
        const right = (await page(left.nextAfterId)).data;
        assert.equal(right.pageVersion, left.pageVersion);
        assert.equal(right.nextAfterId, null);
        assert.deepEqual(new Set([...left.items, ...right.items].map(x => x.trashId)),
            new Set((await list()).map(x => x.trashId)));
        assert.equal((await http("trash-page?workspaceId=" + b.id)).status, 400);
        assert.equal((await http("trash-page?limit=101")).status, 400);
        const removedReplacement = await trashHomework(command(replacement));
        assert.notEqual((await page(left.nextAfterId)).data.pageVersion, left.pageVersion);
        await assert.rejects(restoreHomework({...restore, reviewToken: review.details.reviewToken}),
            {code: "HOMEWORK_TRASH_CONFLICT"});
        const results = await Promise.allSettled([restoreHomework(restore), restoreHomework(undo(one))]);
        assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
        const restored = results.find(row => row.status === "fulfilled").value;
        assert.equal(restored.publicationId, first.id);
        assert.equal((await prisma.publicationRevision.findUnique({
            where: {publicationId_revision: {publicationId: first.id, revision: restored.acceptedRevision}},
        })).restoredFromRevision, first.revision);
        assert.deepEqual((await feed()).map(row => row.id), [first.id]);
        assert.deepEqual(await restoreHomework({...restore, clientRequestId: restored.clientRequestId}), restored);
        const multi = await pub.createPublication({...teacher, input: {...input, type: "ASSIGNMENT", status: "PUBLISHED",
            content: "两班作业", targetWorkspaceIds: [a.id, b.id], clientRequestId: randomUUID()}});
        await assert.rejects(trashHomework(command(multi)), {statusCode: 403});
        const deleted = await trashHomework({...command(multi), ...teacher, screenBinding: null});
        const remaining = await pub.getPublication({...teacher, publicationId: multi.id});
        assert.deepEqual(remaining.targets.map(x => x.workspaceId), [b.id]);
        await assert.rejects(pub.restorePublicationRevision({...teacher, publicationId: multi.id,
            sourceRevision: 1, expectedRevision: remaining.revision}), {code: "HOMEWORK_TRASH_HISTORY"});
        const edited = await pub.updatePublication({...teacher, publicationId: multi.id,
            expectedRevision: remaining.revision, input: {content: "仅乙班新内容"}});
        const recover = {...undo(deleted), ...teacher, screenBinding: null};
        let reviewToken;
        await assert.rejects(restoreHomework(recover), err => {
            reviewToken = err.details.reviewToken;
            return err.code === "HOMEWORK_TRASH_CONFLICT";
        });
        const single = await restoreHomework({...recover, reviewToken});
        assert.notEqual(single.publicationId, multi.id);
        assert.equal((await pub.getPublication({...teacher, publicationId: multi.id})).revision, edited.revision);
        assert.equal((await pub.getPublication({...teacher, publicationId: single.publicationId})).content, "两班作业");
        const final = await http(first.id + "/trash", {...scope, clientRequestId: randomUUID(),
            revision: restored.acceptedRevision});
        assert.equal(final.status, 200);
        const expiring = final.data;
        // Two different commands racing on the same publication may not both succeed.
        const other = await pub.createScreenPublication({...device,
            input: {...input, content: "并发删除", clientRequestId: randomUUID()}});
        const race = await Promise.allSettled([trashHomework(command(other)), trashHomework(command(other))]);
        assert.equal(race.filter(x => x.status === "fulfilled").length, 1);
        assert.equal(race.find(x => x.status === "rejected").reason.statusCode, 409);
        const removed = race.find(x => x.status === "fulfilled").value;
        const recovered = await http("trash/" + removed.trashId + "/restore", {
            workspaceId: a.id, revision: removed.deletedRevision, clientRequestId: randomUUID(),
        });
        assert.equal(recovered.data.publicationId, other.id);

        await pub.certifyPublication({...teacher, publicationId: other.id, expectedRevision: recovered.data.acceptedRevision});
        await assert.rejects(trashHomework(command({id: other.id, revision: recovered.data.acceptedRevision})),
            {code: "HOMEWORK_TRASH_TEACHER_REQUIRED"});
        const shared = await pub.createPublication({...teacher, input: {...input, type: "ASSIGNMENT", status: "PUBLISHED",
            content: "另一条共享作业", targetWorkspaceIds: [a.id, b.id], clientRequestId: randomUUID()}});
        const split = await trashHomework({...command(shared), ...teacher, screenBinding: null});
        await pub.withdrawPublication({...teacher, publicationId: shared.id, expectedRevision: split.deletedRevision});
        await assert.rejects(restoreHomework({...undo(split), ...teacher, screenBinding: null}),
            {code: "PUBLICATION_REVISION_CONFLICT"});

        await prisma.administrativeClassSubject.updateMany({where: {administrativeClassId: a.id},
            data: {deliveryMode: "COURSE_GROUP"}});
        const group = await prisma.workspace.create({data: {type: "COURSE_GROUP", name: "走班", code: "GROUP",
            termId: term.id, subjectId: subject.id, sourceClasses: {create: [a, b].map(row => ({administrativeClassId: row.id}))}}});
        await assert.rejects(listTrash({...device, workspaceId: group.id}), {code: "SCREEN_TARGET_FORBIDDEN"});
        const beforeMidnight = (await page()).data;
        assert.deepEqual(beforeMidnight.workspaceIds, [a.id]);
        assert.equal(beforeMidnight.items.length, 1);
        t.mock.timers.tick(30000);
        const midnight = (await page()).data;
        assert.deepEqual(midnight.items, []);
        assert.notEqual(midnight.pageVersion, beforeMidnight.pageVersion);
        assert.deepEqual(await list(), []);
        await assert.rejects(restoreHomework(undo(removedReplacement)), {statusCode: 410});
        const counts = await Promise.all([purgeTrash(), purgeTrash()]);
        assert.equal(counts[0] + counts[1], 4);
        const sharedHistory = await prisma.publicationRevision.findFirst({where: {publicationId: shared.id, revision: 1}});
        assert.equal(sharedHistory.snapshot.content, "另一条共享作业");
        assert.equal((await pub.getPublication({...teacher, publicationId: other.id})).content, "并发删除");
        assert.equal((await page()).status, 200);
        assert.equal(await purgeTrash(), 0);
        assert.deepEqual(await trashReceipt({...device, clientRequestId: expiring.clientRequestId}), expiring);
        assert.equal((await pub.getScreenPublicationReceipt({...device, clientRequestId: input.clientRequestId})).publicationId, first.id);
        assert.equal((await prisma.homeworkTrash.findUnique({where: {id: expiring.trashId}})).snapshot, null);
        const history = await prisma.publicationRevision.findMany({where: {publicationId: first.id}});
        assert.ok(history.every(row => !row.snapshot.content));
    } finally {
        if (previous === undefined) delete process.env.HOMEWORK_TRASH_ENABLED;
        else process.env.HOMEWORK_TRASH_ENABLED = previous;
        await prisma.homeworkTrashReceipt.deleteMany({where: {workspaceId: {in: (await prisma.workspace.findMany({
            where: {term: {schoolId: school.id}}, select: {id: true}})).map(x => x.id)}}});
        await prisma.homeworkTrash.deleteMany({where: {schoolId: school.id}});
        if (subject) await prisma.publication.deleteMany({where: {subjectId: subject.id}});
        await prisma.school.delete({where: {id: school.id}});
        await prisma.account.delete({where: {id: account.id}});
        await prisma.$disconnect();
    }
});
