import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import express from "express";

export async function verifyScreenBoardCopy(t, {prisma, account, school, term, subject, workspace}) {
    const {default: router} = await import("../../routes/v2/classroom-screens.js");
    const {default: errorHandler} = await import("../../middleware/errorHandler.js");
    const {createPublication} = await import("../../services/publicationService.js");
    const app = express();
    const prefix = "/api/v2/classroom-screens";
    app.use(express.json());
    app.use(prefix, router, errorHandler);
    const server = await new Promise(resolve => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    async function bind(name) {
        const token = randomUUID();
        await prisma.classroomScreenBinding.create({data: {
            schoolId: school.id, administrativeClassId: workspace.id, name, createdByAccountId: account.id,
            tokenHash: createHash("sha256").update(token).digest("hex"), lastUsedAt: new Date(),
        }});
        return token;
    }
    const day = date => new Date(`${date}T00:00:00Z`);
    const publishAt = day("2026-03-01");
    const seed = async (boardDate, rows, workspaceIds = [workspace.id]) => {
        const inputs = rows.map((row, index) => ({id: randomUUID(), type: "ASSIGNMENT", status: "PUBLISHED",
            boardDate: day(boardDate), publishAt: new Date(publishAt.getTime() + index), subjectId: subject.id, ...row}));
        await prisma.publication.createMany({data: inputs});
        const targets = inputs.flatMap(({id}) => workspaceIds.map(workspaceId => ({publicationId: id, workspaceId})));
        await prisma.publicationTarget.createMany({data: targets});
        return inputs;
    };
    const targetRows = boardDate => prisma.publication.findMany({where: {boardDate: day(boardDate),
        targets: {some: {workspace: {termId: term.id}}}}, orderBy: {title: "asc"}});
    const post = async (token, endpoint, body) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${prefix}${endpoint}`, {method: "POST",
            signal: AbortSignal.timeout(19000), headers: {"Content-Type": "application/json", "X-Classworks-Screen-Token": token},
            body: JSON.stringify(body)});
        return {status: response.status, body: await response.json()};
    };
    const copy = (token, sourceBoardDate, targetBoardDate) => post(token, "/board/copy", {sourceBoardDate, targetBoardDate});
    const counts = ({status, body}) => [status, body.data?.createdCount ?? null, body.data?.skippedCount ?? null];
    try {
        const [front, rear] = await Promise.all([bind("复制前屏"), bind("复制后屏")]);
        await t.test("a normalized middle duplicate is skipped and all other assignments commit with their original count shape", async () => {
            await seed("2026-04-01", [
                {title: "01 代数", content: "代数练习第一页。", contentJson: {preparation: {date: "2026-04-01", text: "直尺"}}},
                {title: "02 竞赛", content: "完成 竞赛作业。Ａ"},
                {title: "03 几何", content: "用直尺画三角形。"},
            ]);
            await seed("2026-04-02", [{title: "02  竞赛", content: "完成  竞赛作业。a"}]);
            const result = await copy(front, "2026-04-01", "2026-04-02");
            assert.deepEqual(counts(result), [201, 2, 1]);
            assert.deepEqual(result.body.data.created.map(({title}) => title), ["01 代数", "03 几何"]);
            assert.equal(result.body.data.sourceBoardDate, "2026-04-01");
            assert.equal(result.body.data.targetBoardDate, "2026-04-02");
            assert.ok(result.body.data.created.every(item => item.isCertified === false && item.latestActorType === "CLASSROOM_SCREEN"
                && item.dueAt === null && item.expiresAt === null && item.targets[0].workspaceId === workspace.id));
            assert.ok(!result.body.data.created[0].contentJson?.preparation);
            const revisionIds = result.body.data.created.map(item => item.id);
            assert.equal(await prisma.publicationRevision.count({where: {publicationId: {in: revisionIds}, action: "CREATED", revision: 1}}), 2);
            const before = (await targetRows("2026-04-02")).map(item => item.id);
            assert.deepEqual(counts(await copy(front, "2026-04-01", "2026-04-02")), [201, 0, 3]);
            assert.deepEqual((await targetRows("2026-04-02")).map(item => item.id), before);
        });

        await t.test("an invalid late source leaves the target untouched", async () => {
            await seed("2026-04-03", [{title: "正常作业", content: "完成代数练习"}, {title: null, content: ""}]);
            const reply = await copy(front, "2026-04-03", "2026-04-04");
            assert.equal(reply.status, 422);
            assert.equal(reply.body.code, "PUBLICATION_VALIDATION_FAILED");
            assert.deepEqual(await targetRows("2026-04-04"), []);
        });

        await t.test("an exact existing subjectless legacy row can be skipped without creating another invalid row", async () => {
            const legacy = {subjectId: null, title: "历史无科目作业", content: "完成旧练习。"};
            await seed("2026-04-13", [legacy, {title: "正常有科目作业", content: "按原科目录入"}]);
            const [existing] = await seed("2026-04-14", [legacy]);
            // Clean up this raw legacy fixture, which has no subject by design.
            try {
                assert.deepEqual(counts(await copy(front, "2026-04-13", "2026-04-14")), [201, 1, 1]);
                assert.equal((await targetRows("2026-04-14")).find(item => !item.subjectId).id, existing.id);
            } finally {
                await prisma.publication.deleteMany({where: {subjectId: null, title: legacy.title,
                    targets: {some: {workspaceId: workspace.id}}}});
            }
        });

        await t.test("a database failure after the first write rolls back the entire copy and its revisions", async () => {
            const database = new URL(process.env.DATABASE_URL);
            assert.ok(["localhost", "127.0.0.1"].includes(database.hostname));
            assert.match(database.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
            await seed("2026-04-11", [{title: "先写入的合成作业", content: "整批失败回滚第一条"},
                {title: "isolated-board-copy-revision-failure", content: "整批失败回滚第二条"}]);
            await prisma.$executeRaw`ALTER TABLE "PublicationRevision" ADD CONSTRAINT "test_board_copy_revision_failure"
                CHECK (snapshot->>'title' IS DISTINCT FROM 'isolated-board-copy-revision-failure') NOT VALID`;
            try {
                const result = await copy(front, "2026-04-11", "2026-04-12");
                assert.equal(result.status, 500);
                assert.deepEqual(await targetRows("2026-04-12"), []);
                const [{count}] = await prisma.$queryRaw`SELECT count(*)::int AS count FROM "PublicationRevision"
                    WHERE snapshot->>'boardDate' = '2026-04-12'`;
                assert.equal(count, 0);
            } finally {
                await prisma.$executeRaw`ALTER TABLE "PublicationRevision" DROP CONSTRAINT "test_board_copy_revision_failure"`;
            }
            assert.deepEqual(counts(await copy(front, "2026-04-11", "2026-04-12")), [201, 2, 0]);
        });

        await t.test("simultaneous copies from two screens and direct publishing agree on one target board", async () => {
            const requests = [front, rear].map(token => copy(token, "2026-04-01", "2026-04-05"));
            const completed = (await Promise.all(requests)).map(counts).sort((a, b) => a[1] - b[1]);
            assert.deepEqual(completed, [[201, 0, 3], [201, 3, 0]]);
            assert.equal((await targetRows("2026-04-05")).length, 3);

            await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "OWNER"}});
            const directInput = {type: "ASSIGNMENT", status: "PUBLISHED", subjectId: subject.id, title: "01 代数", content: "代数练习第一页。",
                boardDate: "2026-04-06", targetWorkspaceIds: [workspace.id]};
            const [batch, teacher] = await Promise.allSettled([copy(rear, "2026-04-01", "2026-04-06"),
                createPublication({accountId: account.id, input: directInput})]);
            assert.equal(batch.status, "fulfilled");
            if (teacher.status === "fulfilled") assert.deepEqual(counts(batch.value), [201, 2, 1]);
            else {
                assert.equal(teacher.reason.code, "DUPLICATE_ASSIGNMENT_SUSPECTED");
                assert.deepEqual(counts(batch.value), [201, 3, 0]);
            }
            assert.equal((await targetRows("2026-04-06")).length, 3);
        });

        await t.test("101 source rows are rejected before writing and exactly 100 can be copied", async () => {
            const source = await seed("2026-04-07", Array.from({length: 101}, (_, index) => (
                {title: `课堂练习 ${index + 1}`, content: `完成课堂练习 ${index + 1}`})));
            const reply = await copy(front, "2026-04-07", "2026-04-08");
            assert.equal(reply.status, 422);
            assert.equal(reply.body.code, "BOARD_DATE_COPY_LIMIT_EXCEEDED");
            assert.deepEqual(reply.body.details, {limit: 100, minimumCount: 101});
            assert.deepEqual(await targetRows("2026-04-08"), []);
            await prisma.publication.delete({where: {id: source.at(-1).id}});
            assert.deepEqual(counts(await copy(front, "2026-04-07", "2026-04-08")), [201, 100, 0]);
            assert.equal((await targetRows("2026-04-08")).length, 100);
            assert.deepEqual(counts(await copy(front, "2026-04-07", "2026-04-08")), [201, 0, 100]);
        });

        await t.test("copy limit includes every accessible course group delivery", async () => {
            const course = await prisma.subject.create({data: {schoolId: school.id, code: "physics", name: "物理"}});
            await prisma.administrativeClassSubject.create({data: {administrativeClassId: workspace.id, subjectId: course.id,
                deliveryMode: "COURSE_GROUP"}});
            const groups = await Promise.all(["A", "B"].map(code => prisma.workspace.create({data: {termId: term.id,
                type: "COURSE_GROUP", code, name: `物理 ${code}`, subjectId: course.id,
                sourceClasses: {create: {administrativeClassId: workspace.id}}}})));
            await seed("2026-04-09", Array.from({length: 51}, (_, index) => ({subjectId: course.id,
                content: `完成走班实验 ${index + 1}`})), groups.map(item => item.id));
            const result = await copy(rear, "2026-04-09", "2026-04-10");
            assert.equal(result.status, 422);
            assert.equal(result.body.code, "BOARD_DATE_COPY_LIMIT_EXCEEDED");
            assert.deepEqual(result.body.details, {limit: 100, minimumCount: 102});
            assert.deepEqual(await targetRows("2026-04-10"), []);

            const [assignment] = await seed("2026-04-15", [{subjectId: course.id, content: "并发变更走班目标"}], [groups[0].id]);
            let pending;
            await prisma.$transaction(async tx => {
                const lock = JSON.stringify(["assignment-board", groups[0].id, day("2026-04-16").toISOString()]);
                await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
                pending = copy(front, "2026-04-15", "2026-04-16");
                for (let attempt = 0; ; attempt++) {
                    const [{waiting}] = await tx.$queryRaw`SELECT EXISTS (SELECT 1 FROM pg_locks
                        WHERE locktype = 'advisory' AND NOT granted
                        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS waiting`;
                    if (waiting) break;
                    assert.ok(attempt < 100, "copy waited for the first reviewed destination");
                    await delay(20);
                }
                await tx.publicationTarget.create({data: {publicationId: assignment.id, workspaceId: groups[1].id}});
            });
            const changed = await pending;
            assert.equal(changed.status, 409);
            assert.equal(changed.body.code, "BOARD_DATE_COPY_SOURCE_CHANGED");
            assert.deepEqual(await targetRows("2026-04-16"), []);
            assert.deepEqual(counts(await copy(front, "2026-04-15", "2026-04-16")), [201, 2, 0]);
        });

        await t.test("distinct math operators, ranges, and optional content all copy while repeated copy tracks source provenance", async () => {
            await seed("2026-04-17", [
                {title: "计算A", content: "计算 2+3"},
                {title: "计算B", content: "计算 2−3"},
                {title: "练习A", content: "完成练习 1-3"},
                {title: "练习B", content: "完成练习 13"},
                {title: "选做同题", content: "完成第 5 题", contentJson: {optionalContent: "选做 A"}},
                {title: "选做同题", content: "完成第 5 题", contentJson: {optionalContent: "选做 B"}},
            ]);
            const first = await copy(front, "2026-04-17", "2026-04-18");
            assert.deepEqual(counts(first), [201, 6, 0]);
            const targetBeforeEdit = await targetRows("2026-04-18");
            assert.equal(targetBeforeEdit.length, 6);
            // Editing a copied item on the target date must not cause the same source item to be copied a second time.
            await prisma.publication.update({
                where: {id: targetBeforeEdit[0].id},
                data: {content: "计算 2+3（已加订正）"},
            });
            assert.deepEqual(counts(await copy(front, "2026-04-17", "2026-04-18")), [201, 0, 6]);
            assert.equal((await targetRows("2026-04-18")).length, 6);
        });
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}
