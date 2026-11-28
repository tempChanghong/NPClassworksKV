import {prisma} from "../utils/prisma.js";
import bcrypt from "bcrypt";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {applyTermClonePlan, assertTermCloneTargetAvailable, readTermClonePlan} from "./termClonePlan.js";
import {organizationWorkspaceConflicts} from "./organizationWorkspacePolicy.js";
import {validateOrganizationImport} from "../domain/organizationImport.js";
import {
    assertCanBootstrapSchool,
    assertSchoolManager,
    authorizationError,
    lockInitialSchoolCreation,
} from "./academicAuthorizationService.js";

function toDateOrNull(value) {
    return value ? new Date(value) : null;
}

async function protectLegacyImportTerm(tx, schoolId, intended) {
    const terms = await tx.academicTerm.findMany({where: {schoolId},
        select: {id: true, academicYear: true, semester: true, status: true}});
    const target = terms.find(row => row.academicYear === intended.academicYear && row.semester === intended.semester);
    if (target?.status === "ARCHIVED") throw authorizationError(
        "目标是已归档学期。请刷新管理页，选择该学期后使用「批量更正」并核对差异。", "ARCHIVED_ORGANIZATION_REVIEW_REQUIRED", 428);
    if (target && target.status !== intended.status ||
        !target && (intended.status === "ARCHIVED" || intended.status === "ACTIVE" && terms.length > 0) ||
        intended.status === "ACTIVE" && terms.some(row => row.status === "ACTIVE" && row.id !== target?.id))
        throw authorizationError("组织导入不能改变已有学期状态或取代现用学期。请从学期管理单独办理。", "ORGANIZATION_TERM_STATUS_CHANGE", 409);
}

/**
 * Validate an organization document and optionally import it transactionally.
 * Existing rows with the same stable code are updated. Omitted workspaces are
 * left untouched, while subject rules and source-class links for imported
 * workspaces are replaced by the document.
 */
export async function importOrganization({accountId, document, dryRun = false}) {
    const validation = validateOrganizationImport(document);
    if (!validation.valid) return {...validation, imported: false, dryRun};

    const {normalized} = validation;
    const teacherSharedPassword = typeof document?.school?.teacherAuth?.sharedPassword === "string"
        ? document.school.teacherAuth.sharedPassword
        : "";
    const existingSchool = await prisma.school.findUnique({
        where: {code: normalized.school.code},
    });
    const declaredModes = [document.school.teacherAuth?.mode, document.school.teacherAuthMode].filter(value => value !== undefined);
    const declaredFallbacks = [document.school.teacherAuth?.allowOAuthFallback, document.school.allowOAuthTeacherLogin].filter(value => value !== undefined);
    function protectExistingLoginPolicy(school) {
        if (school && (teacherSharedPassword || declaredModes.some(value => typeof value !== "string" ||
            value.trim().toUpperCase() !== school.teacherAuthMode) || declaredFallbacks.some(value => value !== school.allowOAuthTeacherLogin))) {
            throw authorizationError("学校已建立。请在学校基础设置中预览并保存教师登录方式，再导入组织数据。",
                "SCHOOL_PROFILE_PREVIEW_REQUIRED", 428);
        }
    }

    if (existingSchool) {
        await assertSchoolManager(accountId, existingSchool.id);
        await protectLegacyImportTerm(prisma, existingSchool.id, normalized.term);
        protectExistingLoginPolicy(existingSchool);
    } else {
        await assertCanBootstrapSchool(accountId);
        const bootstrapAccount = await prisma.account.findUnique({where: {id: accountId}});
        const expectedSchoolCode = bootstrapAccount?.provider === "school-local"
            ? bootstrapAccount.providerData?.schoolCode
            : null;
        if (expectedSchoolCode && expectedSchoolCode !== normalized.school.code) {
            throw authorizationError(
                `首位管理员创建时使用的学校代码为 ${expectedSchoolCode}，组织配置必须使用相同代码`,
                "BOOTSTRAP_SCHOOL_CODE_MISMATCH",
                409,
            );
        }
    }

    if (
        normalized.school.teacherAuthMode === "SHARED_PASSWORD" &&
        !teacherSharedPassword &&
        !existingSchool?.teacherSharedPasswordHash
    ) {
        throw authorizationError(
            "选择学校通用口令模式时，首次导入必须设置通用教师口令",
            "SHARED_TEACHER_PASSWORD_REQUIRED",
            400,
        );
    }

    const invalidIdentity = (errors) => ({...validation, normalized: undefined,
        valid: false, imported: false, dryRun, errors: [...validation.errors, ...errors]});
    const identityErrors = await organizationWorkspaceConflicts(prisma, existingSchool?.id, normalized);
    if (identityErrors.length) return invalidIdentity(identityErrors);

    if (dryRun) {
        return {
            ...validation,
            imported: false,
            dryRun: true,
            existingSchool: existingSchool
                ? {id: existingSchool.id, code: existingSchool.code, name: existingSchool.name}
                : null,
        };
    }

    const sharedPasswordHash = teacherSharedPassword
        ? await bcrypt.hash(teacherSharedPassword, 12)
        : null;
    const result = await prisma.$transaction(async (tx) => {
        if (existingSchool) {
            await lockSchoolManagement(tx, accountId, existingSchool.id);
            await protectLegacyImportTerm(tx, existingSchool.id, normalized.term);
            protectExistingLoginPolicy(await tx.school.findUniqueOrThrow({where: {id: existingSchool.id}}));
        } else {
            await lockInitialSchoolCreation(tx);
            await assertCanBootstrapSchool(accountId, tx);
            if (await tx.school.findUnique({where: {code: normalized.school.code}, select: {id: true}}))
                throw authorizationError("学校刚由另一项操作建立，请重新载入学校后再导入。", "ORGANIZATION_SCHOOL_CHANGED", 409);
        }
        const errors = await organizationWorkspaceConflicts(tx, existingSchool?.id, normalized, true);
        if (errors.length) return {identityErrors: errors};
        const school = await tx.school.upsert({
            where: {code: normalized.school.code},
            update: {
                name: normalized.school.name,
            },
            create: {
                code: normalized.school.code,
                name: normalized.school.name,
                teacherAuthMode: normalized.school.teacherAuthMode,
                allowOAuthTeacherLogin: normalized.school.allowOAuthTeacherLogin,
                teacherSharedPasswordHash: sharedPasswordHash,
            },
        });

        if (!existingSchool) {
            await tx.schoolMember.create({
                data: {schoolId: school.id, accountId, role: "OWNER"},
            });
        }

        const term = await tx.academicTerm.upsert({
            where: {
                schoolId_academicYear_semester: {
                    schoolId: school.id,
                    academicYear: normalized.term.academicYear,
                    semester: normalized.term.semester,
                },
            },
            update: {
                name: normalized.term.name,
                startsAt: toDateOrNull(normalized.term.startsAt),
                endsAt: toDateOrNull(normalized.term.endsAt),
            },
            create: {
                schoolId: school.id,
                name: normalized.term.name,
                academicYear: normalized.term.academicYear,
                semester: normalized.term.semester,
                startsAt: toDateOrNull(normalized.term.startsAt),
                endsAt: toDateOrNull(normalized.term.endsAt),
                status: normalized.term.status,
            },
        });

        const grade = await tx.grade.upsert({
            where: {termId_code: {termId: term.id, code: normalized.grade.code}},
            update: {name: normalized.grade.name, sortOrder: normalized.grade.sortOrder},
            create: {termId: term.id, ...normalized.grade},
        });

        const subjectByCode = new Map();
        for (const subjectData of normalized.subjects) {
            const subject = await tx.subject.upsert({
                where: {schoolId_code: {schoolId: school.id, code: subjectData.code}},
                update: {
                    name: subjectData.name,
                    category: subjectData.category,
                    sortOrder: subjectData.sortOrder,
                },
                create: {schoolId: school.id, ...subjectData},
            });
            subjectByCode.set(subject.code, subject);
        }

        const workspaceByCode = new Map();
        for (const adminClassData of normalized.administrativeClasses) {
            const workspace = await tx.workspace.upsert({
                where: {termId_code: {termId: term.id, code: adminClassData.code}},
                update: {
                    name: adminClassData.name,
                    gradeId: grade.id,
                    subjectId: null,
                    type: "ADMIN_CLASS",
                    isActive: true,
                },
                create: {
                    termId: term.id,
                    gradeId: grade.id,
                    name: adminClassData.name,
                    code: adminClassData.code,
                    type: "ADMIN_CLASS",
                },
            });
            workspaceByCode.set(workspace.code, workspace);

            await tx.administrativeClassSubject.deleteMany({
                where: {administrativeClassId: workspace.id},
            });
            if (adminClassData.subjectRules.length > 0) {
                await tx.administrativeClassSubject.createMany({
                    data: adminClassData.subjectRules.map((rule) => ({
                        administrativeClassId: workspace.id,
                        subjectId: subjectByCode.get(rule.subjectCode).id,
                        deliveryMode: rule.deliveryMode,
                        isCompulsory: rule.isCompulsory,
                    })),
                });
            }
        }

        for (const groupData of normalized.courseGroups) {
            const subject = subjectByCode.get(groupData.subjectCode);
            const workspace = await tx.workspace.upsert({
                where: {termId_code: {termId: term.id, code: groupData.code}},
                update: {
                    name: groupData.name,
                    gradeId: grade.id,
                    subjectId: subject.id,
                    type: "COURSE_GROUP",
                    isActive: true,
                    isStudentSelectable: groupData.isStudentSelectable,
                },
                create: {
                    termId: term.id,
                    gradeId: grade.id,
                    subjectId: subject.id,
                    name: groupData.name,
                    code: groupData.code,
                    type: "COURSE_GROUP",
                    isStudentSelectable: groupData.isStudentSelectable,
                },
            });
            workspaceByCode.set(workspace.code, workspace);
        }

        for (const groupData of normalized.courseGroups) {
            const group = workspaceByCode.get(groupData.code);
            await tx.workspaceSourceClass.deleteMany({where: {workspaceId: group.id}});
            await tx.workspaceSourceClass.createMany({
                data: groupData.sourceClasses.map((adminCode) => ({
                    workspaceId: group.id,
                    administrativeClassId: workspaceByCode.get(adminCode).id,
                })),
            });
        }

        return {
            school: {id: school.id, code: school.code, name: school.name},
            term: {id: term.id, name: term.name, status: term.status},
            grade: {id: grade.id, code: grade.code, name: grade.name},
        };
    }, {timeout: 30000});

    if (result.identityErrors) return invalidIdentity(result.identityErrors);
    return {
        ...validation,
        normalized: undefined,
        imported: true,
        dryRun: false,
        result,
    };
}

export async function setAcademicTermStatus({accountId, termId, status}) {
    if (!new Set(["DRAFT", "ACTIVE", "ARCHIVED"]).has(status)) {
        throw authorizationError("无效的学期状态", "INVALID_TERM_STATUS", 400, {status});
    }
    const term = await prisma.academicTerm.findUnique({where: {id: termId}});
    if (!term) throw authorizationError("学期不存在", "TERM_NOT_FOUND", 404);
    return prisma.$transaction(async (tx) => {
        await lockSchoolManagement(tx, accountId, term.schoolId);
        if (status === "ACTIVE") {
            await tx.academicTerm.updateMany({
                where: {schoolId: term.schoolId, status: "ACTIVE", id: {not: term.id}},
                data: {status: "ARCHIVED"},
            });
        }
        return tx.academicTerm.update({where: {id: term.id}, data: {status}});
    });
}

export async function cloneAcademicTerm({accountId, sourceTermId, target}) {
    const source = await prisma.academicTerm.findUnique({where: {id: sourceTermId}, select: {schoolId: true}});
    if (!source) throw authorizationError("源学期不存在", "TERM_NOT_FOUND", 404);
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, accountId, source.schoolId);
        const plan = await readTermClonePlan(tx, sourceTermId, target);
        await assertTermCloneTargetAvailable(tx, plan);
        const {id, name, status} = await applyTermClonePlan(tx, plan);
        const {grades, workspaces, pendingInvitations, teachingAssignments, gradeLeaderships, classLeaderships} = plan.counts;
        return {id, name, status, grades, workspaces, pendingInvitations, teachingAssignments,
            leaderships: gradeLeaderships + classLeaderships, carry: plan.carry};
    }, {timeout: 30000});
}
