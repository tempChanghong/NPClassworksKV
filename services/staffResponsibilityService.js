import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {
    buildStaffResponsibilityDiagnostics,
    normalizeClassLeadershipInput,
    normalizeGradeLeadershipInput,
} from "../domain/staffResponsibilities.js";

const accountSelect = {
    id: true,
    name: true,
    email: true,
    localUsername: true,
    localDisabled: true,
    avatarUrl: true,
};

function staffError(message, code, statusCode = 422, details = null) {
    return authorizationError(message, code, statusCode, details);
}

async function requireSchoolAccount(client, schoolId, accountId) {
    const account = await client.account.findFirst({
        where: {
            id: accountId,
            OR: [
                {schoolMemberships: {some: {schoolId}}},
                {workspaceMemberships: {some: {workspace: {term: {schoolId}}}}},
                {teachingAssignments: {some: {workspace: {term: {schoolId}}}}},
            ],
        },
        select: accountSelect,
    });
    if (!account) throw staffError("教师账号不存在或尚未加入该学校", "STAFF_ACCOUNT_NOT_FOUND", 404);
    return account;
}

export async function getStaffResponsibilityOverview({managerAccountId, schoolId, termId}, client = prisma, {includePeople = true} = {}) {
    await assertSchoolManager(managerAccountId, schoolId, client);
    const [school, term] = await Promise.all([
        client.school.findUnique({
            where: {id: schoolId},
            select: {
                id: true,
                code: true,
                name: true,
                gradeLeaderMustBeHomeroom: true,
                gradeLeaderMustTeach: true,
                homeroomMustTeach: true,
            },
        }),
        client.academicTerm.findFirst({where: {id: termId, schoolId}}),
    ]);
    if (!school || !term) throw staffError("学校或学期不存在", "STAFF_SCOPE_NOT_FOUND", 404);

    const [teacherAccounts, grades, administrativeClasses, teachingAssignments, schoolMemberships] = await Promise.all([
        client.account.findMany({
            where: {
                OR: [
                    {schoolMemberships: {some: {schoolId}}},
                    {workspaceMemberships: {some: {workspace: {termId}}}},
                    {teachingAssignments: {some: {workspace: {termId}}}},
                ],
            },
            select: accountSelect,
            orderBy: [{localDisabled: "asc"}, {name: "asc"}, {localUsername: "asc"}],
        }),
        client.grade.findMany({
            where: {termId},
            include: {
                leaderships: {
                    where: {isActive: true},
                    include: {account: {select: accountSelect}},
                    orderBy: [{position: "asc"}, {account: {name: "asc"}}],
                },
            },
            orderBy: [{sortOrder: "asc"}, {code: "asc"}],
        }),
        client.workspace.findMany({
            where: {termId, type: "ADMIN_CLASS"},
            include: {
                leaderships: {
                    where: {isActive: true},
                    include: {account: {select: accountSelect}},
                    orderBy: [{position: "asc"}, {account: {name: "asc"}}],
                },
            },
            orderBy: {code: "asc"},
        }),
        client.teachingAssignment.findMany({
            where: {isActive: true, workspace: {termId}},
            include: {
                account: {select: accountSelect},
                subject: {select: {id: true, code: true, name: true, sortOrder: true}},
                workspace: {select: {id: true, code: true, name: true, type: true, gradeId: true}},
            },
            orderBy: [{subject: {sortOrder: "asc"}}, {workspace: {code: "asc"}}],
        }),
        includePeople ? client.schoolMember.findMany({
            where: {schoolId},
            select: {accountId: true, role: true},
        }) : [],
    ]);
    const schoolRoleByAccountId = new Map(schoolMemberships.map((item) => [item.accountId, item.role]));
    const gradesWithAssignments = grades.map((grade) => ({
        ...grade,
        teachingAssignments: teachingAssignments.filter((item) => item.workspace.gradeId === grade.id),
    }));
    const diagnostics = buildStaffResponsibilityDiagnostics({
        school,
        grades: gradesWithAssignments,
        administrativeClasses,
    });
    const people = includePeople ? teacherAccounts.map((account) => ({
        account,
        schoolRole: schoolRoleByAccountId.get(account.id) || null,
        gradeLeaderships: grades.flatMap((grade) => grade.leaderships
            .filter((item) => item.accountId === account.id)
            .map((item) => ({...item, grade: {id: grade.id, code: grade.code, name: grade.name}}))),
        classLeaderships: administrativeClasses.flatMap((administrativeClass) => administrativeClass.leaderships
            .filter((item) => item.accountId === account.id)
            .map((item) => ({
                ...item,
                administrativeClass: {
                    id: administrativeClass.id,
                    code: administrativeClass.code,
                    name: administrativeClass.name,
                    gradeId: administrativeClass.gradeId,
                },
            }))),
        teachingAssignments: teachingAssignments.filter((item) => item.accountId === account.id),
    })) : [];
    return {
        school,
        term,
        teacherAccounts,
        grades: gradesWithAssignments,
        administrativeClasses,
        teachingAssignments,
        people,
        diagnostics,
        summary: {
            people: teacherAccounts.length,
            gradeLeaderships: grades.reduce((sum, grade) => sum + grade.leaderships.length, 0),
            classLeaderships: administrativeClasses.reduce((sum, item) => sum + item.leaderships.length, 0),
            teachingAssignments: teachingAssignments.length,
            errors: diagnostics.filter((item) => item.severity === "ERROR").length,
            warnings: diagnostics.filter((item) => item.severity === "WARNING").length,
        },
    };
}

function changeStaff({managerAccountId, schoolId}, change) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        return change(tx, schoolId);
    });
}

export function upsertGradeLeadership(args) {
    return changeStaff(args, (tx, schoolId) => writeGrade(tx, schoolId, args.input));
}

async function writeGrade(tx, schoolId, input) {
    const normalized = normalizeGradeLeadershipInput(input);
    if (!normalized.valid) {
        throw staffError("年级职责配置无效", "GRADE_LEADERSHIP_INVALID", 422, {errors: normalized.errors});
    }
    const {gradeId, accountId, position} = normalized.value;
    const [grade] = await Promise.all([
        tx.grade.findFirst({where: {id: gradeId, term: {schoolId}}}),
        requireSchoolAccount(tx, schoolId, accountId),
    ]);
    if (!grade) throw staffError("年级不存在或不属于该学校", "GRADE_NOT_FOUND", 404);
    return tx.gradeLeadership.upsert({
        where: {gradeId_accountId: {gradeId, accountId}},
        update: {position, isActive: true},
        create: {gradeId, accountId, position},
        include: {account: {select: accountSelect}},
    });
}

export function upsertClassLeadership(args) {
    return changeStaff(args, (tx, schoolId) => writeClass(tx, schoolId, args.input));
}

async function writeClass(tx, schoolId, input) {
    const normalized = normalizeClassLeadershipInput(input);
    if (!normalized.valid) {
        throw staffError("班主任职责配置无效", "CLASS_LEADERSHIP_INVALID", 422, {errors: normalized.errors});
    }
    const {administrativeClassId, accountId, position} = normalized.value;
    const [administrativeClass] = await Promise.all([
        tx.workspace.findFirst({where: {id: administrativeClassId, type: "ADMIN_CLASS", term: {schoolId}}}),
        requireSchoolAccount(tx, schoolId, accountId),
    ]);
    if (!administrativeClass) throw staffError("行政班不存在或不属于该学校", "ADMIN_CLASS_NOT_FOUND", 404);
    return tx.administrativeClassLeadership.upsert({
        where: {administrativeClassId_accountId: {administrativeClassId, accountId}},
        update: {position, isActive: true},
        create: {administrativeClassId, accountId, position},
        include: {account: {select: accountSelect}},
    });
}

export function removeGradeLeadership(args) {
    return changeStaff(args, async (tx, schoolId) => {
        const leadership = await tx.gradeLeadership.findFirst({where: {id: args.leadershipId, grade: {term: {schoolId}}}});
        if (!leadership) throw staffError("年级职责不存在", "GRADE_LEADERSHIP_NOT_FOUND", 404);
        await tx.gradeLeadership.delete({where: {id: leadership.id}});
        return {id: leadership.id};
    });
}

export function removeClassLeadership(args) {
    return changeStaff(args, async (tx, schoolId) => {
        const leadership = await tx.administrativeClassLeadership.findFirst({where: {id: args.leadershipId, administrativeClass: {term: {schoolId}}}});
        if (!leadership) throw staffError("班主任职责不存在", "CLASS_LEADERSHIP_NOT_FOUND", 404);
        await tx.administrativeClassLeadership.delete({where: {id: leadership.id}});
        return {id: leadership.id};
    });
}

export function updateStaffResponsibilityPolicy(args) {
    return changeStaff(args, (tx, schoolId) => writePolicy(tx, schoolId, args.input));
}

async function writePolicy(tx, schoolId, input) {
    const data = {};
    for (const key of ["gradeLeaderMustBeHomeroom", "gradeLeaderMustTeach", "homeroomMustTeach"]) {
        if (typeof input?.[key] === "boolean") data[key] = input[key];
    }
    if (!Object.keys(data).length) throw staffError("没有可更新的岗位联动规则", "STAFF_POLICY_EMPTY", 400);
    return tx.school.update({
        where: {id: schoolId},
        data,
        select: {
            gradeLeaderMustBeHomeroom: true,
            gradeLeaderMustTeach: true,
            homeroomMustTeach: true,
        },
    });
}
