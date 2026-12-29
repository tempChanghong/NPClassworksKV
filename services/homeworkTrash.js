import {createHash} from "node:crypto";
import {Prisma} from "../generated/prisma/client.ts";
import {prisma} from "../utils/prisma.js";
import {parseBoardDate, validatePublicationSnapshot} from "../domain/publication.js";
import {requireScreenPublicationRequestId} from "../domain/publicationRequest.js";
import {findDuplicateAssignmentCandidates} from "../domain/publicationDuplicate.js";
import {authorizationError as error} from "./academicAuthorizationService.js";
import {isClassroomScreenWorkspaceAllowed, resolveClassroomScreenWorkspaces} from "./classroomScreenService.js";
import {
    assertCanManagePublication, assertCanWriteWorkspaces, getAccountPublicationCertification, loadPublicationWorkspaces,
} from "./publicationAuthorizationService.js";
import {
    currentPublicationInput, emitPublicationEvent, lockAssignmentDestinations, lockReviewedCourseGroups,
    lockScreenPublicationScope, publicationInclude, revisionData, toPublicationData, toSnapshot,
} from "./publicationService.js";

export const trashEnabled = () => process.env.HOMEWORK_TRASH_ENABLED === "true";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missing = () => error("未找到该作业或回收记录", "HOMEWORK_TRASH_NOT_FOUND", 404);
const expired = () => error("已过恢复期限", "HOMEWORK_TRASH_EXPIRED", 410);
const day = value => value.toISOString().slice(0, 10);
const id = value => typeof value === "string" && value.length <= 191 && value.trim().length > 0;
const conflict = () => error("作业已变化，请刷新后核对", "PUBLICATION_REVISION_CONFLICT", 409);

export function nextMidnight(now) {
    const offset = 8 * 3600000;
    const local = new Date(now.getTime() + offset);
    return new Date(local.setUTCHours(24, 0, 0, 0) - offset);
}

async function identity(tx, {screenBinding, accountId}, receiptOnly = false) {
    if (!receiptOnly && !trashEnabled()) throw missing();
    if (screenBinding) {
        const screen = await lockScreenPublicationScope(tx, screenBinding);
        const actor = "screen:" + hash([screen.id, screen.schoolId, screen.administrativeClassId,
            screen.administrativeClass.termId]);
        return {actor, screen, editor: {actorType: "CLASSROOM_SCREEN", screenBindingId: screen.id}};
    }
    if (!id(accountId)) throw missing();
    return {actor: "account:" + accountId, accountId, editor: {actorType: "ACCOUNT", editorAccountId: accountId}};
}

function deliveryScope(workspace) {
    return hash([workspace.type, workspace.gradeId, workspace.subjectId,
        workspace.sourceClasses.map(row => row.administrativeClassId).sort()]);
}

export function screenTrashAllowed(screen, workspace) {
    return workspace.term.schoolId === screen.schoolId && workspace.term.status === "ACTIVE" &&
        isClassroomScreenWorkspaceAllowed(screen, workspace) &&
        (workspace.type === "ADMIN_CLASS" || workspace.sourceClasses?.length === 1);
}

async function destination(tx, actor, workspaceId) {
    if (!id(workspaceId)) throw error("请选择一个班级", "HOMEWORK_TRASH_TARGET_REQUIRED", 422);
    if (!actor.screen) {
        await tx.$queryRaw`SELECT s.id FROM "School" s JOIN "AcademicTerm" t ON t."schoolId" = s.id
            JOIN "Workspace" w ON w."termId" = t.id WHERE w.id = ${workspaceId} FOR SHARE OF s`;
    }
    const [workspace] = await loadPublicationWorkspaces([workspaceId], tx);
    if (!workspace || workspace.term.status !== "ACTIVE") throw missing();
    if (actor.screen) {
        if (!screenTrashAllowed(actor.screen, workspace)) {
            throw error("大屏只能管理本班独立作业", "SCREEN_TARGET_FORBIDDEN", 403);
        }
    } else {
        await assertCanWriteWorkspaces(actor.accountId, [workspace], tx);
    }
    return workspace;
}

async function prior(tx, actor, clientRequestId) {
    requireScreenPublicationRequestId(clientRequestId);
    const key = JSON.stringify(["homework-trash", actor.actor, clientRequestId]);
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    return tx.homeworkTrashReceipt.findUnique({
        where: {actor_clientRequestId: {actor: actor.actor, clientRequestId}},
    });
}

export function trashReceipt(input) {
    return prisma.$transaction(async tx => {
        const actor = await identity(tx, input, true);
        const row = await prior(tx, actor, input.clientRequestId);
        if (!row) throw missing();
        await destination(tx, actor, row.workspaceId);
        return row.result;
    });
}

function trashItem(row) {
    return {
        trashId: row.id, publicationId: row.publicationId, deletedRevision: row.deletedRevision,
        subjectId: row.subjectId, workspaceId: row.workspaceId, boardDate: day(row.boardDate),
        deletedAt: row.deletedAt, expiresAt: row.expiresAt, title: row.snapshot.title,
        content: row.snapshot.content, deletedByType: row.deletedBy.startsWith("screen:") ? "CLASSROOM_SCREEN" : "ACCOUNT",
    };
}

// Ascending ID is a stable scan key even for simultaneous deletions. The board
// sorts by deletion time only after it has collected and validated every page.
export function listScreenTrashPage({screenBinding, afterId = "", limit = "100", workspaceId}) {
    if (!screenBinding || workspaceId !== undefined || typeof afterId !== "string" ||
        afterId.length > 191 || typeof limit !== "string" || !/^(?:[1-9]\d?|100)$/.test(limit))
        throw error("无效的回收站分页参数", "INVALID_TRASH_CURSOR", 400);
    return prisma.$transaction(async tx => {
        const actor = await identity(tx, {screenBinding});
        const workspaces = (await resolveClassroomScreenWorkspaces(actor.screen, tx))
            .filter(w => screenTrashAllowed(actor.screen, w));
        const workspaceIds = workspaces.map(w => w.id).sort();
        const where = {
            schoolId: actor.screen.schoolId, termId: actor.screen.administrativeClass.termId,
            deletedBy: actor.actor, restoredAt: null, purgedAt: null, expiresAt: {gt: new Date()},
            OR: workspaces.map(w => ({workspaceId: w.id, snapshot: {path: ["deliveryScope"], equals: deliveryScope(w)}})),
        };
        const rows = await tx.homeworkTrash.findMany({
            where: {...where, ...(afterId ? {id: {gt: afterId}} : {})},
            orderBy: {id: "asc"}, take: Number(limit) + 1,
        });
        const items = rows.slice(0, Number(limit)).map(trashItem);
        const ids = afterId || rows.length > items.length
            ? await tx.homeworkTrash.findMany({where, orderBy: {id: "asc"}, select: {id: true}})
            : rows.map(({id}) => ({id}));
        return {items, workspaceIds, pageVersion: hash([actor.actor, workspaceIds, ids]),
            nextAfterId: rows.length > items.length ? items.at(-1).trashId : null};
    }, {isolationLevel: "RepeatableRead"});
}

export function listTrash(input) {
    return prisma.$transaction(async tx => {
        const actor = await identity(tx, input);
        const workspace = await destination(tx, actor, input.workspaceId);
        const rows = await tx.homeworkTrash.findMany({
            where: {schoolId: workspace.term.schoolId, termId: workspace.termId, workspaceId: workspace.id,
                ...(actor.screen ? {deletedBy: actor.actor} : {}),
                restoredAt: null, purgedAt: null, expiresAt: {gt: new Date()}},
            orderBy: [{deletedAt: "desc"}, {id: "desc"}],
        });
        const scope = deliveryScope(workspace);
        return rows.filter(row => row.expiresAt > new Date() && row.snapshot?.deliveryScope === scope).map(trashItem);
    });
}

// Include revisions, not just peer count. A replacement with the same text or
// an edit between review and confirmation must invalidate the previous review.
async function peers(tx, workspaceId, boardDate, subjectId) {
    const rows = await tx.publication.findMany({
        where: {type: "ASSIGNMENT", status: "PUBLISHED", subjectId, boardDate, targets: {some: {workspaceId}}},
        select: {id: true, revision: true, isCertified: true, content: true, title: true}, orderBy: {id: "asc"},
    });
    return {rows, digest: hash(rows.map(row => [row.id, row.revision, row.isCertified]))};
}

async function lockedPublication(tx, publicationId) {
    await tx.$queryRaw`SELECT id FROM "Publication" WHERE id = ${publicationId} FOR UPDATE`;
    const publication = await tx.publication.findUnique({where: {id: publicationId}, include: publicationInclude});
    if (!publication || publication.type !== "ASSIGNMENT") throw missing();
    return publication;
}

async function remove(tx, actor, workspace, input) {
    const {publicationId, subjectId, expectedRevision} = input;
    const boardDate = typeof input.boardDate === "string" ? parseBoardDate(input.boardDate) : null;
    if (!id(publicationId) || !id(subjectId) || !boardDate) throw error("请指定原作业、日期和科目", "HOMEWORK_TRASH_SCOPE", 422);
    await lockAssignmentDestinations(tx, boardDate, [workspace.id]);
    const original = await lockedPublication(tx, publicationId);
    const targets = original.targets.map(row => row.workspaceId);
    if (!targets.includes(workspace.id)) {
        const removed = await tx.homeworkTrash.findFirst({
            where: {publicationId, workspaceId: workspace.id, ...(actor.screen ? {deletedBy: actor.actor} : {})},
            select: {id: true},
        });
        throw removed ? conflict() : missing();
    }
    if (original.revision !== expectedRevision || original.subjectId !== subjectId ||
        original.status !== "PUBLISHED" || original.publishAt > new Date() ||
        original.boardDate?.getTime() !== boardDate.getTime()) throw conflict();
    if (actor.screen) {
        if (workspace.type === "ADMIN_CLASS" && !workspace.subjectRules.some(rule =>
            rule.subjectId === subjectId && rule.deliveryMode === "ADMIN_CLASS")) throw conflict();
        // An edit by this device is not proof that this was a screen assignment.
        const first = await tx.publicationRevision.findUnique({
            where: {publicationId_revision: {publicationId, revision: 1}},
        });
        if (!first?.snapshot?.targetWorkspaceIds?.includes(workspace.id) ||
            original.authorAccountId || original.isCertified || original.latestActorType !== "CLASSROOM_SCREEN" ||
            first?.action !== "CREATED" || first.actorType !== "CLASSROOM_SCREEN" || first.isCertified ||
            first.screenBindingId !== actor.screen.id || await tx.publicationRevision.count({
                where: {publicationId, OR: [{actorType: "ACCOUNT"}, {isCertified: true}]},
            })) throw error("教师作业请由教师管理", "HOMEWORK_TRASH_TEACHER_REQUIRED", 403);
    } else {
        await assertCanManagePublication(actor.accountId, original, tx);
    }
    const remaining = targets.filter(target => target !== workspace.id);
    const lastTarget = remaining.length === 0;
    const snapshot = {...toSnapshot(currentPublicationInput(original, [workspace.id])),
        deliveryScope: deliveryScope(workspace)};
    const deletedAt = new Date();
    const publication = await tx.publication.update({
        where: {id: publicationId},
        data: {revision: {increment: 1}, ...(lastTarget ? {
            status: "WITHDRAWN", withdrawnAt: deletedAt, title: null, content: "", contentJson: Prisma.DbNull,
        } : {})},
    });
    await tx.publicationTarget.delete({where: {publicationId_workspaceId: {publicationId, workspaceId: workspace.id}}});
    await tx.publicationRevision.create({data: revisionData({
        publicationId, revision: publication.revision, normalized: currentPublicationInput(publication, remaining),
        action: lastTarget ? "WITHDRAWN" : "UPDATED", ...actor.editor,
        isCertified: original.isCertified, certifiedByAccountId: original.certifiedByAccountId, certifiedAt: original.certifiedAt,
    })});
    const entry = await tx.homeworkTrash.create({data: {
        publicationId, schoolId: workspace.term.schoolId, termId: workspace.termId, workspaceId: workspace.id,
        subjectId, boardDate, deletedRevision: publication.revision, lastTarget, snapshot,
        peerHash: (await peers(tx, workspace.id, boardDate, subjectId)).digest,
        deletedBy: actor.actor, deletedAt, expiresAt: nextMidnight(deletedAt),
    }});
    return {entry, publication, targets, event: lastTarget ? "publication.withdrawn" : "publication.updated"};
}

async function restore(tx, actor, workspace, input) {
    if (!id(input.trashId)) throw missing();
    const entry = await tx.homeworkTrash.findUnique({where: {id: input.trashId}});
    if (!entry || entry.workspaceId !== workspace.id || entry.termId !== workspace.termId ||
        entry.schoolId !== workspace.term.schoolId || (actor.screen && actor.actor !== entry.deletedBy)) throw missing();
    if (entry.deletedRevision !== input.expectedRevision) throw conflict();
    await lockAssignmentDestinations(tx, entry.boardDate, [workspace.id]);
    const original = await lockedPublication(tx, entry.publicationId);
    const [state] = await tx.$queryRaw`SELECT "restoredAt", "purgedAt" FROM "HomeworkTrash" WHERE id = ${entry.id} FOR UPDATE`;
    if (!state || state.purgedAt || entry.expiresAt <= new Date()) throw expired();
    if (state.restoredAt) throw error("作业已恢复，请刷新", "HOMEWORK_ALREADY_RESTORED", 409);
    if (entry.lastTarget && (original.revision !== entry.deletedRevision || original.targets.length ||
        original.status !== "WITHDRAWN")) throw conflict();

    if (entry.snapshot?.deliveryScope !== deliveryScope(workspace)) throw conflict();
    if (!actor.screen) await assertCanManagePublication(actor.accountId, original, tx);
    if (!entry.lastTarget && original.targets.length && original.status !== "PUBLISHED") throw conflict();
    const validation = validatePublicationSnapshot({input: entry.snapshot, workspaces: [workspace]});
    if (!validation.valid || !await tx.subject.count({where: {id: entry.subjectId, schoolId: entry.schoolId}})) throw conflict();
    // Only the server snapshot may carry the original correction note.
    const normalized = {...validation.normalized, contentJson: entry.snapshot.contentJson};
    const {rows, digest} = await peers(tx, workspace.id, entry.boardDate, entry.subjectId);
    if (findDuplicateAssignmentCandidates(normalized, rows).length) {
        throw error("已有相同作业，请先核对", "DUPLICATE_ASSIGNMENT_SUSPECTED", 409);
    }
    const review = hash([entry.id, original.revision, original.isCertified, digest]);
    if ((input.reviewToken || digest !== entry.peerHash || original.revision !== entry.deletedRevision) &&
        input.reviewToken !== review) {
        throw error("原作业或同日同科作业已变化，请核对后再单独恢复", "HOMEWORK_TRASH_CONFLICT", 409,
            {reviewToken: review, current: rows.map(({id, revision}) => ({id, revision}))});
    }
    const certification = actor.screen ? {isCertified: false, certifiedByAccountId: null, certifiedAt: null}
        : await getAccountPublicationCertification(actor.accountId, normalized, [workspace], tx);
    const data = {...toPublicationData(normalized), ...certification, latestActorType: actor.editor.actorType,
        latestScreenBindingId: actor.screen?.id ?? null, targets: {create: {workspaceId: workspace.id}}};
    // Never mutate the copy that other classes continued to edit.
    const publication = entry.lastTarget
        ? await tx.publication.update({where: {id: entry.publicationId},
            data: {...data, withdrawnAt: null, revision: {increment: 1}}})
        : await tx.publication.create({data: {...data, authorAccountId: actor.accountId ?? null}});
    await tx.publicationRevision.create({data: revisionData({
        publicationId: publication.id, revision: publication.revision, normalized, ...actor.editor, ...certification,
        action: entry.lastTarget ? "RESTORED" : "CREATED",
        restoredFromRevision: entry.lastTarget ? entry.deletedRevision - 1 : null,
    })});
    const restoredAt = new Date();
    if (restoredAt >= entry.expiresAt) throw expired();
    await tx.homeworkTrash.update({where: {id: entry.id}, data: {restoredAt, snapshot: Prisma.DbNull}});
    return {entry, publication, targets: [workspace.id], event: entry.lastTarget ? "publication.restored" : "publication.created"};
}

async function execute(input, action) {
    const {clientRequestId, expectedRevision, workspaceId} = input;
    const {receipt, change} = await prisma.$transaction(async tx => {
        const actor = await identity(tx, input);
        const previous = await prior(tx, actor, clientRequestId);
        const workspace = await destination(tx, actor, workspaceId);
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
            throw error("需要有效版本", "PUBLICATION_REVISION_REQUIRED", 428);
        }
        const requestHash = hash([action, workspaceId, input.publicationId, input.trashId, expectedRevision,
            input.subjectId, input.boardDate, input.reviewToken]);
        if (previous) {
            if (previous.requestHash !== requestHash) throw error("操作编号已用于其他请求", "HOMEWORK_TRASH_REQUEST_CONFLICT", 409);
            return {receipt: previous.result};
        }
        await lockReviewedCourseGroups(tx, [workspace]);
        const change = await (action === "TRASH" ? remove : restore)(tx, actor, workspace, input);
        const {entry, publication} = change;
        const receipt = {action, clientRequestId, workspaceId, trashId: entry.id,
            deletedRevision: entry.deletedRevision, publicationId: publication.id, acceptedRevision: publication.revision,
            boardDate: day(entry.boardDate), subjectId: entry.subjectId, expiresAt: entry.expiresAt.toISOString()};
        await tx.homeworkTrashReceipt.create({data: {
            actor: actor.actor, clientRequestId, workspaceId, requestHash, result: receipt,
        }});
        return {receipt, change};
    });
    if (change) emitPublicationEvent(change.event, change.publication, change.targets,
        action === "TRASH" ? "PUBLISHED" : null);
    return receipt;
}

export const trashHomework = input => execute(input, "TRASH");
export const restoreHomework = input => execute(input, "RESTORE");
