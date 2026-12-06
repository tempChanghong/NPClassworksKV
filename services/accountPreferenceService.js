import {prisma} from "../utils/prisma.js";
import {sanitizeTeacherTargetPreferences} from "../domain/teacherTargetPreferences.js";

const TEACHER_TARGETS_KEY = "teacher-targets";

function extractRevision(record) {
    if (!record) return 0;
    const raw = record.value?.revision;
    return Number.isSafeInteger(raw) && raw >= 1 ? raw : 1;
}

function preferenceError(message, status, code, data) {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    if (data !== undefined) error.data = data;
    return error;
}

export async function getTeacherTargetPreferences(accountId, db = prisma) {
    const record = await db.accountPreference.findUnique({
        where: {accountId_key: {accountId, key: TEACHER_TARGETS_KEY}},
    });
    return {
        preferences: sanitizeTeacherTargetPreferences(record?.value || {}),
        revision: extractRevision(record),
        updatedAt: record?.updatedAt || null,
    };
}

export async function saveTeacherTargetPreferences(
    accountId,
    value,
    {expectedRevision} = {},
    db = prisma,
) {
    if (expectedRevision === undefined || expectedRevision === null) {
        throw preferenceError("请刷新页面后同步教师收藏偏好", 428, "TEACHER_TARGET_PREFERENCES_VERSION_REQUIRED");
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw preferenceError("教师偏好版本号无效，请刷新后重试", 400, "INVALID_PREFERENCE_REVISION");
    }
    const preferences = sanitizeTeacherTargetPreferences(value);
    return db.$transaction(async (tx) => {
        if (typeof tx.$queryRaw === "function") {
            await tx.$queryRaw`SELECT "id" FROM "Account" WHERE "id" = ${accountId} FOR UPDATE`;
        }
        const where = {accountId_key: {accountId, key: TEACHER_TARGETS_KEY}};
        const existing = await tx.accountPreference.findUnique({where});
        const currentRevision = extractRevision(existing);
        if (expectedRevision !== currentRevision) {
            throw preferenceError(
                "教师收藏偏好已在其他设备更新，请合并后重试",
                409,
                "TEACHER_TARGET_PREFERENCES_CONFLICT",
                {
                    preferences: sanitizeTeacherTargetPreferences(existing?.value || {}),
                    revision: currentRevision,
                    updatedAt: existing?.updatedAt || null,
                },
            );
        }
        const nextRevision = currentRevision + 1;
        const storedValue = {...preferences, revision: nextRevision};
        const record = existing
            ? await tx.accountPreference.update({where, data: {value: storedValue}})
            : await tx.accountPreference.create({data: {accountId, key: TEACHER_TARGETS_KEY, value: storedValue}});
        return {preferences, revision: nextRevision, updatedAt: record.updatedAt};
    });
}
