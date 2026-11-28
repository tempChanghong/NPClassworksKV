import {authorizationError} from "./academicAuthorizationService.js";

const account = {select: {name: true, localUsername: true, email: true}};
const error = authorizationError;
const total = (rows, key) => rows.reduce((sum, row) => sum + row[key].length, 0);

export function normalizeTermCloneTarget(target, validateRange = false) {
    const academicYear = Number(target?.academicYear);
    const semester = Number(target?.semester);
    const name = typeof target?.name === "string" ? target.name.trim() : "";
    if (!name || !Number.isInteger(academicYear) || academicYear < 2000 || academicYear > 2200 ||
        !Number.isInteger(semester) || semester < 1 || semester > 3)
        throw error("需要有效的目标学期名称、学年和学期序号", "INVALID_TARGET_TERM", 400);
    const dates = {};
    for (const field of ["startsAt", "endsAt"]) {
        const value = target?.[field] ? new Date(target[field]) : null;
        if (value && !Number.isFinite(value.getTime()))
            throw error("请输入有效的学期日期", "INVALID_TARGET_TERM_DATE", 400, {field});
        dates[field] = value;
    }
    if (validateRange && dates.startsAt && dates.endsAt && dates.endsAt < dates.startsAt)
        throw error("学期结束日期不能早于开始日期", "INVALID_TARGET_TERM_RANGE", 400);
    return {name, academicYear, semester, ...dates};
}

export async function readTermClonePlan(client, sourceTermId, target, {transitionMode = target?.transitionMode === true, validateRange = false} = {}) {
    const settings = normalizeTermCloneTarget(target, validateRange);
    const carry = {
        workspaceMembers: target?.carryWorkspaceMembers !== false,
        teachingAssignments: !transitionMode || target?.carryTeachingAssignments !== false,
        leaderships: !transitionMode || target?.carryLeaderships !== false,
        pendingInvitations: !transitionMode || target?.carryPendingInvitations === true,
    };
    const source = await client.academicTerm.findUnique({where: {id: sourceTermId}, include: {
        grades: {orderBy: [{sortOrder: "asc"}, {id: "asc"}], include: {
            leaderships: {where: {isActive: true}, orderBy: {accountId: "asc"}, include: {account}},
        }},
        workspaces: {orderBy: [{code: "asc"}, {id: "asc"}], include: {
            subject: {select: {id: true, name: true, code: true}},
            subjectRules: {orderBy: {subjectId: "asc"}},
            sourceClasses: {orderBy: {administrativeClassId: "asc"}},
            members: {orderBy: {accountId: "asc"}},
            teachingAssignments: {where: {isActive: true}, orderBy: {id: "asc"}, include: {account}},
            leaderships: {where: {isActive: true}, orderBy: {accountId: "asc"}, include: {account}},
            pendingInvitations: {where: {claimedAt: null}, orderBy: [{normalizedEmail: "asc"}, {id: "asc"}]},
        }},
    }});
    if (!source) throw error("源学期不存在", "TERM_NOT_FOUND", 404);
    const {grades: sourceGrades, workspaces: sourceWorkspaces, ...term} = source;
    const grades = sourceGrades.map(row => ({...row, leaderships: carry.leaderships ? row.leaderships : []}));
    const workspaces = sourceWorkspaces.map(row => ({...row,
        members: carry.workspaceMembers ? row.members : [],
        teachingAssignments: carry.teachingAssignments ? row.teachingAssignments : [],
        leaderships: carry.leaderships && row.type === "ADMIN_CLASS" ? row.leaderships : [],
        pendingInvitations: carry.pendingInvitations ? row.pendingInvitations : [],
    }));
    const workspaceIds = new Set(workspaces.map(row => row.id));
    if (workspaces.some(row => row.sourceClasses.some(link => !workspaceIds.has(link.administrativeClassId))))
        throw error("来源学期含跨学期走班来源，请先在原学期核对", "TERM_DRAFT_STRUCTURE_INVALID", 409);
    return {term, settings, carry, grades, workspaces, counts: {
        grades: grades.length,
        administrativeClasses: workspaces.filter(row => row.type === "ADMIN_CLASS").length,
        courseGroups: workspaces.filter(row => row.type === "COURSE_GROUP").length,
        workspaces: workspaces.length,
        workspaceMembers: total(workspaces, "members"),
        teachingAssignments: total(workspaces, "teachingAssignments"),
        gradeLeaderships: total(grades, "leaderships"),
        classLeaderships: total(workspaces, "leaderships"),
        pendingInvitations: total(workspaces, "pendingInvitations"),
        sourceLinks: total(workspaces, "sourceClasses"),
    }};
}

export async function assertTermCloneTargetAvailable(client, {term, settings}) {
    const existing = await client.academicTerm.findUnique({
        where: {schoolId_academicYear_semester: {schoolId: term.schoolId, academicYear: settings.academicYear, semester: settings.semester}},
        select: {id: true, status: true},
    });
    if (existing) throw error("目标学年和学期已存在，可查看该学期", "TARGET_TERM_EXISTS", 409, {termId: existing.id, status: existing.status});
}

export async function applyTermClonePlan(tx, {term, settings, grades, workspaces}) {
    const created = await tx.academicTerm.create({data: {schoolId: term.schoolId, ...settings, status: "DRAFT"}});
    const gradesById = new Map();
    const workspacesById = new Map();
    for (const grade of grades) {
        const row = await tx.grade.create({data: {termId: created.id, name: grade.name, code: grade.code, sortOrder: grade.sortOrder}, select: {id: true}});
        gradesById.set(grade.id, row.id);
    }
    for (const workspace of workspaces) {
        const {subjectId, name, code, type, isActive, isStudentSelectable} = workspace;
        const row = await tx.workspace.create({data: {termId: created.id, gradeId: gradesById.get(workspace.gradeId) ?? null,
            subjectId, name, code, type, isActive, isStudentSelectable}, select: {id: true}});
        workspacesById.set(workspace.id, row.id);
    }

    const gradeDuties = grades.flatMap(row => row.leaderships.map(({accountId, position, isActive}) =>
        ({gradeId: gradesById.get(row.id), accountId, position, isActive})));
    const rules = [], sources = [], members = [], assignments = [], classDuties = [], invitations = [];
    for (const row of workspaces) {
        const workspaceId = workspacesById.get(row.id);
        rules.push(...row.subjectRules.map(({subjectId, deliveryMode, isCompulsory}) =>
            ({administrativeClassId: workspaceId, subjectId, deliveryMode, isCompulsory})));
        sources.push(...row.sourceClasses.map(({administrativeClassId}) =>
            ({workspaceId, administrativeClassId: workspacesById.get(administrativeClassId)})));
        members.push(...row.members.map(({accountId, role}) => ({workspaceId, accountId, role})));
        assignments.push(...row.teachingAssignments.map(({accountId, subjectId, position, isActive}) =>
            ({workspaceId, accountId, subjectId, position, isActive})));
        classDuties.push(...row.leaderships.map(({accountId, position, isActive}) =>
            ({administrativeClassId: workspaceId, accountId, position, isActive})));
        invitations.push(...row.pendingInvitations.map(({email, normalizedEmail, role, invitedByAccountId}) =>
            ({workspaceId, email, normalizedEmail, role, invitedByAccountId})));
    }
    if (gradeDuties.length) await tx.gradeLeadership.createMany({data: gradeDuties});
    if (rules.length) await tx.administrativeClassSubject.createMany({data: rules});
    if (sources.length) await tx.workspaceSourceClass.createMany({data: sources});
    if (members.length) await tx.workspaceMember.createMany({data: members});
    if (assignments.length) await tx.teachingAssignment.createMany({data: assignments});
    if (classDuties.length) await tx.administrativeClassLeadership.createMany({data: classDuties});
    if (invitations.length) await tx.workspaceMemberInvite.createMany({data: invitations});
    return created;
}
