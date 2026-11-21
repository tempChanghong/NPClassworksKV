import {createHash} from "node:crypto";
import {buildStaffResponsibilityDiagnostics} from "../domain/staffResponsibilities.js";
import {normalizeSchoolCode} from "../domain/localAccount.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {getStaffResponsibilityOverview} from "./staffResponsibilityService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";

const specs = {
    classes: {primary: "HEAD_TEACHER", secondary: "CO_HEAD_TEACHER", column: "administrativeClassId", model: "administrativeClassLeadership"},
    grades: {primary: "PRIMARY", secondary: "DEPUTY", column: "gradeId", model: "gradeLeadership"},
};
const id = value => typeof value === "string" && value.length > 0 && value.length <= 191 && value.trim() === value;
const problem = (message, code = "STAFF_DRAFT_INVALID", status = 422) => authorizationError(message, code, status);
const versionOf = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");

function context(args, writing) {
    const {managerAccountId, schoolId, kind, targetId, input} = args;
    const termId = input?.termId ?? args.termId;
    if (!Object.hasOwn(specs, kind) || !id(targetId) || !id(termId)) throw problem("请核对当前学期和职责对象");
    const spec = specs[kind];
    const {expectedVersion, assignments} = input ?? {};
    if (writing && (typeof expectedVersion !== "string" || !/^[0-9a-f]{64}$/.test(expectedVersion) || !Array.isArray(assignments) ||
        assignments.length > 200 || assignments.some(row => !id(row?.accountId) || ![spec.primary, spec.secondary].includes(row.position)) ||
        new Set(assignments.map(row => row.accountId)).size !== assignments.length)) throw problem("请核对每位教师的职责与预览版本");
    return {managerAccountId, schoolId, kind, targetId, termId, expectedVersion, assignments, spec};
}

async function readState(tx, scope, lock) {
    const {schoolId, termId, kind, targetId, spec} = scope;
    if (lock) await lockSchoolManagement(tx, scope.managerAccountId, schoolId);
    else await assertSchoolManager(scope.managerAccountId, schoolId, tx);
    const terms = lock
        ? await tx.$queryRaw`SELECT id FROM "AcademicTerm" WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`
        : await tx.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: {id: true}});
    if (terms.length !== 1 || terms[0].id !== termId) throw problem("当前启用学期已切换，请重新选择职责对象", "STAFF_TERM_CHANGED", 409);
    const overview = await getStaffResponsibilityOverview(scope, tx, {includePeople: false});
    const targets = kind === "classes" ? overview.administrativeClasses : overview.grades;
    const target = targets.find(item => item.id === targetId);
    if (!target || target.isActive === false) throw problem("该班级或年级已不在当前可办理范围", "STAFF_TARGET_CHANGED", 409);
    if (lock && kind === "classes") {
        const [active] = await tx.$queryRaw`SELECT "gradeId" FROM "Workspace" WHERE id = ${targetId}
            AND "termId" = ${termId} AND type = 'ADMIN_CLASS' AND "isActive" FOR SHARE`;
        if (!active || active.gradeId !== target.gradeId) throw problem("该班级已发生变化，请重新选择", "STAFF_TARGET_CHANGED", 409);
    }
    const gradeId = kind === "grades" ? targetId : target.gradeId;
    const grade = overview.grades.find(item => item.id === gradeId);
    const classRoles = kind === "grades" ? overview.administrativeClasses.filter(item => item.isActive && item.gradeId === gradeId)
        .flatMap(item => item.leaderships).map(row => row.accountId).sort() : [];
    const leaders = target.leaderships.slice().sort((a, b) => a.id.localeCompare(b.id));
    const teacherIds = overview.teacherAccounts.map(account => account.id);
    const teachers = await tx.account.findMany({where: {id: {in: teacherIds}, OR: [{provider: {not: "school-local"}},
        {provider: "school-local", providerId: {startsWith: `${normalizeSchoolCode(overview.school.code)}:`}}]},
    select: {id: true, name: true, email: true, localUsername: true, localDisabled: true},
    orderBy: [{localDisabled: "asc"}, {name: "asc"}, {localUsername: "asc"}, {id: "asc"}]});
    const version = versionOf([schoolId, termId, kind, targetId, target.name, gradeId,
        overview.school.gradeLeaderMustBeHomeroom, overview.school.gradeLeaderMustTeach, overview.school.homeroomMustTeach,
        leaders.map(row => [row.id, row.accountId, row.position, row.updatedAt, row.account.localDisabled]), classRoles,
        (grade?.teachingAssignments ?? []).map(row => row.accountId).sort()]);
    const display = row => ({accountId: row.accountId, position: row.position, teacher: row.account});
    const assignments = leaders.map(display).sort((a, b) => Number(b.position === spec.primary) - Number(a.position === spec.primary));
    return {overview, target, current: {schoolId, termId, kind, targetId, targetName: target.name, gradeId, version, teachers, assignments,
        diagnostics: targetDiagnostics(scope, overview.diagnostics)}};
}

function targetDiagnostics(scope, diagnostics) {
    return diagnostics.filter(item => scope.kind === "classes" ? item.administrativeClassId === scope.targetId :
        !item.administrativeClassId && item.gradeId === scope.targetId)
        .map(({code, severity, message, accountId}) => ({code, severity, message, accountId: accountId ?? null}));
}

function proposedState(scope, state) {
    if (scope.assignments.filter(row => row.position === scope.spec.primary).length > 1) {
        throw problem("提交前请明确处理每位原主要负责人，最多保留一位主要负责人", "STAFF_MULTIPLE_PRIMARY");
    }
    const teachers = new Map(state.current.teachers.map(teacher => [teacher.id, teacher]));
    const old = new Map(state.current.assignments.map(row => [row.accountId, row]));
    const proposed = scope.assignments.map(({accountId, position}) => {
        if (old.get(accountId)?.position === position) return old.get(accountId);
        const teacher = teachers.get(accountId);
        if (!teacher || teacher.localDisabled) throw problem("所选教师已停用或不再属于本校当前办理范围", "STAFF_ACCOUNT_NOT_FOUND", 404);
        return {accountId, position, teacher};
    });
    const replacement = {...state.target, leaderships: proposed.map(row => ({...row, account: row.teacher, isActive: true}))};
    const {school, grades, administrativeClasses} = state.overview;
    const diagnostics = buildStaffResponsibilityDiagnostics({school,
        grades: scope.kind === "grades" ? grades.map(grade => grade.id === scope.targetId ? replacement : grade) : grades,
        administrativeClasses: scope.kind === "classes" ? administrativeClasses.map(room => room.id === scope.targetId ? replacement : room) : administrativeClasses,
    });
    return {proposed, diagnostics: targetDiagnostics(scope, diagnostics)};
}

const readTransaction = {isolationLevel: "RepeatableRead", timeout: 15000};

export async function getCurrentStaffResponsibilities(args) {
    const scope = context(args, false);
    return prisma.$transaction(async tx => (await readState(tx, scope, false)).current, readTransaction);
}

export async function previewCurrentStaffResponsibilities(args) {
    const scope = context(args, true);
    return prisma.$transaction(async tx => {
        const state = await readState(tx, scope, false);
        if (state.current.version !== scope.expectedVersion) return {state: "STALE", current: state.current, proposed: [], diagnostics: []};
        return {state: "READY", current: state.current, ...proposedState(scope, state)};
    }, readTransaction);
}

export async function commitCurrentStaffResponsibilities(args) {
    const scope = context(args, true);
    return prisma.$transaction(async tx => {
        const state = await readState(tx, scope, true);
        if (state.current.version !== scope.expectedVersion) return {state: "STALE", current: state.current};
        const {model, column} = scope.spec;
        const relation = {[column]: scope.targetId};
        const {proposed} = proposedState(scope, state);
        const selected = new Set(proposed.map(row => row.accountId));
        const removed = state.current.assignments.filter(row => !selected.has(row.accountId)).map(row => row.accountId);
        if (removed.length) await tx[model].deleteMany({where: {...relation, isActive: true, accountId: {in: removed}}});
        const old = new Map(state.current.assignments.map(row => [row.accountId, row.position]));
        for (const {accountId, position} of proposed) {
            if (old.get(accountId) === position) continue;
            await tx[model].upsert({where: {[`${column}_accountId`]: {...relation, accountId}},
                update: {position, isActive: true}, create: {...relation, accountId, position}});
        }
        const current = (await readState(tx, scope, false)).current;
        return {state: "APPLIED", current};
    }, {timeout: 15000});
}
