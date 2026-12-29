import {createHash} from "node:crypto";
import {withCorrection, withoutCorrection} from "../domain/homeworkInstructions.js";
import {publicationWeekWindow} from "../domain/publicationWeek.js";
import {parseStudentDetails, studentIndexPage} from "./studentFeedPage.js";
import {withoutPreparation} from "../domain/homeworkPreparation.js";
import {queryActionRequiredPage} from "./publicationActionQuery.js";
import {teacherHistoryPage, teacherBoardDate} from "./teacherPublicationQuery.js";
import {lockClassroomScreenWrite} from "./screenWriteAuthorization.js";
import {prisma} from "../utils/prisma.js";
import {Prisma} from "../generated/prisma/client.ts";
import {
    PUBLICATION_TYPES,
    PUBLICATION_STATUSES,
    earliestPublicationTransition,
    parseBoardDate,
    validatePublicationSnapshot,
} from "../domain/publication.js";
import {
    assertCanManagePublication,
    assertCanCertifyPublication,
    assertCanReadPublication,
    assertCanReadWorkspace,
    assertCanWriteWorkspaces,
    getPublicationCertificationScope,
    getAccountPublicationCertification as accountCertification,
    getWritableWorkspaceIds,
    getReadableWorkspaceIds,
    loadPublicationWorkspaces,
    publicationWorkspaceInclude,
} from "./publicationAuthorizationService.js";
import {getResponsibilityWorkspaceIds} from "./staffAuthorizationService.js";
import {authorizationError} from "./academicAuthorizationService.js";
import {broadcastWorkspaceEvent} from "../utils/socket.js";
import {
    isClassroomScreenWorkspaceAllowed,
    resolveClassroomScreenWorkspaceIds,
    resolveClassroomScreenWorkspaces,
} from "./classroomScreenService.js";
import {
    classifyActionRequiredPublication,
    isPublicationWithinActionScope,
} from "../domain/publicationActionCenter.js";
import {assignmentCopyKey, findDuplicateAssignmentCandidates} from "../domain/publicationDuplicate.js";
import {
    readScreenPublicationReceiptSnapshot,
    requireScreenPublicationRequestId,
    requireTeacherPublicationRequestId,
    screenPublicationEditRequest,
    screenPublicationRequest,
    teacherPublicationRequest,
} from "../domain/publicationRequest.js";

const MAX_BOARD_COPY_DELIVERIES = 100;

const publicationInclude = {
    author: {select: {id: true, name: true, email: true, avatarUrl: true}},
    certifiedBy: {select: {id: true, name: true}},
    latestScreenBinding: {
        select: {
            id: true,
            name: true,
            administrativeClass: {select: {id: true, code: true, name: true}},
        },
    },
    subject: {select: {id: true, code: true, name: true, category: true}},
    targets: {
        include: {workspace: {include: publicationWorkspaceInclude}},
    },
};

const publicFeedInclude = {
    author: {select: {id: true, name: true, avatarUrl: true}},
    certifiedBy: {select: {id: true, name: true}},
    latestScreenBinding: {
        select: {
            id: true,
            name: true,
            administrativeClass: {select: {id: true, code: true, name: true}},
        },
    },
    subject: {select: {id: true, code: true, name: true, category: true}},
    targets: {
        include: {
            workspace: {
                select: {
                    id: true,
                    code: true,
                    name: true,
                    type: true,
                    termId: true,
                    gradeId: true,
                    subjectId: true,
                },
            },
        },
    },
};

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function publicationError(message, code, statusCode = 400, details = null) {
    return authorizationError(message, code, statusCode, details);
}

function validationError(validation) {
    return publicationError(
        "发布内容校验失败",
        "PUBLICATION_VALIDATION_FAILED",
        422,
        {errors: validation.errors},
    );
}

function toPublicationData(normalized) {
    return {
        type: normalized.type,
        subjectId: normalized.subjectId,
        title: normalized.title,
        content: normalized.content,
        boardDate: normalized.boardDate,
        publishAt: normalized.publishAt,
        dueAt: normalized.dueAt,
        expiresAt: normalized.expiresAt,
        priority: normalized.priority,
        status: normalized.status,
        ...(normalized.contentJson !== undefined
            ? {contentJson: normalized.contentJson === null ? Prisma.JsonNull : normalized.contentJson}
            : {}),
    };
}

function toSnapshot(normalized) {
    const dateValue = (value) => value instanceof Date ? value.toISOString() : value || null;
    return {
        type: normalized.type,
        subjectId: normalized.subjectId,
        title: normalized.title,
        content: normalized.content,
        contentJson: normalized.contentJson ?? null,
        boardDate: normalized.boardDate instanceof Date
            ? normalized.boardDate.toISOString().slice(0, 10)
            : normalized.boardDate || null,
        publishAt: dateValue(normalized.publishAt),
        dueAt: dateValue(normalized.dueAt),
        expiresAt: dateValue(normalized.expiresAt),
        priority: normalized.priority,
        status: normalized.status,
        targetWorkspaceIds: [...normalized.targetWorkspaceIds],
    };
}

function revisionData({
    publicationId,
    revision,
    normalized,
    action,
    actorType,
    editorAccountId = null,
    screenBindingId = null,
    restoredFromRevision = null,
    isCertified = false,
    certifiedByAccountId = null,
    certifiedAt = null,
}) {
    return {
        publicationId,
        revision,
        snapshot: toSnapshot(normalized),
        action,
        actorType,
        editorAccountId,
        screenBindingId,
        restoredFromRevision,
        isCertified,
        certifiedByAccountId,
        certifiedAt,
    };
}

// Serialize publication writes against retirement, source and subject
// changes. A publisher that waited on an adjustment must use a fresh form.
async function lockReviewedCourseGroups(tx, workspaces, previousTargets = []) {
    const groups = workspaces.filter(row => row.type === "COURSE_GROUP");
    const previousGroups = previousTargets.filter(row => row.type === "COURSE_GROUP");
    const ids = [...new Set([...groups, ...previousGroups].map(row => row.id))];
    if (!ids.length) return;
    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ANY(${ids}::varchar[]) ORDER BY id FOR SHARE`;
    if (!groups.length) return;
    const fresh = new Map((await tx.workspace.findMany({where: {id: {in: groups.map(row => row.id)}}, select: {id: true, subjectId: true, isActive: true,
        sourceClasses: {select: {administrativeClassId: true}}}})).map(row => [row.id, row]));
    const sourceKey = row => JSON.stringify(row.sourceClasses.map(link => link.administrativeClassId).sort());
    if (groups.some(row => !fresh.get(row.id)?.isActive || fresh.get(row.id).subjectId !== row.subjectId ||
        sourceKey(row) !== sourceKey(fresh.get(row.id))))
        throw publicationError("走班教学班的学科、启停或来源已变化，请刷新发布目标。", "PUBLICATION_COURSE_GROUP_CHANGED", 409);
}

async function assertSubjectMatchesTargets(subjectId, workspaces, client = prisma) {
    if (!subjectId) return;
    const subject = await client.subject.findUnique({where: {id: subjectId}});
    if (!subject) throw publicationError("科目不存在", "SUBJECT_NOT_FOUND", 404);
    const schoolIds = new Set(workspaces.map((workspace) => workspace.term.schoolId));
    if (schoolIds.size !== 1 || !schoolIds.has(subject.schoolId)) {
        throw publicationError("科目与发布目标不属于同一学校", "SUBJECT_SCHOOL_MISMATCH", 422);
    }
}

function emitPublicationEvent(type, publication, workspaceIds, previousStatus = null) {
    broadcastWorkspaceEvent(workspaceIds, type, {
        publicationId: publication.id,
        publicationType: publication.type,
        status: publication.status,
        revision: publication.revision,
        updatedAt: publication.updatedAt,
    }, {wasPublished: previousStatus === PUBLICATION_STATUSES.PUBLISHED});
}

async function getPublicationOrThrow(id, client = prisma) {
    const publication = await client.publication.findUnique({
        where: {id},
        include: publicationInclude,
    });
    if (!publication || (publication.type === "ASSIGNMENT" && !publication.targets.length)) {
        throw publicationError("发布内容不存在", "PUBLICATION_NOT_FOUND", 404);
    }
    return publication;
}

// A revision taken before a per-class removal must never reattach that class.
// It may already have an independent restored copy.
async function guardTrashTargets(tx, existing, normalized, expectedRevision) {
    if (normalized.type !== PUBLICATION_TYPES.ASSIGNMENT) return;
    if (existing.revision !== expectedRevision) {
        throw publicationError("作业已变化，请刷新后核对", "PUBLICATION_REVISION_CONFLICT", 409,
            {revision: existing.revision, updatedAt: existing.updatedAt});
    }
    // Lock both sides of date/target changes in the same order across writers.
    const boards = new Map();
    for (const {status, boardDate, targetWorkspaceIds} of [
        currentPublicationInput(existing, existing.targets.map(t => t.workspaceId)), normalized,
    ]) {
        if (status !== PUBLICATION_STATUSES.PUBLISHED || !boardDate) continue;
        const key = boardDate.toISOString();
        boards.set(key, new Set([...(boards.get(key) || []), ...targetWorkspaceIds]));
    }
    for (const key of [...boards.keys()].sort()) {
        await lockAssignmentDestinations(tx, new Date(key), boards.get(key));
    }
    const added = normalized.targetWorkspaceIds.filter(id => !existing.targets.some(t => t.workspaceId === id));
    if (added.length && await tx.homeworkTrash.findFirst({
        where: {publicationId: existing.id, workspaceId: {in: added}}, select: {id: true},
    })) {
        throw publicationError("请从回收站恢复已移除的班级，或单独发布新作业", "HOMEWORK_TRASH_HISTORY", 409);
    }
}

async function assertNoDuplicateAssignment({normalized, input, excludePublicationId = null, client = prisma}) {
    if (
        input?.allowDuplicate === true
        || normalized.type !== PUBLICATION_TYPES.ASSIGNMENT
        || normalized.status !== PUBLICATION_STATUSES.PUBLISHED
    ) return;

    const candidates = await client.publication.findMany({
        where: {
            type: PUBLICATION_TYPES.ASSIGNMENT,
            status: PUBLICATION_STATUSES.PUBLISHED,
            subjectId: normalized.subjectId,
            boardDate: normalized.boardDate,
            ...(excludePublicationId ? {id: {not: excludePublicationId}} : {}),
            targets: {some: {workspaceId: {in: normalized.targetWorkspaceIds}}},
        },
        include: publicationInclude,
        orderBy: {updatedAt: "desc"},
        take: 30,
    });
    const matches = findDuplicateAssignmentCandidates(normalized, candidates);
    if (!matches.length) return;

    const targetIds = new Set(normalized.targetWorkspaceIds);
    const duplicates = matches.slice(0, 5).map(({candidate, reason}) => ({
        id: candidate.id,
        revision: candidate.revision,
        title: candidate.title,
        content: candidate.content,
        boardDate: candidate.boardDate?.toISOString().slice(0, 10) || null,
        dueAt: candidate.dueAt,
        updatedAt: candidate.updatedAt,
        isCertified: candidate.isCertified,
        reason,
        sourceName: candidate.latestActorType === "CLASSROOM_SCREEN"
            ? candidate.latestScreenBinding?.name || "班级大屏"
            : candidate.author?.name || "教师",
        targets: candidate.targets
            .filter((target) => targetIds.has(target.workspaceId))
            .map((target) => ({id: target.workspaceId, name: target.workspace.name})),
    }));
    throw publicationError(
        "检测到同一天、同一科目和班级中已有内容相同的作业",
        "DUPLICATE_ASSIGNMENT_SUSPECTED",
        409,
        {duplicates},
    );
}

// Editing authority is broader than certification authority. Always evaluate
// the final subject and every final target, including for imported history.
// A scheduled notice is attributed to whoever saves its final pre-release content.
// The CREATED revision retains the original author. Published notices and
// assignments keep their existing attribution; revision editors remain separate.
function scheduledNoticeAuthorData(existing, accountId) {
    return existing.type === PUBLICATION_TYPES.NOTICE
        && existing.status === PUBLICATION_STATUSES.PUBLISHED
        && new Date(existing.publishAt).getTime() > Date.now()
        ? {authorAccountId: accountId}
        : {};
}

export async function createPublication({accountId, input}) {
    const request = teacherPublicationRequest(input);
    const targetIds = Array.isArray(input?.targetWorkspaceIds) ? input.targetWorkspaceIds : [];
    const workspaces = await loadPublicationWorkspaces(targetIds);
    await assertCanWriteWorkspaces(accountId, workspaces);
    const validation = validatePublicationSnapshot({input, workspaces});
    if (!validation.valid) throw validationError(validation);

    const normalized = validation.normalized;
    await assertSubjectMatchesTargets(normalized.subjectId, workspaces);
    const {publication, replayed} = await prisma.$transaction(async (tx) => {
        if (request) {
            const lockKey = JSON.stringify(["account-publication", accountId, request.id]);
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
            const existing = await tx.publication.findFirst({
                where: {creationAccountId: accountId, creationRequestId: request.id},
                include: publicationInclude,
            });
            if (existing) {
                if (existing.creationRequestHash !== request.hash) {
                    throw publicationError("同一提交标识不能用于不同发布内容", "PUBLICATION_REQUEST_CONFLICT", 409);
                }
                return {publication: existing, replayed: true};
            }
        }
        await lockReviewedCourseGroups(tx, workspaces);
        if (normalized.type === PUBLICATION_TYPES.ASSIGNMENT && normalized.status === PUBLICATION_STATUSES.PUBLISHED) {
            await lockAssignmentDestinations(tx, normalized.boardDate, normalized.targetWorkspaceIds);
            await assertNoDuplicateAssignment({normalized, input, client: tx});
        }
        const certification = await accountCertification(accountId, normalized, workspaces, tx);
        const created = await tx.publication.create({
            data: {
                authorAccountId: accountId,
                ...(request ? {
                    creationAccountId: accountId,
                    creationRequestId: request.id,
                    creationRequestHash: request.hash,
                } : {}),
                ...toPublicationData(normalized),
                ...certification,
                latestActorType: "ACCOUNT",
                targets: {
                    create: normalized.targetWorkspaceIds.map((workspaceId) => ({workspaceId})),
                },
            },
        });
        await tx.publicationRevision.create({
            data: revisionData({
                publicationId: created.id,
                revision: created.revision,
                normalized,
                action: "CREATED",
                actorType: "ACCOUNT",
                editorAccountId: accountId,
                ...certification,
            }),
        });
        return {
            publication: await tx.publication.findUnique({where: {id: created.id}, include: publicationInclude}),
            replayed: false,
        };
    }, {isolationLevel: "ReadCommitted"});
    if (!replayed) emitPublicationEvent("publication.created", publication, normalized.targetWorkspaceIds);
    return publication;
}

export async function getPublicationReceipt({accountId, clientRequestId}) {
    const requestId = requireTeacherPublicationRequestId(clientRequestId);
    const found = await prisma.publication.findFirst({
        where: {creationAccountId: accountId, creationRequestId: requestId},
        include: publicationInclude,
    });
    if (!found) {
        throw publicationError("未查到该原提交回执", "PUBLICATION_RECEIPT_NOT_FOUND", 404);
    }
    return {
        clientRequestId: requestId,
        publicationId: found.id,
        requestHash: found.creationRequestHash,
        publication: found,
    };
}

export async function getPublication({accountId, publicationId}) {
    const publication = await getPublicationOrThrow(publicationId);
    await assertCanReadPublication(accountId, publication);
    return publication;
}

export async function listPublications({accountId, workspaceId, status, type, limit = 50, skip = 0,
    teacherView = null, now = new Date()}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const safeSkip = Math.max(Number(skip) || 0, 0);
    const where = {targets: {some: {}}};

    // A history workspace filter must narrow the same global collection as the
    // other filters, never switch to the single-workspace access model.
    if (workspaceId && !teacherView) {
        const [workspace] = await loadPublicationWorkspaces([workspaceId]);
        if (!workspace) throw publicationError("教学空间不存在", "WORKSPACE_NOT_FOUND", 404);
        await assertCanReadWorkspace(accountId, workspace);
        where.targets = {some: {workspaceId}};
        const writableIds = await getWritableWorkspaceIds(accountId, [workspace]);
        if (writableIds.length === 0) {
            if (status && status !== PUBLICATION_STATUSES.PUBLISHED) {
                throw publicationError("没有未发布内容的读取权限", "PUBLICATION_DRAFT_READ_FORBIDDEN", 403);
            }
            where.status = PUBLICATION_STATUSES.PUBLISHED;
        }
    } else {
        const [workspaceMemberships, schoolMemberships, responsibilityAccess] = await Promise.all([
            prisma.workspaceMember.findMany({
                where: {accountId, role: {in: ["OWNER", "TEACHER", "ASSISTANT"]}},
                select: {workspaceId: true},
            }),
            prisma.schoolMember.findMany({
                where: {accountId, role: {in: ["OWNER", "ADMIN"]}},
                select: {schoolId: true},
            }),
            getResponsibilityWorkspaceIds(accountId),
        ]);
        const managedSchoolIds = schoolMemberships.map((membership) => membership.schoolId);
        const managedWorkspaces = managedSchoolIds.length
            ? await prisma.workspace.findMany({
                where: {term: {schoolId: {in: managedSchoolIds}}},
                select: {id: true},
            })
            : [];
        const readableWorkspaceIds = [...new Set([
            ...workspaceMemberships.map((membership) => membership.workspaceId),
            ...managedWorkspaces.map((workspace) => workspace.id),
            ...responsibilityAccess.readableIds,
        ])];
        const candidateWorkspaces = readableWorkspaceIds.length
            ? await loadPublicationWorkspaces(readableWorkspaceIds) : [];
        const [permittedReadableIds, permittedWritableIds] = await Promise.all([
            getReadableWorkspaceIds(accountId, readableWorkspaceIds),
            getWritableWorkspaceIds(accountId, candidateWorkspaces),
        ]);
        if (teacherView) {
            return teacherHistoryPage(prisma, {
                accountId, permittedReadableIds, permittedWritableIds, type, status, workspaceId, now,
                limit: safeLimit, skip: safeSkip, filters: teacherView,
            });
        }
        where.OR = [
            {authorAccountId: accountId},
            ...(permittedWritableIds.length
                ? [{targets: {some: {workspaceId: {in: permittedWritableIds}}}}] : []),
            ...(permittedReadableIds.length
                ? [{status: PUBLICATION_STATUSES.PUBLISHED, targets: {some: {workspaceId: {in: permittedReadableIds}}}}] : []),
        ];
    }
    if (status) where.status = status;
    if (type) where.type = type;

    const [items, total] = await Promise.all([
        prisma.publication.findMany({
            where,
            orderBy: [{publishAt: "desc"}, {updatedAt: "desc"}],
            take: safeLimit,
            skip: safeSkip,
            include: publicationInclude,
        }),
        prisma.publication.count({where}),
    ]);
    return {items, total, limit: safeLimit, skip: safeSkip};
}

async function getActionCenterScope(accountId) {
    const [teachingAssignments, schoolMemberships, responsibilityAccess] = await Promise.all([
        prisma.teachingAssignment.findMany({
            where: {accountId, isActive: true, workspace: {isActive: true}},
            select: {workspaceId: true, subjectId: true},
        }),
        prisma.schoolMember.findMany({
            where: {accountId, role: {in: ["OWNER", "ADMIN"]}},
            select: {schoolId: true},
        }),
        getResponsibilityWorkspaceIds(accountId),
    ]);
    const managedSchoolIds = schoolMemberships.map((membership) => membership.schoolId);
    const schoolWorkspaces = managedSchoolIds.length
        ? await prisma.workspace.findMany({
            where: {isActive: true, term: {schoolId: {in: managedSchoolIds}}},
            select: {id: true},
        })
        : [];
    const candidateIds = [...new Set([
        ...teachingAssignments.map((assignment) => assignment.workspaceId),
        ...schoolWorkspaces.map((workspace) => workspace.id),
        ...responsibilityAccess.writableIds,
    ])];
    if (!candidateIds.length) return {candidateWorkspaceIds: [], fullWorkspaceIds: [], teachingAssignments: []};
    const workspaces = await loadPublicationWorkspaces(candidateIds);
    const certificationScope = await getPublicationCertificationScope(accountId, workspaces);
    return {candidateWorkspaceIds: candidateIds, ...certificationScope};
}

export async function listActionRequiredPublications({
    accountId,
    teacherView = null,
    schoolId,
    workspaceId,
    subjectId,
    reason,
    limit = 20,
    skip = 0,
    now = new Date(),
}) {
    const safeLimit = Math.min(Math.max(Math.trunc(Number(limit)) || 20, 1), 100);
    const safeSkip = Math.min(Math.max(Math.trunc(Number(skip)) || 0, 0), 2147483647);
    const boardDate = teacherBoardDate(teacherView?.boardDate);
    const view = teacherView ? {view: "teacher", boardDate} : {};
    const actionScope = await getActionCenterScope(accountId);
    if (!actionScope.candidateWorkspaceIds.length) {
        return {
            ...view, items: [],
            total: 0,
            limit: safeLimit,
            skip: safeSkip,
            summary: {total: 0, changedAfterCertified: 0, createdByScreen: 0, other: 0, dueSoon: 0, overdue: 0},
            generatedAt: now,
        };
    }

    return prisma.$transaction(async tx => {
        const {ids, filteredTotal, ...summary} = await queryActionRequiredPage(tx, {
            scope: actionScope, schoolId, workspaceId, subjectId, reason, boardDate, limit: safeLimit, skip: safeSkip, now,
        });
        const publications = ids.length ? await tx.publication.findMany({
            where: {id: {in: ids}},
            include: {
                ...publicationInclude,
                revisions: {
                    where: {isCertified: true, purgedAt: null},
                    orderBy: {revision: "desc"},
                    take: 1,
                    select: {id: true, revision: true, snapshot: true, certifiedAt: true, certifiedBy: {select: {id: true, name: true}}},
                },
            },
        }) : [];
        const byId = new Map(publications.map(publication => [publication.id, publication]));
        return {
            ...view, items: ids.map(id => classifyActionRequiredPublication(byId.get(id), {now})),
            total: filteredTotal, limit: safeLimit, skip: safeSkip, summary, generatedAt: now,
        };
    }, {isolationLevel: "RepeatableRead", maxWait: 10000, timeout: 15000});
}

function shanghaiBoardDate(now = new Date()) {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(now);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function normalizeBoardDate(value, {defaultToday = false} = {}) {
    const errors = [];
    const parsed = parseBoardDate(value || (defaultToday ? shanghaiBoardDate() : null), errors, {required: true});
    if (!parsed) {
        throw publicationError("无效的作业板日期", "INVALID_BOARD_DATE", 422, {errors});
    }
    return parsed;
}

export function listPublishedFeed({workspaceIds, ...filters}) {
    return readPublishedFeed(filters, () => resolvePublicFeedTargets(workspaceIds));
}

export function listScreenPublishedFeed({screenBinding, ...filters}) {
    if (filters.afterId === undefined)
        return readPublishedFeed(filters, () => resolveClassroomScreenWorkspaceIds(screenBinding));
    return prisma.$transaction(async tx => {
        // A screen can be reassigned between authentication and reading the page.
        const binding = await tx.classroomScreenBinding.findUnique({
            where: {id: screenBinding.id},
            include: {administrativeClass: {include: {term: true, subjectRules: true}}},
        });
        if (!binding?.isActive || binding.tokenHash !== screenBinding.tokenHash ||
            binding.credentialVersion !== screenBinding.credentialVersion ||
            binding.administrativeClassId !== screenBinding.administrativeClassId)
            throw publicationError("大屏绑定已变化", "SCREEN_TOKEN_INVALID", 401);
        if (!binding.administrativeClass.isActive || binding.administrativeClass.term.status !== "ACTIVE")
            throw publicationError("大屏绑定的班级或学期已停用", "SCREEN_BINDING_INACTIVE", 409);
        return readPublishedFeed(filters, () => resolveClassroomScreenWorkspaceIds(binding, tx), tx);
    }, {isolationLevel: "RepeatableRead"});
}

async function resolvePublicFeedTargets(workspaceIds) {
    const targetIds = [...new Set((workspaceIds || []).filter(Boolean))];
    if (targetIds.length === 0) {
        throw publicationError("至少需要选择一个教学空间", "PUBLICATION_TARGET_REQUIRED", 400);
    }
    if (targetIds.length > 20) {
        throw publicationError("一次最多订阅20个教学空间", "TOO_MANY_WORKSPACES", 400);
    }
    const workspaces = await loadPublicationWorkspaces(targetIds);
    if (workspaces.length !== targetIds.length) {
        const found = new Set(workspaces.map((workspace) => workspace.id));
        throw publicationError("部分教学空间不存在或已停用", "WORKSPACE_NOT_FOUND", 404, {
            workspaceIds: targetIds.filter((id) => !found.has(id)),
        });
    }
    if (workspaces.some((workspace) => workspace.term.status !== "ACTIVE")) {
        throw publicationError("学生端只能读取当前启用学期", "TERM_NOT_ACTIVE", 422);
    }
    const termIds = new Set(workspaces.map((workspace) => workspace.termId));
    if (termIds.size !== 1) {
        throw publicationError("一次只能读取同一学期的教学空间", "CROSS_TERM_TARGETS", 422);
    }
    return targetIds;
}

async function readPublishedFeed({boardDate, weekStart, weekView, includePreparations = false, limit = 50, skip = 0,
    afterId, studentIndex = false, detailIds, now = new Date()}, resolveTargets, client = prisma) {
    const week = publicationWeekWindow(weekStart, weekView);
    const cursorPage = afterId !== undefined;
    if (cursorPage && (week || typeof afterId !== "string" || afterId.length > 191)) {
        throw publicationError("无效的作业板分页参数", "INVALID_FEED_CURSOR", 400);
    }
    const targetIds = await resolveTargets();
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const safeSkip = Math.max(Number(skip) || 0, 0);
    const selectedBoardDate = normalizeBoardDate(boardDate, {defaultToday: true});
    const visibleForBoardDate = week ? [week.where] : [
        {type: PUBLICATION_TYPES.ASSIGNMENT, boardDate: selectedBoardDate},
        {
            type: PUBLICATION_TYPES.NOTICE,
            OR: [{expiresAt: null}, {expiresAt: {gt: now}}],
        },
    ];
    const where = {
        status: PUBLICATION_STATUSES.PUBLISHED,
        publishAt: {lte: now},
        OR: visibleForBoardDate,
        targets: {some: {workspaceId: {in: targetIds}}},
    };
    if (detailIds !== undefined) {
        const ids = parseStudentDetails(detailIds);
        if (!ids || week || studentIndex || cursorPage || includePreparations) {
            throw publicationError("无效的作业详情参数", "INVALID_FEED_DETAILS", 400);
        }
        const items = await client.publication.findMany({
            where: {...where, id: {in: ids}}, include: publicFeedInclude,
        });
        return {items, boardDate: selectedBoardDate.toISOString().slice(0, 10), generatedAt: now};
    }
    const includesPreparations = includePreparations === true && !week;
    if (includesPreparations) visibleForBoardDate.push({type: PUBLICATION_TYPES.ASSIGNMENT,
        contentJson: {path: ["preparation", "date"], gte: selectedBoardDate.toISOString().slice(0, 10)}});
    const query = {
        where: {...where, ...(cursorPage && afterId ? {id: {gt: afterId}} : {})},
        orderBy: cursorPage ? [{id: "asc"}] : [{publishAt: "desc"}, {updatedAt: "desc"}, {id: "asc"}],
        take: safeLimit + (cursorPage ? 1 : 0),
        skip: cursorPage ? 0 : safeSkip,
    };
    const count = client.publication.count({where});
    const fullPage = () => client.publication.findMany({...query, include: publicFeedInclude});
    const [rows, total, nextScheduled, nextExpiry] = await Promise.all([
        studentIndex && cursorPage
            ? count.then(size => size > 24 ? studentIndexPage(client.publication, query) : fullPage())
            : fullPage(),
        count,
        client.publication.findFirst({
            where: {
                status: PUBLICATION_STATUSES.PUBLISHED,
                publishAt: {gt: now},
                OR: visibleForBoardDate,
                targets: {some: {workspaceId: {in: targetIds}}},
            },
            orderBy: {publishAt: "asc"},
            select: {publishAt: true},
        }),
        client.publication.findFirst({
            where: {
                status: PUBLICATION_STATUSES.PUBLISHED,
                type: PUBLICATION_TYPES.NOTICE,
                publishAt: {lte: now},
                expiresAt: {gt: now},
                targets: {some: {workspaceId: {in: targetIds}}},
            },
            orderBy: {expiresAt: "asc"},
            select: {expiresAt: true},
        }),
    ]);
    const items = cursorPage ? rows.slice(0, safeLimit) : rows;
    // Hash the whole visible set, not just this page. Single-page boards avoid another query.
    let pageVersion;
    if (cursorPage && client !== prisma && (afterId || rows.length > safeLimit)) {
        const versions = await client.publication.findMany({
            where, orderBy: {id: "asc"},
            select: {id: true, revision: true, updatedAt: true, isCertified: true,
                targets: {select: {workspaceId: true}, orderBy: {workspaceId: "asc"}}},
        });
        pageVersion = createHash("sha256").update(JSON.stringify([
            selectedBoardDate, includesPreparations, [...targetIds].sort(), versions,
        ])).digest("hex");
    }
    return {
        items,
        ...(pageVersion ? {pageVersion} : {}),
        ...(cursorPage ? {nextAfterId: rows.length > safeLimit ? items.at(-1).id : null} : {}),
        ...(includesPreparations ? {includesPreparations: true} : {}),
        total,
        limit: safeLimit,
        skip: safeSkip,
        workspaceIds: targetIds,
        boardDate: selectedBoardDate.toISOString().slice(0, 10),
        ...(week ? {weekStart: week.weekStart, weekView: week.weekView} : {}),
        generatedAt: now,
        nextTransitionAt: earliestPublicationTransition(
            nextScheduled?.publishAt,
            nextExpiry?.expiresAt,
        ),
    };
}

async function loadRevisionPage(publicationId, include, page, canRead) {
    const visible = async rows => {
        const items = [];
        for (const row of rows) if (await canRead(row)) items.push(row);
        return items;
    };
    if (page === undefined) return visible(await prisma.publicationRevision.findMany({where: {publicationId}, orderBy: {revision: "desc"}, include}));
    const integer = (value, fallback) => {
        if (value === undefined) return fallback;
        if (typeof value !== "string" && typeof value !== "number") return NaN;
        if (typeof value === "string" && !/^[1-9]\d*$/.test(value)) return NaN;
        return Number(value);
    };
    const limit = integer(page.limit, 20);
    const before = integer(page.beforeRevision, undefined);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
        || (before !== undefined && (!Number.isSafeInteger(before) || before < 1 || before > 2147483647))) {
        throw publicationError("历史分页参数无效", "PUBLICATION_HISTORY_PAGE_INVALID", 400);
    }
    const rows = await prisma.publicationRevision.findMany({
        where: {publicationId, ...(before === undefined ? {} : {revision: {lt: before}})},
        orderBy: {revision: "desc"}, take: limit + 1, include,
    });
    const scanned = rows.slice(0, limit);
    const items = await visible(scanned);
    // Advance by scanned rows, including hidden revisions; avoid stalled empty pages.
    return {items, nextBeforeRevision: rows.length > limit ? scanned.at(-1).revision : null};
}

async function historicalPublication(publication, row) {
    const snapshot = row.snapshot;
    if (!snapshot || !Array.isArray(snapshot.targetWorkspaceIds) || !snapshot.targetWorkspaceIds.length
        || !snapshot.targetWorkspaceIds.every(id => typeof id === "string" && id)) return null;
    const ids = [...new Set(snapshot.targetWorkspaceIds)];
    const workspaces = await loadPublicationWorkspaces(ids);
    if (workspaces.length !== ids.length) return null;
    return {...publication, type: snapshot.type, status: snapshot.status,
        targets: workspaces.map(workspace => ({workspaceId: workspace.id, workspace}))};
}

export async function listPublicationRevisions({accountId, publicationId, page}) {
    const publication = await getPublicationOrThrow(publicationId);
    await assertCanReadPublication(accountId, publication);
    return loadRevisionPage(publicationId, {
        editor: {select: {id: true, name: true}},
        certifiedBy: {select: {id: true, name: true}},
        screenBinding: {
            select: {
                id: true,
                name: true,
                administrativeClass: {select: {id: true, code: true, name: true}},
            },
        },
    }, page, async row => {
        const historical = await historicalPublication(publication, row);
        if (!historical) return publication.authorAccountId === accountId;
        try {await assertCanReadPublication(accountId, historical); return true;}
        catch (error) {if (error.statusCode === 403) return false; throw error;}
    });
}

export async function certifyPublication({accountId, publicationId, expectedRevision}) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        throw publicationError("需要提供有效的 revision 或 If-Match", "PUBLICATION_REVISION_REQUIRED", 428);
    }
    const existing = await getPublicationOrThrow(publicationId);
    await assertCanCertifyPublication(accountId, existing);
    if (existing.status !== PUBLICATION_STATUSES.PUBLISHED) {
        throw publicationError("只能确认已发布内容", "PUBLICATION_NOT_PUBLISHED", 409);
    }
    // Idempotent confirmation is only valid for the version the teacher reviewed.
    if (existing.revision !== expectedRevision) {
        throw publicationError("内容已被修改，请刷新后检查最新版本", "PUBLICATION_REVISION_CONFLICT", 409,
            {revision: existing.revision, isCertified: existing.isCertified, updatedAt: existing.updatedAt});
    }
    if (existing.isCertified) return existing;

    const certifiedAt = new Date();
    const publication = await prisma.$transaction(async (tx) => {
        if (existing.type === PUBLICATION_TYPES.ASSIGNMENT && existing.boardDate) {
            await lockAssignmentDestinations(tx, existing.boardDate, existing.targets.map(t => t.workspaceId));
        }
        const result = await tx.publication.updateMany({
            where: {id: publicationId, revision: expectedRevision, isCertified: false},
            data: {isCertified: true, certifiedByAccountId: accountId, certifiedAt},
        });
        if (result.count !== 1) {
            const latest = await tx.publication.findUnique({
                where: {id: publicationId},
                select: {revision: true, isCertified: true, updatedAt: true},
            });
            throw publicationError(
                "内容已被修改或由教师确认，请刷新后重试",
                "PUBLICATION_REVISION_CONFLICT",
                409,
                latest,
            );
        }
        await tx.publicationRevision.update({
            where: {publicationId_revision: {publicationId, revision: expectedRevision}},
            data: {isCertified: true, certifiedByAccountId: accountId, certifiedAt},
        });
        return tx.publication.findUnique({where: {id: publicationId}, include: publicationInclude});
    });
    emitPublicationEvent(
        "publication.certified",
        publication,
        publication.targets.map((target) => target.workspaceId),
    );
    return publication;
}

export async function restorePublicationRevision({
    accountId,
    publicationId,
    sourceRevision,
    expectedRevision,
}) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        throw publicationError("需要提供有效的 revision 或 If-Match", "PUBLICATION_REVISION_REQUIRED", 428);
    }
    if (!Number.isInteger(sourceRevision) || sourceRevision < 1) {
        throw publicationError("需要选择有效的历史版本", "PUBLICATION_SOURCE_REVISION_REQUIRED", 400);
    }
    const existing = await getPublicationOrThrow(publicationId);
    await assertCanManagePublication(accountId, existing);
    const source = await prisma.publicationRevision.findUnique({
        where: {publicationId_revision: {publicationId, revision: sourceRevision}},
    });
    if (!source) throw publicationError("历史版本不存在", "PUBLICATION_REVISION_NOT_FOUND", 404);
    if (source.snapshot?.status === PUBLICATION_STATUSES.WITHDRAWN) {
        throw publicationError("撤回记录不能恢复为当前内容", "WITHDRAWN_REVISION_NOT_RESTORABLE", 409);
    }

    const targetWorkspaceIds = Array.isArray(source.snapshot?.targetWorkspaceIds)
        ? source.snapshot.targetWorkspaceIds
        : [];
    const workspaces = await loadPublicationWorkspaces(targetWorkspaceIds);
    await assertCanWriteWorkspaces(accountId, workspaces);
    const validation = validatePublicationSnapshot({input: source.snapshot, workspaces});
    if (!validation.valid) throw validationError(validation);
    const normalized = validation.normalized;
    await assertSubjectMatchesTargets(normalized.subjectId, workspaces);

    const publication = await prisma.$transaction(async (tx) => {
        await lockReviewedCourseGroups(tx, workspaces, existing.targets.map(row => row.workspace));
        await guardTrashTargets(tx, existing, normalized, expectedRevision);
        const certification = await accountCertification(accountId, normalized, workspaces, tx);
        const result = await tx.publication.updateMany({
            where: {id: publicationId, revision: expectedRevision},
            data: {
                ...toPublicationData(normalized),
                ...scheduledNoticeAuthorData(existing, accountId),
                withdrawnAt: null,
                ...certification,
                latestActorType: "ACCOUNT",
                latestScreenBindingId: null,
                revision: {increment: 1},
            },
        });
        if (result.count !== 1) {
            const latest = await tx.publication.findUnique({
                where: {id: publicationId},
                select: {revision: true, updatedAt: true},
            });
            throw publicationError("内容已被其他人修改，请刷新后重试", "PUBLICATION_REVISION_CONFLICT", 409, latest);
        }
        await tx.publicationTarget.deleteMany({where: {publicationId}});
        await tx.publicationTarget.createMany({
            data: normalized.targetWorkspaceIds.map((workspaceId) => ({publicationId, workspaceId})),
        });
        await tx.publicationRevision.create({
            data: revisionData({
                publicationId,
                revision: expectedRevision + 1,
                normalized,
                action: "RESTORED",
                actorType: "ACCOUNT",
                editorAccountId: accountId,
                restoredFromRevision: sourceRevision,
                ...certification,
            }),
        });
        return tx.publication.findUnique({where: {id: publicationId}, include: publicationInclude});
    });
    emitPublicationEvent(
        "publication.restored",
        publication,
        [...new Set([...existing.targets, ...publication.targets].map((target) => target.workspaceId))],
        existing.status,
    );
    return publication;
}

function assertScreenCanWriteWorkspaces(screenBinding, workspaces) {
    if (workspaces.length !== 1) {
        throw publicationError("大屏每次只能保存一个班级的作业", "SCREEN_SINGLE_TARGET_REQUIRED", 422);
    }
    const workspace = workspaces[0];
    if (isClassroomScreenWorkspaceAllowed(screenBinding, workspace)) return;
    throw publicationError("该教学班不在本大屏的录入范围内", "SCREEN_TARGET_FORBIDDEN", 403);
}

function assertScreenCanAccessPublication(screenBinding, publication) {
    if (publication.status !== PUBLICATION_STATUSES.PUBLISHED) {
        throw publicationError("大屏只能访问已发布的作业", "SCREEN_PUBLICATION_NOT_EDITABLE", 409);
    }
    if (publication.targets.some((target) => (
        isClassroomScreenWorkspaceAllowed(screenBinding, target.workspace)
    ))) return;
    throw publicationError("该作业不属于本大屏可管理的班级", "SCREEN_TARGET_FORBIDDEN", 403);
}

function currentPublicationInput(publication, targetWorkspaceIds) {
    return {
        type: publication.type,
        status: publication.status,
        priority: publication.priority,
        subjectId: publication.subjectId,
        title: publication.title,
        content: publication.content,
        contentJson: publication.contentJson,
        boardDate: publication.boardDate,
        publishAt: publication.publishAt,
        dueAt: publication.dueAt,
        expiresAt: publication.expiresAt,
        targetWorkspaceIds,
    };
}

function screenReceiptScope(binding) {
    return {
        schoolId: binding.schoolId,
        administrativeClassId: binding.administrativeClassId,
        termId: binding.administrativeClass.termId,
    };
}

function matchesScreenReceiptScope(scope, stored) {
    return stored?.schoolId === scope.schoolId && stored?.termId === scope.termId
        && stored?.administrativeClassId === scope.administrativeClassId;
}

async function lockScreenPublicationScope(tx, screenBinding) {
    // Administrative rules, group placement and term activation serialize against this school row.
    await tx.$queryRaw`SELECT id FROM "School" WHERE id = ${screenBinding.schoolId} FOR SHARE`;
    await lockClassroomScreenWrite(tx, screenBinding);
    const [administrativeClass] = await loadPublicationWorkspaces([screenBinding.administrativeClassId], tx);
    if (administrativeClass?.type !== "ADMIN_CLASS" || administrativeClass.term.schoolId !== screenBinding.schoolId ||
        administrativeClass.term.status !== "ACTIVE") {
        throw publicationError("大屏绑定的班级或学期已停用", "SCREEN_BINDING_INACTIVE", 409);
    }
    return {...screenBinding, administrativeClass};
}

function findScreenPublicationEditReceipt(tx, screenBindingId, clientRequestId) {
    return tx.classroomScreenPublicationEditReceipt.findUnique({
        where: {screenBindingId_clientRequestId: {screenBindingId, clientRequestId}},
    });
}

async function lockScreenPublicationEditRequest(tx, screenBindingId, clientRequestId) {
    const key = JSON.stringify(["screen-publication-edit", screenBindingId, clientRequestId]);
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

function publicScreenPublicationEditReceipt(row) {
    return {clientRequestId: row.clientRequestId, originalPublicationId: row.originalPublicationId,
        publicationId: row.publicationId, baseRevision: row.baseRevision, acceptedRevision: row.acceptedRevision,
        bindingId: row.screenBindingId, schoolId: row.schoolId, termId: row.termId,
        administrativeClassId: row.administrativeClassId, boardDate: row.boardDate.toISOString().slice(0, 10),
        subjectId: row.subjectId, targetWorkspaceId: row.targetWorkspaceId};
}

export async function getScreenPublicationEditReceipt({screenBinding, clientRequestId}) {
    const requestId = requireScreenPublicationRequestId(clientRequestId);
    return prisma.$transaction(async tx => {
        // A check made during delivery waits for the matching save to settle.
        await lockScreenPublicationEditRequest(tx, screenBinding.id, requestId);
        const current = await lockScreenPublicationScope(tx, screenBinding);
        const receipt = await findScreenPublicationEditReceipt(tx, current.id, requestId);
        if (!matchesScreenReceiptScope(screenReceiptScope(current), receipt)) {
            throw publicationError("未查到本大屏的原修改", "SCREEN_PUBLICATION_EDIT_RECEIPT_NOT_FOUND", 404);
        }
        return publicScreenPublicationEditReceipt(receipt);
    }, {isolationLevel: "ReadCommitted"});
}

function findScreenPublicationRejection(client, screenBindingId, clientRequestId) {
    return client.classroomScreenPublicationRejection.findUnique({
        where: {screenBindingId_clientRequestId: {screenBindingId, clientRequestId}},
    });
}

export async function getScreenPublicationReceipt({screenBinding, clientRequestId}) {
    const requestId = requireScreenPublicationRequestId(clientRequestId);
    return prisma.$transaction(async tx => {
        // A placement change or credential rotation may have committed after HTTP authentication.
        await tx.$queryRaw`SELECT id FROM "School" WHERE id = ${screenBinding.schoolId} FOR SHARE`;
        await lockClassroomScreenWrite(tx, screenBinding);
        const classroom = await tx.workspace.findFirst({
            where: {id: screenBinding.administrativeClassId, type: "ADMIN_CLASS", isActive: true,
                term: {schoolId: screenBinding.schoolId, status: "ACTIVE"}},
            select: {termId: true},
        });
        if (!classroom) throw publicationError("大屏绑定的班级或学期已停用", "SCREEN_BINDING_INACTIVE", 409);

        const scope = {...screenReceiptScope(screenBinding), termId: classroom.termId};
        const found = await tx.publication.findFirst({
            where: {creationScreenBindingId: screenBinding.id, creationRequestId: requestId},
            select: {id: true, revisions: {
                where: {action: "CREATED", actorType: "CLASSROOM_SCREEN", screenBindingId: screenBinding.id},
                orderBy: {revision: "asc"}, take: 1, select: {revision: true, snapshot: true},
            }},
        });
        const original = found?.revisions[0];
        const rejected = found ? null : await findScreenPublicationRejection(tx, screenBinding.id, requestId);
        const recorded = rejected ?? readScreenPublicationReceiptSnapshot(original?.snapshot);

        // Historical proof grants only this original result. Current teaching rules still govern new writes.
        if (!matchesScreenReceiptScope(scope, recorded)) {
            throw publicationError("未查到本大屏的原提交", "SCREEN_PUBLICATION_RECEIPT_NOT_FOUND", 404);
        }
        return {clientRequestId: requestId, bindingId: screenBinding.id, ...scope,
            boardDate: rejected ? rejected.boardDate.toISOString().slice(0, 10) : recorded.boardDate,
            subjectId: recorded.subjectId, targetWorkspaceId: recorded.targetWorkspaceId,
            ...(rejected ? {rejectionCode: "DUPLICATE_ASSIGNMENT_SUSPECTED"}
                : {publicationId: found.id, acceptedRevision: original.revision})};
    }, {isolationLevel: "ReadCommitted"});
}

function assertScreenPublicationRequestHash(storedHash, requestHash) {
    if (storedHash !== requestHash) {
        throw publicationError("同一提交标识不能用于不同作业内容", "PUBLICATION_REQUEST_CONFLICT", 409);
    }
}

export async function createScreenPublication({screenBinding, input, terminalDuplicateRejection = false}) {
    const request = screenPublicationRequest(input);
    if (!request && terminalDuplicateRejection) requireScreenPublicationRequestId(input?.clientRequestId);
    const targetIds = new Set(Array.isArray(input?.targetWorkspaceIds) ? input.targetWorkspaceIds : []);
    const {publication, replayed, rejected} = await prisma.$transaction(async (tx) => {
        if (request) {
            // Serialize accepted and refused outcomes for the original ID across processes.
            const lockKey = JSON.stringify([screenBinding.id, request.id]);
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
        }
        // Course and class changes hold the same school lock exclusively.
        // Read the current rules after waiting, and hold the shared lock through the write.
        await tx.$queryRaw`SELECT id FROM "School" WHERE id = ${screenBinding.schoolId} FOR SHARE`;
        await lockClassroomScreenWrite(tx, screenBinding);
        const candidates = await loadPublicationWorkspaces([screenBinding.administrativeClassId, ...targetIds], tx);
        const administrativeClass = candidates.find(workspace => workspace.id === screenBinding.administrativeClassId);
        if (administrativeClass?.type !== "ADMIN_CLASS" || administrativeClass.term.schoolId !== screenBinding.schoolId ||
            administrativeClass.term.status !== "ACTIVE") {
            throw publicationError("大屏绑定的班级或学期已停用", "SCREEN_BINDING_INACTIVE", 409);
        }
        const currentBinding = {...screenBinding, administrativeClass};
        const workspaces = candidates.filter(workspace => targetIds.has(workspace.id));
        const normalized = validateScreenAssignment(currentBinding, input, workspaces);
        await assertSubjectMatchesTargets(normalized.subjectId, workspaces, tx);
        const scope = screenReceiptScope(currentBinding);
        if (request) {
            const existing = await tx.publication.findFirst({
                where: {creationScreenBindingId: screenBinding.id, creationRequestId: request.id},
                include: publicationInclude,
            });
            if (existing) {
                assertScreenPublicationRequestHash(existing.creationRequestHash, request.hash);
                assertScreenCanAccessPublication(currentBinding, existing);
                return {publication: existing, replayed: true};
            }
            const refused = await findScreenPublicationRejection(tx, screenBinding.id, request.id);
            if (refused) {
                if (!matchesScreenReceiptScope(scope, refused)) {
                    throw publicationError("原提交不属于本大屏当前班级", "SCREEN_TARGET_FORBIDDEN", 403);
                }
                assertScreenPublicationRequestHash(refused.requestHash, request.hash);
                return {rejected: true};
            }
        }
        await lockReviewedCourseGroups(tx, workspaces);
        await lockAssignmentDestinations(tx, normalized.boardDate, normalized.targetWorkspaceIds);
        try {
            await assertNoDuplicateAssignment({normalized, input, client: tx});
        } catch (error) {
            if (!terminalDuplicateRejection || error?.code !== "DUPLICATE_ASSIGNMENT_SUSPECTED") throw error;
            await tx.classroomScreenPublicationRejection.create({data: {
                screenBindingId: screenBinding.id, clientRequestId: request.id, requestHash: request.hash,
                ...scope, boardDate: normalized.boardDate, subjectId: normalized.subjectId,
                targetWorkspaceId: normalized.targetWorkspaceIds[0],
            }});
            return {rejected: true};
        }
        const created = await insertScreenAssignment(tx, currentBinding, normalized, request);
        return {publication: await tx.publication.findUnique({where: {id: created.id}, include: publicationInclude}), replayed: false};
    }, {isolationLevel: "ReadCommitted"});
    // Respond with the terminal code only after the refusal is durably committed.
    if (rejected) throw publicationError("已拒绝重复作业，本次提交已结束", "SCREEN_PUBLICATION_DUPLICATE_FINAL", 409);
    if (!replayed) emitPublicationEvent("publication.created", publication, publication.targets.map(target => target.workspaceId));
    return publication;
}

function validateScreenAssignment(screenBinding, input, workspaces) {
    assertScreenCanWriteWorkspaces(screenBinding, workspaces);
    const screenInput = {...input, type: PUBLICATION_TYPES.ASSIGNMENT, status: PUBLICATION_STATUSES.PUBLISHED};
    const validation = validatePublicationSnapshot({input: screenInput, workspaces});
    if (!validation.valid) throw validationError(validation);
    return validation.normalized;
}

async function lockAssignmentDestinations(tx, date, workspaceIds) {
    // Use the same key for teacher and screen creates, including batches.
    for (const id of [...workspaceIds].sort()) {
        const key = JSON.stringify(["assignment-board", id, date.toISOString()]);
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    }
}

async function insertScreenAssignment(tx, screenBinding, normalized, request = null, copiedFromPublicationId = null) {
    const created = await tx.publication.create({
        select: {id: true, revision: true},
        data: {
            authorAccountId: null,
            ...(request ? {
                creationScreenBindingId: screenBinding.id,
                creationRequestId: request.id,
                creationRequestHash: request.hash,
            } : {}),
            ...(copiedFromPublicationId ? {copiedFromPublicationId} : {}),
            ...toPublicationData(normalized),
            isCertified: false,
            certifiedByAccountId: null,
            certifiedAt: null,
            latestActorType: "CLASSROOM_SCREEN",
            latestScreenBindingId: screenBinding.id,
            targets: {create: normalized.targetWorkspaceIds.map((workspaceId) => ({workspaceId}))},
        },
    });
    await tx.publicationRevision.create({
        data: revisionData({publicationId: created.id, revision: created.revision, normalized,
            action: "CREATED", actorType: "CLASSROOM_SCREEN", screenBindingId: screenBinding.id}),
    });
    return created;
}

function copyDeliveryKey(item, workspaceId) {
    const subjectId = item.subjectId?.trim() || null;
    return JSON.stringify([workspaceId, subjectId, assignmentCopyKey(item)]);
}

function checkBoardCopyLimit(minimumCount) {
    if (minimumCount > MAX_BOARD_COPY_DELIVERIES) {
        throw publicationError(`整日复制最多支持 ${MAX_BOARD_COPY_DELIVERIES} 条作业投递。同一作业的不同班级分别计数。目标日期未更改。`,
            "BOARD_DATE_COPY_LIMIT_EXCEEDED", 422, {limit: MAX_BOARD_COPY_DELIVERIES, minimumCount});
    }
}

export async function copyScreenBoardDate({screenBinding, sourceBoardDate, targetBoardDate}) {
    const source = normalizeBoardDate(sourceBoardDate);
    const target = normalizeBoardDate(targetBoardDate);
    const sourceValue = source.toISOString().slice(0, 10);
    const targetValue = target.toISOString().slice(0, 10);
    if (sourceValue === targetValue) {
        throw publicationError("来源日期和目标日期不能相同", "BOARD_DATE_COPY_SAME_DATE", 422);
    }

    const result = await prisma.$transaction(async tx => {
        // Match academic activation's term-before-binding order.
        const [term] = await tx.$queryRaw`SELECT t.id, t.status::text FROM "AcademicTerm" t
            JOIN "Workspace" w ON w."termId" = t.id
            WHERE w.id = ${screenBinding.administrativeClassId} AND t."schoolId" = ${screenBinding.schoolId} FOR SHARE OF t`;
        const [classroom] = term ? await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${screenBinding.administrativeClassId}
            AND "termId" = ${term.id} AND type = 'ADMIN_CLASS' AND "isActive" FOR SHARE` : [];
        await lockClassroomScreenWrite(tx, screenBinding);
        if (term?.status !== "ACTIVE" || !classroom) {
            throw publicationError("大屏绑定的班级或学期已停用", "SCREEN_BINDING_INACTIVE", 409);
        }
        const [administrativeClass] = await loadPublicationWorkspaces([classroom.id], tx);
        const binding = {...screenBinding, administrativeClass};
        const workspaces = await resolveClassroomScreenWorkspaces(binding, tx);
        const byWorkspace = new Map(workspaces.map(workspace => [workspace.id, workspace]));
        const allowed = {workspaceId: {in: [...byWorkspace.keys()]}};
        const assignments = {type: PUBLICATION_TYPES.ASSIGNMENT, status: PUBLICATION_STATUSES.PUBLISHED};
        const sourceWhere = {...assignments, boardDate: source, publishAt: {lte: new Date()}, targets: {some: allowed}};
        const sourceOrder = [{publishAt: "asc"}, {createdAt: "asc"}, {id: "asc"}];
        const candidateRows = await tx.publication.findMany({where: sourceWhere, orderBy: sourceOrder,
            take: MAX_BOARD_COPY_DELIVERIES + 1, select: {id: true, targets: {where: allowed, select: {workspaceId: true}}}});
        checkBoardCopyLimit(candidateRows.length);
        const initialTargets = candidateRows.flatMap(row => row.targets.map(({workspaceId}) => workspaceId));
        checkBoardCopyLimit(initialTargets.length);
        if (!initialTargets.length) return {created: [], skippedCount: 0};
        const destinationIds = [...new Set(initialTargets)];
        await lockReviewedCourseGroups(tx, destinationIds.map(id => byWorkspace.get(id)));
        await lockAssignmentDestinations(tx, target, destinationIds);

        // As in edit paths, take workspace locks before locking publication rows.
        const sourceIds = candidateRows.map(item => item.id);
        await tx.$queryRaw`SELECT id FROM "Publication" WHERE id = ANY(${sourceIds}::varchar[]) ORDER BY id FOR SHARE`;
        const sourceItems = await tx.publication.findMany({where: {...sourceWhere, id: {in: sourceIds}}, orderBy: sourceOrder,
            include: {targets: {where: allowed, orderBy: {workspaceId: "asc"}, select: {workspaceId: true}}}});
        const deliveries = sourceItems.flatMap(item => item.targets.map(({workspaceId}) => ({item, workspaceId})));
        checkBoardCopyLimit(deliveries.length);
        if (!deliveries.length) return {created: [], skippedCount: 0};
        if (deliveries.some(({workspaceId}) => !destinationIds.includes(workspaceId))) {
            throw publicationError("来源作业的目标班级已更改，请刷新后重新复制。目标日期未更改。",
                "BOARD_DATE_COPY_SOURCE_CHANGED", 409);
        }

        const matchingTargets = {workspaceId: {in: destinationIds}};
        const subjectIds = [...new Set(sourceItems.map(item => item.subjectId?.trim() || null))];
        const existing = await tx.publication.findMany({
            where: {...assignments, boardDate: target, targets: {some: matchingTargets},
                OR: [
                    {copiedFromPublicationId: {in: sourceIds}},
                    {subjectId: {in: subjectIds.filter(Boolean)}},
                    ...(subjectIds.includes(null) ? [{subjectId: null}] : []),
                ]},
            select: {id: true, subjectId: true, title: true, content: true, contentJson: true, priority: true,
                copiedFromPublicationId: true, targets: {where: matchingTargets, select: {workspaceId: true}}},
        });
        const seenSources = new Set();
        const seenContent = new Set();
        for (const row of existing) {
            for (const {workspaceId} of row.targets) {
                if (row.copiedFromPublicationId) {
                    seenSources.add(JSON.stringify([workspaceId, row.copiedFromPublicationId]));
                }
                seenContent.add(copyDeliveryKey(row, workspaceId));
            }
        }
        const normalizedItems = [];
        const checkedSubjects = new Set();
        const publishAt = new Date();
        for (const {item, workspaceId} of deliveries) {
            const sourceKey = JSON.stringify([workspaceId, item.id]);
            const contentKey = copyDeliveryKey(item, workspaceId);
            if (seenSources.has(sourceKey) || seenContent.has(contentKey)) continue;
            const targets = [byWorkspace.get(workspaceId)];
            const normalized = validateScreenAssignment(binding, {subjectId: item.subjectId, title: item.title,
                content: item.content, contentJson: withoutPreparation(item.contentJson), priority: item.priority,
                boardDate: target, publishAt, dueAt: null, expiresAt: null, targetWorkspaceIds: [workspaceId]}, targets);
            if (!checkedSubjects.has(normalized.subjectId)) {
                await assertSubjectMatchesTargets(normalized.subjectId, targets, tx);
                checkedSubjects.add(normalized.subjectId);
            }
            normalizedItems.push({normalized, sourcePublicationId: item.id});
            seenSources.add(sourceKey);
            seenContent.add(contentKey);
        }
        const ids = [];
        for (const {normalized, sourcePublicationId} of normalizedItems) {
            ids.push((await insertScreenAssignment(tx, binding, normalized, null, sourcePublicationId)).id);
        }
        const created = await tx.publication.findMany({where: {id: {in: ids}}, include: publicationInclude});
        const byId = new Map(created.map(item => [item.id, item]));
        return {created: ids.map(id => byId.get(id)), skippedCount: deliveries.length - ids.length};
    }, {timeout: 15000});
    for (const publication of result.created) {
        emitPublicationEvent("publication.created", publication, publication.targets.map(({workspaceId}) => workspaceId));
    }
    return {...result, createdCount: result.created.length, sourceBoardDate: sourceValue, targetBoardDate: targetValue};
}

export async function updateScreenPublication({screenBinding, publicationId, expectedRevision, input}) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1 || expectedRevision >= 2147483647) {
        throw publicationError("需要提供有效的 revision 或 If-Match", "PUBLICATION_REVISION_REQUIRED", 428);
    }
    const request = screenPublicationEditRequest(publicationId, expectedRevision, input);
    const result = await prisma.$transaction(async tx => {
        if (request) await lockScreenPublicationEditRequest(tx, screenBinding.id, request.id);
        const currentBinding = await lockScreenPublicationScope(tx, screenBinding);
        const scope = screenReceiptScope(currentBinding);
        if (request) {
            const prior = await findScreenPublicationEditReceipt(tx, currentBinding.id, request.id);
            if (prior) {
                if (!matchesScreenReceiptScope(scope, prior) || prior.requestHash !== request.hash) {
                    throw publicationError("同一修改编号不能用于其他作业或内容", "SCREEN_PUBLICATION_EDIT_REQUEST_CONFLICT", 409);
                }
                return {receipt: publicScreenPublicationEditReceipt(prior)};
            }
        }

        const edit = await applyScreenPublicationUpdate(tx, {screenBinding: currentBinding, publicationId, expectedRevision,
            input, exactScope: request !== null});
        if (!request) return edit;
        const receipt = await tx.classroomScreenPublicationEditReceipt.create({data: {
            screenBindingId: currentBinding.id, clientRequestId: request.id, requestHash: request.hash, ...scope,
            originalPublicationId: publicationId, baseRevision: expectedRevision,
            publicationId: edit.publication.id, acceptedRevision: edit.publication.revision,
            boardDate: edit.publication.boardDate, subjectId: edit.publication.subjectId,
            targetWorkspaceId: edit.targetWorkspaceIds[0],
        }});
        return {...edit, receipt: publicScreenPublicationEditReceipt(receipt)};
    }, {isolationLevel: "ReadCommitted"});
    if (result.original) {
        emitPublicationEvent("publication.updated", result.original, result.oldTargetIds);
        emitPublicationEvent("publication.created", result.publication, result.targetWorkspaceIds);
    } else if (result.publication) {
        emitPublicationEvent("publication.updated", result.publication,
            [...new Set([...result.oldTargetIds, ...result.targetWorkspaceIds])], result.oldStatus);
    }
    return result.receipt ?? result.publication;
}

function validateExactScreenEditScope(existing, input) {
    const date = parseBoardDate(input?.boardDate);
    const subjectId = input?.subjectId;
    const targets = input?.targetWorkspaceIds;
    if (!date || typeof subjectId !== "string" || !subjectId.trim() || !Array.isArray(targets) || targets.length !== 1 ||
        typeof targets[0] !== "string" || !targets[0].trim()) {
        throw publicationError("请提供原作业的日期、科目和唯一班级", "SCREEN_PUBLICATION_EDIT_SCOPE_REQUIRED", 422);
    }
    if (date.getTime() !== existing.boardDate?.getTime() || subjectId !== existing.subjectId ||
        !existing.targets.some(target => target.workspaceId === targets[0])) {
        throw publicationError("原作业的日期、科目或班级已变化，请刷新板面", "SCREEN_PUBLICATION_EDIT_SCOPE_CHANGED", 409);
    }
}

async function screenPublicationVersionConflict(tx, publicationId) {
    const latest = await tx.publication.findUnique({where: {id: publicationId}, select: {revision: true, updatedAt: true}});
    return publicationError("作业已被其他人修改，请刷新后比较版本", "PUBLICATION_REVISION_CONFLICT", 409, latest);
}

async function applyScreenPublicationUpdate(tx, {screenBinding, publicationId, expectedRevision, input, exactScope}) {
    const existing = await getPublicationOrThrow(publicationId, tx);
    if (existing.type !== PUBLICATION_TYPES.ASSIGNMENT || existing.status === PUBLICATION_STATUSES.WITHDRAWN) {
        throw publicationError("大屏只能修改当前生效的作业", "SCREEN_PUBLICATION_NOT_EDITABLE", 409);
    }
    assertScreenCanAccessPublication(screenBinding, existing);
    if (existing.revision !== expectedRevision) throw await screenPublicationVersionConflict(tx, publicationId);
    if (exactScope) validateExactScreenEditScope(existing, input);
    const targetWorkspaceIds = hasOwn(input, "targetWorkspaceIds")
        ? input.targetWorkspaceIds
        : existing.targets.map((target) => target.workspaceId);
    const mergedInput = {
        type: PUBLICATION_TYPES.ASSIGNMENT,
        status: PUBLICATION_STATUSES.PUBLISHED,
        priority: hasOwn(input, "priority") ? input.priority : existing.priority,
        subjectId: hasOwn(input, "subjectId") ? input.subjectId : existing.subjectId,
        title: hasOwn(input, "title") ? input.title : existing.title,
        content: hasOwn(input, "content") ? input.content : existing.content,
        contentJson: hasOwn(input, "contentJson") ? input.contentJson : existing.contentJson,
        boardDate: hasOwn(input, "boardDate") ? input.boardDate : existing.boardDate,
        publishAt: hasOwn(input, "publishAt") ? input.publishAt : existing.publishAt,
        dueAt: hasOwn(input, "dueAt") ? input.dueAt : existing.dueAt,
        expiresAt: hasOwn(input, "expiresAt") ? input.expiresAt : existing.expiresAt,
        targetWorkspaceIds,
    };
    const workspaces = await loadPublicationWorkspaces(
        Array.isArray(targetWorkspaceIds) ? targetWorkspaceIds : [], tx,
    );
    assertScreenCanWriteWorkspaces(screenBinding, workspaces);
    const validation = validatePublicationSnapshot({input: mergedInput, workspaces});
    if (!validation.valid) throw validationError(validation);
    const normalized = validation.normalized;
    await assertSubjectMatchesTargets(normalized.subjectId, workspaces, tx);
    await lockReviewedCourseGroups(tx, workspaces, existing.targets.map(row => row.workspace));
    await guardTrashTargets(tx, existing, normalized, expectedRevision);
    await assertNoDuplicateAssignment({normalized, input, excludePublicationId: publicationId, client: tx});

    const existingTargetIds = existing.targets.map((target) => target.workspaceId);
    const splitsMultiTargetPublication = existingTargetIds.length > 1;
    let localBaseline = null;
    let remainingNormalized = null;
    if (splitsMultiTargetPublication) {
        const localWorkspaceId = normalized.targetWorkspaceIds[0];
        if (!existingTargetIds.includes(localWorkspaceId)) {
            throw publicationError(
                "多班作业只能修改当前已收到的本班副本",
                "SCREEN_TARGET_CHANGE_FORBIDDEN",
                403,
            );
        }
        const baselineValidation = validatePublicationSnapshot({
            input: currentPublicationInput(existing, [localWorkspaceId]),
            workspaces,
        });
        if (!baselineValidation.valid) throw validationError(baselineValidation);
        localBaseline = baselineValidation.normalized;

        const remainingTargetIds = existingTargetIds.filter((id) => id !== localWorkspaceId);
        const remainingWorkspaces = await loadPublicationWorkspaces(remainingTargetIds, tx);
        const remainingValidation = validatePublicationSnapshot({
            input: currentPublicationInput(existing, remainingTargetIds),
            workspaces: remainingWorkspaces,
        });
        if (!remainingValidation.valid) throw validationError(remainingValidation);
        remainingNormalized = remainingValidation.normalized;
    }

    const notification = {oldTargetIds: existingTargetIds, oldStatus: existing.status,
        targetWorkspaceIds: normalized.targetWorkspaceIds};
    if (splitsMultiTargetPublication) {
        const originalUpdate = await tx.publication.updateMany({
            where: {id: publicationId, revision: expectedRevision},
            data: {revision: {increment: 1}},
        });
        if (originalUpdate.count !== 1) throw await screenPublicationVersionConflict(tx, publicationId);

        const localWorkspaceId = normalized.targetWorkspaceIds[0];
        await tx.publicationTarget.delete({
            where: {publicationId_workspaceId: {publicationId, workspaceId: localWorkspaceId}},
        });
        await tx.publicationRevision.create({
            data: revisionData({
                publicationId,
                revision: expectedRevision + 1,
                normalized: remainingNormalized,
                action: "UPDATED",
                actorType: "CLASSROOM_SCREEN",
                screenBindingId: screenBinding.id,
                isCertified: existing.isCertified,
                certifiedByAccountId: existing.certifiedByAccountId,
                certifiedAt: existing.certifiedAt,
            }),
        });

        const fork = await tx.publication.create({
            data: {
                authorAccountId: existing.authorAccountId,
                ...toPublicationData(normalized),
                revision: 2,
                isCertified: false,
                certifiedByAccountId: null,
                certifiedAt: null,
                latestActorType: "CLASSROOM_SCREEN",
                latestScreenBindingId: screenBinding.id,
                targets: {create: {workspaceId: localWorkspaceId}},
            },
        });
        await tx.publicationRevision.create({
            data: revisionData({
                publicationId: fork.id,
                revision: 1,
                normalized: localBaseline,
                action: "CREATED",
                actorType: existing.authorAccountId ? "ACCOUNT" : existing.latestActorType,
                editorAccountId: existing.authorAccountId,
                screenBindingId: existing.authorAccountId ? null : existing.latestScreenBindingId,
                isCertified: existing.isCertified,
                certifiedByAccountId: existing.certifiedByAccountId,
                certifiedAt: existing.certifiedAt,
            }),
        });
        await tx.publicationRevision.create({
            data: revisionData({
                publicationId: fork.id,
                revision: 2,
                normalized,
                action: "UPDATED",
                actorType: "CLASSROOM_SCREEN",
                screenBindingId: screenBinding.id,
            }),
        });
        return {
            publication: await tx.publication.findUnique({where: {id: fork.id}, include: publicationInclude}),
            original: await tx.publication.findUnique({where: {id: publicationId}, include: publicationInclude}),
            ...notification,
        };
    }

    const result = await tx.publication.updateMany({
        where: {id: publicationId, revision: expectedRevision},
        data: {
            ...toPublicationData(normalized),
            isCertified: false,
            certifiedByAccountId: null,
            certifiedAt: null,
            latestActorType: "CLASSROOM_SCREEN",
            latestScreenBindingId: screenBinding.id,
            revision: {increment: 1},
        },
    });
    if (result.count !== 1) throw await screenPublicationVersionConflict(tx, publicationId);
    if (hasOwn(input, "targetWorkspaceIds")) {
        await tx.publicationTarget.deleteMany({where: {publicationId}});
        await tx.publicationTarget.createMany({
            data: normalized.targetWorkspaceIds.map((workspaceId) => ({publicationId, workspaceId})),
        });
    }
    await tx.publicationRevision.create({
        data: revisionData({
            publicationId,
            revision: expectedRevision + 1,
            normalized,
            action: "UPDATED",
            actorType: "CLASSROOM_SCREEN",
            screenBindingId: screenBinding.id,
        }),
    });
    return {
        publication: await tx.publication.findUnique({where: {id: publicationId}, include: publicationInclude}),
        ...notification,
    };
}

export async function listScreenPublicationRevisions({screenBinding, publicationId, page}) {
    const publication = await getPublicationOrThrow(publicationId);
    if (publication.type !== PUBLICATION_TYPES.ASSIGNMENT) {
        throw publicationError("大屏只能查看作业历史", "SCREEN_PUBLICATION_NOT_EDITABLE", 409);
    }
    assertScreenCanAccessPublication(screenBinding, publication);
    return loadRevisionPage(publicationId, {
        editor: {select: {id: true, name: true}},
        certifiedBy: {select: {id: true, name: true}},
        screenBinding: {select: {id: true, name: true}},
    }, page, async row => {
        const historical = await historicalPublication(publication, row);
        if (!historical || historical.type !== PUBLICATION_TYPES.ASSIGNMENT) return false;
        try {assertScreenCanAccessPublication(screenBinding, historical); return true;}
        catch (error) {if ([403, 409].includes(error.statusCode)) return false; throw error;}
    });
}

export async function getScreenPublication({screenBinding, publicationId}) {
    const publication = await getPublicationOrThrow(publicationId);
    if (publication.type !== PUBLICATION_TYPES.ASSIGNMENT || publication.status === PUBLICATION_STATUSES.WITHDRAWN) {
        throw publicationError("大屏只能读取当前可编辑的作业", "SCREEN_PUBLICATION_NOT_EDITABLE", 409);
    }
    assertScreenCanAccessPublication(screenBinding, publication);
    return publication;
}

export async function restoreScreenPublicationRevision({
    screenBinding,
    publicationId,
    sourceRevision,
    expectedRevision,
}) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        throw publicationError("需要提供有效的 revision 或 If-Match", "PUBLICATION_REVISION_REQUIRED", 428);
    }
    const existing = await getPublicationOrThrow(publicationId);
    if (existing.type !== PUBLICATION_TYPES.ASSIGNMENT) {
        throw publicationError("大屏只能恢复作业", "SCREEN_PUBLICATION_NOT_EDITABLE", 409);
    }
    assertScreenCanAccessPublication(screenBinding, existing);
    assertScreenCanWriteWorkspaces(
        screenBinding,
        existing.targets.map((target) => target.workspace),
    );
    const source = await prisma.publicationRevision.findUnique({
        where: {publicationId_revision: {publicationId, revision: Number(sourceRevision)}},
    });
    if (!source) throw publicationError("历史版本不存在", "PUBLICATION_REVISION_NOT_FOUND", 404);
    if (source.snapshot?.type !== PUBLICATION_TYPES.ASSIGNMENT) {
        throw publicationError("大屏只能恢复作业历史", "SCREEN_PUBLICATION_NOT_EDITABLE", 409);
    }
    if (source.snapshot?.status === PUBLICATION_STATUSES.WITHDRAWN) {
        throw publicationError("撤回记录不能恢复", "WITHDRAWN_REVISION_NOT_RESTORABLE", 409);
    }
    if (source.snapshot?.status !== PUBLICATION_STATUSES.PUBLISHED) {
        throw publicationError("大屏不能恢复未发布的教师内容", "SCREEN_PUBLICATION_NOT_EDITABLE", 409);
    }
    const targetWorkspaceIds = Array.isArray(source.snapshot?.targetWorkspaceIds)
        ? source.snapshot.targetWorkspaceIds
        : [];
    const workspaces = await loadPublicationWorkspaces(targetWorkspaceIds);
    assertScreenCanWriteWorkspaces(screenBinding, workspaces);
    const validation = validatePublicationSnapshot({input: source.snapshot, workspaces});
    if (!validation.valid) throw validationError(validation);
    const normalized = validation.normalized;
    const certification = source.isCertified ? {
        isCertified: true,
        certifiedByAccountId: source.certifiedByAccountId,
        certifiedAt: source.certifiedAt,
    } : {
        isCertified: false,
        certifiedByAccountId: null,
        certifiedAt: null,
    };

    const publication = await prisma.$transaction(async (tx) => {
        await lockClassroomScreenWrite(tx, screenBinding);
        await lockReviewedCourseGroups(tx, workspaces, existing.targets.map(row => row.workspace));
        await guardTrashTargets(tx, existing, normalized, expectedRevision);
        const result = await tx.publication.updateMany({
            where: {id: publicationId, revision: expectedRevision},
            data: {
                ...toPublicationData(normalized),
                ...certification,
                withdrawnAt: null,
                latestActorType: "CLASSROOM_SCREEN",
                latestScreenBindingId: screenBinding.id,
                revision: {increment: 1},
            },
        });
        if (result.count !== 1) {
            const latest = await tx.publication.findUnique({
                where: {id: publicationId},
                select: {revision: true, updatedAt: true},
            });
            throw publicationError("作业已被其他人修改，请刷新后比较版本", "PUBLICATION_REVISION_CONFLICT", 409, latest);
        }
        await tx.publicationTarget.deleteMany({where: {publicationId}});
        await tx.publicationTarget.createMany({
            data: normalized.targetWorkspaceIds.map((workspaceId) => ({publicationId, workspaceId})),
        });
        await tx.publicationRevision.create({
            data: revisionData({
                publicationId,
                revision: expectedRevision + 1,
                normalized,
                action: "RESTORED",
                actorType: "CLASSROOM_SCREEN",
                screenBindingId: screenBinding.id,
                restoredFromRevision: Number(sourceRevision),
                ...certification,
            }),
        });
        return tx.publication.findUnique({where: {id: publicationId}, include: publicationInclude});
    });
    emitPublicationEvent(
        "publication.restored",
        publication,
        [...new Set([...existing.targets, ...publication.targets].map((target) => target.workspaceId))],
        existing.status,
    );
    return publication;
}

export async function updatePublication({accountId, publicationId, expectedRevision, input}) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        throw publicationError("需要提供有效的 revision 或 If-Match", "PUBLICATION_REVISION_REQUIRED", 428);
    }
    const existing = await getPublicationOrThrow(publicationId);
    await assertCanManagePublication(accountId, existing);
    if (existing.status === PUBLICATION_STATUSES.WITHDRAWN) {
        throw publicationError("已撤回内容不能继续修改", "PUBLICATION_WITHDRAWN", 409);
    }
    if (input?.type && (
        typeof input.type !== "string" || input.type.trim().toUpperCase() !== existing.type
    )) {
        throw publicationError("发布类型不能修改", "PUBLICATION_TYPE_IMMUTABLE", 400);
    }

    const targetWorkspaceIds = hasOwn(input, "targetWorkspaceIds")
        ? input.targetWorkspaceIds
        : existing.targets.map((target) => target.workspaceId);
    const mergedInput = {
        type: existing.type,
        status: hasOwn(input, "status") ? input.status : existing.status,
        priority: hasOwn(input, "priority") ? input.priority : existing.priority,
        subjectId: hasOwn(input, "subjectId") ? input.subjectId : existing.subjectId,
        title: hasOwn(input, "title") ? input.title : existing.title,
        content: hasOwn(input, "content") ? input.content : existing.content,
        contentJson: hasOwn(input, "contentJson") ? input.contentJson : existing.contentJson,
        boardDate: hasOwn(input, "boardDate") ? input.boardDate : existing.boardDate,
        publishAt: hasOwn(input, "publishAt") ? input.publishAt : existing.publishAt,
        dueAt: hasOwn(input, "dueAt") ? input.dueAt : existing.dueAt,
        expiresAt: hasOwn(input, "expiresAt") ? input.expiresAt : existing.expiresAt,
        targetWorkspaceIds,
    };
    const workspaces = await loadPublicationWorkspaces(
        Array.isArray(targetWorkspaceIds) ? targetWorkspaceIds : [],
    );
    await assertCanWriteWorkspaces(accountId, workspaces);
    const validation = validatePublicationSnapshot({input: mergedInput, workspaces});
    if (!validation.valid) throw validationError(validation);
    const normalized = validation.normalized;
    normalized.contentJson = withCorrection(normalized.contentJson, input?.correctionReason,
        existing.type === PUBLICATION_TYPES.ASSIGNMENT && existing.status === PUBLICATION_STATUSES.PUBLISHED);
    await assertSubjectMatchesTargets(normalized.subjectId, workspaces);

    const publication = await prisma.$transaction(async (tx) => {
        await lockReviewedCourseGroups(tx, workspaces, existing.targets.map(row => row.workspace));
        await guardTrashTargets(tx, existing, normalized, expectedRevision);
        await assertNoDuplicateAssignment({normalized, input, excludePublicationId: publicationId, client: tx});
        const certification = await accountCertification(accountId, normalized, workspaces, tx);
        const updateResult = await tx.publication.updateMany({
            where: {id: publicationId, revision: expectedRevision},
            data: {
                ...toPublicationData(normalized),
                ...scheduledNoticeAuthorData(existing, accountId),
                ...certification,
                latestActorType: "ACCOUNT",
                latestScreenBindingId: null,
                revision: {increment: 1},
            },
        });
        if (updateResult.count !== 1) {
            const latest = await tx.publication.findUnique({
                where: {id: publicationId},
                select: {revision: true, updatedAt: true},
            });
            throw publicationError(
                "内容已被其他人修改，请刷新后重试",
                "PUBLICATION_REVISION_CONFLICT",
                409,
                latest,
            );
        }

        if (hasOwn(input, "targetWorkspaceIds")) {
            await tx.publicationTarget.deleteMany({where: {publicationId}});
            await tx.publicationTarget.createMany({
                data: normalized.targetWorkspaceIds.map((workspaceId) => ({publicationId, workspaceId})),
            });
        }
        const nextRevision = expectedRevision + 1;
        await tx.publicationRevision.create({
            data: revisionData({
                publicationId,
                revision: nextRevision,
                normalized,
                action: "UPDATED",
                actorType: "ACCOUNT",
                editorAccountId: accountId,
                ...certification,
            }),
        });
        return tx.publication.findUnique({where: {id: publicationId}, include: publicationInclude});
    });

    const oldTargetIds = existing.targets.map((target) => target.workspaceId);
    emitPublicationEvent(
        "publication.updated",
        publication,
        [...new Set([...oldTargetIds, ...normalized.targetWorkspaceIds])],
        existing.status,
    );
    return publication;
}

export async function withdrawPublication({accountId, publicationId, expectedRevision}) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        throw publicationError("需要提供有效的 revision 或 If-Match", "PUBLICATION_REVISION_REQUIRED", 428);
    }
    const existing = await getPublicationOrThrow(publicationId);
    await assertCanManagePublication(accountId, existing);
    if (existing.status === PUBLICATION_STATUSES.WITHDRAWN) return existing;

    const certifiedAt = new Date();
    const workspaces = existing.targets.map(target => target.workspace);
    const normalized = {
        type: existing.type,
        subjectId: existing.subjectId,
        title: existing.title,
        content: existing.content,
        contentJson: withoutCorrection(existing.contentJson),
        boardDate: existing.boardDate,
        publishAt: existing.publishAt,
        dueAt: existing.dueAt,
        expiresAt: existing.expiresAt,
        priority: existing.priority,
        status: PUBLICATION_STATUSES.WITHDRAWN,
        targetWorkspaceIds: existing.targets.map((target) => target.workspaceId),
    };
    const publication = await prisma.$transaction(async (tx) => {
        await lockReviewedCourseGroups(tx, [], workspaces);
        await guardTrashTargets(tx, existing, normalized, expectedRevision);
        const certification = await accountCertification(accountId, normalized, workspaces, tx);
        const updateResult = await tx.publication.updateMany({
            where: {id: publicationId, revision: expectedRevision},
            data: {
                status: PUBLICATION_STATUSES.WITHDRAWN,
                withdrawnAt: certifiedAt,
                ...certification,
                latestActorType: "ACCOUNT",
                latestScreenBindingId: null,
                revision: {increment: 1},
            },
        });
        if (updateResult.count !== 1) {
            const latest = await tx.publication.findUnique({
                where: {id: publicationId},
                select: {revision: true, updatedAt: true},
            });
            throw publicationError("内容已被其他人修改，请刷新后重试", "PUBLICATION_REVISION_CONFLICT", 409, latest);
        }
        await tx.publicationRevision.create({
            data: revisionData({
                publicationId,
                revision: expectedRevision + 1,
                normalized,
                action: "WITHDRAWN",
                actorType: "ACCOUNT",
                editorAccountId: accountId,
                ...certification,
            }),
        });
        return tx.publication.findUnique({where: {id: publicationId}, include: publicationInclude});
    });
    emitPublicationEvent(
        "publication.withdrawn",
        publication,
        publication.targets.map((target) => target.workspaceId),
        existing.status,
    );
    return publication;
}

export async function clonePublication({accountId, publicationId, input = {}}) {
    const existing = await getPublicationOrThrow(publicationId);
    await assertCanReadPublication(accountId, existing);
    return createPublication({
        accountId,
        input: {
            type: existing.type,
            subjectId: hasOwn(input, "subjectId") ? input.subjectId : existing.subjectId,
            title: hasOwn(input, "title") ? input.title : existing.title,
            content: hasOwn(input, "content") ? input.content : existing.content,
            contentJson: hasOwn(input, "contentJson") ? input.contentJson : withoutPreparation(existing.contentJson),
            boardDate: hasOwn(input, "boardDate") ? input.boardDate : existing.boardDate,
            priority: hasOwn(input, "priority") ? input.priority : existing.priority,
            status: PUBLICATION_STATUSES.DRAFT,
            publishAt: input.publishAt || new Date(),
            dueAt: hasOwn(input, "dueAt") ? input.dueAt : existing.dueAt,
            // A copied notice starts a new lifetime (the validator defaults to three days).
            expiresAt: hasOwn(input, "expiresAt") ? input.expiresAt
                : existing.type === PUBLICATION_TYPES.NOTICE ? null : existing.expiresAt,
            targetWorkspaceIds: input.targetWorkspaceIds || existing.targets.map((target) => target.workspaceId),
        },
    });
}

export {
    currentPublicationInput, emitPublicationEvent, lockAssignmentDestinations, lockReviewedCourseGroups,
    lockScreenPublicationScope, publicationInclude, revisionData, toPublicationData, toSnapshot,
};
