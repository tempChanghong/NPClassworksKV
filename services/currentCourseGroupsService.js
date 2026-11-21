import {createHash} from "node:crypto";
import {normalizeWorkspaceCode, validateCourseGroupFields} from "../domain/academicStructureManagement.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";

const id = value => typeof value === "string" && value.length > 0 && value.length <= 191 && value.trim() === value;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const error = (message, code, status = 409) => authorizationError(message, code, status);
const invalid = message => error(message ?? "请核对走班教学班配置", "COURSE_GROUP_INVALID", 422);
const readOptions = {isolationLevel: "RepeatableRead", timeout: 15000};
const label = {id: true, name: true, code: true};
const assignmentSelect = {id: true, accountId: true, position: true, subjectId: true, updatedAt: true,
    account: {select: {name: true, localUsername: true, email: true}}};

function assignments(workspace, subjectId) {
    return (workspace?.teachingAssignments ?? []).filter(row => row.subjectId === subjectId)
        .map(({id, accountId, position, account}) => ({
            id, accountId, position, teacherName: account.name || account.localUsername || account.email || "教师",
        }));
}

function draftOf(input) {
    const {termId, groupId = null, gradeId, subjectId, isStudentSelectable, sourceClassIds} = input ?? {};
    const code = normalizeWorkspaceCode(input?.code);
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    if (![termId, gradeId, subjectId].every(id) || groupId !== null && !id(groupId) ||
        typeof isStudentSelectable !== "boolean" || !Array.isArray(sourceClassIds) ||
        sourceClassIds.length > 500 || !sourceClassIds.every(id) || new Set(sourceClassIds).size !== sourceClassIds.length) throw invalid();
    const errors = validateCourseGroupFields({code, name, subjectId, sourceClassIds});
    if (errors.length) throw invalid(errors.join("。"));
    return {termId, groupId, gradeId, subjectId, name, code, isStudentSelectable, sourceClassIds: [...sourceClassIds].sort()};
}

function requestIdOf(value) {
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
        throw invalid("走班提交请求编号无效");
    return value.toLowerCase();
}

async function currentTerm(tx, schoolId, expected, lock = false) {
    const terms = lock
        ? await tx.$queryRaw`SELECT id, name, "updatedAt" FROM "AcademicTerm" WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`
        : await tx.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: {id: true, name: true, updatedAt: true}, take: 2});
    const term = terms.length === 1 ? terms[0] : null;
    if (expected !== undefined && (!term || term.id !== expected))
        throw error("当前启用学期已切换，请返回核对走班目标", "COURSE_GROUP_TERM_CHANGED");
    return term;
}

export function getCurrentCourseGroups({managerAccountId, schoolId, termId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const term = await currentTerm(tx, schoolId, termId);
        const context = {schoolId, termId: term?.id ?? null, termName: term?.name ?? null};
        if (!term) return {...context, grades: [], subjects: [], classes: [], groups: []};
        const [grades, subjects, spaces] = await Promise.all([
            tx.grade.findMany({where: {termId: term.id}, orderBy: [{sortOrder: "asc"}, {id: "asc"}], select: label}),
            tx.subject.findMany({where: {schoolId}, orderBy: [{sortOrder: "asc"}, {id: "asc"}], select: label}),
            tx.workspace.findMany({where: {termId: term.id, gradeId: {not: null}, isActive: true, type: {in: ["ADMIN_CLASS", "COURSE_GROUP"]}},
                orderBy: [{code: "asc"}, {id: "asc"}], select: {...label, gradeId: true, subjectId: true, type: true, isStudentSelectable: true,
                    sourceClasses: {select: {administrativeClassId: true}, orderBy: {administrativeClassId: "asc"}},
                    subjectRules: {select: {subjectId: true, deliveryMode: true}},
                    teachingAssignments: {where: {isActive: true}, select: assignmentSelect, orderBy: {id: "asc"}}}}),
        ]);
        const gradeIds = new Set(grades.map(row => row.id));
        const subjectIds = new Set(subjects.map(row => row.id));
        const classes = spaces.filter(row => row.type === "ADMIN_CLASS" && gradeIds.has(row.gradeId)).map(row => ({
            id: row.id, name: row.name, code: row.code, gradeId: row.gradeId,
            rules: row.subjectRules.filter(rule => subjectIds.has(rule.subjectId)).map(rule => ({
                subjectId: rule.subjectId, mode: rule.deliveryMode, assignments: assignments(row, rule.subjectId),
            })),
        }));
        const groups = spaces.filter(row => row.type === "COURSE_GROUP" && gradeIds.has(row.gradeId) && subjectIds.has(row.subjectId)).map(row => ({
            id: row.id, name: row.name, code: row.code, gradeId: row.gradeId, subjectId: row.subjectId, isStudentSelectable: row.isStudentSelectable,
            sourceClassIds: row.sourceClasses.map(source => source.administrativeClassId), assignments: assignments(row, row.subjectId),
        }));
        return {...context, grades, subjects, classes, groups};
    }, readOptions);
}

async function observe(tx, {managerAccountId, schoolId}, draft, lock = false) {
    const term = await currentTerm(tx, schoolId, draft.termId, lock);
    const {termId, groupId, gradeId, subjectId, code, sourceClassIds} = draft;
    const [grade, subject, group, occupied] = await Promise.all([
        tx.grade.findFirst({where: {id: gradeId, termId}, select: label}),
        tx.subject.findFirst({where: {id: subjectId, schoolId}, select: label}),
        groupId ? tx.workspace.findFirst({where: {id: groupId, termId, type: "COURSE_GROUP"}, select: {
            ...label, gradeId: true, subjectId: true, isActive: true, isStudentSelectable: true, updatedAt: true,
            sourceClasses: {select: {administrativeClassId: true}, orderBy: {administrativeClassId: "asc"}},
        }}) : null,
        tx.workspace.findUnique({where: {termId_code: {termId, code}}, select: label}),
    ]);
    const prior = new Set(group?.sourceClasses.map(row => row.administrativeClassId) ?? []);
    const selected = new Set(sourceClassIds);
    const ids = [...new Set([...prior, ...selected])].sort();
    const found = await tx.workspace.findMany({where: {id: {in: ids}, type: "ADMIN_CLASS", termId},
        select: {...label, gradeId: true, isActive: true,
            subjectRules: {where: {subjectId}, select: {deliveryMode: true, isCompulsory: true, updatedAt: true}},
            teachingAssignments: {where: {subjectId, isActive: true}, select: assignmentSelect, orderBy: {id: "asc"}},
            sourcedCourseGroups: {where: {workspace: {type: "COURSE_GROUP", termId, subjectId, isActive: true}},
                select: {workspace: {select: {id: true, name: true}}}, orderBy: {workspaceId: "asc"}},
        }});
    const rooms = new Map(found.map(row => [row.id, row]));
    const issues = [];
    if (!grade) issues.push({code: "GRADE_INVALID", message: "年级已变化，请重新核对。"});
    if (!subject) issues.push({code: "SUBJECT_INVALID", message: "学科已变化，请重新核对。"});
    if (groupId && (!group?.isActive || group.gradeId !== gradeId || group.subjectId !== subjectId))
        issues.push({code: "COURSE_GROUP_CHANGED", message: "原教学班已停用、改科或不在当前学期，请刷新。"});
    if (occupied && occupied.id !== groupId)
        issues.push({code: "WORKSPACE_CODE_EXISTS", message: `代码已由「${occupied.name}（${occupied.code}）」使用。请换一个代码。`});
    const rows = ids.map(classId => {
        const room = rooms.get(classId);
        const available = room?.isActive && room.gradeId === gradeId;
        const mode = available ? room.subjectRules[0]?.deliveryMode ?? "UNCONFIGURED" : "UNAVAILABLE";
        const courses = room?.sourcedCourseGroups.map(row => row.workspace) ?? [];
        const teaching = assignments(room, subjectId);
        const change = selected.has(classId) ? prior.has(classId) ? "KEEP" : "ADD" : "REMOVE";
        const blocked = change !== "REMOVE" && (!available || mode !== "COURSE_GROUP" && teaching.length > 0);
        const message = change === "REMOVE"
            ? courses.some(row => row.id !== groupId) ? "移出本教学班，其他教学班及授课规则保留。" : "移出本教学班，保留走班规则。若无其他覆盖，将产生待办。"
            : !available ? "来源班已停用、移出年级或不属于当前学期。"
            : blocked ? "该科已有行政班任课。请先在原班任课页处理，再预览。"
            : mode === "COURSE_GROUP" ? "沿用已设走班规则。"
            : mode === "ADMIN_CLASS" ? "将本班该科从随班改为走班，保留必修设置。"
            : "为本班该科新增走班规则。";
        return {classId, className: room?.name ?? classId, change, mode, groups: courses, assignments: teaching, blocked, message};
    });
    const version = hash([managerAccountId, schoolId, term, draft, grade, subject, group, occupied, rows,
        ids.map(classId => {
            const room = rooms.get(classId);
            return [room?.subjectRules[0], room?.teachingAssignments.map(row => row.updatedAt)];
        })]);
    const currentGroup = group ? {name: group.name, code: group.code, isStudentSelectable: group.isStudentSelectable} : null;
    return {version, rows, issues, currentGroup, canApply: issues.length === 0 && rows.every(row => !row.blocked)};
}

export function previewCurrentCourseGroup(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        return observe(tx, args, draftOf(args.input));
    }, readOptions);
}

async function receiptOf(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", "termId", "groupId", digest FROM "CurrentCourseGroupReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

const present = (requestId, row) => ({requestId, termId: row.termId, groupId: row.groupId});

export function getCurrentCourseGroupReceipt({managerAccountId, schoolId, requestId: request}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const requestId = requestIdOf(request);
        const row = await receiptOf(tx, schoolId, requestId);
        if (row?.actorId !== managerAccountId) throw error("暂未找到本次办理回执", "COURSE_GROUP_RECEIPT_NOT_FOUND", 404);
        return present(requestId, row);
    }, readOptions);
}

export function commitCurrentCourseGroup(args) {
    const {managerAccountId, schoolId, input} = args;
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        const draft = draftOf(input);
        const requestId = requestIdOf(input?.requestId);
        const {expectedVersion} = input;
        if (typeof expectedVersion !== "string" || !/^[0-9a-f]{64}$/.test(expectedVersion)) throw invalid("请先预览走班改动");
        const digest = hash([draft, expectedVersion]);
        const previous = await receiptOf(tx, schoolId, requestId);
        if (previous) {
            if (previous.actorId !== managerAccountId || previous.digest !== digest)
                throw error("原请求编号已用于其他走班操作", "COURSE_GROUP_REQUEST_CONFLICT");
            return {state: "APPLIED", receipt: present(requestId, previous)};
        }
        const preview = await observe(tx, args, draft, true);
        if (preview.version !== expectedVersion) return {state: "STALE", preview};
        if (!preview.canApply) return {state: "BLOCKED", preview};
        const {termId, gradeId, subjectId, name, code, isStudentSelectable} = draft;
        const fields = {name, code, isStudentSelectable};
        const group = await (draft.groupId
            ? tx.workspace.update({where: {id: draft.groupId}, data: fields, select: {id: true}})
            : tx.workspace.create({data: {...fields, termId, gradeId, subjectId, type: "COURSE_GROUP"}, select: {id: true}}))
            .catch(cause => {
                if (cause.code === "P2002") throw error("该教学空间代码已被使用，请更换并重新预览", "WORKSPACE_CODE_EXISTS");
                throw cause;
            });
        for (const {classId, change, mode} of preview.rows) {
            if (change !== "REMOVE" && mode !== "COURSE_GROUP")
                await tx.administrativeClassSubject.upsert({where: {administrativeClassId_subjectId: {administrativeClassId: classId, subjectId}},
                    update: {deliveryMode: "COURSE_GROUP"},
                    create: {administrativeClassId: classId, subjectId, deliveryMode: "COURSE_GROUP", isCompulsory: false}});
        }
        const added = preview.rows.filter(row => row.change === "ADD");
        const removed = preview.rows.filter(row => row.change === "REMOVE");
        if (added.length) await tx.workspaceSourceClass.createMany({data: added.map(({classId}) => ({workspaceId: group.id, administrativeClassId: classId}))});
        if (removed.length) await tx.workspaceSourceClass.deleteMany({where: {workspaceId: group.id,
            administrativeClassId: {in: removed.map(row => row.classId)}}});
        await tx.$executeRaw`INSERT INTO "CurrentCourseGroupReceipt" ("schoolId", "requestId", "actorId", "termId", "groupId", digest)
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${termId}, ${group.id}, ${digest})`;
        return {state: "APPLIED", receipt: {requestId, termId, groupId: group.id}};
    }, {timeout: 30000});
}
