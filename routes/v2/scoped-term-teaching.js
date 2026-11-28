import {Router} from "express";
import errors from "../../utils/errors.js";
import {getGradeTeachingPlan} from "../../services/gradeTeachingPlanReadService.js";
import {
    commitGradeTeachingPlan, getGradeTeachingPlanReceipt, previewGradeTeachingPlan,
} from "../../services/gradeTeachingPlanService.js";
import {
    commitCurrentStaffResponsibilities, getCurrentStaffResponsibilities, previewCurrentStaffResponsibilities,
} from "../../services/currentStaffResponsibilitiesService.js";

export function scopedTermTeachingRouter(actorToken) {
    const router = Router({mergeParams: true});
    router.use((_req, res, next) => {
        res.set("Cache-Control", "private, no-store");
        res.vary("Authorization");
        next();
    });
    const handle = (operation, check = false) => errors.catchAsync(async (req, res) => {
        const {schoolId, termId, kind, targetId, requestId} = req.params;
        const {gradeId, subjectId} = req.query;
        const result = await operation({schoolId, termId, kind, targetId, requestId, gradeId, subjectId,
            managerAccountId: res.locals.account.id, actorToken: actorToken(res), input: req.body,
            termScope: {check, expectedScope: req.body?.expectedScope}});
        return res.json(errors.createSuccessResponse(result));
    });
    router.get("/grade-plans", handle(getGradeTeachingPlan));
    router.post("/grade-plans/preview", handle(previewGradeTeachingPlan, true));
    router.post("/grade-plans", handle(commitGradeTeachingPlan, true));
    router.get("/grade-plans/receipts/:requestId", handle(getGradeTeachingPlanReceipt));
    router.get("/staff-responsibilities/:kind/:targetId", handle(getCurrentStaffResponsibilities));
    router.post("/staff-responsibilities/:kind/:targetId/preview", handle(previewCurrentStaffResponsibilities, true));
    router.put("/staff-responsibilities/:kind/:targetId", handle(commitCurrentStaffResponsibilities, true));
    return router;
}
