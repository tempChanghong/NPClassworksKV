import {prisma} from "../utils/prisma.js";
import {currentNativeLogin, latestNativeLogin} from "./browserScreenRetirement.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {getTeachingRelationshipOverview} from "./teachingRelationshipService.js";
import {getStaffResponsibilityOverview} from "./staffResponsibilityService.js";
import {retainedTermScreens} from "./termActivationReceipts.js";
import {teacherScope} from "./schoolTeacherAccountsService.js";
import {localProviderId} from "../domain/localAccount.js";
import {classroomScreenDutyState, currentBrowserHeartbeat} from "../domain/classroomScreenDuty.js";
import {assertDeployment, readDeployment} from "../domain/npep/deployment.js";
import {NpepError} from "../domain/npep/wire.js";

const severityOrder = {ERROR: 0, WARNING: 1, INFO: 2};
const noObservation = state => ({state, lastReportedAt: null});
const sortDiagnostics = items => items.sort((a, b) => (severityOrder[a.severity] ?? 3) - (severityOrder[b.severity] ?? 3));

function diagnostic(source, severity, code, message, details = {}) {
    return {source, severity, code, message, ...details};
}

function normalizeDiagnostic(source, item) {
    const targetTab = source === "TEACHING" ? "structure" : "teachers";
    return {...item, source: item.source || source, targetTab: item.targetTab || targetTab, action: "OPEN_WEB"};
}

export function schoolManagementAdminUrl() {
    try {
        const base = new URL(process.env.FRONTEND_URL);
        if (base.username || base.password || base.search || base.hash ||
            (base.protocol !== "https:" && !(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)))) return null;
        if (!base.pathname.endsWith("/")) base.pathname += "/";
        return new URL("classworks-admin", base).href;
    } catch { return null; }
}

function seenAt(value, now) {
    return value instanceof Date && Number.isFinite(value.getTime()) && value.getTime() <= now.getTime() ? value : null;
}

export function browserObservation(screen, now) {
    if (currentNativeLogin(screen)) return noObservation("NOT_APPLICABLE");
    const legacyBinding = !screen.loginCode && Boolean(screen.deviceFingerprint);
    if (!legacyBinding && !screen.loginCode && !screen.activatedAt && !screen.lastHeartbeatAt)
        return noObservation("NOT_APPLICABLE");
    const current = currentBrowserHeartbeat(screen);
    const lastReportedAt = seenAt(current, now);
    const activatedAt = seenAt(screen.activatedAt, now);
    if (!legacyBinding && !activatedAt) {
        return {state: screen.loginCode && !screen.activatedAt ? "AWAITING_LOGIN" : "UNKNOWN", lastReportedAt};
    }
    if (screen.loginCode && !lastReportedAt && (screen.webLoginCredentialVersion != null
        ? screen.webLoginCredentialVersion !== screen.credentialVersion : screen.credentialVersion > 1))
        return noObservation("AWAITING_LOGIN");
    if (current && !lastReportedAt) return noObservation("UNKNOWN");
    if (!lastReportedAt || activatedAt && lastReportedAt < activatedAt)
        return {state: "AWAITING_HEARTBEAT", lastReportedAt};
    // Fingerprint-bound browser tokens predate the account activation timestamp.
    const dutyState = classroomScreenDutyState({...screen, activatedAt: activatedAt ?? lastReportedAt}, now.getTime());
    const runtime = screen.runtimeStatus;
    const verified = dutyState === "OFFLINE" ||
        typeof runtime?.online === "boolean" && typeof runtime.realtimeConnected === "boolean";
    return {state: verified ? dutyState : "UNKNOWN", lastReportedAt};
}

function acceptedReport(device, now) {
    if (device.lastReportedAt) return seenAt(device.lastReportedAt, now);
    // The older server populated both fields only after accepting a status for this session.
    return device.lastSequence > 0 && device.status && typeof device.status === "object" && !Array.isArray(device.status)
        ? seenAt(device.lastSeenAt, now) : null;
}

export function nativeObservation(screen, devices, config, now) {
    if (!devices.length && !screen.npepPairingEnabled && !screen.npepPrepared)
        return noObservation("NOT_APPLICABLE");
    const previous = devices[0];
    if (!config) return {state: "UNKNOWN", lastReportedAt: previous ? acceptedReport(previous, now) : null};
    const current = devices.find(device => device.state === "ACTIVE" && device.administrativeClassId === screen.administrativeClassId &&
        device.bindingRevision === screen.npepBindingRevision &&
        device.deploymentEpoch === config.deploymentEpoch && device.serverInstanceId === config.serverInstanceId &&
        device.credentialExpiresAt > now);
    if (!current) return previous
        ? {state: "REPAIR_REQUIRED", lastReportedAt: acceptedReport(previous, now)}
        : noObservation("AWAITING_PAIRING");
    const lastReportedAt = acceptedReport(current, now);
    if (lastReportedAt) return {state: "REPORTED", lastReportedAt};
    // The previous server could clear the only receipt on a Host restart. A lone
    // timestamp, or a past session with no durable evidence, cannot prove either outcome.
    return noObservation(current.lastSeenAt || current.lastReportedAt || !current.reportHistoryComplete
        ? "UNKNOWN" : "AWAITING_REPORT");
}

export async function verifiedDeployment(client, deployment) {
    try {
        const config = deployment();
        await assertDeployment(client, config);
        return config;
    } catch (error) {
        if (!(error instanceof NpepError) || error.code !== "TEMPORARILY_UNAVAILABLE") throw error;
        return null;
    }
}

async function readTerm(client, scope, term, deployment, now, includeCourseGroupIds = false) {
    const args = {...scope, termId: term.id};
    const [teaching, staff, bindings] = await Promise.all([
        getTeachingRelationshipOverview(args, client),
        getStaffResponsibilityOverview(args, client),
        client.classroomScreenBinding.findMany({
            where: {schoolId: scope.schoolId, administrativeClass: {termId: term.id, type: "ADMIN_CLASS", isActive: true}},
            select: {id: true, administrativeClassId: true, name: true, isActive: true, loginCode: true, deviceFingerprint: true, activatedAt: true,
                schoolId: true, tokenHash: true, npepPairingRevision: true, auditLogs: latestNativeLogin,
                lastHeartbeatAt: true, runtimeStatus: true, npepPrepared: true, npepPairingEnabled: true, npepBindingRevision: true,
                credentialVersion: true, webLoginCredentialVersion: true, heartbeatBindingRevision: true, heartbeatCredentialVersion: true},
            orderBy: [{name: "asc"}, {id: "asc"}],
        }),
    ]);

    const activeClasses = teaching.administrativeClasses.filter(item => item.isActive);
    const screenRows = bindings.filter(binding => binding.isActive);
    const nativeScope = term.status === "ACTIVE" && screenRows.length > 0;
    const [config, nativeDevices] = nativeScope ? await Promise.all([
        verifiedDeployment(client, deployment),
        client.npepDevice.findMany({
            where: {schoolId: scope.schoolId, screenBindingId: {in: screenRows.map(binding => binding.id)}},
            select: {id: true, screenBindingId: true, administrativeClassId: true, serverInstanceId: true, deploymentEpoch: true,
                state: true, bindingRevision: true, credentialExpiresAt: true, reportHistoryComplete: true,
                lastSequence: true, lastSeenAt: true, lastReportedAt: true, status: true},
            orderBy: [{createdAt: "desc"}, {id: "desc"}],
        }),
    ]) : [null, []];
    const groupedBindings = Map.groupBy(bindings, screen => screen.administrativeClassId);
    const groupedDevices = Map.groupBy(nativeDevices, device => device.screenBindingId);
    const diagnostics = [
        ...teaching.diagnostics.map(item => normalizeDiagnostic("TEACHING", item)),
        ...staff.diagnostics.map(item => normalizeDiagnostic("RESPONSIBILITY", item)),
    ];
    const screens = [];
    for (const room of activeClasses) {
        const all = groupedBindings.get(room.id) ?? [];
        const active = all.filter(binding => binding.isActive);
        const sharedNames = Map.groupBy(active, binding => binding.name);
        if (!active.length) {
            if (all.length) diagnostics.push(diagnostic("SCREEN", "WARNING", "ADMIN_CLASS_SCREEN_INACTIVE",
                `${room.name}只有已停用的大屏记录，请核对原绑定。`,
                {workspaceId: room.id, workspaceName: room.name, targetTab: "screens", action: "OPEN_WEB"}));
            else diagnostics.push(diagnostic("SCREEN", "WARNING", "ADMIN_CLASS_WITHOUT_SCREEN", `${room.name}尚未登记班级大屏。`,
                {workspaceId: room.id, workspaceName: room.name, targetTab: "screens", action: "PREPARE_SCREEN"}));
        }
        for (const binding of active) {
            const browser = browserObservation(binding, now);
            const devices = groupedDevices.get(binding.id) ?? [];
            const native = term.status === "ACTIVE" ? nativeObservation(binding, devices, config, now) : noObservation("NOT_APPLICABLE");
            const screenName = sharedNames.get(binding.name).length > 1 ? `${binding.name}（编号 ${binding.id}）` : binding.name;
            const screen = {classId: room.id, className: room.name, screenId: binding.id, screenName, browser, native,
                nativeScreenLoginAt: currentNativeLogin(binding)};
            screens.push(screen);
            appendScreenDiagnostics(diagnostics, screen, binding.runtimeStatus);
        }
    }

    const assignedAccountIds = new Set([...activeClasses, ...teaching.courseGroups.filter(group => group.isActive)]
        .flatMap(workspace => workspace.assignments.map(assignment => assignment.accountId)));
    for (const account of teaching.teacherAccounts.filter(item => assignedAccountIds.has(item.id))) {
        const title = account.name || account.localUsername || "教师账号";
        const details = {accountId: account.id, targetTab: "accounts", action: "OPEN_WEB"};
        if (account.localDisabled) diagnostics.push(diagnostic("ACCOUNT", "ERROR", "DISABLED_ACCOUNT_HAS_ASSIGNMENT",
            `${title}已停用，但仍有任课关系`, details));
        else if (account.localUsername && !account.lastLoginAt) diagnostics.push(diagnostic("ACCOUNT", "WARNING", "LOCAL_ACCOUNT_NEVER_LOGGED_IN",
            `${title}已有任课安排，但从未登录`, details));
    }
    if (!teaching.grades.length) diagnostics.push(diagnostic("TERM", "ERROR", "TERM_WITHOUT_GRADE", "本学期尚未配置年级",
        {targetTab: "organization", action: "CREATE_GRADE"}));
    if (!activeClasses.length) diagnostics.push(diagnostic("TERM", "ERROR", "TERM_WITHOUT_ADMIN_CLASS", "本学期暂无启用的行政班",
        {targetTab: "structure", action: "CREATE_CLASS"}));
    const errors = diagnostics.filter(item => item.severity === "ERROR").length;
    const warnings = diagnostics.filter(item => item.severity === "WARNING").length;
    return {
        school: staff.school, term, screens, diagnostics: sortDiagnostics(diagnostics), generatedAt: now,
        ...(includeCourseGroupIds ? {courseGroupIds: teaching.courseGroups.filter(item => item.isActive).map(item => item.id),
            workspaceGrades: new Map([...activeClasses, ...teaching.courseGroups].map(row => [row.id, row.gradeId]))} : {}),
        summary: {
            grades: teaching.grades.length, administrativeClasses: activeClasses.length,
            courseGroups: teaching.courseGroups.filter(item => item.isActive).length,
            teachers: assignedAccountIds.size, teachingAssignments: teaching.summary.teachingAssignments, screens: screens.length,
            activatedScreens: screenRows.filter(item => item.activatedAt).length,
            browserScreens: screens.filter(item => item.browser.state !== "NOT_APPLICABLE").length,
            onlineScreens: screens.filter(item => item.browser.state === "ONLINE").length,
            attentionScreens: screens.filter(item => ["OFFLINE", "DEGRADED"].includes(item.browser.state)).length,
            errors, warnings, healthy: errors === 0 && warnings === 0,
        },
    };
}

const browserIssues = {
    AWAITING_LOGIN: ["SCREEN_NOT_ACTIVATED", "网页大屏等待首次登录"],
    AWAITING_HEARTBEAT: ["SCREEN_WEB_AWAITING_HEARTBEAT", "网页大屏已接入，等待值守心跳"],
    OFFLINE: ["SCREEN_OFFLINE", "网页大屏近期未收到值守心跳"],
    DEGRADED: ["SCREEN_DEGRADED", "网页大屏心跳显示运行异常"],
    UNKNOWN: ["SCREEN_WEB_NEEDS_VERIFICATION", "网页大屏值守证据不足，待核对"],
};
const nativeIssues = {
    AWAITING_PAIRING: ["SCREEN_AWAITING_PAIRING", "等待现场接入 NPEduTools"],
    AWAITING_REPORT: ["SCREEN_AWAITING_REPORT", "NPEduTools 已配对，等待首次有效上报"],
    REPAIR_REQUIRED: ["SCREEN_REPAIR_REQUIRED", "原 NPEduTools 配对授权已失效，请到教室重新配对"],
    UNKNOWN: ["SCREEN_NEEDS_VERIFICATION", "NPEduTools 上报或配对状态待核对"],
};

function appendScreenDiagnostics(diagnostics, screen, runtimeStatus) {
    const {screenId, screenName, classId, className, browser, native} = screen;
    const details = {screenId, screenName, workspaceId: classId, workspaceName: className, targetTab: "screens"};
    if (browserIssues[browser.state]) {
        const [code, message] = browserIssues[browser.state];
        diagnostics.push(diagnostic("SCREEN", "WARNING", code, `${className} · ${screenName}：${message}`,
            {...details, action: "OPEN_WEB", lastReportedAt: browser.lastReportedAt, lastHeartbeatAt: browser.lastReportedAt,
                ...(browser.state === "DEGRADED" ? {runtimeStatus} : {})}));
    }
    if (nativeIssues[native.state]) {
        const [code, message] = nativeIssues[native.state];
        diagnostics.push(diagnostic("SCREEN", "WARNING", code, `${className} · ${screenName}：${message}`,
            {...details, action: "OPEN_SCREEN", lastReportedAt: native.lastReportedAt}));
    }
}

// The web contract and archived-term review continue to use the existing endpoint.
export async function getSchoolManagementOverview({managerAccountId, schoolId, termId, deployment = readDeployment}, existingClient = null) {
    const read = async client => {
        await assertSchoolManager(managerAccountId, schoolId, client);
        const term = await client.academicTerm.findFirst({where: {schoolId, ...(termId ? {id: termId} : {status: "ACTIVE"})}});
        if (!term) throw authorizationError("学校尚无可用学期", "TERM_NOT_FOUND", 404);
        return readTerm(client, {managerAccountId, schoolId}, term, deployment, new Date());
    };
    return existingClient ? read(existingClient) : prisma.$transaction(read, {isolationLevel: "RepeatableRead", timeout: 15000});
}

export async function getCurrentSchoolManagementOverview({managerAccountId, schoolId, staffActions = false, staffReview = false,
    teacherAccountActions = false, managementAccountActions = false, courseGroupActions = false, termPreparation = false,
    screenPlacement = false, screenDuty = false, structureActions = false, teacherAccessActions = false, deployment = readDeployment}) {
    return prisma.$transaction(async client => {
        await assertSchoolManager(managerAccountId, schoolId, client);
        const [school, term] = await Promise.all([
            client.school.findUniqueOrThrow({where: {id: schoolId}, select: {id: true, name: true}}),
            client.academicTerm.findFirst({where: {schoolId, status: "ACTIVE"}}),
        ]);
        const generatedAt = new Date(), adminUrl = schoolManagementAdminUrl();
        if (!term) return {school, term: null, counts: {grades: 0, administrativeClasses: 0, screens: 0}, screens: [],
            tasks: [diagnostic("TERM", "ERROR", "NO_ACTIVE_TERM", termPreparation ? "学校当前没有启用学期，可在学期管理核对草稿和初始化入口。" :
                "学校当前没有启用学期。请在网页学校管理的「学期」核对。",
                {targetTab: "terms", action: termPreparation ? "OPEN_TERM_PREPARATION" : "OPEN_WEB"})], generatedAt, adminUrl};
        const result = await readTerm(client, {managerAccountId, schoolId}, term, deployment, generatedAt, true);
        const {grades, administrativeClasses, screens} = result.summary;
        const tasks = await overviewTasks(client, result, {staffActions, staffReview, teacherAccountActions, managementAccountActions,
            courseGroupActions, screenDuty, structureActions, teacherAccessActions});
        if (screenDuty) for (const screen of result.screens.filter(row => !row.nativeScreenLoginAt && row.browser.state === "NOT_APPLICABLE")) {
            const {classId, className, screenId, screenName} = screen;
            tasks.push(diagnostic("SCREEN", "WARNING", "SCREEN_WEB_ACCOUNT_REQUIRED",
                `${className} · ${screenName}：网页账号待配置`,
                {classId, screenId, action: "OPEN_SCREEN_DUTY", targetTab: "screens"}));
        }
        if (termPreparation) {
            for (const row of await retainedTermScreens(client, schoolId, term.id)) {
                tasks.push(diagnostic("SCREEN", "WARNING", "TERM_SCREEN_RETAINED_ORIGINAL",
                    `${row.name}（${row.bindingId}）仍在 ${row.fromClass.termName} · ${row.fromClass.name}，请选择新学期对应班级。`,
                    {screenId: row.bindingId, sourceTermId: row.fromClass.termId, targetTab: "screens",
                        action: screenPlacement ? "OPEN_TERM_SCREEN_PLACEMENT" : "OPEN_WEB"}));
            }
        }
        return {school, term: {id: term.id, name: term.name}, counts: {grades, administrativeClasses, screens},
            metrics: overviewMetrics(result.summary),
            screens: result.screens, tasks, generatedAt, adminUrl};
    }, {isolationLevel: "RepeatableRead", timeout: 15000});
}

export async function getScopedSchoolManagementOverview({managerAccountId, schoolId, termId, deployment = readDeployment}) {
    return prisma.$transaction(async client => {
        await assertSchoolManager(managerAccountId, schoolId, client);
        const select = {id: true, name: true, status: true};
        const [term, activeTerm] = await Promise.all([
            termId && client.academicTerm.findFirst({where: {schoolId, id: termId}, select}),
            client.academicTerm.findFirst({where: {schoolId, status: "ACTIVE"}, select}),
        ]);
        if (!term) throw authorizationError("所选学期已不可用", "TERM_NOT_FOUND", 404);
        const generatedAt = new Date();
        const result = await readTerm(client, {managerAccountId, schoolId}, term, deployment, generatedAt, true);
        const {grades, administrativeClasses, screens} = result.summary;
        const tasks = await overviewTasks(client, result, {staffReview: true, teacherAccountActions: true, courseGroupActions: true, scoped: true});
        return {school: {id: result.school.id, name: result.school.name}, term, activeTerm, counts: {grades, administrativeClasses, screens},
            metrics: overviewMetrics(result.summary),
            tasks, screens: result.screens, generatedAt, adminUrl: schoolManagementAdminUrl(), scoped: true};
    }, {isolationLevel: "RepeatableRead", timeout: 15000});
}

function overviewMetrics({courseGroups, teachers, onlineScreens, browserScreens, errors, warnings}) {
    return {courseGroups, teachers, onlineScreens, browserScreens, errors, warnings};
}

async function overviewTasks(client, result, options) {
    const accountIds = options.teacherAccountActions ? [...new Set(result.diagnostics.filter(item => item.source === "ACCOUNT")
        .map(item => item.accountId).filter(Boolean))] : [];
    const accounts = accountIds.length ? await client.account.findMany({where: {...teacherScope(result.school), id: {in: accountIds}},
        select: {id: true, providerId: true, localUsername: true}}) : [];
    const managedIds = new Set(accounts.filter(account => account.providerId === localProviderId(result.school.code, account.localUsername))
        .map(account => account.id));
    const groups = new Set(result.courseGroupIds);
    return result.diagnostics.map(item => {
        const group = groups.has(item.workspaceId);
        const gradeId = item.gradeId ?? (options.scoped || options.structureActions ? result.workspaceGrades.get(item.workspaceId) : undefined);
        return {code: item.code, source: item.source, severity: item.severity, message: item.message,
            action: taskAction(item, options, group, managedIds, gradeId),
            classId: item.administrativeClassId ?? (group ? undefined : item.workspaceId),
            ...(options.courseGroupActions && group ? {courseGroupId: item.workspaceId} : {}),
            gradeId,
            accountId: item.accountId, subjectId: item.subjectId, screenId: item.screenId,
            targetTab: item.targetTab, lastReportedAt: item.lastReportedAt};
    });
}

function taskAction(item, options, group, managedIds, gradeId) {
    if (options.scoped && item.source === "SCREEN") return "INSPECT";
    if (options.teacherAccessActions && (options.courseGroupActions || !group) && item.code === "TEACHER_ACCESS_MISSING" &&
        item.workspaceId && item.subjectId && item.accountId) return "OPEN_TEACHER_ACCESS";
    if (options.structureActions && gradeId && (options.courseGroupActions || !group) && item.workspaceId && item.subjectId &&
        ["TEACHING_ASSIGNMENT_SUBJECT_CONFLICT", "MULTIPLE_PRIMARY_TEACHERS", "DISABLED_TEACHER_ASSIGNED"].includes(item.code))
        return "OPEN_TERM_TEACHING";
    if (item.code === "ADMIN_CLASS_SUBJECT_WITHOUT_TEACHER" ||
        options.scoped && !group && item.code === "MULTIPLE_PRIMARY_TEACHERS") return "OPEN_TEACHING";
    if (options.screenDuty && item.source === "SCREEN" && item.screenId && item.action === "OPEN_WEB") return "OPEN_SCREEN_DUTY";
    if (options.courseGroupActions && (item.code === "WALKING_SUBJECT_WITHOUT_GROUP" ||
        group && ["COURSE_GROUP_WITHOUT_SOURCE", "COURSE_GROUP_SOURCE_CONFLICT"].includes(item.code))) return "OPEN_COURSE_GROUP_SOURCE";
    if (options.courseGroupActions && group && ["COURSE_GROUP_WITHOUT_TEACHER", "MULTIPLE_PRIMARY_TEACHERS"].includes(item.code))
        return "OPEN_COURSE_GROUP_TEACHING";
    if (item.source === "ACCOUNT" && managedIds.has(item.accountId)) return "OPEN_TEACHER_ACCOUNT";
    if (options.managementAccountActions && item.source === "ACCOUNT" && item.accountId) return "OPEN_MANAGEMENT_ACCOUNT";
    if (options.staffReview && item.source === "RESPONSIBILITY") return "OPEN_STAFF_REVIEW";
    if (options.staffActions && item.source === "RESPONSIBILITY" && item.administrativeClassId) return "OPEN_CLASS_RESPONSIBILITY";
    if (options.staffActions && item.source === "RESPONSIBILITY" && item.gradeId) return "OPEN_GRADE_RESPONSIBILITY";
    if (options.scoped && item.source === "TEACHING" && item.workspaceId && item.subjectId && [
        "TEACHING_ASSIGNMENT_SUBJECT_CONFLICT", "DISABLED_TEACHER_ASSIGNED", "TEACHER_ACCESS_MISSING",
    ].includes(item.code)) return "OPEN_TERM_TEACHING";
    if (options.scoped && item.action === "OPEN_WEB") return "INSPECT";
    return item.action;
}
