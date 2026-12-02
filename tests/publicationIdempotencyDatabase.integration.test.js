import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {verifyScreenBoardCopy} from "./helpers/screenBoardCopyDatabase.js";

import express from "express";

test("screen creation is idempotent across concurrent requests and later retries", {
    skip: process.env.RUN_DATABASE_TESTS !== "true",
}, async t => {
    const {prisma} = await import("../utils/prisma.js");
    const {createScreenPublication, getScreenPublicationReceipt} = await import("../services/publicationService.js");
    const suffix = randomUUID();
    const tokenHash = (token) => createHash("sha256").update(token).digest("hex");
    const foreignToken = randomUUID();
    let school;
    let account;
    try {
        account = await prisma.account.create({data: {provider: "integration-test", providerId: suffix}});
        school = await prisma.school.create({data: {code: `IDEM-${suffix}`, name: "幂等测试学校"}});
        const term = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "测试学期", academicYear: 2099, semester: 1, status: "ACTIVE",
        }});
        const subject = await prisma.subject.create({data: {schoolId: school.id, code: "math", name: "数学"}});
        const workspace = await prisma.workspace.create({data: {
            termId: term.id, code: "C1", name: "测试班", type: "ADMIN_CLASS",
            subjectRules: {create: {subjectId: subject.id, deliveryMode: "ADMIN_CLASS"}},
        }});
        const screen = await prisma.classroomScreenBinding.create({data: {
            schoolId: school.id, administrativeClassId: workspace.id,
            name: "测试大屏", tokenHash: tokenHash(suffix), createdByAccountId: account.id, lastUsedAt: new Date(),
        }});
        const screenBinding = {...screen, administrativeClass: {...workspace, subjectRules: [
            {subjectId: subject.id, deliveryMode: "ADMIN_CLASS"},
        ]}};
        const input = {clientRequestId: randomUUID(), targetWorkspaceIds: [workspace.id],
            subjectId: subject.id, content: "数学作业", boardDate: "2099-01-01",
            publishAt: "2099-01-01T08:00:00.000Z", allowDuplicate: true};
        const results = await Promise.all(Array.from({length: 6}, () => createScreenPublication({screenBinding, input})));
        const id = results[0].id;
        assert.ok(results.every((item) => item.id === id));
        assert.equal(await prisma.publication.count({where: {creationScreenBindingId: screen.id}}), 1);
        assert.equal(await prisma.publicationRevision.count({where: {publicationId: id}}), 1);
        const lookup = (binding = screenBinding, key = input.clientRequestId) =>
            getScreenPublicationReceipt({screenBinding: binding, clientRequestId: key});
        const receipt = await lookup();
        assert.deepEqual(receipt, {clientRequestId: input.clientRequestId, publicationId: id, acceptedRevision: 1,
            bindingId: screen.id, schoolId: school.id, termId: term.id, administrativeClassId: workspace.id,
            boardDate: input.boardDate, subjectId: subject.id, targetWorkspaceId: workspace.id});
        await assert.rejects(lookup(screenBinding, randomUUID()), {code: "SCREEN_PUBLICATION_RECEIPT_NOT_FOUND"});
        await assert.rejects(lookup(screenBinding, "invalid id"), {code: "INVALID_PUBLICATION_REQUEST_ID"});
        assert.equal(await prisma.publication.count({where: {creationScreenBindingId: screen.id}}), 1);

        // A later retry must succeed even without bypassing duplicate detection.
        assert.equal((await createScreenPublication({screenBinding, input: {...input, allowDuplicate: false}})).id, id);
        await assert.rejects(createScreenPublication({screenBinding, input: {...input, content: "不同内容"}}),
            {code: "PUBLICATION_REQUEST_CONFLICT"});

        // Editing/certifying the publication must not destroy its original creation identity.
        await prisma.publication.update({where: {id}, data: {content: "教师修订", revision: 2, latestScreenBindingId: null}});
        const replay = await createScreenPublication({screenBinding, input});
        assert.equal(replay.id, id);
        assert.equal(replay.content, "教师修订");
        assert.equal(replay.revision, 2);
        assert.deepEqual(await lookup(), receipt);

        const secondScreen = await prisma.classroomScreenBinding.create({data: {
            schoolId: school.id, administrativeClassId: workspace.id, name: "另一大屏", tokenHash: tokenHash(foreignToken), createdByAccountId: account.id,
        }});
        const secondBinding = {...secondScreen, administrativeClass: screenBinding.administrativeClass};
        await assert.rejects(lookup(secondBinding), {code: "SCREEN_PUBLICATION_RECEIPT_NOT_FOUND"});
        const other = await createScreenPublication({screenBinding: secondBinding, input});
        assert.equal((await lookup(secondBinding)).publicationId, other.id);
        assert.equal((await lookup()).publicationId, id);

        const roomTwo = await prisma.workspace.create({data: {
            termId: term.id, code: "C2", name: "换绑目标", type: "ADMIN_CLASS",
            subjectRules: {create: {subjectId: subject.id, deliveryMode: "ADMIN_CLASS"}},
        }, include: {subjectRules: true}});
        // Older KV processes still write CREATED revisions without the receipt scope.
        const legacyRequestId = randomUUID();
        const legacy = await prisma.$transaction(async tx => {
            const original = await tx.publicationRevision.findFirstOrThrow({
                where: {publicationId: id, action: "CREATED"}, select: {snapshot: true},
            });
            const {creationScreenScope, ...legacySnapshot} = original.snapshot;
            void creationScreenScope;
            const row = await tx.publication.create({data: {
                creationScreenBindingId: screen.id, creationRequestId: legacyRequestId,
                type: "ASSIGNMENT", subjectId: subject.id, content: "兼容测试作业", status: "PUBLISHED",
                boardDate: new Date(input.boardDate),
                targets: {create: {workspaceId: workspace.id}},
            }});
            await tx.publicationRevision.create({data: {
                publicationId: row.id, revision: row.revision, action: "CREATED", actorType: "CLASSROOM_SCREEN",
                screenBindingId: screen.id, snapshot: {...legacySnapshot, content: row.content},
            }});
            return row;
        });
        assert.deepEqual(await lookup(screenBinding, legacyRequestId), {
            ...receipt, clientRequestId: legacyRequestId, publicationId: legacy.id,
        });
        const moved = await prisma.classroomScreenBinding.update({where: {id: screen.id},
            data: {administrativeClassId: roomTwo.id}});
        await assert.rejects(lookup({...moved, administrativeClass: roomTwo}), {code: "SCREEN_PUBLICATION_RECEIPT_NOT_FOUND"});
        await assert.rejects(lookup({...moved, administrativeClass: roomTwo}, legacyRequestId),
            {code: "SCREEN_PUBLICATION_RECEIPT_NOT_FOUND"});
        await prisma.classroomScreenBinding.update({where: {id: screen.id}, data: {administrativeClassId: workspace.id}});
        assert.notEqual(other.id, id);

        // A failed transaction does not reserve the key: explicit duplicate confirmation can retry it.
        const retryInput = {...input, clientRequestId: randomUUID(), allowDuplicate: false};
        await assert.rejects(createScreenPublication({screenBinding, input: retryInput}), {code: "DUPLICATE_ASSIGNMENT_SUSPECTED"});
        await assert.rejects(lookup(screenBinding, retryInput.clientRequestId), {code: "SCREEN_PUBLICATION_RECEIPT_NOT_FOUND"});
        const confirmed = await createScreenPublication({screenBinding, input: {...retryInput, allowDuplicate: true}});
        assert.ok(confirmed.id);

        await verifyScreenBoardCopy(t, {prisma, account, school, term, subject, workspace});

        // Hold an older request outside KV until the retry commits its terminal refusal and the competing work disappears.
        const {default: router} = await import("../routes/v2/classroom-screens.js");
        const {default: errorHandler} = await import("../middleware/errorHandler.js");
        const app = express();
        app.use(express.json(), router, errorHandler);
        const server = app.listen(0, "127.0.0.1");
        await once(server, "listening");
        const base = `http://127.0.0.1:${server.address().port}`;
        const http = async (path, options = {}) => {
            const {body, terminal = false, token = suffix} = options;
            const response = await fetch(base + path, {
                method: body ? "POST" : "GET",
                headers: {"X-Classworks-Screen-Token": token,
                    ...(body ? {"Content-Type": "application/json"} : {}),
                    ...(terminal ? {"X-Classworks-Publication-Terminality": "1"} : {})},
                body: body ? JSON.stringify(body) : undefined,
            });
            return {status: response.status, cache: response.headers.get("cache-control"), ...(await response.json())};
        };
        const raceInput = {...input, clientRequestId: randomUUID(), boardDate: "2099-01-02", allowDuplicate: false,
            contentJson: {optionalContent: "选做第 8 题"}};
        const receiptPath = `/publication-requests/${raceInput.clientRequestId}`;
        const post = (body, terminal = true) => http("/publications", {body, terminal});
        let releaseFirst;
        const waiting = new Promise(resolve => { releaseFirst = resolve; });
        const delayedOriginal = waiting.then(() => post(raceInput));
        try {
            assert.equal((await http(receiptPath)).status, 404);
            const competing = await post({...raceInput, clientRequestId: randomUUID()});
            assert.equal(competing.status, 201);
            const terminal = await post(raceInput);
            assert.equal(terminal.status, 409);
            assert.equal(terminal.code, "SCREEN_PUBLICATION_DUPLICATE_FINAL");
            const terminalReceipt = await http(receiptPath);
            assert.equal(terminalReceipt.status, 200);
            assert.equal(terminalReceipt.cache, "no-store");
            assert.deepEqual(terminalReceipt.data, {clientRequestId: raceInput.clientRequestId,
                bindingId: screen.id, schoolId: school.id, termId: term.id, administrativeClassId: workspace.id,
                boardDate: raceInput.boardDate, subjectId: subject.id, targetWorkspaceId: workspace.id,
                rejectionCode: "DUPLICATE_ASSIGNMENT_SUSPECTED"});
            const session = await http("/session");
            assert.equal(session.data.publicationReceiptLookup, true);
            assert.equal(session.data.publicationTerminalRejection, true);
            assert.equal((await http(receiptPath, {token: foreignToken})).status, 404);
            assert.equal((await post({...raceInput, contentJson: {optionalContent: "选做第 9 题"}})).code,
                "PUBLICATION_REQUEST_CONFLICT");

            await prisma.publication.update({where: {id: competing.data.id}, data: {status: "WITHDRAWN"}});
            releaseFirst();
            assert.equal((await delayedOriginal).code, "SCREEN_PUBLICATION_DUPLICATE_FINAL");
            assert.equal((await post({...raceInput, allowDuplicate: true}, false)).code, "SCREEN_PUBLICATION_DUPLICATE_FINAL");
            assert.deepEqual(await http(receiptPath), terminalReceipt);
            // An older KV writer can miss the receipt lookup during a rolling restart.
            await assert.rejects(prisma.$executeRaw`INSERT INTO "Publication" (id, "creationScreenBindingId", "creationRequestId",
                type, content) VALUES (${randomUUID()}, ${screen.id}, ${raceInput.clientRequestId}, 'ASSIGNMENT', ${raceInput.content})`,
            {code: "P2010", message: /Code: `23514`\. Message: `Classroom publication request already refused`/});
            assert.equal(await prisma.publication.count({where: {creationScreenBindingId: screen.id,
                creationRequestId: raceInput.clientRequestId}}), 0);

            // Intentional new work remains possible under a fresh ID and the response is still the accepted contract.
            const newInput = {...raceInput, clientRequestId: randomUUID()};
            const accepted = await post(newInput);
            assert.equal(accepted.status, 201);
            assert.equal((await http(`/publication-requests/${newInput.clientRequestId}`)).data.publicationId, accepted.data.id);
            const subjectRule = {administrativeClassId_subjectId: {administrativeClassId: workspace.id, subjectId: subject.id}};
            await prisma.administrativeClassSubject.update({where: subjectRule, data: {deliveryMode: "COURSE_GROUP"}});
            assert.equal((await http(receiptPath)).status, 404);
            await prisma.administrativeClassSubject.update({where: subjectRule, data: {deliveryMode: "ADMIN_CLASS"}});
            await prisma.classroomScreenBinding.update({where: {id: screen.id}, data: {administrativeClassId: roomTwo.id}});
            assert.equal((await http(receiptPath)).status, 404);
            await prisma.classroomScreenBinding.update({where: {id: screen.id},
                data: {administrativeClassId: workspace.id, isActive: false}});
            assert.equal((await http(receiptPath)).status, 401);
        } finally {
            releaseFirst();
            await delayedOriginal.catch(() => {});
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
    } finally {
        if (school) {
            const subjects = await prisma.subject.findMany({where: {schoolId: school.id}, select: {id: true}});
            const publications = await prisma.publication.findMany({where: {subjectId: {in: subjects.map((item) => item.id)}}, select: {id: true}});
            const ids = publications.map((item) => item.id);
            await prisma.publicationRevision.deleteMany({where: {publicationId: {in: ids}}});
            await prisma.publicationTarget.deleteMany({where: {publicationId: {in: ids}}});
            await prisma.publication.deleteMany({where: {id: {in: ids}}});
            await prisma.classroomScreenBinding.deleteMany({where: {schoolId: school.id}});
            await prisma.administrativeClassSubject.deleteMany({where: {subjectId: {in: subjects.map((item) => item.id)}}});
            await prisma.workspace.deleteMany({where: {term: {schoolId: school.id}}});
            await prisma.subject.deleteMany({where: {schoolId: school.id}});
            await prisma.academicTerm.deleteMany({where: {schoolId: school.id}});
            await prisma.school.delete({where: {id: school.id}});
        }
        if (account) await prisma.account.delete({where: {id: account.id}});
        await prisma.$disconnect();
    }
});
