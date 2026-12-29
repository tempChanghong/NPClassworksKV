import {prisma} from "../utils/prisma.js";
import {assertSchoolManager} from "./academicAuthorizationService.js";
import {auditRecordForReader, auditRequestPath, sanitizeAuditValue} from "../domain/auditLog.js";

function actionFor(method, routePath) {
    const route = `${method} ${routePath || ""}`;
    const rules = [
        [/administrative-classes.*\/students$/, "ADMIN_ROSTER_CHANGED"],
        [/schools.*\/profile$/, "SCHOOL_PROFILE_UPDATED"],
        [/schools.*\/subjects(?:\/[^/]+)?$/, method === "POST" ? "SUBJECT_CREATED" : "SUBJECT_UPDATED"],
        [/schools.*\/grades(?:\/[^/]+(?:\/name)?)?$/, method === "POST" ? "GRADE_CREATED" : "GRADE_UPDATED"],
        [/administrative-classes\/batch$/, "ADMIN_CLASSES_BATCH_CREATED"],
        [/administrative-classes.*\/subject-rules\/preview$/, "SUBJECT_RULES_PREVIEW"],
        [/administrative-classes.*\/subject-rules$/, "SUBJECT_RULES_CHANGED"],
        [/administrative-classes(?:\/[^/]+)?$/, method === "POST" ? "ADMIN_CLASS_CREATED" : "ADMIN_CLASS_UPDATED"],
        [/course-groups(?:\/[^/]+)?$/, method === "POST" ? "COURSE_GROUP_CREATED" : "COURSE_GROUP_UPDATED"],
        [/organization\/import/, "ORGANIZATION_IMPORT"],
        [/organization-import\/preview$/, "SCHOOL_ORGANIZATION_IMPORT_PREVIEW"],
        [/organization-import$/, "SCHOOL_ORGANIZATION_IMPORT"],
        [/staff-configuration\/receipts\/[^/]+\/cancel$/, "STAFF_CONFIGURATION_CANCEL"],
        [/staff-configuration\/preview$/, "STAFF_CONFIGURATION_PREVIEW"],
        [/staff-configuration$/, "STAFF_CONFIGURATION_IMPORT"],
        [/teacher-allocation\/preview$/, "TEACHER_ALLOCATION_PREVIEW"],
        [/teacher-allocation\/archived\/.*\/invitations\/[^/]+$/, "ARCHIVED_WORKSPACE_INVITATION_REVOKED"],
        [/teacher-allocation$/, "TEACHER_ALLOCATION"],
        [/screen-duty\/preview$/, "SCREEN_DUTY_PREVIEW"],
        [/screen-duty$/, "SCREEN_DUTY_CHANGED"],
        [/migration\/export/, "SCHOOL_MIGRATION_EXPORT_CREATED"],
        [/\/term-preparation\/details\/preview$/, "TERM_DETAILS_PREVIEW"],
        [/\/term-preparation\/details$/, "TERM_DETAILS_CHANGED"],
        [/transition\/preview|\/term-preparation\/preview$/, "TERM_TRANSITION_PREVIEW"],
        [/transition-readiness|\/term-preparation\/drafts\/[^/]+\/check$/, "TERM_ACTIVATION_PREVIEW"],
        [/\/activate$/, "TERM_ACTIVATED"],
        [/\/term-preparation\/screen-placements\//, "TERM_SCREEN_PLACEMENT"],
        [/\/transition$|\/term-preparation$/, "TERM_DRAFT_CREATED"],
        [/\/status$/, "TERM_STATUS_CHANGED"],
        [/\/notification-deliveries\/banjian\/?$/, "BANJIAN_NOTICE_DELIVERY"],
        [/\/notification-deliveries\/?$/, "SCREEN_NOTIFICATION_DELIVERY"],
        [/classroom-screens.*commands/, "SCREEN_COMMAND_ISSUED"],
        [/reset-device/, "SCREEN_DEVICE_RESET"],
        [/classroom-screen-accounts/, "SCREEN_ACCOUNT_CREATED"],
        [/classroom-screens/, method === "POST" ? "SCREEN_BOUND" : "SCREEN_ACCOUNT_UPDATED"],
        [/\/teaching-assignments\/preview$/, "TEACHING_ASSIGNMENT_PREVIEW"],
        [/teaching-assignments/, "TEACHING_ASSIGNMENT_CHANGED"],
        [/grade-leaderships/, "GRADE_LEADERSHIP_CHANGED"],
        [/class-leaderships/, "CLASS_LEADERSHIP_CHANGED"],
        [/local-(?:teachers|admins)/, "LOCAL_ACCOUNT_PROVISIONED"],
        [/teacher-accounts/, method === "POST" ? "TEACHER_ACCOUNT_CREATED" : "LOCAL_ACCOUNT_CHANGED"],
        [/local-accounts/, "LOCAL_ACCOUNT_CHANGED"],
        [/\/management-accounts\/preview$/, "SCHOOL_MANAGEMENT_ACCOUNT_PREVIEW"],
        [/\/management-accounts$/, "SCHOOL_MANAGEMENT_ACCOUNT_CHANGED"],
        [/workspace-memberships/, "WORKSPACE_MEMBERSHIP_CHANGED"],
        [/homework-settings/, "HOMEWORK_SETTINGS_CHANGED"],
        [/subject-rules/, "SUBJECT_RULES_CHANGED"],
        [/course-groups/, "COURSE_GROUP_UPDATED"],
        [/students/, "SCREEN_ROSTER_CHANGED"],
        [/attendance/, "SCREEN_ATTENDANCE_CHANGED"],
        [/publications\/trash\/.*\/restore$/, "SCREEN_HOMEWORK_RECOVERED"],
        [/publications\/.*\/trash$/, "SCREEN_HOMEWORK_TRASHED"],
        [/publications.*restore/, "SCREEN_PUBLICATION_RESTORED"],
        [/publications/, method === "POST" ? "SCREEN_PUBLICATION_CREATED" : "SCREEN_PUBLICATION_UPDATED"],
        [/board\/copy/, "SCREEN_BOARD_COPIED"],
    ];
    return rules.find(([pattern]) => pattern.test(route))?.[1] || `${method}_ADMIN_OPERATION`;
}

const ACTION_SUMMARIES = {
    SCREEN_NOTIFICATION_DELIVERY: "记录大屏通知送达状态",
    BANJIAN_NOTICE_DELIVERY: "记录班笺通知送达状态",
    ADMIN_ROSTER_CHANGED: "管理员修改班级名单",
    CLASS_ROSTER_SAVED: "保存班级名单与变更记录",
    SCHOOL_PROFILE_UPDATED: "修改学校基础设置",
    SUBJECT_CREATED: "创建学科",
    SUBJECT_UPDATED: "修改学科",
    GRADE_CREATED: "创建年级",
    GRADE_UPDATED: "修改年级",
    ADMIN_CLASS_CREATED: "创建行政班",
    ADMIN_CLASSES_BATCH_CREATED: "批量创建行政班",
    ADMIN_CLASS_UPDATED: "修改行政班",
    SUBJECT_RULES_PREVIEW: "预览行政班授课规则",
    SUBJECT_RULES_CHANGED: "修改行政班授课规则",
    COURSE_GROUP_CREATED: "创建走班教学班",
    COURSE_GROUP_UPDATED: "修改走班教学班",
    ORGANIZATION_IMPORT: "导入学校组织配置",
    SCHOOL_ORGANIZATION_IMPORT_PREVIEW: "预览开学组织导入",
    SCHOOL_ORGANIZATION_IMPORT: "导入年级教学组织",
    STAFF_CONFIGURATION_CANCEL: "核对并结束完整师资申请",
    STAFF_CONFIGURATION_PREVIEW: "预览完整师资方案",
    STAFF_CONFIGURATION_IMPORT: "导入完整师资方案",
    TEACHER_ALLOCATION_PREVIEW: "预览教师名册与空间分配",
    TEACHER_ALLOCATION: "保存教师名册与空间分配",
    ARCHIVED_WORKSPACE_INVITATION_REVOKED: "撤回归档学期的教师邀请",
    SCHOOL_MIGRATION_EXPORT_CREATED: "生成整校迁移包",
    TERM_TRANSITION_PREVIEW: "预览学期切换影响",
    TERM_DETAILS_PREVIEW: "预览学期资料",
    TERM_DETAILS_CHANGED: "保存学期资料",
    TERM_ACTIVATION_PREVIEW: "检查学期启用条件",
    TERM_ACTIVATED: "启用新学期",
    TERM_SCREEN_PLACEMENT: "核对或安排新学期大屏",
    TERM_DRAFT_CREATED: "创建学期草稿",
    TERM_STATUS_CHANGED: "修改学期状态",
    SCREEN_COMMAND_ISSUED: "向班级大屏下发指令",
    SCREEN_DEVICE_RESET: "重置班级大屏设备",
    SCREEN_ACCOUNT_CREATED: "创建班级大屏账号",
    SCREEN_ACCOUNT_UPDATED: "修改班级大屏账号",
    SCREEN_DUTY_PREVIEW: "核对大屏账号或值守操作",
    SCREEN_DUTY_CHANGED: "办理大屏账号或值守",
    SCREEN_BOUND: "绑定班级大屏",
    TEACHING_ASSIGNMENT_CHANGED: "修改教师任课关系",
    TEACHING_ASSIGNMENT_PREVIEW: "预览教师任课关系",
    GRADE_LEADERSHIP_CHANGED: "修改年级组长职责",
    CLASS_LEADERSHIP_CHANGED: "修改班主任职责",
    LOCAL_ACCOUNT_PROVISIONED: "批量创建校内账号",
    LOCAL_ACCOUNT_CHANGED: "修改校内账号",
    SCHOOL_MANAGEMENT_ACCOUNT_CHANGED: "办理学校管理账号或权限",
    SCHOOL_MANAGEMENT_ACCOUNT_PREVIEW: "预览学校账号操作",
    TEACHER_ACCOUNT_CREATED: "创建教师账号",
    WORKSPACE_MEMBERSHIP_CHANGED: "修改教学空间成员",
    HOMEWORK_SETTINGS_CHANGED: "修改学校作业设置",
    SCREEN_ROSTER_CHANGED: "修改班级学生名单",
    SCREEN_ATTENDANCE_CHANGED: "修改班级考勤",
    SCREEN_HOMEWORK_TRASHED: "通过大屏将作业移入回收站",
    SCREEN_HOMEWORK_RECOVERED: "通过大屏从回收站恢复作业",
    SCREEN_PUBLICATION_CREATED: "通过大屏发布内容",
    SCREEN_PUBLICATION_UPDATED: "通过大屏修改内容",
    SCREEN_PUBLICATION_RESTORED: "恢复大屏内容历史版本",
    SCREEN_BOARD_COPIED: "复制班级作业板内容",
};

function requestTarget(body) {
    const label = body?.name || body?.code || body?.title;
    if (typeof label !== "string" || !label.trim()) return "";
    return `“${label.trim().slice(0, 80)}”`;
}

function summaryFor(action, req, success, reviewState) {
    let summary = ACTION_SUMMARIES[action] || "执行学校管理操作";
    const target = requestTarget(req.body);
    if (target) summary += target;
    if (action === "ADMIN_CLASSES_BATCH_CREATED" && Array.isArray(req.body?.classes)) {
        summary += `（${req.body.classes.length} 个班级）`;
    }
    if (reviewState === "STALE") return `预览已过期，未保存：${summary}`;
    if (reviewState === "BLOCKED") return `未满足办理条件，未保存：${summary}`;
    if (!success) return `操作未成功：${summary}`;
    return summary;
}

async function resolveSchoolId(req, explicitSchoolId) {
    if (explicitSchoolId) return explicitSchoolId;
    const path = auditRequestPath(req.originalUrl) || "";
    const direct = path.match(/\/schools\/([^/]+)/)?.[1];
    if (direct) return direct;
    const termId = path.match(/\/terms\/([^/]+)/)?.[1];
    if (termId) return (await prisma.academicTerm.findUnique({where: {id: termId}, select: {schoolId: true}}))?.schoolId;
    const workspaceId = path.match(/\/workspaces\/([^/]+)/)?.[1];
    if (workspaceId) {
        return (await prisma.workspace.findUnique({
            where: {id: workspaceId},
            select: {term: {select: {schoolId: true}}},
        }))?.term?.schoolId;
    }
    return null;
}

function entityFromRequest(req) {
    const path = auditRequestPath(req.originalUrl) || "";
    const parsedCandidates = [
        ["SUBJECT", path.match(/\/subjects\/([^/]+)$/)?.[1]],
        ["GRADE", path.match(/\/grades\/([^/]+)$/)?.[1]],
        ["WORKSPACE", path.match(/\/(?:administrative-classes|course-groups)\/([^/]+)(?:\/subject-rules)?$/)?.[1]],
        ["SCHOOL", path.match(/\/schools\/([^/]+)\/profile$/)?.[1]],
    ];
    const candidates = [
        ...parsedCandidates,
        ["SCREEN", req.params?.bindingId],
        ["TERM", req.params?.termId],
        ["WORKSPACE", req.params?.workspaceId],
        ["PUBLICATION", req.params?.id],
        ["ACCOUNT", req.params?.accountId],
    ];
    const found = candidates.find(([, id]) => id);
    return found ? {entityType: found[0], entityId: found[1]} : {};
}

export async function writeAuditLog(input, client = prisma) {
    return client.auditLog.create({
        data: {
            schoolId: input.schoolId || null,
            actorAccountId: input.actorAccountId || null,
            actorScreenBindingId: input.actorScreenBindingId || null,
            actorType: input.actorType,
            action: input.action,
            entityType: input.entityType || null,
            entityId: input.entityId || null,
            requestMethod: input.requestMethod || null,
            requestPath: auditRequestPath(input.requestPath)?.slice(0, 512) || null,
            statusCode: input.statusCode || null,
            success: input.success !== false,
            summary: input.summary?.slice(0, 512) || null,
            metadata: input.metadata ? sanitizeAuditValue(input.metadata) : undefined,
            clientIp: input.clientIp?.slice(0, 64) || null,
            userAgent: input.userAgent?.slice(0, 512) || null,
        },
    });
}

export function createAuditMiddleware({actorType, actorResolver}) {
    return (req, res, next) => {
        if (!new Set(["POST", "PUT", "PATCH", "DELETE"]).has(req.method)) return next();
        if (/\/heartbeat$|\/commands\/[^/]+\/ack$/.test(req.path)) return next();
        res.on("finish", () => {
            if (res.locals.auditRecorded) return;
            const actor = actorResolver(req, res) || {};
            const routePath = req.route?.path || req.path;
            const entity = res.locals.auditEntity ?? entityFromRequest(req);
            const action = actionFor(req.method, routePath);
            const success = res.locals.auditSuccess ?? res.statusCode < 400;
            void resolveSchoolId(req, actor.schoolId)
                .then((schoolId) => writeAuditLog({
                    schoolId,
                    actorType,
                    actorAccountId: actor.accountId,
                    actorScreenBindingId: actor.screenBindingId,
                    action,
                    ...entity,
                    requestMethod: req.method,
                    requestPath: req.originalUrl,
                    statusCode: res.statusCode,
                    success,
                    summary: summaryFor(action, res.locals.auditMetadata ? {body: null} : req, success, res.locals.auditReviewState),
                    metadata: res.locals.auditMetadata ?? {body: req.body, query: req.query},
                    clientIp: req.ip,
                    userAgent: req.get("user-agent"),
                }))
                .catch((error) => console.error("Failed to write audit log", error));
        });
        next();
    };
}

export async function listAuditLogs({managerAccountId, schoolId, action, actorType, success, from, to, before, cursor, limit = 50}) {
    await assertSchoolManager(managerAccountId, schoolId);
    const take = Math.min(100, Math.max(1, Number(limit) || 50));
    const successFilter = success === true || success === "true"
        ? true
        : success === false || success === "false"
            ? false
            : undefined;
    const fromDate = from && !Number.isNaN(Date.parse(from)) ? new Date(from) : null;
    const toDate = to && !Number.isNaN(Date.parse(to)) ? new Date(to) : null;
    const beforeDate = before && !Number.isNaN(Date.parse(before)) ? new Date(before) : null;
    const items = await prisma.auditLog.findMany({
        where: {
            schoolId,
            ...(action ? {action} : {}),
            ...(actorType ? {actorType} : {}),
            ...(successFilter === undefined ? {} : {success: successFilter}),
            ...(fromDate || toDate || beforeDate ? {createdAt: {
                ...(fromDate ? {gte: fromDate} : {}),
                ...(beforeDate ? {lt: beforeDate} : toDate ? {lte: toDate} : {}),
            }} : {}),
        },
        include: {
            actorAccount: {select: {id: true, name: true, localUsername: true, email: true}},
            actorScreen: {select: {id: true, name: true, loginCode: true}},
        },
        orderBy: [{createdAt: "desc"}, {id: "desc"}],
        ...(cursor ? {cursor: {id: cursor}, skip: 1} : {}),
        take: take + 1,
    });
    const hasMore = items.length > take;
    const page = hasMore ? items.slice(0, take) : items;
    return {items: page.map(auditRecordForReader), nextCursor: hasMore ? page.at(-1)?.id : null};
}
