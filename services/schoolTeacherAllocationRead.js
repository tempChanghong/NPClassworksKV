import {allocationTermStatuses} from "../domain/schoolTeacherAllocation.js";
import {normalizeSchoolCode} from "../domain/localAccount.js";
import {findWorkspaceEmailAccounts} from "./workspaceInvitationClaimService.js";

export const allocationAccountSelect = {
    id: true, provider: true, providerId: true, name: true, email: true, providerData: true,
    localUsername: true, localDisabled: true, tokenVersion: true,
    schoolMemberships: {select: {schoolId: true, role: true}},
};

const workspacesSelect = {
    id: true, termId: true, code: true, name: true, gradeId: true, type: true,
    subjectId: true, subject: {select: {name: true}}, isActive: true,
    sourceClasses: {select: {administrativeClassId: true}, orderBy: {administrativeClassId: "asc"}},
};

export async function authorizationCatalog(tx, schoolId, termId, gradeId, fail, {catalog = false, accountsOnly = false, archivedCorrection = false} = {}) {
    const school = await tx.school.findUniqueOrThrow({where: {id: schoolId},
        select: {id: true, code: true, name: true, teacherAuthMode: true, allowOAuthTeacherLogin: true}});
    const statuses = archivedCorrection ? [...allocationTermStatuses, "ARCHIVED"] : allocationTermStatuses;
    const terms = await tx.academicTerm.findMany({where: {schoolId, status: {in: statuses}},
        select: {id: true, name: true, status: true, academicYear: true, semester: true, ...(archivedCorrection ? {updatedAt: true} : {})},
        orderBy: [{academicYear: "desc"}, {semester: "desc"}]});
    const active = terms.filter(term => term.status === "ACTIVE");
    const selected = termId || (catalog && !accountsOnly ? (active.length === 1 ? active[0].id : terms.find(row => row.status === "DRAFT")?.id) : null);
    const term = terms.find(row => row.id === selected) ?? null;
    if (archivedCorrection && (!termId || !gradeId || term?.status !== "ARCHIVED"))
        throw fail("TERM_CHANGED", "目标已不再是本校归档学期，或缺少年级。请返回学期目录核对。");
    if (selected && !term || term?.status === "ACTIVE" && active.length !== 1)
        throw fail("TERM_CHANGED", "不能使用原学期，或启用学期已变更。请重新选择。");
    const grades = term ? await tx.grade.findMany({where: {termId: term.id}, select: {id: true, name: true, code: true, sortOrder: true},
        orderBy: [{sortOrder: "asc"}, {code: "asc"}]}) : [];
    const grade = grades.find(row => row.id === gradeId) ?? null;
    if (gradeId && !grade) throw fail("GRADE_CHANGED", "年级不再属于原学期，请重新核对。");
    const workspaces = term ? await tx.workspace.findMany({where: {termId: term.id, ...(grade ? {gradeId} : {}),
        type: {in: ["ADMIN_CLASS", "COURSE_GROUP"]}, isActive: true}, select: workspacesSelect, orderBy: [{code: "asc"}, {id: "asc"}]}) : [];
    return {school, terms, term, grades, grade, workspaces, archivedCorrection};
}

export const publicAllocationAccount = row => ({id: row.id, name: row.name ?? row.localUsername ?? row.email ?? row.id,
    username: row.localUsername, email: row.email, disabled: row.localDisabled});

export function localAllocationAccount(row, school) {
    return row.provider === "school-local" && row.providerId.startsWith(normalizeSchoolCode(school.code) + ":") &&
        row.localUsername != null && (row.schoolMemberships.some(item => item.schoolId === school.id && item.role === "VIEWER") ||
            row.workspaceMemberships?.length > 0);
}

export function privilegedAllocationAccount(row, school) {
    return row.schoolMemberships.some(item => ["OWNER", "ADMIN"].includes(item.role) &&
        (row.provider === "school-local" || item.schoolId === school.id));
}

export function archivedAllocationAccount(row, school) {
    return !privilegedAllocationAccount(row, school) && !row.schoolMemberships.some(item => item.schoolId === school.id && item.role !== "VIEWER") &&
        (row.provider !== "school-local" || localAllocationAccount(row, school));
}

export async function lookupAllocationAccounts(tx, context, draft = null, targetedAccess = false) {
    const {school} = context;
    const local = school.teacherAuthMode !== "OAUTH_EMAIL";
    const localPrefix = {startsWith: normalizeSchoolCode(school.code) + ":"};
    const related = {OR: [
        {schoolMemberships: {some: {schoolId: school.id}}},
        {workspaceMemberships: {some: {workspace: {term: {schoolId: school.id}}}}},
        {teachingAssignments: {some: {workspace: {term: {schoolId: school.id}}}}},
        {gradeLeaderships: {some: {grade: {term: {schoolId: school.id}}}}},
        {administrativeClassLeaderships: {some: {administrativeClass: {term: {schoolId: school.id}}}}},
    ]};
    const localScope = {provider: "school-local", providerId: localPrefix};
    const oauthScope = {provider: {not: "school-local"}, ...related};
    const where = context.archivedCorrection || targetedAccess ? {OR: [localScope, oauthScope]} : local ? localScope : oauthScope;
    const accounts = await tx.account.findMany({where, select: {...allocationAccountSelect, workspaceMemberships: {
        where: {workspace: {term: {schoolId: school.id}}}, take: 1, select: {workspaceId: true}}},
    orderBy: [{name: "asc"}, {id: "asc"}]});
    const emails = context.archivedCorrection ? [] : [...new Set([...draft?.teachers.map(row => row.email) ?? [],
        ...!local && draft ? accounts.filter(row => draft.teachers.some(person => person.accountId === row.id))
            .map(row => row.email) : []].filter(Boolean).map(email => email.trim().toLowerCase()))];
    return {accounts, emailAccounts: await findWorkspaceEmailAccounts(tx, emails)};
}

export async function readAllocationRelations(tx, context, accountIds = null) {
    const workspaceIds = context.workspaces.map(row => row.id);
    const selected = accountIds ? {accountId: {in: accountIds}} : {};
    const gradeIds = [...new Set(context.workspaces.map(row => row.gradeId).filter(Boolean))];
    const classIds = [...new Set(context.workspaces.flatMap(row => row.type === "ADMIN_CLASS" ?
        [row.id] : row.sourceClasses.map(source => source.administrativeClassId)))];
    const [members, invitations, teaching, classDuties, gradeDuties] = await Promise.all([
        tx.workspaceMember.findMany({where: {workspaceId: {in: workspaceIds}, ...selected},
            select: {workspaceId: true, accountId: true, role: true, updatedAt: true}, orderBy: [{workspaceId: "asc"}, {accountId: "asc"}]}),
        tx.workspaceMemberInvite.findMany({where: {workspaceId: {in: workspaceIds}},
            select: {id: true, workspaceId: true, normalizedEmail: true, role: true, claimedAt: true, claimedByAccountId: true, updatedAt: true},
            orderBy: {id: "asc"}}),
        tx.teachingAssignment.findMany({where: {workspaceId: {in: workspaceIds}, isActive: true, ...selected}, select: {
            workspaceId: true, accountId: true, position: true, subject: {select: {id: true, name: true}}}, orderBy: {id: "asc"}}),
        tx.administrativeClassLeadership.findMany({where: {administrativeClassId: {in: classIds}, isActive: true, ...selected},
            select: {accountId: true, position: true, administrativeClass: {select: {id: true, name: true}}},
            orderBy: {id: "asc"}}),
        tx.gradeLeadership.findMany({where: {gradeId: {in: gradeIds}, isActive: true, ...selected},
            select: {accountId: true, position: true, grade: {select: {id: true, name: true}}}, orderBy: {id: "asc"}}),
    ]);
    return {members, invitations, teaching, duties: [
        ...classDuties.map(row => ({accountId: row.accountId, position: row.position, type: "CLASS",
            targetId: row.administrativeClass.id, targetName: row.administrativeClass.name})),
        ...gradeDuties.map(row => ({accountId: row.accountId, position: row.position, type: "GRADE",
            targetId: row.grade.id, targetName: row.grade.name})),
    ]};
}

export function allocationDutyImpact(duties, room, accountId) {
    const sources = duties.filter(row => row.accountId === accountId && (row.type === "GRADE" ? row.targetId === room.gradeId :
        row.targetId === room.id || room.sourceClasses.some(source => source.administrativeClassId === row.targetId)));
    const level = sources.some(row => row.type === "GRADE" || row.targetId === room.id) ? "TEACHER" : sources.length ? "VIEWER" : null;
    return {level, sources};
}
