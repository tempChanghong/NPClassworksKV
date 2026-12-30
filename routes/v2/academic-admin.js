import {Router} from "express";
import scopedTermStructure from "./scoped-term-structure.js";
import {staffConfigurationContext, previewStaffConfiguration, commitStaffConfiguration, getStaffConfigurationReceipt, cancelStaffConfiguration}
    from "../../services/schoolStaffConfigurationService.js";
import {scopedTermTeachingRouter} from "./scoped-term-teaching.js";
import {getManagedClassRoster, replaceClassRoster, rosterRevision} from "../../services/classroomToolsService.js";
import {readFileSync} from "node:fs";
import {jwtAuth} from "../../middleware/jwt-auth.js";
import {readExportReauthentication, startExportReauthentication} from "../../services/schoolMigrationReauthentication.js";
import {localAuthLimiter} from "../../middleware/rateLimiter.js";
import errors from "../../utils/errors.js";
import {createCurrentClassBatch, getCurrentClassBatchReceipt, validateCurrentClassBatch} from "../../services/currentClassBatchService.js";
import {
    cloneAcademicTerm,
    importOrganization,
} from "../../services/organizationAdminService.js";
import {
    removeWorkspaceMember,
    upsertWorkspaceMember,
} from "../../services/workspaceMembershipService.js";
import {
    listSchoolMembers,
    removeSchoolMember,
    upsertSchoolMember,
} from "../../services/schoolMembershipService.js";
import {
    importWorkspaceAssignments,
    listWorkspaceAssignments,
    removeWorkspaceInvitation,
} from "../../services/workspaceAssignmentImportService.js";
import {
    createLocalAdministrator,
    deactivateLocalAccount,
    importLocalTeachers,
    listSchoolLocalAccounts,
    updateManagedLocalAccount,
} from "../../services/localAccountService.js";
import {commitTermScreenPlacement, getTermScreenPlacement, getTermScreenPlacementReceipt} from "../../services/termScreenPlacementService.js";
import {commitTermActivation, commitTermDraft, getTermActivationReceipt, getTermDraftReceipt, getTermPreparation,
    getTermPreparationCheck, previewTermDraft}
    from "../../services/termPreparationService.js";
import {commitTermStatus, getTermStatusReceipt, legacyTermStatus, previewTermStatus} from "../../services/termStatusService.js";
import {commitTermDetails, getTermDetailsReceipt, previewTermDetails} from "../../services/termDetailsService.js";
import {getGradeTeachingPlan} from "../../services/gradeTeachingPlanReadService.js";
import {commitSchoolOrganizationImport, getSchoolOrganizationImport, getSchoolOrganizationImportReceipt,
    previewSchoolOrganizationImport} from "../../services/schoolOrganizationImportService.js";
import {commitTeacherAllocation, getTeacherAllocation, getTeacherAllocationReceipt,
    previewTeacherAllocation} from "../../services/schoolTeacherAllocationService.js";
import {commitSchoolTeacherAccess, getSchoolTeacherAccessReceipt, previewSchoolTeacherAccess}
    from "../../services/schoolTeacherAccessService.js";
import {commitScreenDuty, getScreenDuty, getScreenDutyReceipt, previewScreenDuty} from "../../services/classroomScreenManagementService.js";
import {commitGradeTeachingPlan, getGradeTeachingPlanReceipt, previewGradeTeachingPlan} from "../../services/gradeTeachingPlanService.js";
import {commitCurrentCourseGroup, getCurrentCourseGroupReceipt, getCurrentCourseGroups, previewCurrentCourseGroup}
    from "../../services/currentCourseGroupsService.js";
import {createManagedTeacher, getManagedTeacherReceipt, listManagedTeachers, updateManagedTeacher}
    from "../../services/schoolTeacherAccountsService.js";
import {
    configureClassroomScreenAccount,
    createClassroomScreenAccount,
    listClassroomScreens,
    resetClassroomScreenDevice,
    updateClassroomScreenAccount,
} from "../../services/classroomScreenService.js";
import {
    createManagedAdministrativeClass,
    createCurrentAdministrativeClass,
    getCurrentClassCreationContext,
    listInactiveCurrentClasses,
    readCurrentClassMaintenance,
    maintainCurrentClass,
    createManagedAdministrativeClassesBatch,
    createManagedCourseGroup,
    createManagedGrade,
    createCurrentGrade,
    getCurrentGradeCreationResult,
    renameCurrentGrade,
    createManagedSubject,
    getManagedSubjectCreation,
    listManagedSubjects,
    getWorkspaceChangeImpact,
    getManagedAcademicStructure,
    updateManagedAdministrativeClass,
    updateManagedCourseGroup,
    updateManagedGrade,
    updateManagedSubject,
} from "../../services/academicStructureManagementService.js";
import {
    getManagedSchoolProfile,
    getManagedSchoolProfileReceipt,
    previewManagedSchoolProfile,
    updateManagedSchoolProfile,
} from "../../services/schoolProfileManagementService.js";
import {
    getSchoolHomeworkSettingsReceipt,
    getSchoolHomeworkSettings,
    updateSchoolHomeworkSettings,
} from "../../services/schoolHomeworkSettingsService.js";
import {
    getTeachingRelationshipOverview,
    removeTeachingAssignment,
    upsertTeachingAssignment,
    upsertTeachingAssignmentBatch,
} from "../../services/teachingRelationshipService.js";
import {
    commitTeachingBatch, previewTeachingBatch, getTeachingBatchReceipt,
    commitCurrentTeachingAssignments,
    getCurrentTeachingAssignments,
    previewCurrentTeachingAssignments,
} from "../../services/currentTeachingAssignmentsService.js";
import {getCurrentSubjectSetup, previewCurrentSubjectSetup, commitCurrentSubjectSetup} from "../../services/currentSubjectSetupService.js";
import {
    getStaffResponsibilityOverview,
    removeClassLeadership,
    removeGradeLeadership,
    upsertClassLeadership,
    upsertGradeLeadership,
} from "../../services/staffResponsibilityService.js";
import {getStaffResponsibilityPolicy, getStaffResponsibilityPolicyReceipt, previewStaffResponsibilityPolicy,
    saveStaffResponsibilityPolicy} from "../../services/staffResponsibilityPolicyService.js";
import {getClassSubjectRules, getClassSubjectRuleReceipt, previewClassSubjectRules, saveClassSubjectRules}
    from "../../services/classSubjectRulesService.js";
import {getCurrentStaffResponsibilities, previewCurrentStaffResponsibilities, commitCurrentStaffResponsibilities}
    from "../../services/currentStaffResponsibilitiesService.js";
import {getCurrentSchoolManagementOverview, getSchoolManagementOverview, getScopedSchoolManagementOverview, schoolManagementAdminUrl} from "../../services/schoolManagementOverviewService.js";
import {
    activateAcademicTermTransition,
    createAcademicTermTransition,
    getAcademicTermReadiness,
    previewAcademicTermTransition,
} from "../../services/academicTermTransitionService.js";
import {createAuditMiddleware, listAuditLogs} from "../../services/auditLogService.js";
import {findSchoolManagementAccountReceipt, listSchoolManagementAccounts, previewSchoolManagementAccount,
    saveSchoolManagementAccount, verifySchoolManagementPinDelivery} from "../../services/schoolManagementAccountsService.js";
import {issueClassroomScreenCommand} from "../../services/classroomScreenDutyService.js";
import {
    createSchoolMigrationPackage,
    getSchoolMigrationReadiness,
} from "../../services/schoolMigrationService.js";

const organizationTemplate = JSON.parse(readFileSync(
    new URL("../../config/examples/newfires-high-school-organization.example.json", import.meta.url),
    "utf8",
));

const router = Router();
const termActorToken = res => res.locals.isLegacyToken
    ? {accountId: res.locals.account.id, tokenVersion: 1} : res.locals.tokenDecoded;

router.use(jwtAuth);
router.use(createAuditMiddleware({
    actorType: "ACCOUNT",
    actorResolver: (_req, res) => ({accountId: res.locals.account?.id}),
}));
router.use("/schools/:schoolId/academic-terms/:termId/structure", scopedTermStructure);

const rosterPath = "/schools/:schoolId/administrative-classes/:classId/students";
router.all(rosterPath, (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    next();
});
router.get(rosterPath, errors.catchAsync(async (req, res) => {
    return res.json(errors.createSuccessResponse(await getManagedClassRoster({
        managerAccountId: res.locals.account.id, schoolId: req.params.schoolId,
        administrativeClassId: req.params.classId,
    })));
}));

router.put(rosterPath, errors.catchAsync(async (req, res) => {
    const students = await replaceClassRoster({
        managerAccountId: res.locals.account.id, schoolId: req.params.schoolId,
        administrativeClassId: req.params.classId, students: req.body?.students,
        expectedRevision: req.body?.expectedRevision, requireActiveTerm: req.body?.requireActiveTerm === true,
    });
    return res.json(errors.createSuccessResponse({students, revision: rosterRevision(students)}, "班级名单已保存"));
}));

router.get("/organization/template", (req, res) => {
    return res.json(errors.createSuccessResponse(organizationTemplate));
});

router.get("/schools/:schoolId/migration/readiness", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const readiness = await getSchoolMigrationReadiness({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
    });
    return res.json(errors.createSuccessResponse(readiness));
}));

router.post("/schools/:schoolId/migration/reauth", localAuthLimiter, errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.locals.auditRecorded = true;
    return res.json(errors.createSuccessResponse(await startExportReauthentication({
        managerAccountId: res.locals.account.id, schoolId: req.params.schoolId, requestId: req.body?.requestId,
    })));
}));

router.get("/schools/:schoolId/migration/reauth/:reauthId", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    return res.json(errors.createSuccessResponse(await readExportReauthentication({
        managerAccountId: res.locals.account.id, ...req.params,
    })));
}));

router.post("/schools/:schoolId/migration/export", localAuthLimiter, errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.locals.auditMetadata = {};
    req.setTimeout(180000);
    res.setTimeout(180000);
    const result = await createSchoolMigrationPackage({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        currentPin: req.body?.currentPin,
        requestId: req.body?.requestId,
        reauthId: req.body?.reauthId,
        passphrase: req.body?.passphrase,
    });
    res.set({
        "Content-Type": "application/vnd.npclassworks.transfer+json",
        "Content-Disposition": `attachment; filename="${result.filename}"`,
        "X-NPClassworks-Migration-Id": result.manifest.migrationId,
    });
    return res.send(result.buffer);
}));

router.post("/organization/import", errors.catchAsync(async (req, res) => {
    res.locals.auditMetadata = {};
    const dryRun = req.query.dryRun === "true" || req.body?.dryRun === true;
    const document = req.body?.organization || req.body;
    const result = await importOrganization({
        accountId: res.locals.account.id,
        document,
        dryRun,
    });

    if (!result.valid) {
        return res.status(422).json({
            success: false,
            code: "ORGANIZATION_VALIDATION_FAILED",
            message: "学校组织配置校验失败",
            data: result,
        });
    }

    return res.status(result.imported ? 201 : 200).json(
        errors.createSuccessResponse(result, result.imported ? "组织配置导入成功" : "组织配置校验通过"),
    );
}));

router.post("/workspace-memberships/import", errors.catchAsync(async (req, res) => {
    const dryRun = req.query.dryRun === "true" || req.body?.dryRun === true;
    const result = await importWorkspaceAssignments({
        managerAccountId: res.locals.account.id,
        schoolId: req.body?.schoolId,
        termId: req.body?.termId,
        document: req.body?.assignmentPlan || req.body,
        dryRun,
    });
    if (!result.valid) {
        return res.status(422).json({
            success: false,
            code: "WORKSPACE_ASSIGNMENT_VALIDATION_FAILED",
            message: "教师教学空间分配校验失败",
            data: result,
        });
    }
    return res.status(result.imported ? 201 : 200).json(
        errors.createSuccessResponse(result, result.imported ? "教师分配已导入" : "教师分配校验通过"),
    );
}));

router.post("/local-teachers/import", errors.catchAsync(async (req, res) => {
    const dryRun = req.query.dryRun === "true" || req.body?.dryRun === true;
    const result = await importLocalTeachers({
        managerAccountId: res.locals.account.id,
        schoolId: req.body?.schoolId,
        termId: req.body?.termId,
        document: req.body?.assignmentPlan || req.body,
        dryRun,
    });
    if (!result.valid) {
        return res.status(422).json({
            success: false,
            code: "LOCAL_TEACHER_IMPORT_VALIDATION_FAILED",
            message: "本地教师账号与教学空间分配校验失败",
            data: result,
        });
    }
    return res.status(result.imported ? 201 : 200).json(
        errors.createSuccessResponse(result, result.imported ? "教师短账号已创建并完成分配" : "教师短账号预检通过"),
    );
}));

router.get("/schools/:schoolId/workspace-memberships", errors.catchAsync(async (req, res) => {
    const roster = await listWorkspaceAssignments({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.query.termId,
    });
    return res.json(errors.createSuccessResponse(roster));
}));

router.get("/schools/:schoolId/academic-structure", errors.catchAsync(async (req, res) => {
    const structure = await getManagedAcademicStructure({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.query.termId,
    });
    return res.json(errors.createSuccessResponse(structure));
}));

router.get("/schools/:schoolId/profile", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const profile = await getManagedSchoolProfile({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
    });
    return res.json(errors.createSuccessResponse(profile));
}));

router.post("/schools/:schoolId/profile/preview", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.locals.auditRecorded = true;
    const data = await previewManagedSchoolProfile({managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId, input: req.body ?? {}});
    return res.json(errors.createSuccessResponse(data));
}));

router.get("/schools/:schoolId/profile/requests/:requestId", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const data = await getManagedSchoolProfileReceipt({managerAccountId: res.locals.account.id, ...req.params});
    return res.json(errors.createSuccessResponse(data));
}));

router.patch("/schools/:schoolId/profile", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.locals.auditMetadata = {};
    const profile = await updateManagedSchoolProfile({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        input: req.body ?? {},
    });
    res.locals.auditRecorded = true;
    return res.json(errors.createSuccessResponse(profile, "学校基础设置已更新"));
}));

router.get("/schools/:schoolId/subjects", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const catalog = await listManagedSubjects({managerAccountId: res.locals.account.id, schoolId: req.params.schoolId});
    return res.json(errors.createSuccessResponse(catalog));
}));

router.get("/schools/:schoolId/subjects/creation-receipts/:requestId", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const receipt = await getManagedSubjectCreation({managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId, requestId: req.params.requestId});
    return res.json(errors.createSuccessResponse(receipt));
}));

router.post("/schools/:schoolId/subjects", errors.catchAsync(async (req, res) => {
    const subject = await createManagedSubject({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        code: req.body?.code,
        name: req.body?.name,
        category: req.body?.category,
        sortOrder: req.body?.sortOrder,
        requestId: req.body?.requestId,
    });
    return res.status(201).json(errors.createSuccessResponse(subject, "学科已创建"));
}));

router.patch("/schools/:schoolId/subjects/:subjectId", errors.catchAsync(async (req, res) => {
    const subject = await updateManagedSubject({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        subjectId: req.params.subjectId,
        code: req.body?.code,
        name: req.body?.name,
        category: req.body?.category,
        sortOrder: req.body?.sortOrder,
        expectedUpdatedAt: req.body?.expectedUpdatedAt,
    });
    return res.json(errors.createSuccessResponse(subject, "学科已更新"));
}));

router.post("/schools/:schoolId/grades", errors.catchAsync(async (req, res) => {
    const grade = await createManagedGrade({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.body?.termId,
        code: req.body?.code,
        name: req.body?.name,
        sortOrder: req.body?.sortOrder,
    });
    return res.status(201).json(errors.createSuccessResponse(grade, "年级已创建"));
}));

router.patch("/schools/:schoolId/grades/:gradeId", errors.catchAsync(async (req, res) => {
    const grade = await updateManagedGrade({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        gradeId: req.params.gradeId,
        code: req.body?.code,
        name: req.body?.name,
        sortOrder: req.body?.sortOrder,
        expectedUpdatedAt: req.body?.expectedUpdatedAt,
    });
    return res.json(errors.createSuccessResponse(grade, "年级已更新"));
}));

const currentGrades = "/schools/:schoolId/current-term/grades";
router.patch(`${currentGrades}/:gradeId/name`, errors.catchAsync(async (req, res) => {
    const {schoolId, gradeId} = req.params;
    const {termId, name, expectedUpdatedAt} = req.body ?? {};
    const grade = await renameCurrentGrade({managerAccountId: res.locals.account.id, schoolId, gradeId, termId,
        name, expectedUpdatedAt, clientIp: req.ip, userAgent: req.get("user-agent")});
    res.locals.auditRecorded = true;
    return res.json(errors.createSuccessResponse({schoolId, termId, grade}, "年级名称已更新"));
}));

router.get(`${currentGrades}/:requestId`, errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    const {schoolId, requestId} = req.params;
    const {termId} = req.query;
    const grade = await getCurrentGradeCreationResult({managerAccountId: res.locals.account.id, schoolId, termId, requestId});
    return res.json(errors.createSuccessResponse({schoolId, termId, requestId, grade}));
}));

router.post(currentGrades, errors.catchAsync(async (req, res) => {
    const {termId, requestId, code, name} = req.body ?? {};
    const {schoolId} = req.params;
    const {grade, replay} = await createCurrentGrade({managerAccountId: res.locals.account.id, schoolId, termId, requestId, code, name,
        clientIp: req.ip, userAgent: req.get("user-agent")});
    res.locals.auditRecorded = true;
    return res.status(replay ? 200 : 201).json(errors.createSuccessResponse({schoolId, termId, requestId, grade}));
}));

const currentClasses = "/schools/:schoolId/current-term/administrative-classes";
const currentClassMaintenance = `${currentClasses}/maintenance`;
router.get(currentClassMaintenance, errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    return res.json(errors.createSuccessResponse(await listInactiveCurrentClasses({
        managerAccountId: res.locals.account.id, schoolId: req.params.schoolId,
    })));
}));

for (const preview of [false, true]) {
    router.get(`${currentClassMaintenance}/:classId${preview ? "/deactivation-impact" : ""}`, errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        return res.json(errors.createSuccessResponse(await readCurrentClassMaintenance({
            managerAccountId: res.locals.account.id, schoolId: req.params.schoolId, classId: req.params.classId,
            termId: req.query.termId, preview,
        })));
    }));
}

router.patch(`${currentClassMaintenance}/:classId`, errors.catchAsync(async (req, res) => {
    const {schoolId, classId} = req.params;
    const {termId, action, expectedUpdatedAt, name, code, isStudentSelectable, impactToken} = req.body ?? {};
    const result = await maintainCurrentClass({managerAccountId: res.locals.account.id, schoolId, classId, termId,
        action, expectedUpdatedAt, name, code, isStudentSelectable, impactToken, clientIp: req.ip, userAgent: req.get("user-agent")});
    res.locals.auditRecorded = true;
    return res.json(errors.createSuccessResponse(result));
}));

const currentClassBatch = `${currentClasses}/batch`;
router.post(`${currentClassBatch}/validate`, errors.catchAsync(async (req, res) => {
    res.locals.auditRecorded = true;
    const {schoolId} = req.params;
    const {termId, gradeId, classes} = req.body ?? {};
    await validateCurrentClassBatch({managerAccountId: res.locals.account.id, schoolId, termId, gradeId, classes});
    return res.json(errors.createSuccessResponse({schoolId, termId, gradeId, rows: []}));
}));

router.get(`${currentClassBatch}/:requestId`, errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    const {schoolId, requestId} = req.params;
    const {termId, gradeId} = req.query;
    const classes = await getCurrentClassBatchReceipt({managerAccountId: res.locals.account.id, schoolId, termId, gradeId, requestId});
    return res.json(errors.createSuccessResponse({schoolId, termId, gradeId, requestId, classes}));
}));

router.post(currentClassBatch, errors.catchAsync(async (req, res) => {
    const {schoolId} = req.params;
    const {termId, gradeId, requestId, classes} = req.body ?? {};
    const receipt = await createCurrentClassBatch({managerAccountId: res.locals.account.id, schoolId, termId, gradeId,
        requestId, classes, clientIp: req.ip, userAgent: req.get("user-agent")});
    res.locals.auditRecorded = true;
    return res.status(receipt.replay ? 200 : 201).json(errors.createSuccessResponse({
        schoolId, termId, gradeId, requestId, classes: receipt.classes,
    }));
}));

router.get(currentClasses, errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    const context = await getCurrentClassCreationContext({managerAccountId: res.locals.account.id, schoolId: req.params.schoolId});
    return res.json(errors.createSuccessResponse(context));
}));

router.post(currentClasses, errors.catchAsync(async (req, res) => {
    const {termId, gradeId, requestId, code, name, isStudentSelectable} = req.body ?? {};
    const schoolId = req.params.schoolId;
    const result = await createCurrentAdministrativeClass({
        managerAccountId: res.locals.account.id, schoolId, termId, gradeId, requestId, code, name, isStudentSelectable,
        clientIp: req.ip, userAgent: req.get("user-agent"),
    });
    res.locals.auditRecorded = true;
    return res.status(result.replay ? 200 : 201).json(errors.createSuccessResponse({id: result.id, schoolId, termId, gradeId, requestId}));
}));

router.post("/schools/:schoolId/administrative-classes", errors.catchAsync(async (req, res) => {
    const administrativeClass = await createManagedAdministrativeClass({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.body?.termId,
        gradeId: req.body?.gradeId,
        code: req.body?.code,
        name: req.body?.name,
        isStudentSelectable: req.body?.isStudentSelectable,
    });
    return res.status(201).json(errors.createSuccessResponse(administrativeClass, "行政班已创建"));
}));

router.post("/schools/:schoolId/administrative-classes/batch", errors.catchAsync(async (req, res) => {
    const result = await createManagedAdministrativeClassesBatch({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.body?.termId,
        classes: req.body?.classes,
    });
    return res.status(201).json(errors.createSuccessResponse(result, `已创建 ${result.count} 个行政班`));
}));

router.patch("/schools/:schoolId/administrative-classes/:classId", errors.catchAsync(async (req, res) => {
    const administrativeClass = await updateManagedAdministrativeClass({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        administrativeClassId: req.params.classId,
        code: req.body?.code,
        name: req.body?.name,
        isStudentSelectable: req.body?.isStudentSelectable,
        isActive: req.body?.isActive,
        confirmImpact: req.body?.confirmImpact === true,
        expectedUpdatedAt: req.body?.expectedUpdatedAt,
    });
    return res.json(errors.createSuccessResponse(administrativeClass, "行政班已更新"));
}));

router.get("/schools/:schoolId/workspaces/:workspaceId/change-impact", errors.catchAsync(async (req, res) => {
    const impact = await getWorkspaceChangeImpact({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        workspaceId: req.params.workspaceId,
    });
    return res.json(errors.createSuccessResponse(impact));
}));

router.get("/schools/:schoolId/teaching-relationships", errors.catchAsync(async (req, res) => {
    const overview = await getTeachingRelationshipOverview({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.query.termId,
        gradeId: req.query.gradeId,
    });
    return res.json(errors.createSuccessResponse(overview));
}));

router.get("/schools/:schoolId/staff-responsibilities", errors.catchAsync(async (req, res) => {
    const overview = await getStaffResponsibilityOverview({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.query.termId,
    });
    return res.json(errors.createSuccessResponse(overview));
}));

// A completed check can return HTTP 200 with a refusal to apply an outdated or blocked plan.
function sendReviewedResult(res, result) {
    if (result?.state === "STALE" || result?.state === "BLOCKED") {
        res.locals.auditSuccess = false;
        res.locals.auditReviewState = result.state;
    }
    return res.json(errors.createSuccessResponse(result));
}

const currentStaffPath = "/schools/:schoolId/current-term/staff-responsibilities/:kind/:targetId";
function currentStaffOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const result = await operation({managerAccountId: res.locals.account.id, ...req.params, termId: req.query.termId, input: req.body});
        return sendReviewedResult(res, result);
    });
}
router.get(currentStaffPath, currentStaffOperation(getCurrentStaffResponsibilities));
router.post(currentStaffPath + "/preview", currentStaffOperation(previewCurrentStaffResponsibilities));
router.put(currentStaffPath, currentStaffOperation(commitCurrentStaffResponsibilities));

const currentCourseGroupsPath = "/schools/:schoolId/current-term/course-groups";
function currentCourseGroupOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const result = await operation({managerAccountId: res.locals.account.id, schoolId: req.params.schoolId,
            requestId: req.params.requestId, termId: req.query.termId, input: req.body});
        return sendReviewedResult(res, result);
    });
}
router.get(currentCourseGroupsPath, currentCourseGroupOperation(getCurrentCourseGroups));
router.post(currentCourseGroupsPath + "/preview", currentCourseGroupOperation(previewCurrentCourseGroup));
router.get(currentCourseGroupsPath + "/receipts/:requestId", currentCourseGroupOperation(getCurrentCourseGroupReceipt));
router.post(currentCourseGroupsPath, currentCourseGroupOperation(commitCurrentCourseGroup));

const gradeTeachingPlanPath = "/schools/:schoolId/current-term/grade-teaching-plans";
function gradeTeachingPlanOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const result = await operation({schoolId: req.params.schoolId, managerAccountId: res.locals.account.id,
            termId: req.query.termId, gradeId: req.query.gradeId, subjectId: req.query.subjectId, requestId: req.params.requestId,
            actorToken: termActorToken(res), input: req.body});
        return sendReviewedResult(res, result);
    });
}
router.get(gradeTeachingPlanPath, gradeTeachingPlanOperation(getGradeTeachingPlan));
router.post(gradeTeachingPlanPath + "/preview", gradeTeachingPlanOperation(previewGradeTeachingPlan));
router.get(gradeTeachingPlanPath + "/receipts/:requestId", gradeTeachingPlanOperation(getGradeTeachingPlanReceipt));
router.post(gradeTeachingPlanPath, gradeTeachingPlanOperation(commitGradeTeachingPlan));

const schoolOrganizationImportPath = "/schools/:schoolId/organization-import";
function schoolOrganizationImportOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        // A legacy import document may contain authentication fields. Audit only the confirmed scope and totals.
        res.locals.auditMetadata = {};
        const result = await operation({schoolId: req.params.schoolId, managerAccountId: res.locals.account.id,
            termId: req.query.termId, archivedCorrection: req.query.archivedCorrection === "true",
            requestId: req.params.requestId, actorToken: termActorToken(res), input: req.body});
        if (result.receipt) {
            const {requestId, termId, gradeId, administrativeClasses, courseGroups, subjects} = result.receipt;
            res.locals.auditMetadata = {requestId, termId, gradeId, classes: administrativeClasses.length,
                courseGroups: courseGroups.length, subjects: subjects.length};
        }
        if (result.state && result.state !== "APPLIED") res.locals.auditSuccess = false;
        return res.json(errors.createSuccessResponse(result));
    });
}

router.get(schoolOrganizationImportPath, schoolOrganizationImportOperation(getSchoolOrganizationImport));
router.post(schoolOrganizationImportPath + "/preview", schoolOrganizationImportOperation(previewSchoolOrganizationImport));
router.get(schoolOrganizationImportPath + "/receipts/:requestId", schoolOrganizationImportOperation(getSchoolOrganizationImportReceipt));
router.post(schoolOrganizationImportPath, schoolOrganizationImportOperation(commitSchoolOrganizationImport));

const staffConfigurationPath = "/schools/:schoolId/staff-configuration";
function staffConfigurationOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store").vary("Authorization");
        res.locals.auditMetadata = {};
        const result = await operation({schoolId: req.params.schoolId, managerAccountId: res.locals.account.id,
            actorToken: termActorToken(res), requestId: req.params.requestId, input: req.body});
        if (result.receipt) {
            const {requestId, termId, teachers} = result.receipt;
            res.locals.auditMetadata = {requestId, termId, teachers: teachers.length};
        }
        return res.json(errors.createSuccessResponse(result));
    });
}
router.get(staffConfigurationPath, staffConfigurationOperation(staffConfigurationContext));
router.post(staffConfigurationPath + "/preview", staffConfigurationOperation(previewStaffConfiguration));
router.post(staffConfigurationPath, (req, res, next) => {
    // Creating a full faculty can take longer than the ordinary 30-second request while hashing new PINs.
    req.setTimeout(180000);
    res.setTimeout(180000);
    next();
}, staffConfigurationOperation(commitStaffConfiguration));
router.get(staffConfigurationPath + "/receipts/:requestId", staffConfigurationOperation(getStaffConfigurationReceipt));
router.post(staffConfigurationPath + "/receipts/:requestId/cancel", staffConfigurationOperation(cancelStaffConfiguration));

const allocationPath = "/schools/:schoolId/teacher-allocation";
function teacherAllocationOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        // The import body may contain initial PINs. Audit only request scope and result counts.
        res.locals.auditMetadata = {};
        const result = await operation({schoolId: req.params.schoolId, managerAccountId: res.locals.account.id,
            termId: req.query.termId, gradeId: req.query.gradeId, accountsOnly: req.query.accountsOnly === "true",
            archivedCorrection: req.query.archivedCorrection === "true",
            targetedAccess: req.query.targetedAccess === "true",
            requestId: req.params.requestId, actorToken: termActorToken(res), input: req.body});
        if (result.receipt) {
            const {requestId, termId, gradeId, teachers} = result.receipt;
            res.locals.auditMetadata = {requestId, termId, gradeId, teachers: teachers.length,
                created: teachers.filter(row => row.created).length, access: teachers.reduce((count, row) => count + row.access.length, 0)};
        }
        if (result.state && result.state !== "APPLIED") res.locals.auditSuccess = false;
        return res.json(errors.createSuccessResponse(result));
    });
}
router.get(allocationPath, teacherAllocationOperation(getTeacherAllocation));
router.post(allocationPath + "/preview", teacherAllocationOperation(previewTeacherAllocation));
router.get(allocationPath + "/receipts/:requestId", teacherAllocationOperation(getTeacherAllocationReceipt));
router.post(allocationPath, teacherAllocationOperation(commitTeacherAllocation));

function schoolTeacherAccessOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        const {schoolId, requestId} = req.params;
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        res.locals.auditMetadata = {};
        const result = await operation({schoolId, requestId, managerAccountId: res.locals.account.id,
            actorToken: termActorToken(res), input: req.body});
        if (result.receipt) {
            const {workspaceId, termId, action, requestId: operationId} = result.receipt;
            res.locals.auditEntity = {schoolId, entityType: "WORKSPACE", entityId: workspaceId};
            res.locals.auditMetadata = {termId, action, requestId: operationId};
        }
        if (result.state === "STALE") res.locals.auditSuccess = false;
        return res.json(errors.createSuccessResponse(result));
    });
}
router.post(allocationPath + "/targeted-access/preview", schoolTeacherAccessOperation(previewSchoolTeacherAccess));
router.post(allocationPath + "/targeted-access", schoolTeacherAccessOperation(commitSchoolTeacherAccess));
router.get(allocationPath + "/targeted-access/receipts/:requestId", schoolTeacherAccessOperation(getSchoolTeacherAccessReceipt));

router.delete(allocationPath + "/archived/:termId/grades/:gradeId/workspaces/:workspaceId/invitations/:invitationId",
    errors.catchAsync(async (req, res) => {
        const {schoolId, termId, gradeId, workspaceId, invitationId} = req.params;
        const {termUpdatedAt, invitationUpdatedAt, normalizedEmail, role} = req.body ?? {};
        res.locals.auditEntity = {schoolId, entityType: "WORKSPACE", entityId: workspaceId};
        res.locals.auditMetadata = {termId, gradeId, workspaceId, invitationId};
        await removeWorkspaceInvitation({managerAccountId: res.locals.account.id, actorToken: termActorToken(res), workspaceId, invitationId,
            archive: {schoolId, termId, gradeId, termUpdatedAt, invitationUpdatedAt, normalizedEmail, role}});
        return res.json(errors.createSuccessResponse({schoolId, termId, gradeId, workspaceId, invitationId}));
    }));

const screenDutyPath = "/schools/:schoolId/screen-duty";
function screenDutyOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        res.locals.auditMetadata = {};
        const result = await operation({schoolId: req.params.schoolId, managerAccountId: res.locals.account.id,
            bindingId: typeof req.query.bindingId === "string" ? req.query.bindingId : undefined,
            includeHistorical: req.query.includeHistorical === "true",
            requestId: req.params.requestId, actorToken: termActorToken(res), input: req.body});
        if (operation === commitScreenDuty) {
            const {requestId, action, bindingId, commandId} = result;
            res.locals.auditMetadata = {requestId, action, bindingId, commandId};
        }
        return res.json(errors.createSuccessResponse(result));
    });
}
router.get(screenDutyPath, screenDutyOperation(getScreenDuty));
router.post(screenDutyPath + "/preview", screenDutyOperation(previewScreenDuty));
router.get(screenDutyPath + "/receipts/:requestId", screenDutyOperation(getScreenDutyReceipt));
router.post(screenDutyPath, screenDutyOperation(commitScreenDuty));

const currentTeachingPath = "/schools/:schoolId/current-term/administrative-classes/:classId/teaching-assignments";
function currentClassOperation(operation, courseGroup = false) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const result = await operation({managerAccountId: res.locals.account.id,
            schoolId: req.params.schoolId, classId: req.params.classId, termId: req.query.termId, input: req.body, courseGroup});
        res.locals.auditEntity = {entityType: "WORKSPACE", entityId: req.params.classId};
        return sendReviewedResult(res, result);
    });
}
const teachingBatchPath = "/schools/:schoolId/current-term/teaching-batches";
function teachingBatchOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const schoolId = req.params.schoolId;
        res.locals.auditEntity = {entityType: "SCHOOL", entityId: schoolId};
        res.locals.auditMetadata = {};
        const result = await operation({managerAccountId: res.locals.account.id, schoolId, input: req.body, requestId: req.params.requestId});
        res.locals.auditMetadata = {requestId: result.requestId, count: result.changes?.length ?? result.rows.length};
        return sendReviewedResult(res, result);
    });
}
router.get(teachingBatchPath + "/receipts/:requestId", teachingBatchOperation(getTeachingBatchReceipt));
router.post(teachingBatchPath + "/preview", teachingBatchOperation(previewTeachingBatch));
router.post(teachingBatchPath, teachingBatchOperation(commitTeachingBatch));

router.get(currentTeachingPath, currentClassOperation(getCurrentTeachingAssignments));
router.post(currentTeachingPath + "/preview", currentClassOperation(previewCurrentTeachingAssignments));
router.post(currentTeachingPath, currentClassOperation(commitCurrentTeachingAssignments));
const currentGroupTeachingPath = currentCourseGroupsPath + "/:classId/teaching-assignments";
router.get(currentGroupTeachingPath, currentClassOperation(getCurrentTeachingAssignments, true));
router.post(currentGroupTeachingPath + "/preview", currentClassOperation(previewCurrentTeachingAssignments, true));
router.post(currentGroupTeachingPath, currentClassOperation(commitCurrentTeachingAssignments, true));
const subjectSetupPath = "/schools/:schoolId/current-term/administrative-classes/:classId/subject-setup";
router.get(subjectSetupPath, currentClassOperation(getCurrentSubjectSetup));
router.post(subjectSetupPath + "/preview", currentClassOperation(previewCurrentSubjectSetup));
router.post(subjectSetupPath, currentClassOperation(commitCurrentSubjectSetup));

router.get("/schools/:schoolId/management-overview/current", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    const overview = await getCurrentSchoolManagementOverview({
        managerAccountId: res.locals.account.id, schoolId: req.params.schoolId,
        staffActions: req.query.staffActions === "1",
        staffReview: req.query.staffReview === "1",
        teacherAccountActions: req.query.teacherAccountActions === "1",
        managementAccountActions: req.query.managementAccountActions === "1",
        teacherAccessActions: req.query.teacherAccessActions === "1",
        structureActions: req.query.structureActions === "1",
        courseGroupActions: req.query.courseGroupActions === "1",
        termPreparation: req.query.termPreparation === "1",
        screenPlacement: req.query.screenPlacement === "1",
        screenDuty: req.query.screenDuty === "1",
    });
    return res.json(errors.createSuccessResponse(overview));
}));

router.get("/schools/:schoolId/management-overview", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    const read = req.query.desktop === "1" ? getScopedSchoolManagementOverview : getSchoolManagementOverview;
    const overview = await read({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.query.termId,
    });
    return res.json(errors.createSuccessResponse(overview));
}));

router.put("/schools/:schoolId/grade-leaderships", errors.catchAsync(async (req, res) => {
    const leadership = await upsertGradeLeadership({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        input: req.body,
    });
    return res.json(errors.createSuccessResponse(leadership, "年级职责已保存"));
}));

router.delete("/schools/:schoolId/grade-leaderships/:leadershipId", errors.catchAsync(async (req, res) => {
    const result = await removeGradeLeadership({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        leadershipId: req.params.leadershipId,
    });
    return res.json(errors.createSuccessResponse(result, "年级职责已移除"));
}));

router.put("/schools/:schoolId/class-leaderships", errors.catchAsync(async (req, res) => {
    const leadership = await upsertClassLeadership({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        input: req.body,
    });
    return res.json(errors.createSuccessResponse(leadership, "班主任职责已保存"));
}));

router.delete("/schools/:schoolId/class-leaderships/:leadershipId", errors.catchAsync(async (req, res) => {
    const result = await removeClassLeadership({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        leadershipId: req.params.leadershipId,
    });
    return res.json(errors.createSuccessResponse(result, "班主任职责已移除"));
}));

const staffPolicyPath = "/schools/:schoolId/staff-responsibility-policy";
function staffPolicyOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const result = await operation({managerAccountId: res.locals.account.id, schoolId: req.params.schoolId,
            actorToken: termActorToken(res), input: req.body, termId: req.query.termId, requestId: req.params.requestId});
        return sendReviewedResult(res, result);
    });
}
router.get(staffPolicyPath, staffPolicyOperation(getStaffResponsibilityPolicy));
router.post(staffPolicyPath + "/preview", staffPolicyOperation(previewStaffResponsibilityPolicy));
router.put(staffPolicyPath, staffPolicyOperation(saveStaffResponsibilityPolicy));
router.get(staffPolicyPath + "/receipts/:requestId", staffPolicyOperation(getStaffResponsibilityPolicyReceipt));

router.put("/schools/:schoolId/teaching-assignments", errors.catchAsync(async (req, res) => {
    const assignment = await upsertTeachingAssignment({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        input: req.body,
    });
    return res.json(errors.createSuccessResponse(assignment, "任课关系已保存"));
}));

router.put("/schools/:schoolId/teaching-assignments/bulk", errors.catchAsync(async (req, res) => {
    const result = await upsertTeachingAssignmentBatch({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        input: req.body,
    });
    return res.json(errors.createSuccessResponse(result, `已保存 ${result.count} 项任课关系`));
}));

router.delete("/schools/:schoolId/teaching-assignments/:assignmentId", errors.catchAsync(async (req, res) => {
    const result = await removeTeachingAssignment({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        assignmentId: req.params.assignmentId,
    });
    return res.json(errors.createSuccessResponse(result, "任课关系已移除"));
}));

const classSubjectRulesPath = "/schools/:schoolId/administrative-classes/:classId/subject-rules";
function classSubjectRulesOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const result = await operation({managerAccountId: res.locals.account.id, actorToken: termActorToken(res),
            ...req.params, termId: req.query.termId, input: req.body});
        if (operation === previewClassSubjectRules || operation === saveClassSubjectRules) {
            res.locals.auditSuccess = result.state === "READY" || result.state === "APPLIED";
            res.locals.auditEntity = {entityType: "WORKSPACE", entityId: result.current.classroom.id};
            res.locals.auditMetadata = {termId: result.current.term.id, classId: result.current.classroom.id, state: result.state,
                ...(operation === saveClassSubjectRules && {requestId: req.body.requestId})};
        }
        return res.json(errors.createSuccessResponse(result));
    });
}
router.get(classSubjectRulesPath, classSubjectRulesOperation(getClassSubjectRules));
router.post(classSubjectRulesPath + "/preview", classSubjectRulesOperation(previewClassSubjectRules));
router.put(classSubjectRulesPath, classSubjectRulesOperation(saveClassSubjectRules));
router.get(classSubjectRulesPath + "/receipts/:requestId", classSubjectRulesOperation(getClassSubjectRuleReceipt));

router.post("/schools/:schoolId/course-groups", errors.catchAsync(async (req, res) => {
    const courseGroup = await createManagedCourseGroup({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        termId: req.body?.termId,
        gradeId: req.body?.gradeId,
        code: req.body?.code,
        name: req.body?.name,
        subjectId: req.body?.subjectId,
        sourceClassIds: req.body?.sourceClassIds,
        isStudentSelectable: req.body?.isStudentSelectable,
    });
    return res.status(201).json(errors.createSuccessResponse(courseGroup, "走班教学班已创建"));
}));

router.patch("/schools/:schoolId/course-groups/:courseGroupId", errors.catchAsync(async (req, res) => {
    const courseGroup = await updateManagedCourseGroup({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        courseGroupId: req.params.courseGroupId,
        code: req.body?.code,
        name: req.body?.name,
        subjectId: req.body?.subjectId,
        sourceClassIds: req.body?.sourceClassIds,
        isStudentSelectable: req.body?.isStudentSelectable,
        isActive: req.body?.isActive,
        confirmImpact: req.body?.confirmImpact === true,
        expectedUpdatedAt: req.body?.expectedUpdatedAt,
    });
    return res.json(errors.createSuccessResponse(courseGroup, "走班教学班已更新"));
}));

const teacherAccountsPath = "/schools/:schoolId/teacher-accounts";
const managementAccountsPath = "/schools/:schoolId/management-accounts";
function managementAccountOperation(operation, committed = false) {
    return errors.catchAsync(async (req,res) => {
        res.set("Cache-Control","private, no-store");
        res.vary("Authorization");
        const data = await operation({managerAccountId:res.locals.account.id,...req.params,input:req.body});
        if (operation === previewSchoolManagementAccount && req.body.accountId)
            res.locals.auditEntity = {entityType: "ACCOUNT", entityId: req.body.accountId};
        if (committed) res.locals.auditRecorded = true;
        return res.json(errors.createSuccessResponse(data));
    });
}
router.get(managementAccountsPath,managementAccountOperation(listSchoolManagementAccounts));
router.post(managementAccountsPath+"/preview",managementAccountOperation(previewSchoolManagementAccount));
router.get(managementAccountsPath+"/requests/:requestId/pin-delivery",managementAccountOperation(verifySchoolManagementPinDelivery));
router.get(managementAccountsPath+"/requests/:requestId",managementAccountOperation(findSchoolManagementAccountReceipt));
router.post(managementAccountsPath,localAuthLimiter,managementAccountOperation(saveSchoolManagementAccount,true));

function teacherAccountOperation(operation, status = 200) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const result = await operation({managerAccountId: res.locals.account.id,
            ...req.params, input: req.body, adminUrl: schoolManagementAdminUrl()});
        if (status === 201) res.locals.auditEntity = {entityType: "ACCOUNT", entityId: result.account.id};
        return res.status(status).json(errors.createSuccessResponse(result));
    });
}
router.get(teacherAccountsPath, teacherAccountOperation(listManagedTeachers));
router.post(teacherAccountsPath, teacherAccountOperation(createManagedTeacher, 201));
router.get(teacherAccountsPath + "/receipts/:requestId", teacherAccountOperation(getManagedTeacherReceipt));
router.patch(teacherAccountsPath + "/:accountId", teacherAccountOperation(updateManagedTeacher));

router.get("/schools/:schoolId/local-accounts", errors.catchAsync(async (req, res) => {
    const accounts = await listSchoolLocalAccounts({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
    });
    return res.json(errors.createSuccessResponse(accounts));
}));

router.get("/schools/:schoolId/classroom-screens", errors.catchAsync(async (req, res) => {
    const bindings = await listClassroomScreens({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
    });
    return res.json(errors.createSuccessResponse(bindings));
}));

router.get("/schools/:schoolId/audit-logs", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    const logs = await listAuditLogs({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        action: req.query.action,
        actorType: req.query.actorType,
        success: req.query.success,
        from: req.query.from,
        to: req.query.to,
        before: req.query.before,
        cursor: req.query.cursor,
        limit: req.query.limit,
    });
    return res.json(errors.createSuccessResponse(logs));
}));

router.get("/schools/:schoolId/homework-settings", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const settings = await getSchoolHomeworkSettings({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
    });
    return res.json(errors.createSuccessResponse(settings));
}));

router.put("/schools/:schoolId/homework-settings", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const settings = await updateSchoolHomeworkSettings({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        body: req.body,
    });
    return res.json(errors.createSuccessResponse(settings, "作业快捷设置已更新"));
}));

router.get("/schools/:schoolId/homework-settings/receipts/:requestId", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const receipt = await getSchoolHomeworkSettingsReceipt({managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId, requestId: req.params.requestId});
    return res.json(errors.createSuccessResponse(receipt));
}));

router.post("/schools/:schoolId/classroom-screen-accounts", errors.catchAsync(async (req, res) => {
    const binding = await createClassroomScreenAccount({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        administrativeClassId: req.body?.administrativeClassId,
        loginCode: req.body?.loginCode,
        pin: req.body?.pin,
        name: req.body?.name,
    });
    return res.status(201).json(errors.createSuccessResponse(binding, "大屏账号已创建"));
}));

router.patch("/schools/:schoolId/classroom-screens/:bindingId/account", errors.catchAsync(async (req, res) => {
    const binding = await configureClassroomScreenAccount({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        bindingId: req.params.bindingId,
        loginCode: req.body?.loginCode,
        pin: req.body?.pin,
    });
    return res.json(errors.createSuccessResponse(binding, "现有大屏已升级为设备账号"));
}));

router.patch("/schools/:schoolId/classroom-screens/:bindingId", errors.catchAsync(async (req, res) => {
    const binding = await updateClassroomScreenAccount({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        bindingId: req.params.bindingId,
        administrativeClassId: req.body?.administrativeClassId,
        loginCode: req.body?.loginCode,
        pin: req.body?.pin,
        name: req.body?.name,
        isActive: req.body?.isActive,
    });
    return res.json(errors.createSuccessResponse(binding, "大屏账号已更新"));
}));

router.post("/schools/:schoolId/classroom-screens/:bindingId/reset-device", errors.catchAsync(async (req, res) => {
    const binding = await resetClassroomScreenDevice({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        bindingId: req.params.bindingId,
    });
    return res.json(errors.createSuccessResponse(binding, "原设备登录已失效，可在新设备上重新登录"));
}));

router.post("/schools/:schoolId/classroom-screens/:bindingId/commands", errors.catchAsync(async (req, res) => {
    const command = await issueClassroomScreenCommand({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        bindingId: req.params.bindingId,
        type: req.body?.type,
        payload: req.body?.payload,
    });
    return res.status(201).json(errors.createSuccessResponse(command, "值守指令已下发"));
}));

router.post("/schools/:schoolId/local-admins", errors.catchAsync(async (req, res) => {
    const result = await createLocalAdministrator({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        username: req.body?.username,
        name: req.body?.name,
        pin: req.body?.pin,
        role: req.body?.role,
    });
    return res.status(201).json(errors.createSuccessResponse(result, "本地管理员已创建"));
}));

router.patch("/schools/:schoolId/local-accounts/:accountId", errors.catchAsync(async (req, res) => {
    const account = await updateManagedLocalAccount({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        accountId: req.params.accountId,
        name: req.body?.name,
        pin: req.body?.pin,
        disabled: req.body?.disabled,
    });
    return res.json(errors.createSuccessResponse(account, "本地账号已更新"));
}));

router.delete("/schools/:schoolId/local-accounts/:accountId", errors.catchAsync(async (req, res) => {
    const result = await deactivateLocalAccount({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        accountId: req.params.accountId,
    });
    return res.json(errors.createSuccessResponse(result, "账号已停用并移除学校权限"));
}));

router.delete(
    "/workspaces/:workspaceId/invitations/:invitationId",
    errors.catchAsync(async (req, res) => {
        await removeWorkspaceInvitation({
            managerAccountId: res.locals.account.id,
            workspaceId: req.params.workspaceId,
            invitationId: req.params.invitationId,
        });
        return res.status(204).end();
    }),
);

router.use("/schools/:schoolId/academic-terms/:termId/teaching", scopedTermTeachingRouter(termActorToken));

router.post("/terms/:termId/status", errors.catchAsync(async (req, res) => {
    if (req.body?.status === "ACTIVE") {
        const result = await activateAcademicTermTransition({
            accountId: res.locals.account.id,
            termId: req.params.termId,
            force: req.body?.force === true,
            rebindScreens: req.body?.rebindScreens !== false,
            expectedVersion: req.body?.expectedVersion,
            expectedProof: req.body?.expectedProof,
            actorToken: termActorToken(res),
        });
        return res.json(errors.createSuccessResponse(result.term, "学期已通过启用检查并完成切换"));
    }
    const term = await legacyTermStatus({
        accountId: res.locals.account.id,
        termId: req.params.termId,
        input: req.body,
        actorToken: termActorToken(res),
    });
    return res.json(errors.createSuccessResponse(term, "学期状态已更新"));
}));

router.post("/terms/:termId/clone", errors.catchAsync(async (req, res) => {
    const term = await cloneAcademicTerm({
        accountId: res.locals.account.id,
        sourceTermId: req.params.termId,
        target: req.body,
    });
    return res.status(201).json(errors.createSuccessResponse(term, "学期结构复制成功"));
}));

const termPreparationPath = "/schools/:schoolId/term-preparation";
function termPreparationOperation(operation) {
    return errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        const value = await operation({accountId: res.locals.account.id, schoolId: req.params.schoolId,
            termId: req.params.termId ?? req.query.termId, bindingId: req.params.bindingId, requestId: req.params.requestId,
            activationRequestId: req.query.activationRequestId,
            input: req.body, actorToken: termActorToken(res)});
        if (operation === previewTermDetails || operation === commitTermDetails) {
            const termId = value.receipt?.term.id ?? value.preview?.before?.id ?? value.before?.id;
            if (termId) res.locals.auditEntity = {entityType: "TERM", entityId: termId};
        }
        return sendReviewedResult(res, value);
    });
}
router.get(termPreparationPath, termPreparationOperation(getTermPreparation));
router.post(termPreparationPath + "/preview", termPreparationOperation(previewTermDraft));
router.post(termPreparationPath, termPreparationOperation(commitTermDraft));
router.get(termPreparationPath + "/receipts/:requestId", termPreparationOperation(getTermDraftReceipt));
router.post(termPreparationPath + "/details/preview", termPreparationOperation(previewTermDetails));
router.post(termPreparationPath + "/details", termPreparationOperation(commitTermDetails));
router.get(termPreparationPath + "/details/receipts/:requestId", termPreparationOperation(getTermDetailsReceipt));
router.get(termPreparationPath + "/drafts/:termId/check", termPreparationOperation(getTermPreparationCheck));
router.post(termPreparationPath + "/drafts/:termId/activate", termPreparationOperation(commitTermActivation));
router.get(termPreparationPath + "/activation-receipts/:requestId", termPreparationOperation(getTermActivationReceipt));
router.post(termPreparationPath + "/terms/:termId/status-preview", termPreparationOperation(previewTermStatus));
router.post(termPreparationPath + "/terms/:termId/status", termPreparationOperation(commitTermStatus));
router.get(termPreparationPath + "/status-receipts/:requestId", termPreparationOperation(getTermStatusReceipt));
router.get(termPreparationPath + "/screen-placements/:bindingId", termPreparationOperation(getTermScreenPlacement));
router.post(termPreparationPath + "/screen-placements/:bindingId", termPreparationOperation(commitTermScreenPlacement));
router.get(termPreparationPath + "/screen-placement-receipts/:requestId", termPreparationOperation(getTermScreenPlacementReceipt));

router.post("/terms/:termId/transition/preview", errors.catchAsync(async (req, res) => {
    const preview = await previewAcademicTermTransition({
        accountId: res.locals.account.id,
        sourceTermId: req.params.termId,
        target: req.body,
    });
    return res.json(errors.createSuccessResponse(preview));
}));

router.post("/terms/:termId/transition", errors.catchAsync(async (req, res) => {
    const term = await createAcademicTermTransition({
        accountId: res.locals.account.id,
        sourceTermId: req.params.termId,
        target: req.body,
    });
    return res.status(201).json(errors.createSuccessResponse(term, "新学期草稿已建立"));
}));

router.get("/terms/:termId/transition-readiness", errors.catchAsync(async (req, res) => {
    const readiness = await getAcademicTermReadiness({
        accountId: res.locals.account.id,
        termId: req.params.termId,
    });
    const previewed = req.query.activationVersion;
    return res.json(errors.createSuccessResponse(typeof previewed === "string" ?
        {...readiness, stale: previewed !== readiness.activationVersion} : readiness));
}));

router.post("/terms/:termId/activate", errors.catchAsync(async (req, res) => {
    const result = await activateAcademicTermTransition({
        accountId: res.locals.account.id,
        termId: req.params.termId,
        force: req.body?.force === true,
        rebindScreens: req.body?.rebindScreens !== false,
        expectedVersion: req.body?.expectedVersion,
        expectedProof: req.body?.expectedProof,
        actorToken: termActorToken(res),
    });
    return res.json(errors.createSuccessResponse(result, "学期已启用"));
}));

router.get("/schools/:schoolId/members", errors.catchAsync(async (req, res) => {
    const members = await listSchoolMembers({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
    });
    return res.json(errors.createSuccessResponse(members));
}));

router.put("/schools/:schoolId/members", errors.catchAsync(async (req, res) => {
    const membership = await upsertSchoolMember({
        managerAccountId: res.locals.account.id,
        schoolId: req.params.schoolId,
        accountId: req.body?.accountId,
        email: req.body?.email,
        role: req.body?.role || "VIEWER",
    });
    return res.json(errors.createSuccessResponse(membership, "学校成员已更新"));
}));

router.delete(
    "/schools/:schoolId/members/:accountId",
    errors.catchAsync(async (req, res) => {
        await removeSchoolMember({
            managerAccountId: res.locals.account.id,
            schoolId: req.params.schoolId,
            accountId: req.params.accountId,
        });
        return res.status(204).end();
    }),
);

router.put("/workspaces/:workspaceId/members", errors.catchAsync(async (req, res) => {
    const membership = await upsertWorkspaceMember({
        managerAccountId: res.locals.account.id,
        workspaceId: req.params.workspaceId,
        accountId: req.body?.accountId,
        email: req.body?.email,
        role: req.body?.role || "TEACHER",
    });
    return res.json(errors.createSuccessResponse(membership, "教学空间成员已更新"));
}));

router.delete(
    "/workspaces/:workspaceId/members/:accountId",
    errors.catchAsync(async (req, res) => {
        await removeWorkspaceMember({
            managerAccountId: res.locals.account.id,
            workspaceId: req.params.workspaceId,
            accountId: req.params.accountId,
        });
        return res.status(204).end();
    }),
);

export default router;
