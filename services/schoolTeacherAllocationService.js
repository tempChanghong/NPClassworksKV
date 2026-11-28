import {prisma} from "../utils/prisma.js";
import {normalizeTeacherAllocation} from "../domain/schoolTeacherAllocation.js";
import {organizationRequestId, organizationVersion} from "../domain/schoolOrganizationImport.js";
import {authorizationError, assertSchoolManager} from "./academicAuthorizationService.js";
import {activationHash, lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {insertTeacher} from "./schoolTeacherAccountsService.js";
import {lockWorkspaceEmails} from "./workspaceInvitationClaimService.js";
import {archivedAllocationAccount, authorizationCatalog, localAllocationAccount, lookupAllocationAccounts, privilegedAllocationAccount,
    publicAllocationAccount, readAllocationRelations} from "./schoolTeacherAllocationRead.js";
import {planTeacherAllocation} from "./schoolTeacherAllocationPlan.js";

const fail = (code, message, status = 409) => authorizationError(message, "TEACHER_ALLOCATION_" + code, status);
const readOptions = {isolationLevel: "RepeatableRead", timeout: 20000};

export function getTeacherAllocation({managerAccountId, schoolId, termId, gradeId, accountsOnly, archivedCorrection, targetedAccess}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const context = await authorizationCatalog(tx, schoolId, termId, gradeId, fail, {catalog: true, accountsOnly, archivedCorrection});
        const {accounts} = await lookupAllocationAccounts(tx, context, null, targetedAccess);
        const {school, terms, term, grade, grades, workspaces} = context;
        const relations = await readAllocationRelations(tx, context);
        return {schoolId, schoolCode: school.code, mode: school.teacherAuthMode, terms, termId: term?.id ?? null, gradeId: grade?.id ?? null, grades,
            ...(archivedCorrection ? {canRevokeArchivedInvitations: true} : {}),
            ...(targetedAccess ? {canManageTargetedAccess: true} : {}),
            accounts: accounts.map(row => ({...publicAllocationAccount(row), credentialVersion: row.tokenVersion, manageable: archivedCorrection ? archivedAllocationAccount(row, school) :
                !privilegedAllocationAccount(row, school) && (school.teacherAuthMode === "OAUTH_EMAIL" ? row.provider !== "school-local" : localAllocationAccount(row, school)),
            ...(targetedAccess ? {canRemoveDirectAccess: archivedAllocationAccount(row, school)} : {})})),
            workspaces: workspaces.map(row => ({...row, subjectName: row.subject?.name ?? null})), ...relations};
    }, readOptions);
}

async function observe(tx, schoolId, parsed, lock = false) {
    const {draft} = parsed;
    const context = await authorizationCatalog(tx, schoolId, draft.termId, draft.gradeId, fail, {archivedCorrection: draft.archivedCorrection});
    if (draft.mode !== context.school.teacherAuthMode)
        throw fail("MODE_CHANGED", "学校登录方式已变更，未执行原计划。请重新载入。");
    if (draft.termStatus !== (context.term?.status ?? null))
        throw fail("TERM_CHANGED", "原学期状态已变化，未执行原计划。请重新选择后预览。");
    let lockedAccounts;
    if (lock && draft.mode === "OAUTH_EMAIL" && !draft.archivedCorrection) {
        const preliminary = await lookupAllocationAccounts(tx, context, draft);
        const emails = [...preliminary.emailAccounts.keys(), ...draft.teachers.map(row => row.email).filter(Boolean)];
        lockedAccounts = new Map();
        // Also lock the address of locally selected existing identities which may have changed since preview.
        for (const row of preliminary.accounts)
            if (draft.teachers.some(person => person.accountId === row.id && !person.email)) {
                lockedAccounts.set(row.id, row.email);
                if (row.email) emails.push(row.email);
            }
        await lockWorkspaceEmails(tx, emails);
    }
    const {accounts, emailAccounts} = await lookupAllocationAccounts(tx, context, draft);
    if (lockedAccounts) {
        // A stored OAuth address can move during the first lookup. Require a fresh ID selection
        // rather than assigning to a different address if it changed after the lock was taken.
        for (const account of accounts)
            if (lockedAccounts.has(account.id) && lockedAccounts.get(account.id) !== account.email)
                throw fail("IDENTITY_CHANGED", "请刷新教师目录，并同时核对所选账号的邮箱。");
    }
    const ids = [...new Set([...accounts.map(row => row.id), ...[...emailAccounts.values()].flat().map(row => row.id)])];
    const relations = await readAllocationRelations(tx, context, ids);
    return {school: context.school, ...planTeacherAllocation(context, parsed, accounts, emailAccounts, relations)};
}

export function previewTeacherAllocation({managerAccountId, schoolId, input}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        return (await observe(tx, schoolId, normalizeTeacherAllocation(input))).preview;
    }, readOptions);
}

async function findReceipt(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", digest, result FROM "SchoolTeacherAllocationReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

export function getTeacherAllocationReceipt({managerAccountId, schoolId, requestId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const row = organizationRequestId(requestId) ? await findReceipt(tx, schoolId, requestId) : null;
        if (row?.actorId !== managerAccountId || row.result?.kind === "TARGETED_ACCESS")
            throw fail("RECEIPT_NOT_FOUND", "暂未找到本次分配回执。", 404);
        return row.result;
    }, readOptions);
}

async function applyTeacher(tx, school, person, pin, actorId) {
    const accountId = person.create ? await insertTeacher(tx, school, person.username, person.name, pin ?? undefined) : person.account?.id ?? null;
    const access = [];
    for (const row of person.access) {
        const workspaceId = row.room.id, role = row.entry.role;
        let invitationId = null;
        if (row.state === "MEMBER") {
            if (row.write) await tx.workspaceMember.upsert({where: {workspaceId_accountId: {workspaceId, accountId}},
                create: {workspaceId, accountId, role}, update: {role}});
            if (row.consume) {
                await tx.workspaceMemberInvite.updateMany({where: {id: row.invitation.id, claimedAt: null},
                    data: {claimedAt: new Date(), claimedByAccountId: accountId}});
            }
        } else if (row.state === "INVITED") {
            invitationId = row.invitation?.id ?? null;
            if (row.write) {
                const inserted = await tx.workspaceMemberInvite.upsert({where: {workspaceId_normalizedEmail: {workspaceId, normalizedEmail: person.email}},
                    create: {workspaceId, normalizedEmail: person.email, email: person.email, role, invitedByAccountId: actorId},
                    update: {role}, select: {id: true}});
                invitationId = inserted.id;
            }
        } else if (row.state === "REMOVED" && row.write) {
            await tx.workspaceMember.deleteMany({where: {workspaceId, accountId}});
        } else if (row.state === "REVOKED") {
            invitationId = row.invitation.id;
            const removed = await tx.workspaceMemberInvite.deleteMany({where: {workspaceId, id: invitationId, claimedAt: null}});
            if (removed.count !== 1) throw fail("INVITATION_CHANGED", "原邀请已发生变化，本次零写入，请重新核对。");
        }
        access.push({workspaceId, role, state: row.state, invitationId});
    }
    return {accountId, username: person.username, email: person.email, name: person.name, created: person.create, access};
}

export async function commitTeacherAllocation({managerAccountId, schoolId, actorToken, input}) {
    if (!organizationRequestId(input?.requestId) || !organizationVersion(input?.expectedVersion) ||
        !Array.isArray(input?.expectedEvidence) || input.expectedEvidence.length > 6000 ||
        !input.expectedEvidence.every(row => typeof row?.key === "string" && row.key.length <= 192 && organizationVersion(row.version)))
        throw fail("PREVIEW_REQUIRED", "请先核对服务器预览。", 422);
    const parsed = normalizeTeacherAllocation(input);
    const {draft, pins} = parsed;
    const requestId = input.requestId.toLowerCase();
    // PIN values are used only for fresh LOCAL_PIN accounts. They never participate in any fingerprint or receipt.
    const digest = activationHash([draft, input.expectedVersion]);
    try {
        return await prisma.$transaction(async tx => {
            await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
            const prior = await findReceipt(tx, schoolId, requestId);
            if (prior) {
                if (prior.actorId !== managerAccountId || prior.digest !== digest)
                    throw fail("REQUEST_CONFLICT", "该请求已被用在另一项分配。");
                return {state: "APPLIED", receipt: prior.result};
            }
            const {school, people, preview} = await observe(tx, schoolId, parsed, true);
            if (preview.version !== input.expectedVersion) {
                const priorEvidence = new Map(input.expectedEvidence.map(row => [row.key, row.version]));
                const currentKeys = new Set(preview.evidence.map(row => row.key));
                const changedKeys = preview.evidence.filter(row => priorEvidence.get(row.key) !== row.version).map(row => row.key);
                for (const key of priorEvidence.keys()) if (!currentKeys.has(key)) changedKeys.push(key);
                return {state: "STALE", preview, changedKeys};
            }
            if (!preview.canApply) return {state: "BLOCKED", preview};
            const teachers = [];
            for (const person of people) teachers.push(await applyTeacher(tx, school, person, pins[person.index], managerAccountId));
            const receipt = {requestId, termId: draft.termId, termStatus: draft.termStatus, gradeId: draft.gradeId, teachers};
            await tx.$executeRaw`INSERT INTO "SchoolTeacherAllocationReceipt" ("schoolId","requestId","actorId",result,digest)
                VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${JSON.stringify(receipt)}::jsonb, ${digest})`;
            if (input.requestPinDelivery === true && draft.mode === "LOCAL_PIN") {
                const ids = teachers.filter(row => row.created).map(row => row.accountId);
                const appliedPins = await tx.account.findMany({where: {id: {in: ids}}, select: {id: true, tokenVersion: true}});
                // This acknowledgement belongs only to the call that actually wrote the PINs.
                return {state: "APPLIED", receipt, appliedPins: appliedPins.map(row => ({accountId: row.id, version: row.tokenVersion}))};
            }
            return {state: "APPLIED", receipt};
        }, {...termActivationTransaction, timeout: 60000});
    } catch (error) {
        if (error.code === "P2002") throw fail("IDENTITY_CHANGED", "身份或访问刚被另一项操作更改。本次零写入，请重新预览。");
        throw error;
    }
}
