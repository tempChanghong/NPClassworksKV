import {activationHash as hash} from "./academicTermTransitionService.js";
import {localProviderId, validateLocalUsername, validateTeacherPin} from "../domain/localAccount.js";
import {allocationRoles, validAllocationEmail} from "../domain/schoolTeacherAllocation.js";
import {allocationDutyImpact, archivedAllocationAccount, localAllocationAccount, privilegedAllocationAccount} from "./schoolTeacherAllocationRead.js";
import {trustedWorkspaceEmail} from "./workspaceInvitationClaimService.js";

export const allocationRoleLabel = value => ({VIEWER: "只读", ASSISTANT: "助教", TEACHER: "教师", OWNER: "所有者"})[value] ?? null;

export function planTeacherAllocation(context, parsed, accounts, emailAccounts, relations) {
    const {school, term, grade, workspaces} = context;
    const {draft, pins, issues} = parsed;
    const changes = [], evidence = [], people = [];
    const seen = new Set();
    const byAccount = new Map(accounts.map(row => [row.id, row]));
    const byUsername = new Map(accounts.filter(row => row.localUsername != null).map(row => [row.providerId, row]));
    const byWorkspaceId = new Map(workspaces.map(row => [row.id, row]));
    const byWorkspaceCode = new Map(workspaces.map(row => [row.code, row]));
    const memberAt = new Map(relations.members.map(row => [row.workspaceId + ":" + row.accountId, row]));
    const invitationAt = new Map(relations.invitations.map(row => [row.workspaceId + ":" + row.normalizedEmail, row]));
    const observe = (key, value) => evidence.push({key, version: hash(value)});
    observe("scope", [school.id, school.teacherAuthMode, school.allowOAuthTeacherLogin, term, grade]);
    function change(key, path, action, teacher, room, current, after, message = null) {
        changes.push({key, path, action, teacher, workspaceId: room?.id ?? null, workspace: room?.name ?? null, current, after, message});
    }
    const block = (key, path, teacher, message, room = null, current = null, after = null) =>
        change(key, path, "BLOCK", teacher, room, current, after, message);
    for (const [index, issue] of issues.entries()) block("issue:" + index, issue.path, "表格输入", issue.message);
    const emailMode = draft.mode === "OAUTH_EMAIL";
    if (!issues.length) draft.teachers.forEach((person, index) => {
        const path = "teachers[" + index + "]", key = "teacher:" + index;
        const label = person.name ?? person.email ?? person.username ?? "第 " + (index + 1) + " 位教师";
        const usedIdentity = draft.archivedCorrection ? ".accountId" : emailMode ? ".email" : ".username";
        const selected = person.accountId ? byAccount.get(person.accountId) : null;
        if (person.accountId && !selected) {
            block(key, path + usedIdentity, label, "原账号已不在本校教师目录。请重新搜索选择。");
            return;
        }
        let account, username = null, email = null, create = false;
        if (draft.archivedCorrection) {
            if (!selected || !archivedAllocationAccount(selected, school)) {
                block(key, path + usedIdentity, label, "请选择本校原有普通教师。管理账号从原入口办理。");
                return;
            }
            account = selected;
            username = selected.localUsername;
            email = selected.email;
        } else if (emailMode) {
            email = person.email ?? trustedWorkspaceEmail(selected);
            if (!validAllocationEmail(email) || selected && trustedWorkspaceEmail(selected) !== email) {
                block(key, path + ".email", label, "请提供已核对的教师邮箱。所选账号须有相同的可信邮箱。");
                return;
            }
            const candidates = emailAccounts.get(email) ?? [];
            observe(key + ":email", candidates.map(row => [row.id, trustedWorkspaceEmail(row), row.localDisabled]));
            if (candidates.length > 1) {
                block(key, path + ".email", label, "该邮箱对应多个账号，请在学校原入口核对身份后再分配。");
                return;
            }
            account = candidates[0];
            if (account && trustedWorkspaceEmail(account) !== email) {
                // Existing unverified profiles cannot receive access. Keep using an invitation to await verified sign-in.
                account = null;
            }
            if (!person.access.length) {
                block(key, path + ".access", label, "邮箱模式使用已有账号或待认领邀请，请至少选择一个教学空间。");
                return;
            }
        } else {
            username = person.username ?? selected?.localUsername ?? null;
            if (!validateLocalUsername(username)) {
                block(key, path + ".username", label, "请输入本校普通教师短账号。");
                return;
            }
            account = byUsername.get(localProviderId(school.code, username));
            if (account && !localAllocationAccount(account, school)) {
                block(key, path + ".username", label, "此短账号已有身份，请在原教师或管理员账号入口核对。");
                return;
            }
            if (!account && !person.accountId) {
                if (!person.name) {
                    block(key, path + ".name", label, "新建本地教师需要姓名。");
                    return;
                }
                if (draft.mode === "LOCAL_PIN" && !validateTeacherPin(pins[index])) {
                    block(key, path + ".pin", label, "新教师使用 4 至 8 位数字个人 PIN。");
                    return;
                }
                const sameName = accounts.filter(row => (row.name ?? row.localUsername) === person.name);
                observe(key + ":same-name", sameName.map(row => [row.id, row.name, row.localUsername]));
                if (sameName.length && !person.confirmSameName) {
                    block(key, path + ".confirmSameName", label, "已有同名异号教师，请选择原账号，或明确核对这是另一位教师。", null,
                        sameName.map(row => row.localUsername).filter(Boolean).join("、"), username);
                    return;
                }
                create = true;
            }
        }
        const identity = account?.id ?? username ?? email;
        observe(key, account ? [account.id, account.name, account.localUsername, account.email, account.provider,
            account.localDisabled, account.tokenVersion, [...account.schoolMemberships].sort((a, b) => a.schoolId.localeCompare(b.schoolId))] : null);
        if (person.accountId && account?.id !== person.accountId) {
            block(key, path + usedIdentity, label, "已选账号与表内身份不一致，请重新核对。");
            return;
        }
        if (seen.has(identity)) {
            block(key, path + usedIdentity, label, "表内教师身份重复，请将同一教师的访问关系合并到一行。");
            return;
        }
        seen.add(identity);
        if (account?.localDisabled || account && privilegedAllocationAccount(account, school)) {
            block(key, path + usedIdentity, label, account.localDisabled ?
                "该账号已停用，请先到教师账号目录核对并恢复。" : "该身份属于管理员或所有者，请走原管理入口。");
            return;
        }
        if (account && person.name && person.name !== (account.name ?? account.localUsername ?? account.email)) {
            block(key, path + ".name", label, "所填姓名与服务器原账号不一致。请选择原账号或更正身份。",
                null, account.name ?? account.localUsername, person.name);
            return;
        }
        const name = account?.name ?? person.name ?? username ?? email;
        change(key, path, create ? "ADD" : "KEEP", name, null, account ? "已有账号" : null,
            create ? "新建普通学校教师" : account ? "沿用原账号" : "按可信邮箱等待认领",
            account && pins[index] ? "此账号已有凭据，表中旧 PIN 已忽略。原会话、锁定状态和凭据都保留。" :
                create ? "学校级账号；访问只按下列明确列出的教学空间处理。" : null);
        const planned = {index, account, username, email, name, create, access: []};
        people.push(planned);
        const roomIds = new Set();
        person.access.forEach((entry, j) => {
            const rowPath = path + ".access[" + j + "]", rowKey = key + ":access:" + j;
            const room = entry.workspaceId ? byWorkspaceId.get(entry.workspaceId) : byWorkspaceCode.get(entry.workspaceCode);
            if (!room || entry.workspaceCode && room.code !== entry.workspaceCode) {
                block(rowKey, rowPath + ".workspaceId", name, "该班不属于所选学校、学期与年级，或已停用。");
                return;
            }
            if (roomIds.has(room.id)) {
                block(rowKey, rowPath + ".workspaceId", name, "同一教师在同一教学空间只能有一项操作。", room);
                return;
            }
            roomIds.add(room.id);
            const existing = account ? memberAt.get(room.id + ":" + account.id) : null;
            const invitation = email ? invitationAt.get(room.id + ":" + email.trim().toLowerCase()) : null;
            const duty = account ? allocationDutyImpact(relations.duties, room, account.id) : {level: null, sources: []};
            const teaching = relations.teaching.filter(row => row.accountId === account?.id && row.workspaceId === room.id);
            observe(rowKey, [room, existing ?? null, invitation ?? null, duty, teaching]);
            const current = allocationRoleLabel(existing?.role) ??
                (!draft.archivedCorrection && invitation && !invitation.claimedAt ? "待认领 · " + allocationRoleLabel(invitation.role) : null);
            const dutyText = duty.level ? "仍由职责获得" + allocationRoleLabel(duty.level) + "访问：" + duty.sources.map(row =>
                row.targetName + (row.type === "GRADE" ? (row.position === "DEPUTY" ? "副组长" : "年级组长") :
                    (row.position === "CO_HEAD_TEACHER" ? "协同班主任" : "班主任"))).join("、") + "。" : "";
            const accessMessage = dutyText + (teaching.length ? "保留现有任课记录（" +
                teaching.map(row => row.subject.name).join("、") + "）。" : "") +
                (draft.archivedCorrection && invitation && !invitation.claimedAt ?
                    "同邮箱的待认领邀请保留。归档期间不能认领；学期转回草稿或启用后，满足身份核验及学校登录条件的账号可能通过邀请重新取得访问。" : "");
            if (existing?.role === "OWNER" || !draft.archivedCorrection && invitation?.role === "OWNER") {
                block(rowKey, rowPath + ".role", name, "此处有所有者角色，请通过原管理入口办理。", room, current);
                return;
            }
            if (entry.operation === "REVOKE") {
                if (!emailMode || invitation?.id !== entry.invitationId || invitation.claimedAt) {
                    block(rowKey, rowPath + ".role", name, "原邀请已认领、已撤回或变更，请刷新核对。", room, current);
                    return;
                }
                change(rowKey, rowPath, "REMOVE", name, room, "待认领 · " + allocationRoleLabel(invitation.role), "撤回指定邀请", accessMessage);
                planned.access.push({room, entry, state: "REVOKED", invitation, write: true});
                return;
            }
            if (entry.operation === "REMOVE") {
                if (!account) {
                    block(rowKey, rowPath + ".role", name, "移除成员需先选中已有账号。待认领邀请可单独撤回。", room, current);
                    return;
                }
                if (!draft.archivedCorrection && existing && invitation && !invitation.claimedAt) {
                    block(rowKey, rowPath + ".role", name, "同一空间仍有此邮箱的待认领邀请。请先撤回该邀请，再移除直接访问。", room,
                        current + " · 另有待认领邀请", "无直接成员权限");
                    return;
                }
                change(rowKey, rowPath, existing ? "REMOVE" : "KEEP", name, room, current,
                    "无直接成员权限", accessMessage || "从该空间移除直接访问。");
                planned.access.push({room, entry, state: "REMOVED", existing, write: !!existing});
                return;
            }
            const previous = existing?.role ?? (!draft.archivedCorrection && invitation && !invitation.claimedAt ? invitation.role : null);
            if (allocationRoles.indexOf(previous) > allocationRoles.indexOf(entry.role) && !entry.confirmReduction) {
                block(rowKey, rowPath + ".confirmReduction", name, "请明确确认降低这个教学空间的角色。", room, current,
                    allocationRoleLabel(entry.role));
                return;
            }
            const pending = !account && !create;
            if (pending && invitation?.claimedAt) {
                block(rowKey, rowPath + ".email", name, "同一邮箱已有认领记录，请核对原账号后再分配。", room, current);
                return;
            }
            const consume = !draft.archivedCorrection && !pending && invitation && !invitation.claimedAt;
            const action = previous === entry.role && !consume ? "KEEP" : previous ? "CHANGE" : "ADD";
            change(rowKey, rowPath, action, name, room, current, (pending ? "待认领 · " : "") + allocationRoleLabel(entry.role),
                [consume && "已有可信账号，原邀请将完成。", accessMessage, pending && term?.status === "DRAFT" && "此访问属于草稿学期。"].filter(Boolean).join(" ") || null);
            planned.access.push({room, entry, state: pending ? "INVITED" : "MEMBER", invitation, consume, write: action !== "KEEP"});
        });
    });
    evidence.sort((a, b) => a.key.localeCompare(b.key));
    return {people, preview: {termId: draft.termId, termStatus: draft.termStatus, gradeId: draft.gradeId, mode: draft.mode,
        canApply: changes.every(row => row.action !== "BLOCK"), changes, evidence, version: hash([draft, evidence])}};
}
