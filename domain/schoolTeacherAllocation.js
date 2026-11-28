import {normalizeLocalUsername, TEACHER_AUTH_MODES, validateLocalUsername} from "./localAccount.js";
import {normalizeWorkspaceCode, validateWorkspaceCode} from "./academicStructureManagement.js";
import {normalizeAssignmentEmail} from "./workspaceAssignmentImport.js";

export const allocationRoles = ["VIEWER", "ASSISTANT", "TEACHER"];
export const allocationTermStatuses = ["DRAFT", "ACTIVE"];
const clean = value => typeof value === "string" ? value.trim() : "";
export const validAllocationEmail = value => typeof value === "string" && value.length <= 191 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

export function normalizeTeacherAllocation(input) {
    const issues = [];
    const issue = (path, message) => issues.push({path, message});
    const mode = clean(input?.mode);
    if (!TEACHER_AUTH_MODES.has(mode)) issue("mode", "请先重新读取学校登录方式。");
    const termId = clean(input?.termId) || null, termStatus = clean(input?.termStatus) || null;
    const gradeId = clean(input?.gradeId) || null;
    const archivedCorrection = input?.archivedCorrection === true;
    const scope = {mode, termId, termStatus, gradeId, ...(archivedCorrection ? {archivedCorrection} : {})};
    if (termId && (termId.length > 191 || (archivedCorrection ? termStatus !== "ARCHIVED" : !allocationTermStatuses.includes(termStatus))) ||
        archivedCorrection && (!termId || !gradeId) ||
        !termId && (termStatus || gradeId) || gradeId?.length > 191)
        issue("termId", "目标学期或年级无效。");
    const source = input?.teachers;
    if (!Array.isArray(source) || source.length === 0 || source.length > 200) {
        issue("teachers", "每次填写 1 至 200 位教师。");
        return {draft: {...scope, teachers: []}, pins: [], issues};
    }
    const pins = [];
    const teachers = source.map((row, i) => {
        const path = "teachers[" + i + "]";
        const username = normalizeLocalUsername(row?.username) || null, email = normalizeAssignmentEmail(row?.email) || null;
        const accountId = clean(row?.accountId) || null, name = clean(row?.name) || null;
        pins.push(!archivedCorrection && mode === "LOCAL_PIN" && typeof row?.pin === "string" && row.pin.length > 0 ? row.pin : null);
        if (accountId?.length > 191 || name?.length > 64) issue(path, "教师身份或名称长度无效。");
        if (archivedCorrection) {
            if (!accountId || username || email || row?.pin != null)
                issue(path + ".accountId", "请明确选择本校已有普通教师。此处不受理新账号、邮箱邀请或 PIN。");
        } else if (mode === "OAUTH_EMAIL") {
            if (username || email && !validAllocationEmail(email)) issue(path + ".email", "请输入有效的教师邮箱。");
        } else if (email || !accountId && !validateLocalUsername(username) || username && !validateLocalUsername(username))
            issue(path + ".username", "短账号需为 2 至 32 位，以字母或数字开头。");
        const access = Array.isArray(row?.access ?? []) && (row?.access?.length ?? 0) <= 100 ? row?.access ?? [] : null;
        if (access === null) issue(path + ".access", "每位教师最多分配 100 个教学空间。");
        if (archivedCorrection && !access?.length) issue(path + ".access", "请至少选择一个已归档学期的教学空间。");
        return {username, email, accountId, name, confirmSameName: row?.confirmSameName === true,
            access: (access ?? []).map((item, j) => {
                const at = path + ".access[" + j + "]";
                const workspaceId = clean(item?.workspaceId) || null, invitationId = clean(item?.invitationId) || null;
                const workspaceCode = normalizeWorkspaceCode(item?.workspaceCode) || null;
                const operation = clean(item?.operation), role = clean(item?.role) || null;
                if (!termId || !workspaceId && !validateWorkspaceCode(workspaceCode) ||
                    workspaceId?.length > 191 || invitationId?.length > 191)
                    issue(at + ".workspaceId", "请选择目标学期和有效的教学空间。");
                if (!["SET", "REMOVE", "REVOKE"].includes(operation) || operation === "SET" && !allocationRoles.includes(role) ||
                    operation === "REVOKE" && !invitationId || operation !== "REVOKE" && invitationId)
                    issue(at + ".role", "请选择教师、助教、只读，或指定的移除/撤回操作。");
                if (archivedCorrection && (!workspaceId || !["SET", "REMOVE"].includes(operation) || invitationId))
                    issue(at + ".workspaceId", "请按编号选择所选年级的教学空间，并单独处理直接访问。");
                return {workspaceId, workspaceCode, invitationId, operation, role, confirmReduction: item?.confirmReduction === true};
            })};
    });
    if (teachers.reduce((sum, row) => sum + row.access.length, 0) > 1500)
        issue("teachers", "每批最多操作 1500 项访问关系。");
    return {draft: {...scope, teachers}, pins, issues};
}
