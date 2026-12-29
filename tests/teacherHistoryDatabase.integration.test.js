import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";

test("teacher history filters the global authorized collection before paging", {
    skip: process.env.RUN_DATABASE_TESTS !== "true", timeout: 120000,
}, async t => {
    const url = new URL(process.env.DATABASE_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    assert.match(url.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
    const {prisma} = await import("../utils/prisma.js");
    const {listPublications, getPublication} = await import("../services/publicationService.js");
    const suffix = randomUUID();
    const school = await prisma.school.create({data: {code: "H-" + suffix, name: "分页测试", allowOAuthTeacherLogin: true}});
    const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: "测试学期",
        academicYear: 2099, semester: 1, status: "ACTIVE"}});
    const owner = await prisma.account.create({data: {provider: "integration-test", providerId: suffix, name: "王老师"}});
    const workspaces = await Promise.all(["高二10班", "高二2班", "隔离班"].map(name =>
        prisma.workspace.create({data: {termId: term.id, name, code: name, type: "ADMIN_CLASS"}})));
    const subject = await prisma.subject.create({data: {schoolId: school.id, code: "math", name: "数学"}});
    const now = new Date("2099-01-01T05:00:00Z");
    const day = new Date("2099-01-01");
    const ids = Array.from({length: 1002}, (_, i) => "history-" + suffix + "-" + String(i).padStart(4, "0"));
    t.after(async () => {
        await prisma.publication.deleteMany({where: {id: {in: ids}}});
        await prisma.workspace.deleteMany({where: {termId: term.id}});
        await prisma.subject.delete({where: {id: subject.id}});
        await prisma.academicTerm.delete({where: {id: term.id}});
        await prisma.account.delete({where: {id: owner.id}});
        await prisma.school.delete({where: {id: school.id}});
        await prisma.$disconnect();
    });
    const stateOrder = ["pending", "draft", "scheduled", "published", "expired", "withdrawn"];
    const at = seconds => new Date(now.getTime() + seconds * 1000);
    const data = ids.map((id, i) => {
        const rank = i % 6;
        return {
            id, authorAccountId: i === 1000 ? null : owner.id,
            status: rank === 1 ? "DRAFT" : rank === 5 ? "WITHDRAWN" : "PUBLISHED",
            type: rank === 4 ? "NOTICE" : "ASSIGNMENT",
            subjectId: rank === 4 ? null : subject.id,
            content: "完整正文".repeat(rank === 4 ? 2001 : 500) + (i === 998 ? "SeARCH_%再见" : ""),
            contentJson: i === 997 ? {optionalContent: "加做第7题"} : {},
            title: "作业 " + i, isCertified: rank !== 0,
            boardDate: rank === 4 ? null : i === 993 ? new Date("2099-01-03") : day,
            publishAt: rank === 2 ? at(31) : i === 3 ? at(30) : at(-1),
            expiresAt: rank === 4 ? now : null, updatedAt: at(-Math.floor(i / 20)),
        };
    });
    async function write(from, to) {
        await prisma.publication.createMany({data: data.slice(from, to)});
        await prisma.publicationTarget.createMany({data: ids.slice(from, to).flatMap((publicationId, n) => {
            const i = from + n;
            if (i === 1001) return []; // Tombstone, no destinations.
            return [{publicationId, workspaceId: workspaces[i === 1000 ? 2 : i % 2].id}];
        })});
    }
    const page = (args = {}) => listPublications({accountId: owner.id, ...args, now, teacherView: args, limit: 20});
    for (const size of [305, 1000]) {
        if (size === 305) {
            await write(1000, 1002);
            await write(0, 305);
        } else await write(305, 1000);
        const ordered = data.slice(0, size).map((row, i) => ({...row, rank: i % 6}))
            .sort((a, b) => a.rank - b.rank || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
        const first = await page();
        const stats = {all: size};
        stateOrder.forEach((key, rank) => { stats[key] = ordered.filter(item => item.rank === rank).length; });
        assert.equal(first.view, "teacher");
        assert.deepEqual(first.stats, stats);
        assert.equal(first.total, size);
        assert.equal(first.items.length, 20);
        assert.deepEqual(first.options.workspaces.map(row => row.title), ["高二2班", "高二10班"]);
        assert.deepEqual(first.options.subjects, [{title: "数学", value: subject.id}]);
        assert.equal(first.latestReuseDate, size === 305 ? "2099-01-01" : "2099-01-03");
        assert.equal(first.nextChangeAt.getTime(), at(1).getTime());
        assert.ok(first.items.every(item => item.content.length === 161 && !item.contentJson && !item.author?.email));
        const bytes = Buffer.byteLength(JSON.stringify(first));
        assert.ok(bytes < 40000);
        console.log("HISTORY_MEASUREMENT", JSON.stringify({size, rows: first.items.length, bytes}));
        const seen = first.items.map(row => row.id);
        for (let cursor = first.nextCursor; cursor;) {
            const next = await page({cursor});
            assert.equal(next.skip, seen.length);
            assert.equal(next.position, seen.length);
            assert.ok(next.items.length > 0 && next.items.length <= 20);
            seen.push(...next.items.map(row => row.id));
            cursor = next.nextCursor;
        }
        assert.deepEqual(seen, ordered.map(row => row.id));
        const filtered = await page({state: "draft", skip: 20, type: "ASSIGNMENT", workspaceId: workspaces[1].id,
            subjectId: subject.id, boardDate: "2099-01-01", query: "王老师"});
        assert.deepEqual(filtered.stats, stats);
        assert.equal(filtered.total, stats.draft);
        assert.deepEqual(filtered.items.map(row => row.id), ordered.filter(row => row.rank === 1).slice(20, 40).map(row => row.id));
        await assert.rejects(page({cursor: first.nextCursor, query: "changed"}), {code: "INVALID_TEACHER_FILTER"});
    }
    for (const args of [{query: "search_%"}, {query: "加做第7题"}, {boardDate: "2099-01-03"}]) {
        assert.equal((await page(args)).total, 1);
    }
    assert.equal((await page({workspaceId: workspaces[2].id})).total, 0);
    assert.equal((await page({query: "search_x"})).total, 0);
    assert.equal((await page({skip: 2000})).total, 1000);
    assert.equal((await page({state: "expired"})).items[0].nativeNoticeDelivery.status, "UNAVAILABLE");
    assert.equal((await getPublication({accountId: owner.id, publicationId: ids[997]})).contentJson.optionalContent, "加做第7题");
    for (const args of [{cursor: "invalid"}, {boardDate: "2099-02-30"}, {state: ["pending"]}]) {
        await assert.rejects(page(args), {code: "INVALID_TEACHER_FILTER"});
    }
    // An unrelated workspace filter never grants access. Conversely, a valid
    // membership must reveal other authors' work through the same global scope.
    await prisma.workspaceMember.create({data: {accountId: owner.id, workspaceId: workspaces[2].id, role: "TEACHER"}});
    const expanded = await page({workspaceId: workspaces[2].id});
    assert.deepEqual(expanded.items.map(row => row.id), [ids[1000]]);
    assert.equal(expanded.stats.all, 1001);
    const first = await page(), second = await page({skip: 20});
    await prisma.publicationTarget.deleteMany({where: {publicationId: first.items.at(-1).id}});
    const afterRemoval = await page({cursor: first.nextCursor});
    assert.equal(afterRemoval.skip, 20);
    assert.equal(afterRemoval.position, 19);
    assert.deepEqual(afterRemoval.items.map(row => row.id), second.items.map(row => row.id));
    assert.equal(afterRemoval.total, 1000);
});
