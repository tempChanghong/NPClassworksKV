import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {historicalPublicationTargets} from "./courseGroupPublicationHistory.js";
import {teacherAccountScope} from "./currentTeachingAssignmentsService.js";
import {assertScopedTerm, readScopedTerm} from "./scopedTermStructure.js";

export const gradePlanError = (message, code, status = 409) => authorizationError(message, code, status);
export const readGradePlanOptions = {isolationLevel: "RepeatableRead", timeout: 20000};
const label = {id: true, name: true, code: true};
const person = {id: true, name: true, localUsername: true, email: true, localDisabled: true};
const accountName = account => account.name || account.localUsername || account.email || "教师";
export const teacherIdentity = account => account.localUsername || account.email || account.id;

export function viewAssignment(row) {
    return {id: row.id, subjectId: row.subjectId, accountId: row.accountId, position: row.position,
        teacherName: accountName(row.account), teacherIdentity: teacherIdentity(row.account),
        localDisabled: row.account.localDisabled, isActive: row.isActive};
}
export function viewRule(row) {
    return {subjectId: row.subjectId, mode: row.deliveryMode, compulsory: row.isCompulsory};
}

export async function readGradePlan(tx, {schoolId, termId, gradeId, subjectId, termScope}, {lock = false, teacherIds = []} = {}) {
    const scope = termScope ? await (termScope.check
        ? assertScopedTerm(tx, schoolId, termId, termScope)
        : readScopedTerm(tx, schoolId, termId)) : null;
    if (lock) {
        if (!scope)
            await tx.$queryRaw`SELECT id FROM "AcademicTerm" WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' ORDER BY id FOR SHARE`;
        if (teacherIds.length) await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ANY(${teacherIds}::varchar[]) ORDER BY id FOR SHARE`;
    }
    const active = scope ? [scope.term] : await tx.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, take: 2,
        select: {id: true, name: true, updatedAt: true}});
    const term = active.length === 1 ? active[0] : null;
    if (termId && term?.id !== termId)
        throw gradePlanError("当前启用学期已切换，请重新选择年级。", "GRADE_PLAN_TERM_CHANGED");
    const context = {schoolId, termId: term?.id ?? null, termName: term?.name ?? null, ...(scope || {})};
    const [grades, subjects] = term ? await Promise.all([
        tx.grade.findMany({where: {termId: term.id}, select: label, orderBy: [{sortOrder: "asc"}, {id: "asc"}]}),
        tx.subject.findMany({where: {schoolId}, select: label, orderBy: [{sortOrder: "asc"}, {id: "asc"}]}),
    ]) : [[], []];
    const result = {...context, grades, subjects, classes: [], groups: [], teachers: []};
    if (!term || !gradeId || !scope && !subjectId) return {result};
    if (!grades.some(row => row.id === gradeId) || subjectId && !subjects.some(row => row.id === subjectId))
        throw gradePlanError("所选年级或科目已变化，请重新选择。", "GRADE_PLAN_SCOPE_CHANGED");

    if (lock) {
        // Publication writers take a shared lock on their targets and revalidate
        // the observed identity. Role/relationship writers use the school lock.
        await tx.$queryRaw`SELECT id FROM "Workspace" WHERE "termId" = ${term.id} AND "gradeId" = ${gradeId}
            AND type IN ('ADMIN_CLASS','COURSE_GROUP') ORDER BY id FOR UPDATE`;
        await tx.$queryRaw`SELECT m."workspaceId" FROM "WorkspaceMember" m JOIN "Workspace" w ON w.id = m."workspaceId"
            WHERE w."termId" = ${term.id} AND w."gradeId" = ${gradeId} ORDER BY m."workspaceId", m."accountId" FOR UPDATE OF m`;
        await tx.$queryRaw`SELECT i.id FROM "WorkspaceMemberInvite" i JOIN "Workspace" w ON w.id = i."workspaceId"
            WHERE w."termId" = ${term.id} AND w."gradeId" = ${gradeId} ORDER BY i.id FOR UPDATE OF i`;
    }
    const school = await tx.school.findUniqueOrThrow({where: {id: schoolId}, select: {code: true}});
    const [workspaces, teachers, occupied] = await Promise.all([
        tx.workspace.findMany({where: {termId: term.id, gradeId, type: {in: ["COURSE_GROUP", "ADMIN_CLASS"]}},
            orderBy: [{code: "asc"}, {id: "asc"}], select: {...label, type: true, gradeId: true, subjectId: true,
                isActive: true, isStudentSelectable: true, updatedAt: true,
                subjectRules: {select: {subjectId: true, deliveryMode: true, isCompulsory: true, updatedAt: true}, orderBy: {subjectId: "asc"}},
                sourceClasses: {select: {administrativeClassId: true}, orderBy: {administrativeClassId: "asc"}},
                teachingAssignments: {select: {id: true, subjectId: true, accountId: true, isActive: true, position: true, updatedAt: true,
                    account: {select: person}}, orderBy: {id: "asc"}},
                members: {select: {accountId: true, role: true, updatedAt: true, account: {select: person}}, orderBy: {accountId: "asc"}},
                pendingInvitations: {where: {claimedAt: null}, select: {id: true, email: true, role: true}, orderBy: {id: "asc"}},
                publicationTargets: {select: {publicationId: true, publication: {select: {status: true, publishAt: true, expiresAt: true,
                    type: true, subjectId: true}}}, orderBy: {publicationId: "asc"}},
            }}),
        tx.account.findMany({where: teacherAccountScope(schoolId, school.code), select: person,
            orderBy: [{name: "asc"}, {localUsername: "asc"}, {id: "asc"}]}),
        tx.workspace.findMany({where: {termId: term.id}, select: label}),
    ]);
    const groups = workspaces.filter(row => row.type === "COURSE_GROUP");
    const histories = Map.groupBy(await historicalPublicationTargets(tx, groups.map(row => row.id)), row => row.workspaceId);
    const now = new Date();
    for (const row of groups) {
        row.publicationIds = [...new Set([...row.publicationTargets, ...(histories.get(row.id) ?? [])].map(item => item.publicationId))].sort();
        row.activePublicationIds = row.publicationTargets.filter(({publication}) => publication.status === "PUBLISHED" &&
            (!publication.publishAt || publication.publishAt <= now) && (!publication.expiresAt || publication.expiresAt > now))
            .map(item => item.publicationId);
    }
    result.classes = workspaces.filter(row => row.type === "ADMIN_CLASS" && row.isActive).map(row => ({
        id: row.id, name: row.name, code: row.code, rules: row.subjectRules.map(viewRule),
        assignments: row.teachingAssignments.filter(item => item.isActive).map(viewAssignment),
    }));
    result.groups = groups.map(viewGroup);
    result.teachers = teachers.map(row => ({id: row.id, name: accountName(row), username: teacherIdentity(row)}));
    return {result, term, workspaces, teachers, occupied};
}

export function viewGroup(row) {
    return {id: row.id, name: row.name, code: row.code, subjectId: row.subjectId, isActive: row.isActive,
        isStudentSelectable: row.isStudentSelectable, sourceClassIds: row.sourceClasses.map(source => source.administrativeClassId),
        assignments: row.teachingAssignments.filter(item => item.isActive).map(viewAssignment),
        assignmentHistoryCount: row.teachingAssignments.length, publicationCount: row.publicationIds.length,
        activePublicationCount: row.activePublicationIds.length, members: row.members.map(item => ({accountId: item.accountId,
            name: accountName(item.account), role: item.role})), invitations: row.pendingInvitations};
}

export function getGradeTeachingPlan(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        const {result} = await readGradePlan(tx, args);
        // A rolling deployment may expose this route before receipt storage is ready.
        if (result.termId && (!args.termScope || result.term?.status === "ACTIVE" && result.activeTerm?.id === result.termId)) {
            const [schema] = await tx.$queryRaw`SELECT to_regclass('"TeachingBatchReceipt"') IS NOT NULL AS ready`;
            result.supportsTeachingBatches = schema.ready;
        }
        return result;
    }, readGradePlanOptions);
}
