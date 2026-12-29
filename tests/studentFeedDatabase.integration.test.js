import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";

test("student index and scoped detail batches cover 105 daily publications", {
    skip: process.env.RUN_DATABASE_TESTS !== "true",
}, async t => {
    const url = new URL(process.env.DATABASE_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    assert.match(url.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
    const {prisma} = await import("../utils/prisma.js");
    const {listPublishedFeed} = await import("../services/publicationService.js");
    const key = randomUUID();
    const school = await prisma.school.create({data: {code: key, name: "学生分页验证"}});
    const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: "测试学期",
        academicYear: 2099, semester: 1, status: "ACTIVE"}});
    const workspace = await prisma.workspace.create({data: {termId: term.id, name: "高一", type: "ADMIN_CLASS", code: "101"}});
    const ids = Array.from({length: 107}, (_, i) => key + "-" + String(i).padStart(3, "0"));
    t.after(async () => {
        await prisma.publication.deleteMany({where: {id: {in: ids}}});
        await prisma.workspace.delete({where: {id: workspace.id}});
        await prisma.academicTerm.delete({where: {id: term.id}});
        await prisma.school.delete({where: {id: school.id}});
        await prisma.$disconnect();
    });
    const boardDate = "2099-01-01";
    const feed = options => listPublishedFeed({workspaceIds: [workspace.id], boardDate, now: new Date("2099-01-01T12:00:00Z"), ...options});
    await prisma.publication.createMany({data: ids.map((id, i) => ({
        id, status: i === 105 ? "DRAFT" : "PUBLISHED", type: "ASSIGNMENT",
        boardDate: new Date(i === 106 ? "2099-01-02" : boardDate),
        content: i === 104 ? "本日该科目无作业。" : "正文".repeat(500), title: i === 104 ? "今日无作业" : null,
        contentJson: i === 104 ? {kind: "NO_HOMEWORK", version: 1} : {optionalContent: "选做"},
    }))});
    await prisma.publicationTarget.createMany({data: ids.map(publicationId => ({publicationId, workspaceId: workspace.id}))});
    const first = await feed({studentIndex: true, afterId: "", limit: 100});
    const last = await feed({studentIndex: true, afterId: first.nextAfterId, limit: 100});
    assert.equal(first.total, 105);
    assert.equal(last.nextAfterId, null);
    assert.deepEqual([...first.items, ...last.items].map(row => row.id), ids.slice(0, 105));
    assert.ok(first.items.every(row => row.summaryOnly && !row.content && !row.contentJson.optionalContent));
    assert.equal(last.items.at(-1).contentJson.kind, "NO_HOMEWORK");
    assert.equal(last.items.at(-1).content, "本日该科目无作业。");
    const page = await feed({detailIds: ids.slice(83).join(",")});
    assert.equal(page.items.length, 22);
    assert.ok(page.items.every(row => row.content && !row.summaryOnly));
    await assert.rejects(feed({detailIds: ids.slice(0, 25).join(",")}), {code: "INVALID_FEED_DETAILS"});
    assert.equal((await feed({afterId: ""})).items[0].content, "正文".repeat(500));
});
