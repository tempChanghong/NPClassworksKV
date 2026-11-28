import {createHash} from "node:crypto";
import bcrypt from "bcrypt";
import {prisma} from "../utils/prisma.js";
import {TEACHER_AUTH_MODES, validateSharedTeacherPassword} from "../domain/localAccount.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {assertRecordVersion, parseExpectedUpdatedAt} from "./optimisticConcurrencyService.js";
import {assertManagementWriteSession, lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {readTeacherLoginImpact} from "./teacherLoginImpactService.js";
import {writeAuditLog} from "./auditLogService.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digestOf = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (message, code, status, details) => authorizationError(message, code, status, details);
const transactionOptions = {timeout: 15000};

function profileOf(school) {
    return {id: school.id, code: school.code, name: school.name, teacherAuthMode: school.teacherAuthMode,
        allowOAuthTeacherLogin: school.allowOAuthTeacherLogin, hasSharedTeacherPassword: Boolean(school.teacherSharedPasswordHash),
        updatedAt: school.updatedAt, supportsLoginPolicy: true};
}

async function readSchool(tx, schoolId) {
    const school = await tx.school.findUnique({where: {id: schoolId}, select: {id: true, code: true, name: true,
        teacherAuthMode: true, allowOAuthTeacherLogin: true, teacherSharedPasswordHash: true, updatedAt: true}});
    if (!school) throw fail("学校不存在", "SCHOOL_NOT_FOUND", 404);
    return school;
}

function proposal(input, rotateSharedPassword) {
    const result = {rotateSharedPassword};
    if (input.name !== undefined) {
        const name = typeof input.name === "string" ? input.name.trim() : "";
        if (!name || [...name].length > 191 || /[\u0000-\u001f\u007f]/.test(name))
            throw fail("学校名称须为 1 至 191 个字符", "SCHOOL_NAME_INVALID", 422);
        result.name = name;
    }
    if (input.teacherAuthMode !== undefined) {
        const mode = typeof input.teacherAuthMode === "string" ? input.teacherAuthMode.trim().toUpperCase() : "";
        if (!TEACHER_AUTH_MODES.has(mode)) throw fail("教师登录方式无效", "TEACHER_AUTH_MODE_INVALID", 422);
        result.teacherAuthMode = mode;
    }
    if (input.allowOAuthTeacherLogin !== undefined) {
        if (typeof input.allowOAuthTeacherLogin !== "boolean")
            throw fail("请核对备用 OAuth 开关", "SCHOOL_PROFILE_INVALID", 422);
        result.allowOAuthTeacherLogin = input.allowOAuthTeacherLogin;
    }
    return result;
}

function requiredVersion(input) {
    const expected = parseExpectedUpdatedAt(input.expectedUpdatedAt);
    if (!expected) throw fail("请重新打开学校设置，读取当前版本后再保存", "SCHOOL_PROFILE_VERSION_REQUIRED", 428);
    return expected;
}

function proposedProfile(profile, changes) {
    const {rotateSharedPassword, ...fields} = changes;
    const proposed = {...profile, ...fields, hasSharedTeacherPassword: profile.hasSharedTeacherPassword || rotateSharedPassword};
    if (profile.teacherAuthMode !== "SHARED_PASSWORD" && proposed.teacherAuthMode === "SHARED_PASSWORD" && !proposed.hasSharedTeacherPassword)
        throw fail("首次启用学校通用口令时必须设置口令", "SHARED_TEACHER_PASSWORD_REQUIRED", 422);
    if (rotateSharedPassword && proposed.teacherAuthMode !== "SHARED_PASSWORD")
        throw fail("请先选择学校通用口令，再设置或轮换口令", "SHARED_TEACHER_PASSWORD_NOT_ALLOWED", 422);
    return proposed;
}

function needsReview(profile, proposed, changes) {
    return changes.rotateSharedPassword || proposed.teacherAuthMode !== profile.teacherAuthMode ||
        proposed.allowOAuthTeacherLogin !== profile.allowOAuthTeacherLogin;
}

async function preview(tx, school, input, changes, lock) {
    const profile = profileOf(school);
    assertRecordVersion(school, requiredVersion(input));
    const proposed = proposedProfile(profile, changes);
    const {impact, observations} = await readTeacherLoginImpact(tx, profile, proposed, {lock});
    return {profile, proposed, impact, requiresReview: needsReview(profile, proposed, changes),
        fingerprint: digestOf([profile, changes, observations])};
}

export async function getManagedSchoolProfile({managerAccountId, schoolId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        return profileOf(await readSchool(tx, schoolId));
    });
}

export async function previewManagedSchoolProfile({managerAccountId, schoolId, input}) {
    if (typeof input.rotateSharedPassword !== "boolean" || Object.hasOwn(input, "sharedPassword"))
        throw fail("请只提交拟调整字段和是否设置通用口令", "SCHOOL_PROFILE_INVALID", 422);
    const changes = proposal(input, input.rotateSharedPassword);
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        return preview(tx, await readSchool(tx, schoolId), input, changes, false);
    }, transactionOptions);
}

function parseRequestId(value, optional = false) {
    if (value === undefined && optional) return null;
    if (typeof value !== "string" || value.length !== 36 || !uuid.test(value))
        throw fail("操作编号无效，请重新核对", "SCHOOL_PROFILE_REQUEST_INVALID", 422);
    return value.toLowerCase();
}

async function findReceipt(tx, schoolId, id) {
    const [receipt] = await tx.$queryRaw`SELECT "actorId", digest, result FROM "SchoolProfileReceipt"
        WHERE "schoolId"=${schoolId} AND "requestId"=${id}::uuid`;
    return receipt;
}

export async function getManagedSchoolProfileReceipt({managerAccountId, schoolId, requestId}) {
    requestId = parseRequestId(requestId);
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const receipt = await findReceipt(tx, schoolId, requestId);
        if (receipt?.actorId !== managerAccountId)
            throw fail("暂未找到本人本次学校设置回执", "SCHOOL_PROFILE_RECEIPT_NOT_FOUND", 404);
        return receipt.result;
    });
}

export async function updateManagedSchoolProfile({managerAccountId, schoolId, input}) {
    await assertSchoolManager(managerAccountId, schoolId);
    const {sharedPassword} = input;
    const rotating = sharedPassword !== undefined && sharedPassword !== "";
    if (rotating && !validateSharedTeacherPassword(sharedPassword))
        throw fail("学校通用教师口令需为 8 至 64 个字符", "SHARED_TEACHER_PASSWORD_INVALID", 422);
    const changes = proposal(input, rotating);
    const expected = requiredVersion(input);
    const requestId = parseRequestId(input.requestId, true);
    const digest = digestOf([expected, changes, input.expectedFingerprint ?? null]);
    const passwordHash = rotating ? await bcrypt.hash(sharedPassword, 12) : null;
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        if (requestId) {
            const recorded = await findReceipt(tx, schoolId, requestId);
            if (recorded) {
                await assertManagementWriteSession(tx, managerAccountId);
                if (recorded.actorId !== managerAccountId || recorded.digest !== digest)
                    throw fail("此编号已用于另一项操作，请读取原请求回执", "SCHOOL_PROFILE_REQUEST_CONFLICT", 409);
                return {...recorded.result.profile, receipt: recorded.result, replayed: true};
            }
        }
        const school = await readSchool(tx, schoolId);
        assertRecordVersion(school, expected);
        const profile = profileOf(school);
        const proposed = proposedProfile(profile, changes);
        const policyChanged = needsReview(profile, proposed, changes);
        if (policyChanged) {
            if (!requestId || typeof input.expectedFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(input.expectedFingerprint))
                throw fail("请重新读取学校设置，核对教师影响后再保存", "SCHOOL_PROFILE_PREVIEW_REQUIRED", 428);
            const current = await preview(tx, school, input, changes, true);
            if (current.fingerprint !== input.expectedFingerprint)
                throw fail("校内账号、邀请或已有关系已经变化，请重新核对影响名单", "SCHOOL_PROFILE_IMPACT_CHANGED", 409);
        }
        await assertManagementWriteSession(tx, managerAccountId);
        const data = {
            ...(proposed.name !== profile.name ? {name: proposed.name} : {}),
            ...(proposed.teacherAuthMode !== profile.teacherAuthMode ? {teacherAuthMode: proposed.teacherAuthMode} : {}),
            ...(proposed.allowOAuthTeacherLogin !== profile.allowOAuthTeacherLogin ? {allowOAuthTeacherLogin: proposed.allowOAuthTeacherLogin} : {}),
            ...(passwordHash ? {teacherSharedPasswordHash: passwordHash} : {}),
        };
        const saved = Object.keys(data).length ? profileOf(await tx.school.update({where: {id: schoolId},
            data: {...data, updatedAt: new Date(Math.max(Date.now(), school.updatedAt.getTime() + 1))}})) : profile;
        const receipt = {requestId, profile: saved, policyChanged, passwordRotated: rotating};
        if (requestId) await tx.$executeRaw`INSERT INTO "SchoolProfileReceipt" ("schoolId","requestId","actorId",digest,result)
            VALUES (${schoolId},${requestId}::uuid,${managerAccountId},${digest},${JSON.stringify(receipt)}::jsonb)`;
        if (Object.keys(data).length) await writeAuditLog({schoolId, actorType: "ACCOUNT", actorAccountId: managerAccountId,
            action: "SCHOOL_PROFILE_UPDATED", entityType: "SCHOOL", entityId: schoolId, summary: "修改学校基础设置",
            requestMethod: "PATCH", requestPath: `/api/v2/admin/schools/${schoolId}/profile`, statusCode: 200, success: true,
            metadata: {requestId, policyChanged, passwordRotated: rotating}}, tx);
        return requestId ? {...saved, receipt} : saved;
    }, transactionOptions);
}
