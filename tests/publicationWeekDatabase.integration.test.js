import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import express from "express";

function assertIsolatedDatabase() {
    const url = new URL(process.env.DATABASE_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    assert.match(url.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
}

test("weekly feeds preserve scope and visibility, paginate ties, and include earlier board dates due this week", {skip: process.env.RUN_DATABASE_TESTS !== "true", timeout: 60000}, async t => {
    assertIsolatedDatabase();
    const {prisma} = await import("../utils/prisma.js");
    const {listPublishedFeed} = await import("../services/publicationService.js");
    const suffix = randomUUID();
    const now = new Date("2099-09-10T00:00:00Z");
    const school = await prisma.school.create({data: {code: "WEEK-" + suffix, name: "一周查询测试"}});
    const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: "测试学期", academicYear: 2099, semester: 1, status: "ACTIVE"}});
    const subject = await prisma.subject.create({data: {schoolId: school.id, code: "math", name: "数学"}});
    const workspaces = await Promise.all(["A", "B"].map(code => prisma.workspace.create({data: {termId: term.id, code, name: code, type: "ADMIN_CLASS"}})));
    const ids = [];
    t.after(async () => {
        await prisma.publication.deleteMany({where: {id: {in: ids}}});
        await prisma.workspace.deleteMany({where: {termId: term.id}});
        await prisma.subject.delete({where: {id: subject.id}});
        await prisma.academicTerm.delete({where: {id: term.id}});
        await prisma.school.delete({where: {id: school.id}});
        await prisma.$disconnect();
    });
    async function seed(name, data = {}, workspace = workspaces[0]) {
        const item = await prisma.publication.create({data: {
            id: suffix + name, subjectId: subject.id, type: "ASSIGNMENT", status: "PUBLISHED", title: name, content: `测试作业 ${name}`,
            boardDate: new Date("2099-09-07T00:00:00Z"), publishAt: new Date("2099-09-01T00:00:00Z"), updatedAt: now,
            ...data, targets: {create: {workspaceId: workspace.id}},
        }});
        ids.push(item.id); return item;
    }
    const first = await seed("a"), second = await seed("b");
    const marker = await seed("marker", {title: "今日无作业", content: "本日该科目无作业。", contentJson: {kind: "NO_HOMEWORK", version: 1}});
    const early = await seed("early-board", {boardDate: new Date("2099-09-01T00:00:00Z"), dueAt: new Date("2099-09-06T16:00:00Z")});
    const last = await seed("last-due", {boardDate: new Date("2099-09-01T00:00:00Z"), dueAt: new Date("2099-09-13T15:59:59Z")});
    await seed("next-week", {boardDate: new Date("2099-09-14T00:00:00Z"), dueAt: new Date("2099-09-13T16:00:00Z")});
    await seed("previous-due", {boardDate: new Date("2099-09-01T00:00:00Z"), dueAt: new Date("2099-09-06T15:59:59Z")});
    await seed("draft", {status: "DRAFT"}); await seed("withdrawn", {status: "WITHDRAWN"});
    await seed("future", {publishAt: new Date("2099-09-11T00:00:00Z")});
    await seed("other", {}, workspaces[1]); await seed("notice", {type: "NOTICE"});
    const query = {workspaceIds: [workspaces[0].id], weekStart: "2099-09-07", now};
    const board = await listPublishedFeed({...query, weekView: "board", limit: 1});
    assert.equal(board.total, 3); assert.equal(board.weekStart, query.weekStart); assert.equal(board.weekView, "board");
    assert.deepEqual(board.items.map(x => x.id), [first.id]);
    assert.deepEqual((await listPublishedFeed({...query, limit: 1, skip: 1})).items.map(x => x.id), [second.id]);
    assert.equal((await listPublishedFeed({...query, limit: 1, skip: 2})).items[0].contentJson.kind, "NO_HOMEWORK");
    const due = await listPublishedFeed({...query, weekView: "due"});
    assert.deepEqual(new Set(due.items.map(x => x.id)), new Set([early.id, last.id]));
    assert.equal(due.total, 2);
    const daily = await listPublishedFeed({workspaceIds: query.workspaceIds, boardDate: "2099-09-07", now});
    assert.equal(daily.weekStart, undefined); assert.equal(daily.items.length, 4);
    assert.ok(daily.items.some(x => x.id === marker.id));
    await t.test("daily cursor feeds include every active notice despite edits and withdrawal before the cursor", async () => {
        const expected = [];
        for (let i = 0; i < 105; i++) {
            const row = await seed(`page-${String(i).padStart(3, "0")}`, {type: "NOTICE", subjectId: null,
                priority: i === 104 ? "URGENT" : "NORMAL", expiresAt: new Date(now.getTime() + 3600000)}, workspaces[1]);
            expected.push(row.id);
        }
        await seed("page-expired", {type: "NOTICE", expiresAt: now}, workspaces[1]);
        await seed("page-future", {type: "NOTICE", publishAt: new Date(now.getTime() + 1000)}, workspaces[1]);
        const params = {workspaceIds: [workspaces[1].id], boardDate: "2099-09-09", now, limit: 50};
        const first = await listPublishedFeed({...params, afterId: ""});
        assert.equal(first.items.length, 50);
        assert.equal(first.total, 105);
        await prisma.publication.update({where: {id: expected[0]}, data: {status: "WITHDRAWN"}});
        await prisma.publication.update({where: {id: expected[80]}, data: {publishAt: new Date(now.getTime() - 1000), content: "分页期间修改"}});
        const second = await listPublishedFeed({...params, afterId: first.nextAfterId});
        const third = await listPublishedFeed({...params, afterId: second.nextAfterId});
        assert.equal(third.nextAfterId, null);
        const all = [...first.items, ...second.items, ...third.items];
        assert.deepEqual(all.map(row => row.id), expected);
        assert.equal(all.at(-1).priority, "URGENT");
        assert.equal(all.find(row => row.id === expected[80]).content, "分页期间修改");
        await assert.rejects(listPublishedFeed({...params, afterId: []}), {code: "INVALID_FEED_CURSOR"});
    });
    await prisma.workspace.update({where: {id: workspaces[0].id}, data: {isActive: false}});
    await assert.rejects(listPublishedFeed(query), error => error.code === "WORKSPACE_NOT_FOUND");
    await prisma.workspace.update({where: {id: workspaces[0].id}, data: {isActive: true}});
    await prisma.academicTerm.update({where: {id: term.id}, data: {status: "ARCHIVED"}});
    await assert.rejects(listPublishedFeed(query), error => error.code === "TERM_NOT_ACTIVE");
});

test("the authenticated classroom feed includes every linked teaching group while the public feed keeps its limit", {
    skip: process.env.RUN_DATABASE_TESTS !== "true", timeout: 60000,
}, async t => {
    assertIsolatedDatabase();
    const {prisma} = await import("../utils/prisma.js");
    const {default: classroomScreens} = await import("../routes/v2/classroom-screens.js");
    const {default: publications} = await import("../routes/v2/publications.js");
    const {default: errorHandler} = await import("../middleware/errorHandler.js");

    const token = randomUUID();
    const boardDate = "2099-09-07";
    const publicationIds = [];
    let school, account, server;
    t.after(async () => {
        if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await prisma.publication.deleteMany({where: {id: {in: publicationIds}}});
        if (school) await prisma.school.delete({where: {id: school.id}});
        if (account) await prisma.account.delete({where: {id: account.id}});
        await prisma.$disconnect();
    });

    account = await prisma.account.create({data: {provider: "integration-test", providerId: token}});
    school = await prisma.school.create({data: {code: `FEED-${token}`, name: "大屏作业板回归学校"}});
    const term = await prisma.academicTerm.create({data: {
        schoolId: school.id, name: "测试学期", academicYear: 2099, semester: 1, status: "ACTIVE",
    }});
    const grade = await prisma.grade.create({data: {termId: term.id, code: "G1", name: "高一"}});
    const subject = await prisma.subject.create({data: {schoolId: school.id, code: "physics", name: "物理"}});
    const room = await prisma.workspace.create({data: {
        termId: term.id, gradeId: grade.id, code: "C1", name: "测试行政班", type: "ADMIN_CLASS",
        subjectRules: {create: {subjectId: subject.id, deliveryMode: "COURSE_GROUP"}},
    }});
    const groups = await prisma.workspace.createManyAndReturn({data: Array.from({length: 37}, (_, index) => ({
        termId: term.id, gradeId: grade.id, subjectId: subject.id, code: `P${index}`, name: `物理走班 ${index}`,
        type: "COURSE_GROUP", isActive: false,
    }))});
    const unlinked = groups.pop();
    await prisma.workspaceSourceClass.createMany({data: groups.map(group => ({workspaceId: group.id, administrativeClassId: room.id}))});
    await prisma.workspace.update({where: {id: unlinked.id}, data: {isActive: true}});
    await prisma.classroomScreenBinding.create({data: {
        schoolId: school.id, administrativeClassId: room.id, name: "测试大屏", createdByAccountId: account.id,
        tokenHash: createHash("sha256").update(token).digest("hex"), lastUsedAt: new Date(),
    }});

    async function seed(name, workspaceIds, fields = {}) {
        const id = `${token}-${name}`;
        await prisma.publication.create({data: {
            id, type: "ASSIGNMENT", status: "PUBLISHED", subjectId: subject.id, content: `课后作业 ${name}`,
            boardDate: new Date(boardDate), publishAt: new Date("2000-01-01T00:00:00Z"), ...fields,
            targets: {create: workspaceIds.map(workspaceId => ({workspaceId}))},
        }});
        publicationIds.push(id);
        return id;
    }
    const roomAssignment = await seed("room", [room.id]);
    const groupAssignments = [];
    for (const [index, group] of groups.entries()) groupAssignments.push(await seed(`group-${index}`, [group.id]));
    const notice = await seed("notice", [room.id, groups[0].id], {type: "NOTICE", subjectId: null, boardDate: null});
    await seed("unlinked", [unlinked.id]);
    await seed("wrong-date", [room.id], {boardDate: new Date("2099-09-08")});
    await seed("expired-notice", [room.id], {type: "NOTICE", subjectId: null, boardDate: null, expiresAt: new Date("2001-01-01")});

    const app = express();
    app.use("/classroom-screens", classroomScreens);
    app.use("/publications", publications);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    async function feed(path, query, authenticated = false) {
        const response = await fetch(`${base}/${path}/feed?${new URLSearchParams({boardDate, ...query})}`, {
            headers: authenticated ? {"X-Classworks-Screen-Token": token} : {},
        });
        return {status: response.status, ...(await response.json())};
    }

    const previousTrash = process.env.HOMEWORK_TRASH_ENABLED;
    t.after(() => {
        if (previousTrash === undefined) delete process.env.HOMEWORK_TRASH_ENABLED;
        else process.env.HOMEWORK_TRASH_ENABLED = previousTrash;
    });
    process.env.HOMEWORK_TRASH_ENABLED = "true";
    const readScreen = async path => {
        const response = await fetch(base + "/classroom-screens/" + path, {headers: {"X-Classworks-Screen-Token": token}});
        assert.equal(response.status, 200);
        return (await response.json()).data;
    };
    for (const count of [1, 10, 19, 20, 21, 22, 30, 37]) {
        const groupIds = groups.slice(0, count - 1).map(group => group.id);
        await prisma.workspace.updateMany({where: {id: {in: groupIds}}, data: {isActive: true}});
        const expectedIds = new Set([roomAssignment, notice, ...groupAssignments.slice(0, count - 1)]);
        const targetIds = [room.id, ...groupIds];
        if ([1, 10, 30].includes(count)) {
            const session = await readScreen("session");
            assert.equal(session.publicationTrashPages, true);
            assert.deepEqual(new Set(session.trashWorkspaceIds), new Set(targetIds));
            const start = performance.now();
            const page = await readScreen("publications/trash-page");
            t.diagnostic(`screen trash: ${count} workspaces, one HTTP list request, ${(performance.now() - start).toFixed(1)} ms`);
            assert.deepEqual(new Set(page.workspaceIds), new Set(targetIds));
            assert.deepEqual(page.items, []);
            assert.equal(page.nextAfterId, null);
        }
        const screen = await feed("classroom-screens", {}, true);
        assert.equal(screen.status, 200, `${count} 个教学空间的大屏读取失败：${screen.code ?? ""}`);
        assert.deepEqual(new Set(screen.data.workspaceIds), new Set(targetIds));
        assert.equal(screen.data.total, expectedIds.size);
        assert.deepEqual(new Set(screen.data.items.map(item => item.id)), expectedIds);
        const publicFeed = await feed("publications", {workspaceIds: targetIds.join(",")});
        assert.equal(publicFeed.status, count <= 20 ? 200 : 400);
        if (count > 20) assert.equal(publicFeed.code, "TOO_MANY_WORKSPACES");
    }

    const extra = [];
    for (let index = 0; index < 70; index++) {
        extra.push(await seed(`extra-${index}`, [groups.at(-1).id]));
        if (index === 61 || index === 62) {
            const boundary = await feed("classroom-screens", {limit: 100, afterId: ""}, true);
            assert.equal(boundary.data.total, index + 39);
            assert.equal(boundary.data.items.length, 100);
            assert.equal(Boolean(boundary.data.nextAfterId), index === 62);
        }
    }
    const expected = [roomAssignment, notice, ...groupAssignments, ...extra].sort();
    const first = await feed("classroom-screens", {limit: 1000, afterId: ""}, true);
    assert.equal(first.status, 200);
    assert.equal(first.data.total, expected.length);
    assert.equal(first.data.limit, 100);
    assert.equal(first.data.items.length, 100);
    assert.ok(first.data.nextAfterId);
    const next = await feed("classroom-screens", {limit: 1000, afterId: first.data.nextAfterId}, true);
    assert.equal(next.status, 200);
    assert.equal(next.data.nextAfterId, null);
    assert.deepEqual([...first.data.items, ...next.data.items].map(item => item.id), expected);
    assert.match(first.data.pageVersion, /^[a-f0-9]{64}$/);
    assert.equal(next.data.pageVersion, first.data.pageVersion);
    const again = async () => (await feed("classroom-screens", {limit: 100, afterId: first.data.nextAfterId}, true)).data;
    await prisma.publication.update({where: {id: extra[0]}, data: {content: "同一页已修改", revision: {increment: 1}}});
    const edited = await again();
    assert.equal(edited.total, expected.length);
    assert.notEqual(edited.pageVersion, first.data.pageVersion);
    await prisma.publication.update({where: {id: extra[1]}, data: {status: "WITHDRAWN"}});
    await seed("replacement", [room.id]);
    const replaced = await again();
    assert.equal(replaced.total, edited.total);
    assert.notEqual(replaced.pageVersion, edited.pageVersion);
    await prisma.publication.update({where: {id: notice}, data: {expiresAt: new Date(0)}});
    const expired = await again();
    assert.equal(expired.total, replaced.total - 1);
    assert.notEqual(expired.pageVersion, replaced.pageVersion);
    await prisma.workspace.update({where: {id: groups[0].id}, data: {isActive: false}});
    const changed = await again();
    assert.notEqual(changed.pageVersion, expired.pageVersion);
    assert.ok(!changed.workspaceIds.includes(groups[0].id));
});
