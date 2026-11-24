import {createHash} from "node:crypto";
import {normalizeWorkspaceCode, validateCourseGroupFields} from "../domain/academicStructureManagement.js";
import {workspaceIdentityConflict} from "../domain/workspaceIdentity.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager} from "./academicAuthorizationService.js";
import {lockTermActivation} from "./academicTermTransitionService.js";
import {upsertAssignmentRecords} from "./teachingRelationshipService.js";
import {readScopedTerm} from "./scopedTermStructure.js";
import {gradePlanError as error, readGradePlan, readGradePlanOptions, teacherIdentity, viewAssignment, viewGroup, viewRule}
    from "./gradeTeachingPlanReadService.js";

const modes = new Set(["ADMIN_CLASS", "COURSE_GROUP", "UNCONFIGURED"]);
const operations = new Set(["CREATE", "UPDATE", "RETIRE", "RESTORE", "RECLASSIFY"]);
const roles = new Set(["PRIMARY", "CO_TEACHER"]);
const actionableTeachingIssues = new Set(["MULTIPLE_PRIMARY_TEACHERS", "DISABLED_TEACHER_ASSIGNED", "TEACHING_ASSIGNMENT_SUBJECT_CONFLICT"]);
const id = value => typeof value === "string" && value.length > 0 && value.length <= 191 && value.trim() === value;
const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const version = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unique = values => new Set(values).size === values.length;
const invalid = (message = "请核对年级、科目和调整项目。") => error(message, "GRADE_PLAN_INVALID", 422);
const roomKey = (room, subject) => room + ":" + subject;

function draftOf(input, routeTermId) {
    const {termId, gradeId, subjectId, rules = [], groups = [], assignments = [], expectedIssue} = input ?? {};
    if (![termId, gradeId, subjectId].every(id) || routeTermId !== undefined && termId !== routeTermId ||
        ![rules, groups, assignments].every(Array.isArray) ||
        rules.length > 500 || groups.length > 100 || assignments.length > 500) throw invalid();

    const normalizedRules = rules.map(row => {
        if (![row?.classId, row?.subjectId].every(id) || !modes.has(row.mode) || typeof row.compulsory !== "boolean") throw invalid();
        return {classId: row.classId, subjectId: row.subjectId, mode: row.mode, compulsory: row.mode !== "UNCONFIGURED" && row.compulsory};
    });
    const normalizedGroups = groups.map(row => {
        if (!id(row?.key) || !operations.has(row.operation) ||
            (row.operation === "CREATE" ? row.groupId != null : !id(row.groupId) || row.key !== row.groupId)) throw invalid();
        if (row.operation === "RETIRE") return {key: row.key, groupId: row.groupId, operation: row.operation};
        const {sourceClassIds} = row;
        if (!id(row.subjectId) || typeof row.isStudentSelectable !== "boolean" || !Array.isArray(sourceClassIds) ||
            !sourceClassIds.every(id) || !unique(sourceClassIds) || sourceClassIds.length > 500) throw invalid();
        const name = typeof row.name === "string" ? row.name.trim() : "";
        return {key: row.key, groupId: row.groupId ?? null, operation: row.operation, subjectId: row.subjectId,
            name, code: normalizeWorkspaceCode(row.code), isStudentSelectable: row.isStudentSelectable,
            sourceClassIds: [...sourceClassIds].sort()};
    });
    const normalizedAssignments = assignments.map(row => {
        if (!id(row?.workspaceKey) || !id(row.subjectId) || !["ADD", "REMOVE"].includes(row.action) ||
            (row.action === "REMOVE" ? !id(row.assignmentId) : !id(row.accountId) || !roles.has(row.position))) throw invalid();
        return {workspaceKey: row.workspaceKey, subjectId: row.subjectId, action: row.action,
            accountId: row.action === "ADD" ? row.accountId : null, position: row.action === "ADD" ? row.position : null,
            assignmentId: row.action === "REMOVE" ? row.assignmentId : null};
    });
    if (!unique(normalizedRules.map(row => roomKey(row.classId, row.subjectId))) || !unique(normalizedGroups.map(row => row.key)) ||
        !unique(normalizedAssignments.map(row => JSON.stringify([row.workspaceKey, row.subjectId, row.action, row.assignmentId ?? row.accountId]))))
        throw invalid("同一班级、科目或任课关系存在重复调整。");
    const draft = {termId, gradeId, subjectId, rules: normalizedRules, groups: normalizedGroups, assignments: normalizedAssignments};
    if (expectedIssue == null) return draft;
    const {code, workspaceId, subjectId: issueSubject, accountId} = expectedIssue;
    if (!actionableTeachingIssues.has(code) || !id(workspaceId) || issueSubject !== subjectId ||
        (code === "MULTIPLE_PRIMARY_TEACHERS" ? accountId != null : !id(accountId)) ||
        rules.length || groups.length || !assignments.length ||
        normalizedAssignments.some(row => row.action !== "REMOVE" || row.workspaceKey !== workspaceId || row.subjectId !== subjectId))
        throw invalid("原待办只能处理其对应的班科任课。");
    return {...draft, expectedIssue: {code, workspaceId, subjectId, accountId: accountId ?? null}};
}

const emptyWorkspace = (group, gradeId) => ({
    id: group.key, name: group.name, code: group.code, type: "COURSE_GROUP", gradeId, subjectId: group.subjectId,
    isActive: true, isStudentSelectable: group.isStudentSelectable, sourceClasses: [], teachingAssignments: [],
    members: [], pendingInvitations: [], publicationIds: [], activePublicationIds: [],
});

function planChanges(context, draft) {
    const {result, term, workspaces, teachers, occupied} = context;
    const rooms = new Map(workspaces.map(row => [row.id, row]));
    const beforeGroups = new Map(workspaces.filter(row => row.type === "COURSE_GROUP").map(row => [row.id, row]));
    const afterGroups = new Map(beforeGroups);
    const allowedSubjects = new Set(result.subjects.map(row => row.id));
    const subjectNames = new Map(result.subjects.map(row => [row.id, row.name]));
    const selectedSubjects = new Set([draft.subjectId]);
    const teachersById = new Map(teachers.map(row => [row.id, row]));
    const occupiedByCode = new Map(occupied.map(row => [row.code, row]));
    const codes = new Set();
    const issues = [], notices = [], teacherChanges = [], groupChanges = [];
    const touched = new Map(), groupKeys = new Set(), ruleOverrides = new Map(), assignmentOverrides = new Map();
    const issue = (key, code, message) => issues.push({key, code, message});
    const touch = (classId, subjectId) => {
        if (classId && subjectId) touched.set(roomKey(classId, subjectId), {classId, subjectId});
    };
    const sources = row => row?.sourceClasses.map(item => item.administrativeClassId) ?? [];
    const assignmentsFor = (room, subjectId) => room?.teachingAssignments.filter(row => row.subjectId === subjectId) ?? [];
    const ruleFor = (classId, subjectId) => {
        const baseline = rooms.get(classId)?.subjectRules?.find(row => row.subjectId === subjectId);
        return ruleOverrides.get(roomKey(classId, subjectId)) ?? (baseline ? viewRule(baseline) :
            {subjectId, mode: "UNCONFIGURED", compulsory: false});
    };

    if (draft.expectedIssue) {
        const {code, workspaceId, subjectId, accountId} = draft.expectedIssue;
        const room = rooms.get(workspaceId);
        const isGroup = room?.type === "COURSE_GROUP";
        const active = assignmentsFor(room, subjectId).filter(row => row.isActive);
        const teacher = active.find(row => row.accountId === accountId);
        const primary = active.filter(row => row.position === "PRIMARY");
        const originalTargets = draft.assignments.every(row => accountId === null
            ? primary.some(item => item.id === row.assignmentId) : row.assignmentId === teacher?.id);
        const stillApplies = room?.isActive && (!isGroup || room.subjectId === subjectId) && originalTargets && (
            code === "MULTIPLE_PRIMARY_TEACHERS" ? primary.length > 1 :
                code === "DISABLED_TEACHER_ASSIGNED" ? teacher?.account.localDisabled === true :
                    Boolean(teacher) && !isGroup && ruleFor(workspaceId, subjectId).mode !== "ADMIN_CLASS"
        );
        if (!stillApplies) issue(isGroup ? workspaceId : roomKey(workspaceId, subjectId), "GRADE_PLAN_ORIGINAL_ISSUE_RESOLVED",
            "原任课待办已变化或不再成立，请返回总览刷新。");
    }

    for (const change of draft.groups) {
        const key = change.key;
        const before = beforeGroups.get(key);
        groupKeys.add(key);
        const unavailable = change.operation === "CREATE" ? rooms.has(key) : !before ||
            (change.operation === "RESTORE" ? before.isActive : change.operation !== "RECLASSIFY" && !before.isActive);
        if (unavailable || before && before.subjectId !== draft.subjectId) {
            issue(key, "COURSE_GROUP_CHANGED", "教学班已变更或所选操作与当前启停状态不符。");
            continue;
        }
        if (change.operation === "RETIRE") {
            afterGroups.set(key, {...before, isActive: false});
        } else {
            if (!allowedSubjects.has(change.subjectId)) issue(key, "SUBJECT_INVALID", "所选学科不属于本校或已移除。");
            selectedSubjects.add(change.subjectId);
            const problems = validateCourseGroupFields(change);
            if (problems.length) issue(key, "COURSE_GROUP_INVALID", problems.join("。"));
            const collision = occupiedByCode.get(change.code);
            if (codes.has(change.code) || collision && collision.id !== before?.id)
                issue(key, "WORKSPACE_CODE_EXISTS", `代码 ${change.code} 已占用，请使用新的代码。`);
            codes.add(change.code);
            if (before && (change.operation === "RECLASSIFY") !== (before.subjectId !== change.subjectId))
                issue(key, "COURSE_GROUP_OPERATION_INVALID", "改科学科与所选操作不一致。");
            if (before && change.operation === "RECLASSIFY") {
                const conflict = workspaceIdentityConflict({...before, _count: {
                    publicationTargets: before.publicationIds.length, teachingAssignments: before.teachingAssignments.length,
                }}, {...before, subjectId: change.subjectId});
                if (conflict) issue(key, conflict.code, conflict.message);
            }

            const after = {...(before ?? emptyWorkspace(change, draft.gradeId)), name: change.name, code: change.code,
                subjectId: change.subjectId, isActive: change.operation === "RECLASSIFY" && before ? before.isActive : true,
                isStudentSelectable: change.isStudentSelectable,
                sourceClasses: change.sourceClassIds.map(administrativeClassId => ({administrativeClassId}))};
            afterGroups.set(key, after);
            for (const classId of change.sourceClassIds) {
                if (rooms.get(classId)?.type !== "ADMIN_CLASS" || !rooms.get(classId)?.isActive)
                    issue(key, "COURSE_GROUP_SOURCE_CHANGED", "来源行政班已停用、转出本年级或不属于当前学期。");
            }
        }
        const updated = afterGroups.get(key);
        for (const classId of sources(before)) touch(classId, before.subjectId);
        for (const classId of sources(updated)) touch(classId, updated.subjectId);
        groupChanges.push({key, operation: change.operation, current: before ? viewGroup(before) : null, after: viewGroup(updated)});
        if (["RETIRE", "RESTORE", "RECLASSIFY"].includes(change.operation) && before)
            notices.push({key, code: "COURSE_GROUP_ACCESS_REVIEW",
                message: `${before.name} · ${before.members.length} 条成员权限、${before.pendingInvitations.length} 份邀请、${before.teachingAssignments.length} 条任课记录、${before.activePublicationIds.length} 条生效发布。原关系保留在本教学班 ID。`});
    }

    for (const rule of draft.rules) {
        const key = roomKey(rule.classId, rule.subjectId);
        const room = rooms.get(rule.classId);
        touch(rule.classId, rule.subjectId);
        if (room?.type !== "ADMIN_CLASS" || !room.isActive || !allowedSubjects.has(rule.subjectId) || !selectedSubjects.has(rule.subjectId))
            issue(key, "GRADE_PLAN_CLASS_CHANGED", "行政班或学科不在本次调整范围。");
        else ruleOverrides.set(key, rule);
    }

    const assignmentOps = [...draft.assignments].sort((left, right) => (left.action === "REMOVE" ? 0 : 1) - (right.action === "REMOVE" ? 0 : 1));
    for (const change of assignmentOps) {
        const {workspaceKey, subjectId} = change;
        const room = afterGroups.get(workspaceKey) ?? rooms.get(workspaceKey);
        const isGroup = room?.type === "COURSE_GROUP";
        const before = rooms.get(workspaceKey);
        const key = isGroup ? workspaceKey : roomKey(workspaceKey, subjectId);
        const validRoom = room && (isGroup ? room.subjectId === subjectId : room.type === "ADMIN_CLASS");
        if (!validRoom || !selectedSubjects.has(subjectId) || !allowedSubjects.has(subjectId)) {
            issue(key, "GRADE_PLAN_ASSIGNMENT_SCOPE", "此任课不属于本次确认的班级和科目。");
            continue;
        }
        if (isGroup) {
            groupKeys.add(workspaceKey);
            for (const classId of sources(room)) touch(classId, subjectId);
        } else touch(workspaceKey, subjectId);
        const assignmentKey = roomKey(workspaceKey, subjectId);
        let active = assignmentOverrides.get(assignmentKey);
        if (!active) {
            active = assignmentsFor(before, subjectId).filter(row => row.isActive).map(viewAssignment);
            assignmentOverrides.set(assignmentKey, active);
        }

        if (change.action === "REMOVE") {
            const index = active.findIndex(row => row.id === change.assignmentId);
            if (index < 0) issue(key, "GRADE_PLAN_ASSIGNMENT_CHANGED", "指定任课已变化，请核对当前教师。");
            else {
                const membershipRole = before?.members.find(row => row.accountId === active[index].accountId)?.role ?? null;
                teacherChanges.push({key, ...change, teacherName: active[index].teacherName, teacherIdentity: active[index].teacherIdentity,
                    previousPosition: active[index].position, membership: membershipRole ? "KEEP" : "NONE",
                    membershipRole, membershipAfterRole: membershipRole});
                active.splice(index, 1);
            }
            continue;
        }
        const teacher = teachersById.get(change.accountId);
        const matched = active.find(row => row.accountId === change.accountId);
        if (!teacher || !room.isActive || !isGroup && ruleFor(room.id, subjectId).mode !== "ADMIN_CLASS") {
            issue(key, "GRADE_PLAN_TEACHER_INVALID", "教师已不在本校、班级已停用，或本班并未选择随班授课。");
            continue;
        }
        const teacherName = teacher.name || teacher.localUsername || teacher.email || "教师";
        const membershipRole = before?.members.find(row => row.accountId === change.accountId)?.role ?? null;
        if (matched?.position === change.position) {
            teacherChanges.push({key, ...change, teacherName, teacherIdentity: teacherIdentity(teacher), previousPosition: matched.position, unchanged: true,
                membership: membershipRole ? "KEEP" : "NONE", membershipRole, membershipAfterRole: membershipRole});
            continue;
        }
        if (matched || change.position === "PRIMARY" && active.some(row => row.position === "PRIMARY")) {
            issue(key, "GRADE_PLAN_TEACHER_CONFLICT", "班级已有其他主讲或该教师已有任课。请明确处理原任课后再保存。");
            continue;
        }
        const role = change.position === "PRIMARY" ? "TEACHER" : "ASSISTANT";
        const membership = !membershipRole ? "ADD" :
            membershipRole === "VIEWER" || membershipRole === "ASSISTANT" && role === "TEACHER" ? "UPGRADE" : "KEEP";
        teacherChanges.push({key, ...change, teacherName, teacherIdentity: teacherIdentity(teacher), membership, membershipRole,
            membershipAfterRole: membership === "KEEP" ? membershipRole : role});
        active.push({id: "", subjectId, accountId: change.accountId, position: change.position, teacherName,
            teacherIdentity: teacherIdentity(teacher), isActive: true});
    }

    function activeGroups(groups, room, subjectId) {
        return [...groups.values()].filter(row => row.isActive && row.subjectId === subjectId && sources(row).includes(room));
    }
    function describe(groups, classId, subjectId, rule, after) {
        const linked = activeGroups(groups, classId, subjectId);
        const direct = after ? assignmentOverrides.get(roomKey(classId, subjectId)) : null;
        return {mode: rule.mode, compulsory: rule.compulsory,
            choices: rule.mode === "COURSE_GROUP" ? linked.filter(row => row.isStudentSelectable)
                .map(row => ({id: row.id, name: row.name, code: row.code})) : [],
            assignments: direct ?? assignmentsFor(rooms.get(classId), subjectId).filter(row => row.isActive).map(viewAssignment),
            groups: linked.map(row => ({id: row.id, name: row.name, code: row.code, isStudentSelectable: row.isStudentSelectable,
                assignments: (after ? assignmentOverrides.get(roomKey(row.id, subjectId)) : null) ??
                    assignmentsFor(row, subjectId).filter(item => item.isActive).map(viewAssignment)}))};
    }

    const evidence = new Map();
    const addEvidence = (key, data) => evidence.set(key, hash(data));
    const rows = [...touched.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, {classId, subjectId}]) => {
        const room = rooms.get(classId);
        const original = room?.subjectRules?.find(row => row.subjectId === subjectId);
        const afterRule = ruleFor(classId, subjectId);
        const current = describe(beforeGroups, classId, subjectId, original ? viewRule(original) :
            {subjectId, mode: "UNCONFIGURED", compulsory: false}, false);
        const after = describe(afterGroups, classId, subjectId, afterRule, true);
        if (room?.isActive) {
            if (after.groups.length && after.mode !== "COURSE_GROUP")
                issue(key, "GRADE_PLAN_WALKING_SOURCE_CONFLICT", "此科仍关联启用中的走班。请在本方案内移出来源或停用相应教学班。");
            if (after.mode !== "ADMIN_CLASS" && after.assignments.length)
                issue(key, "GRADE_PLAN_ADMIN_TEACHING_CONFLICT", "随班任课仍有效。请保留随班，或明确移除此科的相关任课。");
            if (after.mode === "COURSE_GROUP" && !after.choices.length) {
                if (after.compulsory)
                    issue(key, "GRADE_PLAN_COMPULSORY_UNCOVERED", "必修走班科目没有可选教学班，请补覆盖或改为随班。");
                else notices.push({key, code: "GRADE_PLAN_WALKING_UNCOVERED", message: "该行没有可选走班，学生仅可明确选择不修读。"});
            }
            if (after.mode === "ADMIN_CLASS" && !after.assignments.length)
                notices.push({key, code: "GRADE_PLAN_TEACHER_PENDING", message: result.term && result.term.status !== "ACTIVE"
                    ? "可保存后在本学期的任课页继续分配此班教师。" : "可保存后从学校总览补任课。"});
        }
        addEvidence(key, [room?.isActive, room?.gradeId, room?.name, room?.code, original, current,
            assignmentsFor(room, subjectId).map(item => [item.id, item.isActive, item.updatedAt, item.account.localDisabled]),
            draft.assignments.filter(item => item.workspaceKey === classId && item.subjectId === subjectId).map(item => {
                const accountId = item.action === "REMOVE"
                    ? assignmentsFor(room, subjectId).find(row => row.id === item.assignmentId)?.accountId : item.accountId;
                const member = room?.members.find(row => row.accountId === accountId);
                return [accountId, member?.role, member?.updatedAt];
            })]);
        return {key, classId, className: room?.name ?? classId, code: room?.code ?? "", subjectId,
            subjectName: subjectNames.get(subjectId) ?? subjectId, current, after};
    });

    for (const key of groupKeys) {
        const group = beforeGroups.get(key);
        const change = draft.groups.find(item => item.key === key);
        addEvidence(key, [group ? viewGroup(group) : null, group?.updatedAt, group?.publicationIds, group?.activePublicationIds,
            group?.teachingAssignments.map(row => [row.id, row.subjectId, row.position, row.isActive, row.updatedAt, row.account.localDisabled]),
            group?.members.map(row => [row.accountId, row.role, row.updatedAt]), change?.code ? occupiedByCode.get(change.code) : null]);
    }
    for (const accountId of new Set(draft.assignments.map(row => row.accountId).filter(Boolean)))
        addEvidence("teacher:" + accountId, teachersById.get(accountId) ?? null);
    addEvidence("scope", [result.scopeVersion ?? term, draft.gradeId, [...selectedSubjects].sort().map(key => result.subjects.find(row => row.id === key))]);
    const versions = [...evidence.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, version]) => ({key, version}));
    return {version: hash([result.schoolId, draft, versions]), evidence: versions, rows, issues, notices, groupChanges,
        teacherChanges, canApply: issues.length === 0 && (draft.rules.length + draft.groups.length + draft.assignments.length > 0)};
}

async function observe(tx, args, draft, lock = false) {
    const context = await readGradePlan(tx, {...args, ...draft}, {lock,
        teacherIds: [...new Set([...draft.assignments.map(row => row.accountId), draft.expectedIssue?.accountId].filter(Boolean))]});
    return planChanges(context, draft);
}

export function previewGradeTeachingPlan(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        return observe(tx, args, draftOf(args.input, args.termScope ? args.termId : undefined));
    }, readGradePlanOptions);
}

async function receiptOf(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", result, digest FROM "GradeTeachingPlanReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

export function getGradeTeachingPlanReceipt({managerAccountId, schoolId, requestId, termId, termScope}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const row = uuid(requestId) ? await receiptOf(tx, schoolId, requestId) : null;
        if (row?.actorId !== managerAccountId || termScope && row.result.termId !== termId)
            throw error("暂未找到本次调整回执。", "GRADE_PLAN_RECEIPT_NOT_FOUND", 404);
        if (termScope) await readScopedTerm(tx, schoolId, termId);
        return row.result;
    }, readGradePlanOptions);
}

async function applyPlan(tx, draft, preview) {
    const createdGroups = [];
    for (const group of draft.groups) {
        if (group.operation === "RETIRE") {
            await tx.workspace.update({where: {id: group.groupId}, data: {isActive: false}});
            continue;
        }
        const fields = {name: group.name, code: group.code, subjectId: group.subjectId, isStudentSelectable: group.isStudentSelectable};
        const {current, after} = preview.groupChanges.find(row => row.key === group.key);
        const saved = group.groupId ? await tx.workspace.update({where: {id: group.groupId}, data: {...fields, isActive: after.isActive}})
            : await tx.workspace.create({data: {...fields, type: "COURSE_GROUP", termId: draft.termId, gradeId: draft.gradeId}});
        if (!group.groupId) createdGroups.push({key: group.key, id: saved.id});
        const old = current?.sourceClassIds ?? [];
        const added = group.sourceClassIds.filter(classId => !old.includes(classId));
        const removed = old.filter(classId => !group.sourceClassIds.includes(classId));
        if (removed.length) await tx.workspaceSourceClass.deleteMany({where: {workspaceId: saved.id, administrativeClassId: {in: removed}}});
        if (added.length) await tx.workspaceSourceClass.createMany({data: added.map(administrativeClassId => ({workspaceId: saved.id, administrativeClassId}))});
    }

    if (draft.rules.length) {
        await tx.workspace.updateMany({where: {id: {in: [...new Set(draft.rules.map(row => row.classId))]}}, data: {updatedAt: new Date()}});
    }
    for (const rule of draft.rules) {
        const identity = {administrativeClassId: rule.classId, subjectId: rule.subjectId};
        if (rule.mode === "UNCONFIGURED") await tx.administrativeClassSubject.deleteMany({where: identity});
        else {
            const fields = {deliveryMode: rule.mode, isCompulsory: rule.compulsory};
            await tx.administrativeClassSubject.upsert({where: {administrativeClassId_subjectId: identity},
                update: fields, create: {...identity, ...fields}});
        }
    }

    const realIds = new Map(createdGroups.map(row => [row.key, row.id]));
    for (const item of preview.teacherChanges) {
        if (item.unchanged) continue;
        if (item.action === "REMOVE") await tx.teachingAssignment.update({where: {id: item.assignmentId}, data: {isActive: false}});
        else await upsertAssignmentRecords(tx, {workspaceIds: [realIds.get(item.workspaceKey) ?? item.workspaceKey],
            subjectId: item.subjectId, accountId: item.accountId, position: item.position});
    }
    return createdGroups;
}

export async function commitGradeTeachingPlan(args) {
    const {input, schoolId, managerAccountId, actorToken} = args;
    const draft = draftOf(input, args.termScope ? args.termId : undefined);
    if (!uuid(input.requestId) || !version(input.expectedVersion) || !Array.isArray(input.expectedEvidence) ||
        !input.expectedEvidence.every(row => typeof row?.key === "string" && row.key.length <= 384 && row.key.length > 0 && version(row.version)))
        throw invalid("请先预览并核对本次调整。");
    const requestId = input.requestId.toLowerCase();
    const digest = hash(args.termScope ? [draft, input.expectedVersion, args.termScope.expectedScope] : [draft, input.expectedVersion]);
    try {
        return await prisma.$transaction(async tx => {
            await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
            const previous = await receiptOf(tx, schoolId, requestId);
            if (previous) {
                if (previous.actorId !== managerAccountId || previous.digest !== digest)
                    throw error("此请求编号已用于其他调整。", "GRADE_PLAN_REQUEST_CONFLICT");
                return {state: "APPLIED", receipt: previous.result};
            }
            const preview = await observe(tx, args, draft, true);
            if (preview.version !== input.expectedVersion) {
                const old = new Map(input.expectedEvidence.map(row => [row.key, row.version]));
                const changedKeys = preview.evidence.filter(row => old.get(row.key) !== row.version).map(row => row.key);
                for (const key of old.keys()) if (!preview.evidence.some(row => row.key === key)) changedKeys.push(key);
                return {state: "STALE", preview, changedKeys};
            }
            if (!preview.canApply) return {state: "BLOCKED", preview};
            const createdGroups = await applyPlan(tx, draft, preview);
            const receipt = {requestId, termId: draft.termId, gradeId: draft.gradeId, subjectId: draft.subjectId, createdGroups};
            await tx.$executeRaw`INSERT INTO "GradeTeachingPlanReceipt" ("schoolId", "requestId", "actorId", result, digest)
                VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${JSON.stringify(receipt)}::jsonb, ${digest})`;
            return {state: "APPLIED", receipt};
        }, {timeout: 30000, isolationLevel: "ReadCommitted"});
    } catch (cause) {
        if (cause.code === "P2002") throw error("有教学空间代码已被使用，请刷新预览。", "WORKSPACE_CODE_EXISTS");
        throw cause;
    }
}
