import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {verifyScreenBoardCopy} from "./helpers/screenBoardCopyDatabase.js";

import express from "express";
import {Client} from "pg";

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
            assert.deepEqual(await http(receiptPath), terminalReceipt);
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

async function waitForLockWaiter(prisma, blockerPid) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const [waiter] = await prisma.$queryRaw`SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))`;
        if (waiter) return waiter.pid;
        await delay(25);
    }
    return null;
}

test("screen creation and concurrent changes to class subject rules serialize in both orders", {
    skip: process.env.RUN_DATABASE_TESTS !== "true",
}, async () => {
    const {prisma} = await import("../utils/prisma.js");
    const {authenticateClassroomScreen} = await import("../services/classroomScreenService.js");
    const {getClassSubjectRules, previewClassSubjectRules, saveClassSubjectRules} =
        await import("../services/classSubjectRulesService.js");
    const {createScreenPublication, getScreenPublicationReceipt} = await import("../services/publicationService.js");

    const token = randomUUID();
    const lock = new Client({connectionString: process.env.DATABASE_URL});
    const pending = [];
    const start = operation => {
        pending.push(operation);
        operation.catch(() => {});
        return operation;
    };
    let school;
    let account;
    let screen;
    try {
        account = await prisma.account.create({data: {provider: "integration-test", providerId: token}});
        school = await prisma.school.create({data: {code: `DESTINATION-${token}`, name: "作业去向回归学校"}});
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "OWNER"}});
        const term = await prisma.academicTerm.create({data: {
            schoolId: school.id, name: "测试学期", academicYear: 2099, semester: 1, status: "ACTIVE",
        }});
        const grade = await prisma.grade.create({data: {termId: term.id, code: "G1", name: "高一"}});
        const subject = await prisma.subject.create({data: {schoolId: school.id, code: "physics", name: "物理"}});
        const room = await prisma.workspace.create({data: {
            termId: term.id, gradeId: grade.id, code: "C1", name: "测试行政班", type: "ADMIN_CLASS",
            subjectRules: {create: {subjectId: subject.id, deliveryMode: "ADMIN_CLASS"}},
        }});
        const group = await prisma.workspace.create({data: {
            termId: term.id, gradeId: grade.id, subjectId: subject.id, code: "P1", name: "物理走班 A 组",
            type: "COURSE_GROUP", sourceClasses: {create: {administrativeClassId: room.id}},
        }});
        screen = await prisma.classroomScreenBinding.create({data: {
            schoolId: school.id, administrativeClassId: room.id, name: "测试大屏",
            tokenHash: createHash("sha256").update(token).digest("hex"), createdByAccountId: account.id, lastUsedAt: new Date(),
        }});
        const screenBinding = await authenticateClassroomScreen(token);
        const input = {
            clientRequestId: randomUUID(), targetWorkspaceIds: [room.id], subjectId: subject.id,
            content: "请按新的物理走班安排提交。", boardDate: "2099-01-01", publishAt: "2099-01-01T08:00:00.000Z",
        };
        const management = {managerAccountId: account.id, schoolId: school.id, classId: room.id, termId: term.id};
        const current = await getClassSubjectRules(management);
        const draft = {termId: term.id, baselineVersion: current.version, editArchived: false,
            rows: [{subjectId: subject.id, mode: "COURSE_GROUP", compulsory: false}]};
        const preview = await previewClassSubjectRules({...management, input: draft});
        assert.equal(preview.canApply, true);

        await lock.connect();
        await lock.query("BEGIN");
        const lockKey = JSON.stringify([screen.id, input.clientRequestId]);
        const {rows: [{pid: lockerPid}]} = await lock.query(
            "SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
        const oldPublication = start(createScreenPublication({screenBinding, input, terminalDuplicateRejection: true}));
        assert.ok(await waitForLockWaiter(prisma, lockerPid), "原作业请求应当等待所持有的请求锁");

        const saved = await saveClassSubjectRules({...management, input: {...draft, requestId: randomUUID(),
            previewVersion: preview.version, confirmedSourceIds: [], confirmClear: false}});
        assert.equal(saved.state, "APPLIED");
        await lock.query("COMMIT");

        await assert.rejects(oldPublication, error => error.code === "PUBLICATION_VALIDATION_FAILED" &&
            error.details?.errors.some(item => item.code === "COURSE_GROUP_TARGET_REQUIRED"));
        const publicationFilter = {creationScreenBindingId: screen.id};
        assert.equal(await prisma.publication.count({where: publicationFilter}), 0);
        assert.equal(await prisma.publicationRevision.count({where: {screenBindingId: screen.id}}), 0);

        const updatedBinding = await authenticateClassroomScreen(token);
        await assert.rejects(getScreenPublicationReceipt({screenBinding: updatedBinding, clientRequestId: input.clientRequestId}),
            {code: "SCREEN_PUBLICATION_RECEIPT_NOT_FOUND"});
        const groupInput = {...input, clientRequestId: randomUUID(), targetWorkspaceIds: [group.id]};
        const created = await createScreenPublication({screenBinding: updatedBinding, input: groupInput});
        assert.deepEqual(created.targets.map(target => target.workspaceId), [group.id]);
        assert.equal((await createScreenPublication({screenBinding: updatedBinding, input: groupInput})).id, created.id);
        const receipt = await getScreenPublicationReceipt({screenBinding: updatedBinding, clientRequestId: groupInput.clientRequestId});
        assert.equal(receipt.publicationId, created.id);
        assert.equal(receipt.targetWorkspaceId, group.id);
        assert.equal(await prisma.publication.count({where: publicationFilter}), 1);
        assert.equal(await prisma.publicationRevision.count({where: {screenBindingId: screen.id}}), 1);

        const restoreDraft = {...draft, baselineVersion: saved.current.version,
            rows: [{subjectId: subject.id, mode: "ADMIN_CLASS", compulsory: false}]};
        const restorePreview = await previewClassSubjectRules({...management, input: restoreDraft});
        assert.equal(restorePreview.canApply, true);
        const earlierInput = {...groupInput, clientRequestId: randomUUID(), boardDate: "2099-01-02"};
        await lock.query("BEGIN");
        const boardLockKey = JSON.stringify(["assignment-board", group.id, new Date(earlierInput.boardDate).toISOString()]);
        await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [boardLockKey]);
        const earlierPublication = start(createScreenPublication({screenBinding: updatedBinding, input: earlierInput}));
        const publisherPid = await waitForLockWaiter(prisma, lockerPid);
        assert.ok(publisherPid, "走班作业应当先取得学校锁，再等待当天板面锁");

        const ruleRestore = start(saveClassSubjectRules({...management, input: {...restoreDraft, requestId: randomUUID(),
            previewVersion: restorePreview.version, confirmedSourceIds: [group.id], confirmClear: false}}));
        assert.ok(await waitForLockWaiter(prisma, publisherPid), "规则变更应等待先取得学校锁的作业发布");
        await lock.query("COMMIT");

        const earlier = await earlierPublication;
        assert.deepEqual(earlier.targets.map(target => target.workspaceId), [group.id]);
        assert.equal((await ruleRestore).state, "APPLIED");
        assert.equal(await prisma.publication.count({where: {...publicationFilter, creationRequestId: earlierInput.clientRequestId}}), 1);
        assert.equal(await prisma.publicationRevision.count({where: {publicationId: earlier.id}}), 1);
        const restoredBinding = await authenticateClassroomScreen(token);
        assert.deepEqual(await getScreenPublicationReceipt({screenBinding: restoredBinding, clientRequestId: earlierInput.clientRequestId}), {
            ...receipt, clientRequestId: earlierInput.clientRequestId, publicationId: earlier.id, boardDate: earlierInput.boardDate,
        });
    } finally {
        await lock.end();
        await Promise.allSettled(pending);
        if (screen) await prisma.publication.deleteMany({where: {creationScreenBindingId: screen.id}});
        if (school) await prisma.school.delete({where: {id: school.id}});
        if (account) await prisma.account.delete({where: {id: account.id}});
        await prisma.$disconnect();
    }
});
