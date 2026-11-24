import {createHash} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {assertManagementWriteSession, assertOwnerTargetChange, lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {isSchoolLocalAccount, schoolAccountDirectoryScope} from "./schoolAccountPolicy.js";
import {hashLocalPin, revokeReplacedCredentialSessions, validateAccountName} from "./localAccountService.js";
import {localProviderId, normalizeLocalUsername, validateLocalUsername, validateTeacherPin} from "../domain/localAccount.js";
import {isSchoolManagementRole, managementLoginEvidence, setManagementAuthority} from "./schoolManagementAuthority.js";
import {writeAuditLog} from "./auditLogService.js";

const adminRoles = ["ADMIN","OWNER"];
const allRoles = [...adminRoles,"VIEWER","MANAGER"];
const supported = ["CREATE","ROLE","ENABLE","DISABLE","RESET_PIN","REMOVE"];
const id = /^[A-Za-z0-9_-]{1,191}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fingerprint = /^[a-f0-9]{64}$/;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (message, code, status = 409, details) => { throw authorizationError(message, code, status, details); };
const roleName = {OWNER:"学校所有者", ADMIN:"学校管理员", MANAGER:"学校 MANAGER", VIEWER:"普通学校成员"};

function normalize(input, commit) {
    const action = input?.action;
    const base = action === "CREATE" ? ["action","username","name","role"] : action === "ROLE" ? ["action","accountId","role"] : ["action","accountId"];
    const accepted = [...base, ...(commit ? ["requestId","expectedFingerprint","pin","requestCredentialDelivery"] : [])];
    if (!supported.includes(action) || Object.keys(input).some(key => !accepted.includes(key)))
        fail("请选择有效的账号操作", "INVALID_MANAGEMENT_ACCOUNT_ACTION", 400);
    if (commit && (typeof input.requestId !== "string" || !uuid.test(input.requestId) ||
        typeof input.expectedFingerprint !== "string" || !fingerprint.test(input.expectedFingerprint)))
        fail("请先核对操作影响", "MANAGEMENT_PREVIEW_REQUIRED", 428);
    if (action === "CREATE") {
        const username = normalizeLocalUsername(input.username);
        if (!validateLocalUsername(username) || !adminRoles.includes(input.role))
            fail("请检查短账号和管理角色", "INVALID_MANAGEMENT_ACCOUNT_TARGET", 400);
        return {action, username, name: validateAccountName(input.name), role: input.role};
    }
    if (typeof input.accountId !== "string" || !id.test(input.accountId) || action === "ROLE" && !allRoles.includes(input.role))
        fail("请选择确切的本校账号和新角色", "INVALID_MANAGEMENT_ACCOUNT_TARGET", 400);
    return {action, accountId: input.accountId, ...(action === "ROLE" ? {role: input.role} : {})};
}

function accountSummary(row, proof, school) {
    return {id: row.id, name: row.name ?? row.localUsername ?? row.email ?? row.id, username: row.localUsername,
        email: row.email, source: isSchoolLocalAccount(row, school) ? "LOCAL" : "OAUTH",
        role: row.schoolMemberships[0]?.role ?? null, disabled: row.localDisabled, lastLoginAt: row.lastLoginAt,
        managementLoginAt: proof?.verifiedAt ?? null, managementLoginMethod: proof?.method ?? null,
        awaitsManagementLogin: Boolean((proof?.ownerEpoch || proof?.adminEpoch) && !proof?.verifiedAt),
        currentWorkspaces: row.workspaceMemberships.map(({role, workspace}) => ({...workspace, role})),
        hasPersonalPin: isSchoolLocalAccount(row, school) && Boolean(row.localPasswordHash)};
}

export async function listSchoolManagementAccounts({managerAccountId, schoolId}) {
    return prisma.$transaction(async tx => {
        const manager = await lockSchoolManagement(tx, managerAccountId, schoolId);
        await assertManagementWriteSession(tx, managerAccountId);
        const school = await tx.school.findUniqueOrThrow({where: {id: schoolId}, select: {code:true}});
        const [rows, confirmed] = await Promise.all([
            tx.account.findMany({where: schoolAccountDirectoryScope(schoolId,school.code), select: {
                id:true, name:true, localUsername:true, email:true, provider:true, providerId:true,
                localDisabled:true, lastLoginAt:true, localPasswordHash:true,
                schoolMemberships: {where: {schoolId}, select: {role: true}},
                workspaceMemberships: {where: {workspace: {isActive: true, term: {schoolId, status: "ACTIVE"}}},
                    select: {role: true, workspace: {select: {id: true, name: true, code: true}}},
                    orderBy: [{workspace: {name: "asc"}}, {workspaceId: "asc"}]},
            },
                orderBy: [{name:"asc"},{id:"asc"}]}),
            managementLoginEvidence(tx, schoolId),
        ]);
        const evidence = new Map(confirmed.map(row => [row.accountId,row]));
        return {schoolId, schoolCode: school.code, actorId: managerAccountId, actorRole: manager.role,
            accounts: rows.filter(row => row.provider !== "school-local" || isSchoolLocalAccount(row,school))
                .map(row => accountSummary(row, evidence.get(row.id),school))};
    });
}

async function accountImpact(tx, accountId, schoolId) {
    const [spaces, teaching, classes, grades] = await Promise.all([
        tx.workspaceMember.findMany({where:{accountId,workspace:{term:{schoolId}}},select:{workspaceId:true,role:true},orderBy:{workspaceId:"asc"}}),
        tx.teachingAssignment.findMany({where:{accountId,isActive:true,workspace:{term:{schoolId}}},
            select:{id:true,position:true},orderBy:{id:"asc"}}),
        tx.administrativeClassLeadership.findMany({where:{accountId,isActive:true,administrativeClass:{term:{schoolId}}},
            select:{id:true,position:true},orderBy:{id:"asc"}}),
        tx.gradeLeadership.findMany({where:{accountId,isActive:true,grade:{term:{schoolId}}},
            select:{id:true,position:true},orderBy:{id:"asc"}}),
    ]);
    return {spaces, teaching, classes, grades};
}

async function prepare(tx, manager, schoolId, operation) {
    const school = await tx.school.findUniqueOrThrow({where:{id:schoolId},select:{id:true,code:true}});
    const {action} = operation;
    if (["CREATE","ROLE"].includes(action) && manager.role !== "OWNER")
        fail("只有学校所有者可以管理学校管理权", "SCHOOL_OWNER_REQUIRED", 403);
    if (action === "CREATE") {
        const existing = await tx.account.findUnique({where:{provider_providerId:{provider:"school-local",
            providerId:localProviderId(school.code,operation.username)}}});
        if (existing) fail("此短账号已存在，请打开原账号另行授权", "LOCAL_USERNAME_EXISTS", 409, {accountId:existing.id});
        return {school, target:null, originalRole:null, needsPin:true, title:"新建管理账号",
            consequences:[`${operation.name}（${operation.username}）将成为${roleName[operation.role]}。`,
                "新账号须用初始 PIN 重新登录。管理权允许查看全校自习照片。"],
            fingerprint:digest([school.id,school.code,manager.accountId,manager.role,operation])};
    }
    const target = await tx.account.findFirst({where:{id:operation.accountId,...schoolAccountDirectoryScope(schoolId,school.code)},
        include:{schoolMemberships:{where:{schoolId}}}});
    if (!target || target.provider === "school-local" && !isSchoolLocalAccount(target,school))
        fail("未找到该本校账号", "MANAGEMENT_ACCOUNT_NOT_FOUND", 404);
    const originalRole = target.schoolMemberships[0]?.role ?? null;
    const local = target.provider === "school-local", self = target.id === manager.accountId;
    const unavailable = action === "DISABLE" || action === "RESET_PIN";
    const nextRole = action === "ROLE" ? operation.role : action === "REMOVE" ? null : undefined;
    if (self && (unavailable || action === "REMOVE"))
        fail("本人改 PIN 须验证原 PIN。当前登录账号不可停用或注销", "CANNOT_DISABLE_SELF");
    if (!local && ["ENABLE","DISABLE","RESET_PIN"].includes(action))
        fail("此账号由 OAuth 登录，请办理本校角色或本校访问", "EXTERNAL_CREDENTIAL_UNMANAGED");
    if (action === "ROLE" && originalRole === nextRole ||
        action === "ENABLE" && !target.localDisabled || action === "DISABLE" && target.localDisabled)
        fail("该账号已经是所选状态，请刷新名册", "MANAGEMENT_ACCOUNT_UNCHANGED");
    if (action === "ROLE" && isSchoolManagementRole(nextRole) && target.localDisabled)
        fail("请先恢复该账号登录，再授予管理权", "MANAGEMENT_TARGET_DISABLED");
    let blocked = null;
    try {
        await assertOwnerTargetChange(tx,{manager,schoolId,accountId:target.id,nextRole,unavailable});
    } catch (error) {
        if (!["LAST_SCHOOL_OWNER","OWNER_SUCCESSOR_NOT_READY"].includes(error.code)) throw error;
        blocked = {code:error.code, message:error.message};
    }
    const protectedOwner = originalRole === "OWNER" && (unavailable || nextRole !== undefined && nextRole !== "OWNER");
    const [impact, owners] = await Promise.all([accountImpact(tx,target.id,schoolId),
        protectedOwner ? managementLoginEvidence(tx,schoolId) : []]);
    const consequences = [`${target.name ?? target.id} · ${target.localUsername ?? target.email ?? target.id} · ${roleName[originalRole] ?? "教学空间成员"}`];
    if (action === "ROLE") {
        consequences.push(`本校角色改为${roleName[nextRole]}。任课、岗位职责及直接班级关系保留。`);
        if (isSchoolManagementRole(nextRole) && (nextRole === "OWNER" || !isSchoolManagementRole(originalRole)))
            consequences.push(local ? "接任者须用自己的个人 PIN 重新登录。新增管理权包含查看全校自习照片。"
                : "接任者须在 Console 或网页重新完成 OAuth 登录。新增管理权包含查看全校自习照片。");
        if (isSchoolManagementRole(originalRole) && !isSchoolManagementRole(nextRole))
            consequences.push("本校管理及全校照片访问立即失效。独立教学权限仍按现有角色和登录方式生效。");
    } else if (action === "REMOVE") {
        consequences.push(`移除本校成员角色及 ${impact.spaces.length} 条直接教学空间关系。`,
            `保留 ${impact.teaching.length} 条有效任课、${impact.classes.length+impact.grades.length} 条有效岗位职责，以及历史与审计记录。`,
            local ? "本校本地登录会停用，现有会话退出。恢复后可继续按独立任课和职责办理。"
                : "其他学校的成员关系、OAuth 凭据与现有会话保留。本校的独立职责仍按原有规则生效。");
    } else if (action === "RESET_PIN") {
        consequences.push("保存后结束此本地账号的现有会话。临时 PIN 仅供本次明确交付。");
    } else {
        consequences.push(action === "ENABLE" ? "恢复登录，保留原学校角色和教学关系。"
            : "结束此本地账号的现有会话，保留原学校角色、任课和教学关系。");
    }
    if (protectedOwner && !blocked)
        consequences.push("已核对学校仍有其他可用的所有者。");
    if (blocked) consequences.push(blocked.message);
    const titles={ROLE:"确认学校角色变更",ENABLE:"恢复本地登录",DISABLE:"停用本地登录",RESET_PIN:"重置本地 PIN",REMOVE:"注销本校权限"};
    return {school,target,originalRole,blocked,needsPin:action === "RESET_PIN" ||
        local && action === "ROLE" && isSchoolManagementRole(nextRole) && !target.localPasswordHash,
        title:titles[action],consequences,fingerprint:digest([schoolId,manager.accountId,manager.role,operation,
            target.id,target.provider,target.name,target.localDisabled,target.tokenVersion,Boolean(target.localPasswordHash),
            originalRole,target.schoolMemberships[0]?.updatedAt,impact,
            owners.filter(row=>row.role==="OWNER").map(row=>[row.accountId,row.localDisabled,row.hasCredentials,
                row.ownerEpoch,Boolean(row.verifiedAt)])])};
}

export async function previewSchoolManagementAccount({managerAccountId,schoolId,input}) {
    const operation = normalize(input,false);
    return prisma.$transaction(async tx => {
        const manager = await lockSchoolManagement(tx,managerAccountId,schoolId);
        await assertManagementWriteSession(tx,managerAccountId);
        const value = await prepare(tx,manager,schoolId,operation);
        return {fingerprint:value.fingerprint,title:value.title,consequences:value.consequences,
            canConfirm:!value.blocked,blockedCode:value.blocked?.code ?? null,needsPin:value.needsPin};
    });
}

async function findReceipt(tx,schoolId,requestId) {
    const [receipt] = await tx.$queryRaw`SELECT "actorId",digest,result FROM "SchoolManagementAccountReceipt"
        WHERE "schoolId"=${schoolId} AND "requestId"=${requestId}::uuid`;
    return receipt;
}

function publicReceipt({requestId,accountId,action,role}) { return {requestId,accountId,action,role}; }

export async function findSchoolManagementAccountReceipt({managerAccountId,schoolId,requestId}) {
    if (!uuid.test(requestId ?? "")) fail("操作编号无效","INVALID_MANAGEMENT_ACCOUNT_REQUEST",400);
    return prisma.$transaction(async tx => {
        await assertManagementWriteSession(tx,managerAccountId);
        const receipt = await findReceipt(tx,schoolId,requestId);
        if (receipt?.actorId !== managerAccountId) fail("暂未找到本人操作回执","MANAGEMENT_ACCOUNT_RECEIPT_NOT_FOUND",404);
        return publicReceipt(receipt.result);
    });
}

export async function verifySchoolManagementPinDelivery({managerAccountId,schoolId,requestId}) {
    if (!uuid.test(requestId ?? "")) fail("操作编号无效","INVALID_MANAGEMENT_ACCOUNT_REQUEST",400);
    return prisma.$transaction(async tx => {
        const manager = await lockSchoolManagement(tx,managerAccountId,schoolId);
        await assertManagementWriteSession(tx,managerAccountId);
        const receipt = await findReceipt(tx,schoolId,requestId);
        const proof = receipt?.actorId === managerAccountId ? receipt.result.credentialDelivery : null;
        if (!proof) fail("没有可核对的本次 PIN 交付","MANAGEMENT_PIN_DELIVERY_CHANGED",409);
        const school = await tx.school.findUniqueOrThrow({where:{id:schoolId},select:{code:true}});
        const target = await tx.account.findUnique({where:{id:proof.accountId},include:{schoolMemberships:{where:{schoolId}}}});
        const role = target?.schoolMemberships[0]?.role ?? null;
        if (isSchoolManagementRole(role) && manager.role !== "OWNER")
            fail("当前角色不能交付管理账号的 PIN","SCHOOL_OWNER_REQUIRED",403);
        if (!target || !isSchoolLocalAccount(target,school) || target.localDisabled || !target.localPasswordHash ||
            target.localUsername !== proof.username || target.tokenVersion !== proof.credentialVersion || role !== receipt.result.role)
            fail("目标账号或凭据已变更","MANAGEMENT_PIN_DELIVERY_CHANGED",409);
        return proof;
    });
}

export async function saveSchoolManagementAccount({managerAccountId,schoolId,input}) {
    const operation = normalize(input,true);
    const {requestId,expectedFingerprint,pin} = input;
    const evidence = digest([operation,expectedFingerprint]);
    const actor = await assertSchoolManager(managerAccountId,schoolId);
    if (["CREATE","ROLE"].includes(operation.action) && actor.role !== "OWNER")
        fail("只有学校所有者可以管理学校管理权", "SCHOOL_OWNER_REQUIRED", 403);
    if (pin !== undefined && !validateTeacherPin(pin))
        fail("PIN 需为 4 至 8 位数字", "INVALID_TEACHER_PIN", 400);
    const hashedPin = pin === undefined ? null : await hashLocalPin(pin);
    return prisma.$transaction(async tx => {
        const manager = await lockSchoolManagement(tx,managerAccountId,schoolId);
        await assertManagementWriteSession(tx,managerAccountId);
        const saved = await findReceipt(tx,schoolId,requestId);
        if (saved) {
            if (saved.actorId !== managerAccountId || saved.digest !== evidence)
                fail("此编号已经用于另一操作","MANAGEMENT_ACCOUNT_REQUEST_CONFLICT");
            return {...publicReceipt(saved.result), replayed: true};
        }
        const draft = await prepare(tx,manager,schoolId,operation);
        if (draft.blocked) fail(draft.blocked.message,draft.blocked.code);
        if (draft.fingerprint !== expectedFingerprint)
            fail("账号或学校关系已变化，请刷新并重新核对","MANAGEMENT_ACCOUNT_PREVIEW_CHANGED");
        if (Boolean(hashedPin) !== draft.needsPin) fail("请在此操作需要时输入 4 至 8 位数字 PIN","INVALID_TEACHER_PIN",400);
        const {action} = operation;
        let accountId = draft.target?.id, role = draft.originalRole;
        if (action === "CREATE") {
            const created = await tx.account.create({data:{provider:"school-local",
                providerId:localProviderId(draft.school.code,operation.username),localUsername:operation.username,
                name:operation.name,localPasswordHash:hashedPin,providerData:{schoolCode:draft.school.code}}});
            accountId = created.id;
        }
        if (action === "CREATE" || action === "ROLE") {
            role = operation.role;
            if (action === "ROLE" && hashedPin) {
                await tx.account.update({where:{id:accountId},data:{localPasswordHash:hashedPin}});
                // The old shared-password session keeps only its previous independent access.
            }
            await tx.schoolMember.upsert({where:{schoolId_accountId:{schoolId,accountId}},update:{role},create:{schoolId,accountId,role}});
            await setManagementAuthority(tx,schoolId,accountId,draft.originalRole,role);
        } else if (action === "REMOVE") {
            await tx.workspaceMember.deleteMany({where:{accountId,workspace:{term:{schoolId}}}});
            await tx.schoolMember.deleteMany({where:{schoolId,accountId}});
            role = null;
            if (draft.target.provider === "school-local") {
                await tx.account.update({where:{id:accountId},data:{localDisabled:true}});
                await revokeReplacedCredentialSessions(tx,accountId);
            }
        } else {
            await tx.account.update({where:{id:accountId},data:action === "RESET_PIN" ? {localPasswordHash:hashedPin} : {localDisabled:action==="DISABLE"}});
            if (action === "RESET_PIN" || action === "DISABLE") await revokeReplacedCredentialSessions(tx,accountId);
        }
        const result = {requestId,accountId,action,role};
        if (hashedPin && input.requestCredentialDelivery === true) {
            const target = await tx.account.findUniqueOrThrow({where:{id:accountId},
                select:{localUsername:true,tokenVersion:true,localDisabled:true}});
            if (!target.localDisabled) result.credentialDelivery = {accountId,username:target.localUsername,credentialVersion:target.tokenVersion};
        }
        await tx.$executeRaw`INSERT INTO "SchoolManagementAccountReceipt" ("schoolId","requestId","actorId",digest,result)
            VALUES (${schoolId},${requestId}::uuid,${managerAccountId},${evidence},${JSON.stringify(result)}::jsonb)`;
        await writeAuditLog({actorType:"ACCOUNT",actorAccountId:managerAccountId,schoolId,action:"SCHOOL_MANAGEMENT_ACCOUNT_CHANGED",
            entityType:"ACCOUNT",entityId:accountId,summary:draft.title,metadata:{action,role}},tx);
        return result;
    });
}
