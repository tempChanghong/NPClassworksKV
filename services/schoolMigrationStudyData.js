import {MANAGEMENT_ITERATIONS} from "../domain/npep/schoolManagement.js";
import {readSeatingPng} from "../domain/npep/seating.js";
import {authorizationError} from "./academicAuthorizationService.js";

export const SCHOOL_TRANSFER_LIMIT = 64 * 1024 * 1024;
// The authenticated envelope encodes ciphertext in base64; seats are encoded separately inside.
const seatBudget = 32 * 1024 * 1024;

export const transferCollections = [
    "managementAuthority", "studySettings", "legacyNoiseSchedules", "noiseDisplaySettings", "classCredentials", "seatVersions",
];

export async function readMigrationStudyData(tx, schoolId, includeBytes) {
    const [managementAuthority, studySettings, legacyNoiseSchedules, noiseDisplaySettings, classCredentials,
        seatSizes, retained] = await Promise.all([
        tx.$queryRaw`SELECT "schoolId","accountId","adminEpoch","ownerEpoch" FROM "SchoolManagementAuthority"
            WHERE "schoolId"=${schoolId} ORDER BY "accountId"`,
        tx.$queryRaw`SELECT * FROM "NpepStudySetting" WHERE "schoolId"=${schoolId} ORDER BY "termId","targetType","targetId"`,
        tx.$queryRaw`SELECT * FROM "NpepNoiseSchedulePolicy" WHERE "schoolId"=${schoolId} ORDER BY "termId","targetType","targetId"`,
        tx.$queryRaw`SELECT * FROM "NpepNoiseDisplaySetting" WHERE "schoolId"=${schoolId} ORDER BY "termId","targetType","targetId"`,
        tx.$queryRaw`SELECT "schoolId","classId",revision::text AS revision,verifier,"updatedAt" FROM "NpepClassManagement"
            WHERE "schoolId"=${schoolId} ORDER BY "classId"`,
        tx.$queryRaw`SELECT count(*)::int AS count, COALESCE(sum(octet_length("imageBytes")),0)::float8 AS bytes,
            count("imageBytes")::int AS images FROM "NpepSeatingVersion" WHERE "schoolId"=${schoolId}`,
        tx.$queryRaw`SELECT (SELECT count(*)::int FROM "NpepStudyPhoto" WHERE "schoolId"=${schoolId}
            AND state='Stored' AND "expiresAt">transaction_timestamp()) AS photos,
            (SELECT count(*)::int FROM "NpepStudyExitEvent" WHERE "schoolId"=${schoolId}
                AND "expiresAt">transaction_timestamp()) AS "exitEvents"`,
    ]);
    const seatSize = seatSizes[0];
    if (includeBytes && seatSize.bytes > seatBudget)
        throw authorizationError("座位表图像超过迁移包容量。请联系运维先核对学校的座位表版本", "MIGRATION_SEAT_IMAGES_TOO_LARGE", 413);
    const seatVersions = includeBytes ? await tx.$queryRaw`SELECT "schoolId","termId","classId",revision,hash,width,height,
        encode("imageBytes",'base64') AS "imageBase64","requestId",digest,"actorId","createdAt"
        FROM "NpepSeatingVersion" WHERE "schoolId"=${schoolId} ORDER BY "termId","classId",revision` : [];
    for (const row of seatVersions) if (row.imageBase64) row.imageBase64 = row.imageBase64.replaceAll("\n", "");
    return {managementAuthority, studySettings, legacyNoiseSchedules, noiseDisplaySettings, classCredentials, seatVersions,
        seatSize, retained: retained[0]};
}

export function migrationStudyCounts(data) {
    return {managementAuthority: data.managementAuthority.length, studySettings: data.studySettings.length,
        legacyNoiseSchedules: data.legacyNoiseSchedules.length, noiseDisplaySettings: data.noiseDisplaySettings.length,
        portableClassCredentials: data.classCredentials.filter(portableCredential).length,
        seatVersions: data.seatSize?.count ?? data.seatVersions.length,
        seatImages: data.seatSize?.images ?? data.seatVersions.filter(row => row.imageBase64 !== null).length};
}

export function portableCredential(row) {
    const value = row.verifier;
    if (typeof row.revision !== "string" || !/^[1-9][0-9]{0,15}$/.test(row.revision) ||
        Number(row.revision) > Number.MAX_SAFE_INTEGER || value?.iterations !== MANAGEMENT_ITERATIONS ||
        typeof value.salt !== "string" || typeof value.hash !== "string") return false;
    const salt = Buffer.from(value.salt, "base64"), digest = Buffer.from(value.hash, "base64");
    return salt.length === 16 && digest.length === 32 && salt.toString("base64") === value.salt &&
        digest.toString("base64") === value.hash;
}

export function validateTransferredSeating(row) {
    if (row.imageBase64 === null) return true;
    if (typeof row.imageBase64 !== "string" || row.imageBase64.length > 4 * 1024 * 1024) return false;
    try {
        const image = readSeatingPng(row.imageBase64);
        return image.hash === row.hash && image.width === row.width && image.height === row.height;
    } catch { return false; }
}

export async function restoreMigrationStudyData(tx, data) {
    for (const row of data.managementAuthority)
        await tx.$executeRaw`INSERT INTO "SchoolManagementAuthority" ("schoolId","accountId","adminEpoch","ownerEpoch")
            VALUES (${row.schoolId},${row.accountId},${row.adminEpoch}::uuid,${row.ownerEpoch}::uuid)`;
    for (const row of data.studySettings)
        await tx.$executeRaw`INSERT INTO "NpepStudySetting" ("schoolId","termId","targetType","targetId",revision,policy,"updatedBy","updatedAt")
            VALUES (${row.schoolId},${row.termId},${row.targetType},${row.targetId},${row.revision},${JSON.stringify(row.policy)}::jsonb,${row.updatedBy},${new Date(row.updatedAt)})`;
    for (const row of data.legacyNoiseSchedules)
        await tx.$executeRaw`INSERT INTO "NpepNoiseSchedulePolicy" ("schoolId","termId","targetType","targetId",revision,policy,"updatedBy","updatedAt")
            VALUES (${row.schoolId},${row.termId},${row.targetType},${row.targetId},${row.revision},${JSON.stringify(row.policy)}::jsonb,${row.updatedBy},${new Date(row.updatedAt)})`;
    for (const row of data.noiseDisplaySettings)
        await tx.$executeRaw`INSERT INTO "NpepNoiseDisplaySetting" ("schoolId","termId","targetType","targetId",revision,"returnMinutes","updatedBy","updatedAt")
            VALUES (${row.schoolId},${row.termId},${row.targetType},${row.targetId},${row.revision},${row.returnMinutes},${row.updatedBy},${new Date(row.updatedAt)})`;
    for (const row of data.classCredentials)
        await tx.$executeRaw`INSERT INTO "NpepClassManagement" ("schoolId","classId",revision,verifier,"updatedAt")
            VALUES (${row.schoolId},${row.classId},${row.revision}::bigint,${JSON.stringify(row.verifier)}::jsonb,${new Date(row.updatedAt)})`;
    for (const row of data.seatVersions)
        await tx.$executeRaw`INSERT INTO "NpepSeatingVersion" ("schoolId","termId","classId",revision,hash,width,height,"imageBytes","requestId",digest,"actorId","createdAt")
            VALUES (${row.schoolId},${row.termId},${row.classId},${row.revision},${row.hash},${row.width},${row.height},
            ${row.imageBase64 === null ? null : Buffer.from(row.imageBase64,"base64")},${row.requestId}::uuid,${row.digest},${row.actorId},${new Date(row.createdAt)})`;
}
