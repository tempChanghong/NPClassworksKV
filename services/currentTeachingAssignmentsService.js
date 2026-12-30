import {createHash} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {normalizeSchoolCode} from "../domain/localAccount.js";
import {normalizeTeachingAssignmentBatchInput} from "../domain/teachingRelationships.js";
import {removeAssignmentRecord, schoolTeachingAccount, upsertAssignmentRecords} from "./teachingRelationshipService.js";

const accountLabel = account => account.name || account.localUsername || account.email || "教师";
const displayAccount = {id: true, name: true, localUsername: true, email: true};

// Who may be taught with in this school: real membership, as before, for every account.
// On top of that a school-local credential must name this school through its provider id,
// so a membership row left over from another school can no longer widen the candidate list.
// A local account that has left the school keeps its prefix but loses the membership and
// therefore still drops out.
export function teacherAccountScope(schoolId, schoolCode) {
    return {
        ...schoolTeachingAccount(schoolId),
        localDisabled: false,
        AND: [{OR: [
            {provider: "school-local", providerId: {startsWith: `${normalizeSchoolCode(schoolCode)}:`}},
            {provider: {not: "school-local"}},
        ]}],
    };
}

const classSelect = {id: true, name: true, gradeId: true, subjectId: true, isActive: true};
const blocked = new Set(["OTHER_PRIMARY", "EXISTING_ROLE", "INVALID"]);
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 191 && value.trim() === value;

function invalidDraft() {
    return authorizationError("请核对班级、科目和任课安排", "TEACHING_DRAFT_INVALID", 422);
}

function readDraft(classId, input, courseGroup) {
    const {termId, subjectId, classIds, action, accountId, position, assignmentId} = input ?? {};
    if (!validId(termId) || !validId(subjectId) || !Array.isArray(classIds) || !classIds.includes(classId) ||
        !classIds.every(validId) || classIds.length > 64 || new Set(classIds).size !== classIds.length ||
        !["ASSIGN", "CHANGE", "REMOVE"].includes(action) || courseGroup && classIds.length !== 1) throw invalidDraft();
    if (action === "ASSIGN" ? assignmentId != null : classIds.length !== 1 || !validId(assignmentId)) throw invalidDraft();
    if (action !== "REMOVE" && (!validId(accountId) || !["PRIMARY", "CO_TEACHER"].includes(position))) throw invalidDraft();
    const requested = action === "REMOVE" ? {subjectId, classIds, assignmentId} : {
        ...normalizeTeachingAssignmentBatchInput({workspaceIds: classIds, subjectId, accountId, position}).value,
        classIds, assignmentId,
    };
    return {...requested, termId, action};
}

async function checkTerm(tx, schoolId, termId, lock) {
    if (!validId(termId)) throw invalidDraft();
    const terms = lock
        ? await tx.$queryRaw`SELECT id FROM "AcademicTerm" WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`
        : await tx.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: {id: true}});
    if (terms.length !== 1 || terms[0].id !== termId)
        throw authorizationError("当前启用学期已切换，请返回后重新选择", "TEACHING_TERM_CHANGED", 409);
}

function assignmentsFor(workspace) {
    return workspace.teachingAssignments.filter(row => row.isActive).map(row => ({
        id: row.id, accountId: row.accountId, position: row.position, teacherName: accountLabel(row.account),
    }));
}

function candidatesWhere(termId, room) {
    return {termId, type: "ADMIN_CLASS", isActive: true, ...(room.gradeId ? {gradeId: room.gradeId} : {id: room.id})};
}

async function anchorClass(tx, termId, classId, courseGroup) {
    const room = await tx.workspace.findFirst({where: {id: classId, termId, type: courseGroup ? "COURSE_GROUP" : "ADMIN_CLASS"}, select: classSelect});
    if (!room?.isActive) throw authorizationError("原班级已停用或不在当前学期", "TEACHING_CLASS_CHANGED", 409);
    return room;
}

export async function getCurrentTeachingAssignments({managerAccountId, schoolId, classId, termId, courseGroup = false}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        await checkTerm(tx, schoolId, termId, false);
        const classroom = await anchorClass(tx, termId, classId, courseGroup);
        const school = await tx.school.findUniqueOrThrow({where: {id: schoolId}, select: {code: true}});
        const [classes, accounts, groupSubject] = await Promise.all([
            tx.workspace.findMany({
                where: courseGroup ? {id: classId, termId, type: "COURSE_GROUP"} : candidatesWhere(termId, classroom),
                select: {...classSelect,
                    subjectRules: {where: {deliveryMode: "ADMIN_CLASS", subject: {schoolId}},
                        select: {subject: {select: {id: true, name: true, sortOrder: true}}}},
                    teachingAssignments: {where: {isActive: true}, include: {account: {select: displayAccount}},
                        orderBy: [{position: "asc"}, {id: "asc"}]},
                },
                orderBy: [{code: "asc"}, {id: "asc"}],
            }),
            tx.account.findMany({where: teacherAccountScope(schoolId, school.code),
                select: displayAccount, orderBy: [{name: "asc"}, {localUsername: "asc"}, {id: "asc"}]}),
            courseGroup && classroom.subjectId ? tx.subject.findFirst({where: {id: classroom.subjectId, schoolId},
                select: {id: true, name: true}}) : null,
        ]);
        const subjects = courseGroup ? (groupSubject ? [groupSubject] : []) : classes.find(row => row.id === classId).subjectRules.map(rule => rule.subject)
            .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
        return {schoolId, termId, classroom: {id: classroom.id, name: classroom.name},
            teachers: accounts.map(account => ({id: account.id, name: accountLabel(account), username: account.localUsername})),
            subjects: subjects.map(({id, name}) => ({id, name, classes: classes
                .filter(room => courseGroup || room.subjectRules.some(rule => rule.subject.id === id))
                .map(room => ({id: room.id, name: room.name,
                    assignments: assignmentsFor({...room, teachingAssignments: room.teachingAssignments.filter(row => row.subjectId === id)})}))})),
        };
    }, {isolationLevel: "RepeatableRead", timeout: 15000});
}

function describeRow(draft, room, current, target, eligible, allowed) {
    if (!allowed) return ["INVALID", "班级已停用、移出或不再按行政班授课。"];
    if (draft.action === "REMOVE") return current ? ["REMOVE", "移除此项任课，保留班级成员权限。"]
        : ["ALREADY_REMOVED", "此项任课已不存在。"];
    if (!eligible) return ["INVALID", "所选教师已停用或不再属于学校。"];
    if (draft.action === "CHANGE" && !current) return ["INVALID", "原任课已变化，请重新核对。"];
    if (target && target.position === draft.position && (draft.action === "ASSIGN" || target.id === draft.assignmentId))
        return ["UNCHANGED", "已有相同安排。"];
    if (target && target.id !== current?.id)
        return ["EXISTING_ROLE", "该教师已有此科任课，请单独编辑对应关系。"];
    const otherPrimary = room.teachingAssignments.find(row =>
        row.isActive && row.position === "PRIMARY" && row.id !== current?.id);
    if (draft.position === "PRIMARY" && otherPrimary)
        return ["OTHER_PRIMARY", "已有其他主讲。请取消此班、改用协同，或单独修改原主讲。"];
    return draft.action === "CHANGE" ? ["CHANGE", "修改所选任课关系，保留原成员权限。"] : ["ADD", "新增此项任课。"];
}

async function buildRows(tx, {managerAccountId, schoolId, classId, courseGroup = false}, draft, lock) {
    const type = courseGroup ? "COURSE_GROUP" : "ADMIN_CLASS";
    await checkTerm(tx, schoolId, draft.termId, lock);
    if (lock) {
        await tx.$queryRaw`SELECT id FROM "Workspace" WHERE "termId" = ${draft.termId}
            AND id = ANY(${draft.classIds}::varchar[]) ORDER BY id FOR UPDATE`;
        await tx.$queryRaw`SELECT "administrativeClassId" FROM "AdministrativeClassSubject"
            WHERE "administrativeClassId" = ANY(${draft.classIds}::varchar[]) AND "subjectId" = ${draft.subjectId}
            ORDER BY "administrativeClassId" FOR SHARE`;
        if (draft.accountId) {
            await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${draft.accountId} FOR SHARE`;
            await tx.$queryRaw`SELECT "workspaceId" FROM "WorkspaceMember" WHERE "accountId" = ${draft.accountId}
                AND "workspaceId" = ANY(${draft.classIds}::varchar[]) ORDER BY "workspaceId" FOR UPDATE`;
        }
    }
    const school = await tx.school.findUniqueOrThrow({where: {id: schoolId}, select: {code: true}});
    const anchor = await tx.workspace.findFirst({where: {id: classId, termId: draft.termId, type}, select: classSelect});
    const [subject, account, rooms] = await Promise.all([
        tx.subject.findFirst({where: {schoolId, id: draft.subjectId}, select: {id: true, name: true}}),
        draft.accountId ? tx.account.findFirst({where: {id: draft.accountId, ...teacherAccountScope(schoolId, school.code)},
            select: displayAccount}) : null,
        tx.workspace.findMany({
            where: {id: {in: draft.classIds}, termId: draft.termId, type},
            select: {...classSelect,
                subjectRules: {where: {subjectId: draft.subjectId}, select: {deliveryMode: true}},
                members: {where: {accountId: draft.accountId ?? ""}, select: {role: true}},
                teachingAssignments: {where: {subjectId: draft.subjectId}, include: {account: {select: displayAccount}},
                    orderBy: {id: "asc"}},
            },
        }),
    ]);
    return describeRows({managerAccountId, schoolId, classId, courseGroup, type}, draft, anchor, subject, account, rooms);
}

function describeRows({managerAccountId, schoolId, classId, courseGroup, type, batchGrade}, draft, anchor, subject, account, rooms) {
    if (!subject) throw authorizationError("该科目已不存在或不属于当前学校", "TEACHING_SUBJECT_CHANGED", 409);
    const byId = new Map(rooms.map(room => [room.id, room]));
    return draft.classIds.map(id => {
        const room = byId.get(id);
        const sameGrade = id === classId || anchor?.gradeId && anchor.gradeId === room?.gradeId;
        const allowed = Boolean(anchor?.isActive && room?.isActive && (!batchGrade || room.gradeId === batchGrade) && (courseGroup
            ? id === classId && room.subjectId === draft.subjectId
            : sameGrade && room.subjectRules[0]?.deliveryMode === "ADMIN_CLASS" &&
                byId.get(classId)?.subjectRules[0]?.deliveryMode === "ADMIN_CLASS"));
        const assignments = allowed ? assignmentsFor(room) : [];
        const current = assignments.find(row => row.id === draft.assignmentId);
        const target = assignments.find(row => row.accountId === draft.accountId);
        const [state, reason] = describeRow(draft, room, current, target, account, allowed);
        const message = batchGrade && room?.gradeId !== batchGrade ? "班级或年级已变化，请移除此项后重新选择。"
            : courseGroup && !allowed ? "走班教学班已停用或学科已变化。" : reason;
        const className = room?.name ?? "原班级";
        const version = createHash("sha256").update(JSON.stringify([
            managerAccountId, schoolId, classId, type, draft.termId, draft.subjectId, subject.name, draft.action,
            draft.accountId, draft.position, draft.assignmentId, id, className, anchor?.gradeId, room?.gradeId, allowed,
            account ? accountLabel(account) : null, state, room?.members[0]?.role, assignments,
            allowed ? room.teachingAssignments.map(row => [row.id, row.updatedAt, row.isActive]) : [],
        ])).digest("hex");
        const row = {classId: id, className, state, message, version, assignments};
        if (batchGrade) Object.assign(row, {subjectName: subject.name, memberRole: room?.members[0]?.role ?? null,
            teacherName: account ? accountLabel(account) : null, username: account?.localUsername ?? null});
        return row;
    });
}

export async function previewCurrentTeachingAssignments(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        return {rows: await buildRows(tx, args, readDraft(args.classId, args.input, args.courseGroup), false)};
    }, {isolationLevel: "RepeatableRead", timeout: 15000});
}

export async function commitCurrentTeachingAssignments(args) {
    // The school lock serializes Console and legacy teaching writers. Term and class
    // locks also cover activation, changes to teaching mode, and class deactivation.
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, args.managerAccountId, args.schoolId);
        const draft = readDraft(args.classId, args.input, args.courseGroup);
        const expected = args.input.expected;
        if (!Array.isArray(expected) || expected.length !== draft.classIds.length ||
            expected.some(row => !draft.classIds.includes(row?.classId) || typeof row.version !== "string" ||
                !/^[a-f0-9]{64}$/.test(row.version)) || new Set(expected.map(row => row.classId)).size !== draft.classIds.length)
            throw invalidDraft();
        const versions = new Map(expected.map(row => [row.classId, row.version]));
        const rows = await buildRows(tx, args, draft, true);
        const stale = rows.filter(row => versions.get(row.classId) !== row.version);
        if (stale.length) return {state: "STALE", rows: stale};
        if (rows.some(row => blocked.has(row.state))) return {state: "BLOCKED", rows};
        return applyTeachingRows(tx, draft, rows, args.courseGroup);
    }, {timeout: 30000});
}

async function applyTeachingRows(tx, draft, rows, courseGroup) {
    const writeIds = rows.filter(row => row.state === "ADD" || row.state === "CHANGE").map(row => row.classId);
    const saved = writeIds.length ? await upsertAssignmentRecords(tx, {...draft, workspaceIds: writeIds}) : [];
    const savedByClass = new Map(saved.map(row => [row.workspaceId, row]));
    if ((draft.action === "REMOVE" && rows[0].state === "REMOVE") ||
        (draft.action === "CHANGE" && rows[0].state === "CHANGE" && saved[0].id !== draft.assignmentId))
        await removeAssignmentRecord(tx, draft.assignmentId, Boolean(courseGroup));
    return {state: "APPLIED", rows: rows.map(row => {
        const assignment = savedByClass.get(row.classId);
        const assignments = row.assignments.filter(item => item.id !== draft.assignmentId && item.id !== assignment?.id);
        if (assignment) assignments.push({id: assignment.id, accountId: assignment.accountId, position: assignment.position,
            teacherName: accountLabel(assignment.account)});
        return {...row, assignments: row.state === "UNCHANGED" ? row.assignments : assignments, assignmentId: assignment?.id};
    })};
}

// A cross-grade draft has one independent edit per administrative class and subject.
// Reuse the single-class validation, locks and membership effects, but validate all
// versions before writing any of the changes.
function batchDraft(input, commit) {
    const {termId, items} = input ?? {};
    if (!validId(termId) || !Array.isArray(items) || !items.length || items.length > 64) throw invalidDraft();
    const seen = new Set();
    return items.map(item => {
        const {classId, subjectId, gradeId, version} = item ?? {};
        const key = JSON.stringify([classId, subjectId]);
        if (seen.has(key) || !validId(classId) || !validId(gradeId) ||
            commit && (typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version))) throw invalidDraft();
        seen.add(key);
        return {classId, gradeId, version, draft: readDraft(classId, {...item, termId, classIds: [classId]}, false)};
    });
}

async function reviewBatch(tx, {schoolId, managerAccountId}, items, lock) {
    const {termId} = items[0].draft;
    let roomIds = [...new Set(items.map(item => item.classId))];
    const subjectIds = [...new Set(items.map(item => item.draft.subjectId))];
    const accountIds = [...new Set(items.map(item => item.draft.accountId).filter(Boolean))];
    await checkTerm(tx, schoolId, termId, lock);
    // Acquire locks in a stable order, independent of the order chosen in Console.
    if (lock) {
        const lockedRooms = await tx.$queryRaw`SELECT id FROM "Workspace" WHERE "termId" = ${termId}
            AND id = ANY(${roomIds}::varchar[]) ORDER BY id FOR UPDATE`;
        roomIds = lockedRooms.map(room => room.id);
        await tx.$queryRaw`SELECT "administrativeClassId" FROM "AdministrativeClassSubject"
            WHERE "administrativeClassId" = ANY(${roomIds}::varchar[]) AND "subjectId" = ANY(${subjectIds}::varchar[])
            ORDER BY "administrativeClassId", "subjectId" FOR SHARE`;
        if (accountIds.length) {
            await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ANY(${accountIds}::varchar[]) ORDER BY id FOR SHARE`;
            await tx.$queryRaw`SELECT "workspaceId" FROM "WorkspaceMember"
                WHERE "accountId" = ANY(${accountIds}::varchar[]) AND "workspaceId" = ANY(${roomIds}::varchar[])
                ORDER BY "workspaceId", "accountId" FOR UPDATE`;
        }
    }
    const school = await tx.school.findUniqueOrThrow({where: {id: schoolId}, select: {code: true}});
    const index = rows => new Map(rows.map(row => [row.id, row]));
    const subjects = index(await tx.subject.findMany({where: {schoolId, id: {in: subjectIds}}, select: {id: true, name: true}}));
    const teachers = index(await tx.account.findMany({where: {id: {in: accountIds}, ...teacherAccountScope(schoolId, school.code)},
        select: displayAccount}));
    const rooms = index(await tx.workspace.findMany({
        where: {id: {in: roomIds}, termId, type: "ADMIN_CLASS"},
        select: {...classSelect,
            subjectRules: {where: {subjectId: {in: subjectIds}}, select: {subjectId: true, deliveryMode: true}},
            members: {where: {accountId: {in: accountIds}}, select: {accountId: true, role: true}},
            teachingAssignments: {where: {subjectId: {in: subjectIds}}, include: {account: {select: displayAccount}},
                orderBy: {id: "asc"}},
        },
    }));
    const rows = [];
    const roles = new Map();
    for (const {classId, gradeId, draft} of items) {
        const room = rooms.get(classId);
        const scoped = room && {...room,
            subjectRules: room.subjectRules.filter(rule => rule.subjectId === draft.subjectId),
            members: room.members.filter(member => member.accountId === draft.accountId),
            teachingAssignments: room.teachingAssignments.filter(item => item.subjectId === draft.subjectId),
        };
        const [row] = describeRows({managerAccountId, schoolId, classId, type: "ADMIN_CLASS", batchGrade: gradeId},
            draft, scoped, subjects.get(draft.subjectId), teachers.get(draft.accountId), scoped ? [scoped] : []);
        // Model the same membership upgrades as upsertAssignmentRecords in draft order.
        const memberKey = JSON.stringify([classId, draft.accountId]);
        const before = roles.get(memberKey) ?? row.memberRole;
        let after = before;
        if (row.state === "ADD" || row.state === "CHANGE") {
            if (!before || before === "VIEWER" || before === "ASSISTANT" && draft.position === "PRIMARY")
                after = draft.position === "PRIMARY" ? "TEACHER" : "ASSISTANT";
            roles.set(memberKey, after);
        }
        // A preceding edit can change the permission impact of a later subject.
        const version = createHash("sha256").update(JSON.stringify([row.version, before, after])).digest("hex");
        rows.push({...row, version, subjectId: draft.subjectId, memberRole: before, nextRole: after});
    }
    return rows;
}

export function previewTeachingBatch(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        const rows = await reviewBatch(tx, args, batchDraft(args.input, false), false);
        return {rows};
    }, {isolationLevel: "RepeatableRead", timeout: 30000});
}

const batchId = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

async function batchReceipt(tx, schoolId, requestId) {
    if (!batchId(requestId)) throw invalidDraft();
    const [row] = await tx.$queryRaw`SELECT "actorId", digest, result FROM "TeachingBatchReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

export function getTeachingBatchReceipt({managerAccountId, schoolId, requestId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const receipt = await batchReceipt(tx, schoolId, requestId);
        if (receipt?.actorId !== managerAccountId)
            throw authorizationError("暂未找到本次任课回执", "TEACHING_RECEIPT_NOT_FOUND", 404);
        return receipt.result;
    });
}

export function commitTeachingBatch(args) {
    const {managerAccountId, schoolId, input} = args;
    const requestId = input?.requestId;
    const items = batchDraft(input, true);
    // Preserve review order but normalize absent and null optional fields.
    const digest = createHash("sha256").update(JSON.stringify(items.map(({gradeId, classId, version, draft}) =>
        [draft.termId, gradeId, classId, draft.subjectId, draft.action, draft.accountId, draft.position,
            draft.assignmentId, version]))).digest("hex");
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        const previous = await batchReceipt(tx, schoolId, requestId);
        if (previous) {
            if (previous.actorId !== managerAccountId || previous.digest !== digest)
                throw authorizationError("请求与原草稿不一致", "TEACHING_BATCH_MISMATCH", 409);
            return previous.result;
        }
        const rows = await reviewBatch(tx, args, items, true);
        if (rows.some((row, i) => row.version !== items[i].version)) return {state: "STALE", rows};
        if (rows.some(row => blocked.has(row.state))) return {state: "BLOCKED", rows};
        if (!rows.some(row => ["ADD", "CHANGE", "REMOVE"].includes(row.state))) throw invalidDraft();
        const changes = [];
        for (const [i, row] of rows.entries()) {
            const {draft, classId} = items[i];
            const applied = await applyTeachingRows(tx, draft, [row], false);
            changes.push({classId, subjectId: draft.subjectId, state: row.state, version: row.version,
                memberRole: row.memberRole, nextRole: row.nextRole,
                assignmentId: applied.rows[0].assignmentId ?? draft.assignmentId});
        }
        const result = {state: "APPLIED", requestId, termId: input.termId, changes};
        await tx.$executeRaw`INSERT INTO "TeachingBatchReceipt" ("schoolId", "requestId", "actorId", digest, result)
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${digest}, ${JSON.stringify(result)}::jsonb)`;
        return result;
    }, {timeout: 30000});
}
