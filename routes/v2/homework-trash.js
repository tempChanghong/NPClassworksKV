import errors from "../../utils/errors.js";
import {listScreenTrashPage, listTrash, restoreHomework, trashHomework, trashReceipt} from "../../services/homeworkTrash.js";

// Mount after the corresponding authentication and before /:id.
export function mountHomeworkTrash(router, parseExpectedRevision, screen = false) {
    const prefix = screen ? "/publications" : "";
    const handler = (operation, fields) => errors.catchAsync(async (req, res) => {
        res.set("Cache-Control", "no-store");
        res.locals.auditMetadata = {workspaceId: req.body?.workspaceId};
        const actor = screen ? {screenBinding: res.locals.classroomScreen} : {accountId: res.locals.account.id};
        const result = await operation({...actor, ...fields(req)});
        return res.json(errors.createSuccessResponse(result));
    });
    const write = req => ({
        workspaceId: req.body?.workspaceId,
        expectedRevision: parseExpectedRevision(req),
        clientRequestId: req.body?.clientRequestId,
    });
    if (screen) router.get(prefix + "/trash-page", handler(listScreenTrashPage, req => ({
        workspaceId: req.query.workspaceId, afterId: req.query.afterId, limit: req.query.limit,
    })));
    router.get(prefix + "/trash", handler(listTrash, req => ({workspaceId: req.query.workspaceId})));
    router.get(prefix + "/trash-requests/:clientRequestId", handler(trashReceipt, req => ({
        clientRequestId: req.params.clientRequestId,
    })));
    router.post(prefix + "/:id/trash", handler(trashHomework, req => ({
        ...write(req), publicationId: req.params.id, boardDate: req.body?.boardDate, subjectId: req.body?.subjectId,
    })));
    router.post(prefix + "/trash/:trashId/restore", handler(restoreHomework, req => ({
        ...write(req), trashId: req.params.trashId, reviewToken: req.body?.reviewToken,
    })));
}
