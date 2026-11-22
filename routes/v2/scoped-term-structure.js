import {Router} from "express";
import errors from "../../utils/errors.js";
import {
    createCurrentAdministrativeClass, createCurrentGrade, getCurrentGradeCreationResult,
    maintainCurrentClass, readCurrentClassMaintenance, readScopedClassCreationResult, updateManagedGrade,
} from "../../services/academicStructureManagementService.js";
import {
    createCurrentClassBatch, getCurrentClassBatchReceipt, validateCurrentClassBatch,
} from "../../services/currentClassBatchService.js";
import {getManagedClassRoster, replaceClassRoster} from "../../services/classroomToolsService.js";
import {getScopedTermStructure} from "../../services/scopedTermStructure.js";

const router = Router({mergeParams: true});
const success = (res, data, status = 200) => res.status(status).json(errors.createSuccessResponse(data));
const scope = (req, res) => ({
    managerAccountId: res.locals.account.id, schoolId: req.params.schoolId, termId: req.params.termId,
    termScope: {termId: req.params.termId, expectedScope: req.body?.expectedScope},
    clientIp: req.ip, userAgent: req.get("user-agent"),
});

router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    res.vary("Authorization");
    next();
});

router.get("/", errors.catchAsync(async (req, res) =>
    success(res, await getScopedTermStructure(scope(req, res)))));

router.post("/grades", errors.catchAsync(async (req, res) => {
    const {requestId, code, name, sortOrder} = req.body ?? {};
    const args = scope(req, res);
    const {grade, replay} = await createCurrentGrade({...args, requestId, code, name, sortOrder});
    res.locals.auditRecorded = true;
    return success(res, {schoolId: args.schoolId, termId: args.termId, requestId, grade}, replay ? 200 : 201);
}));

router.get("/grades/receipts/:requestId", errors.catchAsync(async (req, res) => {
    const {requestId} = req.params;
    const args = scope(req, res);
    const grade = await getCurrentGradeCreationResult({...args, requestId});
    return success(res, {schoolId: args.schoolId, termId: args.termId, requestId, grade});
}));

router.patch("/grades/:gradeId", errors.catchAsync(async (req, res) => {
    const {code, name, sortOrder, expectedUpdatedAt} = req.body ?? {};
    const args = scope(req, res);
    const grade = await updateManagedGrade({...args, gradeId: req.params.gradeId, code, name, sortOrder, expectedUpdatedAt});
    return success(res, {schoolId: args.schoolId, termId: args.termId, grade});
}));

router.post("/classes", errors.catchAsync(async (req, res) => {
    const {requestId, gradeId, code, name, isStudentSelectable} = req.body ?? {};
    const args = scope(req, res);
    const {id, replay} = await createCurrentAdministrativeClass({...args, requestId, gradeId, code, name, isStudentSelectable});
    res.locals.auditRecorded = true;
    return success(res, {schoolId: args.schoolId, termId: args.termId, requestId, gradeId, id}, replay ? 200 : 201);
}));

router.get("/classes/receipts/:requestId", errors.catchAsync(async (req, res) => {
    const {requestId} = req.params;
    const {gradeId} = req.query;
    const args = scope(req, res);
    const room = await readScopedClassCreationResult({...args, requestId, gradeId});
    return success(res, {schoolId: args.schoolId, termId: args.termId, requestId, gradeId, id: room?.id ?? null});
}));

router.post("/classes/batch/validate", errors.catchAsync(async (req, res) => {
    const {gradeId, classes} = req.body ?? {};
    const args = scope(req, res);
    await validateCurrentClassBatch({...args, gradeId, classes});
    res.locals.auditRecorded = true;
    return success(res, {schoolId: args.schoolId, termId: args.termId, gradeId, rows: []});
}));

router.post("/classes/batch", errors.catchAsync(async (req, res) => {
    const {requestId, gradeId, classes} = req.body ?? {};
    const args = scope(req, res);
    const receipt = await createCurrentClassBatch({...args, requestId, gradeId, classes});
    res.locals.auditRecorded = true;
    return success(res, {schoolId: args.schoolId, termId: args.termId, requestId, gradeId, classes: receipt.classes},
        receipt.replay ? 200 : 201);
}));

router.get("/classes/batch/:requestId", errors.catchAsync(async (req, res) => {
    const {requestId} = req.params;
    const {gradeId} = req.query;
    const args = scope(req, res);
    const classes = await getCurrentClassBatchReceipt({...args, requestId, gradeId});
    return success(res, {schoolId: args.schoolId, termId: args.termId, requestId, gradeId, classes});
}));

for (const preview of [false, true]) {
    router.get(`/classes/:classId/maintenance${preview ? "/deactivation-impact" : ""}`, errors.catchAsync(async (req, res) =>
        success(res, await readCurrentClassMaintenance({...scope(req, res), classId: req.params.classId, preview}))));
}

router.patch("/classes/:classId/maintenance", errors.catchAsync(async (req, res) => {
    const {action, expectedUpdatedAt, name, code, isStudentSelectable, impactToken} = req.body ?? {};
    const result = await maintainCurrentClass({...scope(req, res), classId: req.params.classId,
        action, expectedUpdatedAt, name, code, isStudentSelectable, impactToken});
    res.locals.auditRecorded = true;
    return success(res, result);
}));

router.get("/classes/:classId/students", errors.catchAsync(async (req, res) =>
    success(res, await getManagedClassRoster({...scope(req, res), administrativeClassId: req.params.classId}))));

router.put("/classes/:classId/students", errors.catchAsync(async (req, res) => {
    const {students, expectedClassVersion, expectedRevision} = req.body ?? {};
    const args = scope(req, res);
    args.termScope.expectedClassVersion = expectedClassVersion;
    return success(res, await replaceClassRoster({...args, administrativeClassId: req.params.classId, students, expectedRevision}));
}));

export default router;
