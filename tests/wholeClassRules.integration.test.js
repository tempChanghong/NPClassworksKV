import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import express from "express";
import {setTimeout as delay} from "node:timers/promises";
import academicAdminRouter from "../routes/v2/academic-admin.js";
import errorHandler from "../middleware/errorHandler.js";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {classRuleDraft, confirmedClassRules} from "./fixtures/classSubjectRuleRequests.js";

const enabled = process.env.RUN_DATABASE_TESTS === "true";
let server, origin;

test.before(async () => {
    if (!enabled) return;
    const app = express();
    app.use(express.json());
    app.use("/api/v2/admin", academicAdminRouter);
    app.use(errorHandler);
    await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
    origin = "http://127.0.0.1:" + server.address().port;
});
test.after(async () => {
    if (!enabled) return;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await prisma.$disconnect();
});

async function fixture(status = "DRAFT") {
    const code = "RULES-" + randomUUID();
    const school = await prisma.school.create({data: {code, name: "全科回归学校"}});
    const admin = await account("OWNER");
    const second = await account("ADMIN");
    const outsider = await account(null);
    const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: "规则草稿", academicYear: 2097, semester: 2, status}});
    const grade = await makeGrade("G2");
    const otherGrade = await makeGrade("G1");
    const seven = await room("C7", "七班");
    const eight = await room("C8", "八班");
    const [physics, chinese] = await Promise.all([subject("PHY", "物理"), subject("CHN", "语文")]);
    const path = "/api/v2/admin/schools/" + school.id + "/administrative-classes/" + eight.id + "/subject-rules";

    async function account(role) {
        const actor = await prisma.account.create({data: {provider: "local", providerId: randomUUID(), name: role ?? "其他学校账号"}});
        if (role) await prisma.schoolMember.create({data: {schoolId: school.id, accountId: actor.id, role}});
        const {accessToken} = await generateTokenPair(actor);
        return {id: actor.id, accessToken};
    }
    function room(code, name) {
        return prisma.workspace.create({data: {termId: term.id, gradeId: grade.id, type: "ADMIN_CLASS", name, code}});
    }
    function makeGrade(code) {
        return prisma.grade.create({data: {termId: term.id, code, name: code}});
    }
    function subject(code, name) {
        return prisma.subject.create({data: {schoolId: school.id, code, name}});
    }
    function rule(subjectId, deliveryMode, isCompulsory = false, administrativeClassId = eight.id) {
        return prisma.administrativeClassSubject.create({data: {administrativeClassId, subjectId, deliveryMode, isCompulsory}});
    }
    function group(code, gradeId = grade.id, isActive = true, rooms = [seven, eight]) {
        return prisma.workspace.create({data: {termId: term.id, gradeId, subjectId: physics.id, type: "COURSE_GROUP", code, name: code,
            isActive, isStudentSelectable: true, sourceClasses: {create: rooms.map(item => ({administrativeClassId: item.id}))}}});
    }
    async function call(method, endpoint = "", body, actor = admin, status = 200) {
        const response = await fetch(origin + path + endpoint, {method, headers: {
            "Content-Type": "application/json", Authorization: "Bearer " + actor.accessToken,
        }, body: body === undefined ? undefined : JSON.stringify(body)});
        const json = await response.json();
        assert.equal(response.status, status, JSON.stringify(json));
        return json.data ?? json;
    }
    const get = () => call("GET", "?termId=" + term.id);
    const preview = input => call("POST", "/preview", input);
    const put = input => call("PUT", "", input);
    const findRule = subjectId => prisma.administrativeClassSubject.findUnique({
        where: {administrativeClassId_subjectId: {administrativeClassId: eight.id, subjectId}},
    });
    async function sources(workspaceId) {
        const rows = await prisma.workspaceSourceClass.findMany({where: {workspaceId}});
        return rows.map(row => row.administrativeClassId).sort();
    }
    return {school, admin, second, outsider, term, grade, otherGrade, seven, eight, physics, chinese,
        subject, rule, group, call, get, preview, put, findRule, sources};
}

test("invalid cross-grade legacy source cannot supply coverage or be detached by replacement", {skip: !enabled}, async () => {
    const f = await fixture();
    const invalid = await f.group("WRONG-GRADE", f.otherGrade.id, true, [f.eight]);
    await f.rule(f.physics.id, "COURSE_GROUP");
    const current = await f.get();
    const initialPhysics = current.rows.find(row => row.subjectId === f.physics.id);
    assert.equal(initialPhysics.groups[0].scopeValid, false);
    const required = classRuleDraft(current, [{subjectId: f.physics.id, mode: "COURSE_GROUP", compulsory: true}]);
    const missingCoverage = await f.preview(required);
    assert.deepEqual(missingCoverage.issues.map(row => row.code).sort(),
        ["CLASS_RULE_REQUIRED_WITHOUT_GROUP", "CLASS_RULE_SOURCE_SCOPE_INVALID"]);
    const remove = classRuleDraft(current, [{subjectId: f.physics.id, mode: "ADMIN_CLASS", compulsory: false}]);
    const review = await f.preview(remove);
    assert.match(review.issues[0].message, /WRONG-GRADE/);
    assert.deepEqual(review.removals, []);
    const request = confirmedClassRules(remove, review);
    assert.equal((await f.put(request)).state, "BLOCKED");
    assert.deepEqual(await f.sources(invalid.id), [f.eight.id]);
    assert.equal((await f.findRule(f.physics.id)).deliveryMode, "COURSE_GROUP");
    assert.equal((await f.call("GET", "/receipts/" + request.requestId, undefined, f.admin, 404)).code, "CLASS_RULE_RECEIPT_NOT_FOUND");

    const control = await fixture();
    const valid = await control.group("SAME-GRADE");
    await control.rule(control.physics.id, "COURSE_GROUP");
    const before = await control.get();
    assert.equal(before.rows.find(row => row.subjectId === control.physics.id).groups[0].scopeValid, true);
    const draft = classRuleDraft(before, [{subjectId: control.physics.id, mode: "COURSE_GROUP", compulsory: true}]);
    const validReview = await control.preview(draft);
    assert.equal(validReview.canApply, true);
    assert.deepEqual(validReview.issues, []);
    assert.equal((await control.put(confirmedClassRules(draft, validReview))).receipt.changes[0].compulsory, true);
    assert.deepEqual(await control.sources(valid.id), [control.seven.id, control.eight.id].sort());
});

test("equal-count source replacement invalidates confirmation; exact links and own receipt are atomic", {skip: !enabled}, async () => {
    const f = await fixture();
    const a1 = await f.group("PHY-A1");
    const a2 = await f.group("PHY-A2", f.grade.id, true, [f.seven]);
    const inactive = await f.group("PHY-OLD", f.grade.id, false);
    await f.rule(f.physics.id, "COURSE_GROUP", true);
    await f.rule(f.chinese.id, "ADMIN_CLASS", false);
    const input = current => classRuleDraft(current, [{subjectId: f.physics.id, mode: "NOT_OFFERED", compulsory: false}]);
    const draft = input(await f.get());
    const preview = await f.preview(draft);
    const old = confirmedClassRules(draft, preview);
    await prisma.$transaction([
        prisma.workspaceSourceClass.delete({where: {workspaceId_administrativeClassId: {workspaceId: a1.id, administrativeClassId: f.eight.id}}}),
        prisma.workspaceSourceClass.create({data: {workspaceId: a2.id, administrativeClassId: f.eight.id}}),
    ]);
    const stale = await f.put(old);
    assert.equal(stale.state, "STALE");
    assert.equal((await f.findRule(f.physics.id)).isCompulsory, true);
    assert.equal((await f.call("GET", "/receipts/" + old.requestId, undefined, f.admin, 404)).code, "CLASS_RULE_RECEIPT_NOT_FOUND");
    let audit;
    for (let attempt = 0; attempt < 40; attempt++) {
        audit = await prisma.auditLog.findMany({where: {schoolId: f.school.id, action: {in: ["SUBJECT_RULES_CHANGED", "SUBJECT_RULES_PREVIEW"]}}});
        if (audit.some(row => row.action === "SUBJECT_RULES_PREVIEW") &&
            audit.some(row => row.metadata?.requestId === old.requestId)) break;
        await delay(50);
    }
    assert.ok(audit.some(row => row.action === "SUBJECT_RULES_PREVIEW" && row.metadata?.state === "READY"));
    assert.ok(audit.some(row => row.action === "SUBJECT_RULES_CHANGED" && row.metadata?.requestId === old.requestId && !row.success));
    const fresh = input(stale.current);
    const confirmed = confirmedClassRules(fresh, await f.preview(fresh));
    assert.deepEqual(confirmed.confirmedSourceIds.sort(), [a2.id, inactive.id].sort());
    assert.equal((await f.put({...confirmed, confirmedSourceIds: [a2.id]})).state, "BLOCKED");
    const {receipt} = await f.put(confirmed);
    assert.deepEqual(receipt.removedSourceIds, [a2.id, inactive.id].sort());
    assert.deepEqual(await f.sources(a1.id), [f.seven.id]);
    assert.deepEqual(await f.sources(a2.id), [f.seven.id]);
    assert.deepEqual(await f.sources(inactive.id), [f.seven.id]);
    assert.equal(await f.findRule(f.physics.id), null);
    assert.equal((await f.findRule(f.chinese.id)).isCompulsory, false);
    assert.deepEqual((await f.put(confirmed)).receipt, receipt);
    assert.deepEqual(await f.call("GET", "/receipts/" + confirmed.requestId), receipt);
    await f.call("GET", "/receipts/" + confirmed.requestId, undefined, f.second, 404);
    await f.call("GET", "?termId=" + f.term.id, undefined, f.outsider, 403);
    const different = {...confirmed, confirmClear: !confirmed.confirmClear};
    assert.equal((await f.call("PUT", "", different, f.admin, 409)).code, "CLASS_RULE_REQUEST_CONFLICT");
});

test("complete catalog, active teaching, and explicit archive checks prevent destructive partial writes", {skip: !enabled}, async () => {
    const f = await fixture("ARCHIVED");
    await f.rule(f.physics.id, "ADMIN_CLASS", true);
    await prisma.workspaceMember.create({data: {workspaceId: f.eight.id, accountId: f.second.id, role: "VIEWER"}});
    const assignment = await prisma.teachingAssignment.create({data: {workspaceId: f.eight.id, accountId: f.second.id,
        subjectId: f.physics.id, position: "PRIMARY"}});
    const current = await f.get();
    const change = {subjectId: f.physics.id, mode: "NOT_OFFERED", compulsory: false};
    const draft = classRuleDraft(current, [change]);
    assert.equal((await f.call("POST", "/preview", draft, f.admin, 409)).code, "CLASS_RULE_ARCHIVE_CONFIRM_REQUIRED");
    await f.call("POST", "/preview", {...draft, editArchived: true, rows: draft.rows.slice(0, 1)}, f.admin, 422);
    const reviewed = await f.preview({...draft, editArchived: true});
    assert.deepEqual(reviewed.issues.map(row => row.code), ["CLASS_RULE_ACTIVE_TEACHING"]);
    assert.equal(reviewed.clearsClass, true);
    assert.equal((await f.call("PUT", "", {subjectRules: [], removeConflictingSources: true}, f.admin, 409)).code, "CLASS_RULE_REVIEW_REQUIRED");
    await prisma.teachingAssignment.update({where: {id: assignment.id}, data: {isActive: false}});
    const fixed = classRuleDraft(await f.get(), [change], true);
    const preview = await f.preview(fixed);
    assert.equal(preview.canApply, true);
    const request = confirmedClassRules(fixed, preview);
    assert.equal((await f.put({...request, confirmClear: false})).state, "BLOCKED");
    await f.subject("NEW", "新增学科");
    assert.equal((await f.put(request)).state, "STALE");
    assert.equal((await f.findRule(f.physics.id)).isCompulsory, true);
    assert.ok(await prisma.workspaceMember.findUnique({where: {workspaceId_accountId: {workspaceId: f.eight.id, accountId: f.second.id}}}));
    assert.equal((await prisma.teachingAssignment.findUniqueOrThrow({where: {id: assignment.id}})).isActive, false);
});

test("term changes and permission loss invalidate a draft before any write or receipt", {skip: !enabled}, async () => {
    const f = await fixture();
    const current = await f.get();
    const draft = classRuleDraft(current, [{subjectId: f.physics.id, mode: "ADMIN_CLASS", compulsory: false}]);
    const request = confirmedClassRules(draft, await f.preview(draft));
    await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: "ACTIVE"}});
    assert.equal((await f.put(request)).state, "STALE");
    const refresh = classRuleDraft(await f.get(), [{subjectId: f.physics.id, mode: "ADMIN_CLASS", compulsory: false}]);
    const second = confirmedClassRules(refresh, await f.preview(refresh));
    await prisma.schoolMember.deleteMany({where: {schoolId: f.school.id, accountId: f.second.id}});
    await f.call("PUT", "", second, f.second, 403);
    assert.equal(await f.findRule(f.physics.id), null);
    await f.call("GET", "/receipts/" + request.requestId, undefined, f.admin, 404);
    await f.call("GET", "/receipts/" + second.requestId, undefined, f.admin, 404);
});
