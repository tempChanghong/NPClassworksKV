import {trashEnabled} from "../../services/homeworkTrash.js";
import {mountHomeworkTrash} from "./homework-trash.js";
import {Router} from "express";
import {listHomeworkCorrections} from "../../services/homeworkCorrectionService.js";
import {jwtAuth} from "../../middleware/jwt-auth.js";
import errors from "../../utils/errors.js";
import {
    PUBLICATION_STATUSES,
    PUBLICATION_TYPES,
    nativeNoticeDelivery,
} from "../../domain/publication.js";
import {
    clonePublication,
    certifyPublication,
    createPublication,
    getPublication,
    getPublicationReceipt,
    listActionRequiredPublications,
    listPublicationRevisions,
    listPublications,
    listPublishedFeed,
    restorePublicationRevision,
    updatePublication,
    withdrawPublication,
} from "../../services/publicationService.js";
import {listNotificationScreenDeliveries} from "../../services/notificationDeliveryService.js";

const router = Router();

function parseWorkspaceIds(query) {
    const values = [];
    for (const value of [query.workspaceIds, query.workspaceId].flat()) {
        if (typeof value === "string") values.push(...value.split(","));
    }
    return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function parseExpectedRevision(req) {
    const raw = req.get("If-Match") ?? req.body?.revision;
    if (Number.isInteger(raw)) return raw;
    if (typeof raw !== "string") return null;
    const match = raw.trim().match(/^(?:W\/)?"?(\d+)"?$/);
    return match ? Number(match[1]) : null;
}

function setRevisionHeader(res, publication) {
    res.set("ETag", `"${publication.revision}"`);
}

function teacherPublication(publication) {
    const delivery = nativeNoticeDelivery(publication);
    return delivery ? {...publication, nativeNoticeDelivery: delivery} : publication;
}

// Students select their administrative class and course groups locally. This
// endpoint intentionally requires no account and only exposes currently visible
// published items.
router.get("/feed", errors.catchAsync(async (req, res) => {
    const result = await listPublishedFeed({
        workspaceIds: parseWorkspaceIds(req.query),
        boardDate: req.query.boardDate,
        includePreparations: req.query.includePreparations === "true",
        studentIndex: req.query.studentView === "summary",
        detailIds: req.query.detailIds,
        weekStart: req.query.weekStart,
        weekView: req.query.weekView,
        afterId: req.query.afterId,
        limit: req.query.limit,
        skip: req.query.skip,
    });
    return res.json(errors.createSuccessResponse(result));
}));

router.get("/feed/:id/corrections", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "no-store");
    return res.json(errors.createSuccessResponse(await listHomeworkCorrections({publicationId: req.params.id,
        workspaceIds: parseWorkspaceIds(req.query), date: req.query.date, beforeRevision: req.query.beforeRevision})));
}));

router.use(jwtAuth);
mountHomeworkTrash(router, parseExpectedRevision);

router.get("/", errors.catchAsync(async (req, res, next) => {
    const status = typeof req.query.status === "string" ? req.query.status.toUpperCase() : undefined;
    const type = typeof req.query.type === "string" ? req.query.type.toUpperCase() : undefined;
    if (req.query.status !== undefined && !status) {
        return next(errors.createError(400, "无效的发布状态", null, "INVALID_PUBLICATION_STATUS"));
    }
    if (req.query.type !== undefined && !type) {
        return next(errors.createError(400, "无效的发布类型", null, "INVALID_PUBLICATION_TYPE"));
    }
    if (req.query.workspaceId !== undefined && typeof req.query.workspaceId !== "string") {
        return next(errors.createError(400, "无效的教学空间", null, "INVALID_WORKSPACE_ID"));
    }
    if (status && !Object.values(PUBLICATION_STATUSES).includes(status)) {
        return next(errors.createError(400, "无效的发布状态", {status}, "INVALID_PUBLICATION_STATUS"));
    }
    if (type && !Object.values(PUBLICATION_TYPES).includes(type)) {
        return next(errors.createError(400, "无效的发布类型", {type}, "INVALID_PUBLICATION_TYPE"));
    }
    const result = await listPublications({
        accountId: res.locals.account.id,
        teacherView: req.query.view === "teacher" ? req.query : null,
        workspaceId: typeof req.query.workspaceId === "string" ? req.query.workspaceId : undefined,
        status,
        type,
        limit: req.query.limit,
        skip: req.query.skip,
    });
    return res.json(errors.createSuccessResponse({
        ...result, items: result.items.map(teacherPublication), ...(trashEnabled() ? {publicationTrash: true} : {}),
    }));
}));

router.get("/action-required", errors.catchAsync(async (req, res, next) => {
    const reason = typeof req.query.reason === "string" ? req.query.reason.toUpperCase() : undefined;
    const validReasons = new Set([
        "CHANGED_AFTER_CERTIFICATION",
        "CREATED_BY_SCREEN",
        "OTHER_UNCERTIFIED",
    ]);
    if (reason && !validReasons.has(reason)) {
        return next(errors.createError(400, "无效的待处理类型", {reason}, "INVALID_ACTION_REQUIRED_REASON"));
    }
    const result = await listActionRequiredPublications({
        accountId: res.locals.account.id,
        teacherView: req.query.view === "teacher" ? req.query : null,
        schoolId: typeof req.query.schoolId === "string" ? req.query.schoolId : undefined,
        workspaceId: typeof req.query.workspaceId === "string" ? req.query.workspaceId : undefined,
        subjectId: typeof req.query.subjectId === "string" ? req.query.subjectId : undefined,
        reason,
        limit: req.query.limit,
        skip: req.query.skip,
    });
    return res.json(errors.createSuccessResponse(result));
}));

router.post("/", errors.catchAsync(async (req, res) => {
    const publication = await createPublication({
        accountId: res.locals.account.id,
        input: req.body,
    });
    setRevisionHeader(res, publication);
    return res.status(201).json(errors.createSuccessResponse(teacherPublication(publication), "发布内容已创建"));
}));

router.get("/receipts/:clientRequestId", errors.catchAsync(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const receipt = await getPublicationReceipt({
        accountId: res.locals.account.id,
        clientRequestId: req.params.clientRequestId,
    });
    return res.json(errors.createSuccessResponse({
        ...receipt,
        publication: teacherPublication(receipt.publication),
    }));
}));

router.get("/:id", errors.catchAsync(async (req, res) => {
    const publication = await getPublication({
        accountId: res.locals.account.id,
        publicationId: req.params.id,
    });
    setRevisionHeader(res, publication);
    return res.json(errors.createSuccessResponse(teacherPublication(publication)));
}));

router.get("/:id/revisions", errors.catchAsync(async (req, res) => {
    const revisions = await listPublicationRevisions({
        accountId: res.locals.account.id,
        publicationId: req.params.id,
        page: req.query.limit !== undefined || req.query.beforeRevision !== undefined
            ? {limit: req.query.limit, beforeRevision: req.query.beforeRevision} : undefined,
    });
    return res.json(errors.createSuccessResponse(revisions));
}));

router.get("/:id/screen-deliveries", errors.catchAsync(async (req, res) => {
    const deliveries = await listNotificationScreenDeliveries({
        accountId: res.locals.account.id,
        publicationId: req.params.id,
    });
    return res.json(errors.createSuccessResponse(deliveries));
}));

router.post("/:id/certify", errors.catchAsync(async (req, res) => {
    const publication = await certifyPublication({
        accountId: res.locals.account.id,
        publicationId: req.params.id,
        expectedRevision: parseExpectedRevision(req),
    });
    setRevisionHeader(res, publication);
    return res.json(errors.createSuccessResponse(teacherPublication(publication), "当前版本已由教师确认"));
}));

router.post("/:id/restore", errors.catchAsync(async (req, res) => {
    const publication = await restorePublicationRevision({
        accountId: res.locals.account.id,
        publicationId: req.params.id,
        sourceRevision: Number(req.body?.sourceRevision),
        expectedRevision: parseExpectedRevision(req),
    });
    setRevisionHeader(res, publication);
    return res.json(errors.createSuccessResponse(teacherPublication(publication), "历史版本已恢复"));
}));

router.patch("/:id", errors.catchAsync(async (req, res) => {
    const publication = await updatePublication({
        accountId: res.locals.account.id,
        publicationId: req.params.id,
        expectedRevision: parseExpectedRevision(req),
        input: req.body,
    });
    setRevisionHeader(res, publication);
    return res.json(errors.createSuccessResponse(teacherPublication(publication), "发布内容已更新"));
}));

router.post("/:id/withdraw", errors.catchAsync(async (req, res) => {
    const publication = await withdrawPublication({
        accountId: res.locals.account.id,
        publicationId: req.params.id,
        expectedRevision: parseExpectedRevision(req),
    });
    setRevisionHeader(res, publication);
    return res.json(errors.createSuccessResponse(publication, "发布内容已撤回"));
}));

router.post("/:id/clone", errors.catchAsync(async (req, res) => {
    const publication = await clonePublication({
        accountId: res.locals.account.id,
        publicationId: req.params.id,
        input: req.body,
    });
    setRevisionHeader(res, publication);
    return res.status(201).json(errors.createSuccessResponse(teacherPublication(publication), "发布内容已复制为草稿"));
}));

export default router;
