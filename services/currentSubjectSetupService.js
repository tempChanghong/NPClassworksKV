import {createHash} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {schoolManagementAdminUrl} from "./schoolManagementOverviewService.js";
import {writeAuditLog} from "./auditLogService.js";

const roomFields = {id: true, name: true, gradeId: true, isActive: true};
const blocked = new Set(["WALKING_CONFLICT", "INVALID"]);
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 191 && value.trim() === value;
const pairKey = ({classId, subjectId}) => JSON.stringify([classId, subjectId]);

function invalidDraft() {
    return authorizationError("请核对班级与学科，每次最多配置 4000 个班级与学科组合", "SUBJECT_SETUP_DRAFT_INVALID", 422);
}

async function assertCurrentTerm(tx, schoolId, termId, lock) {
    if (!validId(termId)) throw invalidDraft();
    const terms = lock
        ? await tx.$queryRaw`SELECT id FROM "AcademicTerm" WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`
        : await tx.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: {id: true}});
    if (terms.length !== 1 || terms[0].id !== termId)
        throw authorizationError("当前启用学期已变化，请重新选择班级", "SUBJECT_SETUP_TERM_CHANGED", 409);
}

async function anchorRoom(tx, termId, classId) {
    const room = await tx.workspace.findFirst({where: {id: classId, termId, type: "ADMIN_CLASS"}, select: roomFields});
    if (!room?.isActive) throw authorizationError("入口班级已停用或不在当前学期", "SUBJECT_SETUP_CLASS_CHANGED", 409);
    return room;
}

export async function getCurrentSubjectSetup({managerAccountId, schoolId, classId, termId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        await assertCurrentTerm(tx, schoolId, termId, false);
        const anchor = await anchorRoom(tx, termId, classId);
        const [classes, subjects] = await Promise.all([
            tx.workspace.findMany({
                where: {termId, type: "ADMIN_CLASS", isActive: true, ...(anchor.gradeId ? {gradeId: anchor.gradeId} : {id: classId})},
                select: {id: true, name: true}, orderBy: [{code: "asc"}, {id: "asc"}],
            }),
            tx.subject.findMany({where: {schoolId}, select: {id: true, name: true, code: true},
                orderBy: [{sortOrder: "asc"}, {code: "asc"}]}),
        ]);
        return {schoolId, termId, classes, subjects, adminUrl: schoolManagementAdminUrl()};
    }, {isolationLevel: "RepeatableRead", timeout: 15000});
}

function readTargets(input) {
    const {termId, targets} = input ?? {};
    if (!validId(termId) || !Array.isArray(targets) || targets.length < 1 || targets.length > 4000 ||
        targets.some(row => !validId(row?.classId) || !validId(row?.subjectId)) ||
        new Set(targets.map(pairKey)).size !== targets.length) throw invalidDraft();
    return {termId, targets, classIds: [...new Set(targets.map(row => row.classId))],
        subjectIds: [...new Set(targets.map(row => row.subjectId))]};
}

function describeCell(room, subject, sameGrade, rule, sources) {
    if (!room?.isActive || !sameGrade) return ["INVALID", "班级已停用、转年级或不在当前学期。"];
    if (!subject) return ["INVALID", "学科已不存在或不属于本校。"];
    if (rule?.deliveryMode === "COURSE_GROUP" || sources.length)
        return ["WALKING_CONFLICT", "与走班安排冲突，原规则和来源关系将保留。"];
    if (rule?.deliveryMode === "ADMIN_CLASS") return ["PRESENT", "已随班开设，保留原规则。"];
    return ["ADD", "将新增随行政班授课。"];
}

async function readCells(tx, {managerAccountId, schoolId, classId}, draft, lock) {
    const {termId, targets, classIds, subjectIds} = draft;
    await assertCurrentTerm(tx, schoolId, termId, lock);
    if (lock) {
        const lockIds = [...new Set([classId, ...classIds])];
        await tx.$queryRaw`SELECT id FROM "Workspace" WHERE "termId" = ${termId} AND type = 'ADMIN_CLASS'
            AND id = ANY(${lockIds}::varchar[]) ORDER BY id FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "Subject" WHERE "schoolId" = ${schoolId}
            AND id = ANY(${subjectIds}::varchar[]) ORDER BY id FOR SHARE`;
    }
    const anchor = await anchorRoom(tx, termId, classId);
    const [rooms, subjects] = await Promise.all([
        tx.workspace.findMany({where: {termId, type: "ADMIN_CLASS", id: {in: classIds}},
            select: {...roomFields,
                subjectRules: {where: {subjectId: {in: subjectIds}}, select: {
                    subjectId: true, deliveryMode: true, isCompulsory: true, updatedAt: true, createdAt: true,
                }},
                sourcedCourseGroups: {where: {workspace: {type: "COURSE_GROUP", subjectId: {in: subjectIds}}},
                    select: {workspaceId: true, workspace: {select: {subjectId: true}}}, orderBy: {workspaceId: "asc"}},
            }}),
        tx.subject.findMany({where: {schoolId, id: {in: subjectIds}}, select: {id: true, name: true}}),
    ]);
    const byRoom = new Map(rooms.map(room => [room.id, room]));
    const bySubject = new Map(subjects.map(subject => [subject.id, subject]));
    return targets.map(target => {
        const room = byRoom.get(target.classId), subject = bySubject.get(target.subjectId);
        const sameGrade = target.classId === classId || anchor.gradeId !== null && room?.gradeId === anchor.gradeId;
        const rule = room?.subjectRules.find(item => item.subjectId === target.subjectId);
        const sources = room?.sourcedCourseGroups.filter(item => item.workspace.subjectId === target.subjectId)
            .map(item => item.workspaceId) ?? [];
        const [state, message] = describeCell(room, subject, sameGrade, rule, sources);
        const version = createHash("sha256").update(JSON.stringify([
            managerAccountId, schoolId, classId, termId, target.classId, target.subjectId, anchor.gradeId,
            room?.gradeId, room?.name, subject?.name, state, rule, sources,
        ])).digest("hex");
        return {classId: target.classId, className: room?.name ?? "原班级", subjectId: target.subjectId,
            subjectName: subject?.name ?? "原学科", state, message, version};
    });
}

export async function previewCurrentSubjectSetup(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        return {rows: await readCells(tx, args, readTargets(args.input), false)};
    }, {isolationLevel: "RepeatableRead", timeout: 15000});
}

function expectedVersions(expected, targets) {
    const selected = new Set(targets.map(pairKey));
    if (!Array.isArray(expected) || expected.length !== selected.size ||
        expected.some(row => !row || !selected.has(pairKey(row)) || typeof row.version !== "string" ||
            !/^[a-f0-9]{64}$/.test(row.version)) ||
        new Set(expected.map(pairKey)).size !== selected.size) throw invalidDraft();
    return new Map(expected.map(row => [pairKey(row), row.version]));
}

export async function commitCurrentSubjectSetup(args) {
    return prisma.$transaction(async tx => {
        const {managerAccountId, schoolId, classId} = args;
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        const draft = readTargets(args.input);
        const versions = expectedVersions(args.input.expected, draft.targets);
        const rows = await readCells(tx, args, draft, true);
        if (rows.every(row => row.state === "PRESENT")) return {state: "APPLIED", rows};
        const stale = rows.filter(row => versions.get(pairKey(row)) !== row.version);
        if (stale.length) return {state: "STALE", rows: stale};
        if (rows.some(row => blocked.has(row.state))) return {state: "BLOCKED", rows};
        const additions = rows.filter(row => row.state === "ADD");
        await tx.administrativeClassSubject.createMany({data: additions.map(row =>
            ({administrativeClassId: row.classId, subjectId: row.subjectId, deliveryMode: "ADMIN_CLASS"}))});
        const changed = [...new Set(additions.map(row => row.classId))];
        // Advance the old web editor's version too, in its millisecond precision.
        await tx.$executeRaw`UPDATE "Workspace" SET "updatedAt" = GREATEST(date_trunc('milliseconds', clock_timestamp()),
            date_trunc('milliseconds', "updatedAt") + interval '1 millisecond') WHERE id = ANY(${changed}::varchar[])`;
        await writeAuditLog({schoolId, actorAccountId: managerAccountId, actorType: "ACCOUNT",
            action: "ADMIN_CLASS_SUBJECT_RULES_ADDED", entityType: "WORKSPACE", entityId: classId,
            summary: `为 ${changed.length} 个行政班新增 ${additions.length} 项随班授课规则`,
            metadata: {termId: draft.termId, classCount: changed.length, ruleCount: additions.length},
            requestPath: `/api/v2/admin/schools/${schoolId}/current-term/administrative-classes/${classId}/subject-setup`,
            requestMethod: "POST", statusCode: 200}, tx);
        return {state: "APPLIED", rows: rows.map(row => row.state === "ADD"
            ? {...row, state: "ADDED", message: "已新增随行政班授课。"} : row)};
    }, {timeout: 30000});
}
