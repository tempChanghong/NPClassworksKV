import bcrypt from "bcrypt";
import crypto from "node:crypto";
import {promisify} from "node:util";
import packageJson from "../package.json" with {type: "json"};
import {Prisma} from "../generated/prisma/client.ts";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError, lockInitialSchoolCreation} from "./academicAuthorizationService.js";
import {isSchoolLocalAccount} from "./schoolAccountPolicy.js";
import {assertManagementWriteSession, lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {consumeExportReauthentication, supportsExportReauthentication} from "./schoolMigrationReauthentication.js";
import {migrationOwnerRoutes, restoredAuthorities, migrationScreenActions, validateMigrationScope} from "./schoolMigrationScope.js";
import {migrationStudyCounts, portableCredential, readMigrationStudyData, restoreMigrationStudyData,
    SCHOOL_TRANSFER_LIMIT, transferCollections} from "./schoolMigrationStudyData.js";

const FORMAT = "npclassworks-school-transfer";
const FORMAT_VERSION = 2;
const DATABASE_SCHEMAS = {1: "20260822173000_default_notice_expiry", 2: "20261122120000_school_transfer_boundary"};
const MAX_PACKAGE_BYTES = SCHOOL_TRANSFER_LIMIT;
const MIN_PASSPHRASE_LENGTH = 12;
const DUMMY_HASH = "$2b$12$C6UzMDM.H6dfI/f/IKcEe.5l4KJg7jL7vY4PZwXH0mD7tZKX8zXn2";
const scrypt = promisify(crypto.scrypt);
const migrationIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const retainedAudit = row => /STUDY_(?:PHOTO|EXIT|PROCESS_RECOVERED)|\/study-(?:photos|exit-events)(?:[/?]|$)/i
    .test(`${row.action} ${row.requestPath ?? ""}`);
const exclusions = ["ACCOUNT_SESSIONS", "MANAGEMENT_LOGIN_PROOFS", "OAUTH_TOKENS", "SCREEN_DEVICE_TOKENS",
    "PENDING_SCREEN_COMMANDS", "STUDY_PHOTOS", "STUDY_EXIT_EVENTS", "LEGACY_CLASSWORKS_1"];

const DATE_FIELDS = {
    accounts: ["createdAt", "updatedAt", "lastLoginAt"],
    school: ["createdAt", "updatedAt"],
    schoolMembers: ["createdAt", "updatedAt"],
    terms: ["startsAt", "endsAt", "createdAt", "updatedAt"],
    grades: ["createdAt", "updatedAt"],
    subjects: ["createdAt", "updatedAt"],
    workspaces: ["createdAt", "updatedAt"],
    workspaceSources: ["createdAt"],
    administrativeClassSubjects: ["createdAt", "updatedAt"],
    workspaceMembers: ["createdAt", "updatedAt"],
    teachingAssignments: ["createdAt", "updatedAt"],
    gradeLeaderships: ["createdAt", "updatedAt"],
    classLeaderships: ["createdAt", "updatedAt"],
    workspaceInvites: ["claimedAt", "createdAt", "updatedAt"],
    publications: ["boardDate", "publishAt", "dueAt", "expiresAt", "certifiedAt", "withdrawnAt", "createdAt", "updatedAt"],
    publicationTargets: ["createdAt"],
    screens: ["lockedUntil", "activatedAt", "lastUsedAt", "lastHeartbeatAt", "createdAt", "updatedAt"],
    auditLogs: ["createdAt"],
    notificationDeliveries: ["receivedAt", "displayedAt", "acknowledgedAt", "updatedAt"],
    students: ["createdAt", "updatedAt"],
    attendanceDays: ["attendanceDate", "createdAt", "updatedAt"],
    publicationRevisions: ["certifiedAt", "purgedAt", "createdAt"],
};

function migrationError(message, code, statusCode = 400, details = null) {
    return authorizationError(message, code, statusCode, details);
}

function validatePassphrase(passphrase) {
    if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH || passphrase.length > 256) {
        throw migrationError(
            `迁移密码需要 ${MIN_PASSPHRASE_LENGTH} 至 256 个字符`,
            "MIGRATION_PASSPHRASE_INVALID",
            422,
        );
    }
}

function unique(values) {
    return [...new Set(values.filter(Boolean))];
}

function sha256(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
}

function safeFilename(value) {
    return String(value || "school").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64) || "school";
}

async function deriveKey(passphrase, salt) {
    return scrypt(passphrase, salt, 32, {N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024});
}

export async function encryptMigrationPayload(payload, passphrase, version = FORMAT_VERSION) {
    validatePassphrase(passphrase);
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = await deriveKey(passphrase, salt);
    const aad = Buffer.from(`${FORMAT}:${version}`, "utf8");
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    if (plaintext.length > Math.floor((MAX_PACKAGE_BYTES - 1024) * .75))
        throw migrationError("学校迁移包超过 64 MB 限制", "MIGRATION_PACKAGE_SIZE_INVALID", 413);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const envelope = {
        format: FORMAT,
        version,
        encryption: {
            algorithm: "aes-256-gcm",
            kdf: "scrypt",
            salt: salt.toString("base64url"),
            iv: iv.toString("base64url"),
            authTag: cipher.getAuthTag().toString("base64url"),
        },
        ciphertext: ciphertext.toString("base64url"),
    };
    return Buffer.from(JSON.stringify(envelope), "utf8");
}

export async function decryptMigrationPackage(packageBuffer, passphrase) {
    validatePassphrase(passphrase);
    if (!Buffer.isBuffer(packageBuffer) || packageBuffer.length === 0 || packageBuffer.length > MAX_PACKAGE_BYTES) {
        throw migrationError("迁移包为空或超过 64 MB 限制", "MIGRATION_PACKAGE_SIZE_INVALID", 413);
    }
    let envelope;
    try {
        envelope = JSON.parse(packageBuffer.toString("utf8"));
    } catch {
        throw migrationError("无法解析迁移包", "MIGRATION_PACKAGE_INVALID", 422);
    }
    if (envelope?.format !== FORMAT || ![1, FORMAT_VERSION].includes(envelope?.version) ||
        envelope?.encryption?.algorithm !== "aes-256-gcm" || envelope?.encryption?.kdf !== "scrypt") {
        throw migrationError("迁移包格式或版本不受支持", "MIGRATION_PACKAGE_UNSUPPORTED", 422);
    }
    try {
        const salt = Buffer.from(envelope.encryption.salt, "base64url");
        const iv = Buffer.from(envelope.encryption.iv, "base64url");
        const authTag = Buffer.from(envelope.encryption.authTag, "base64url");
        const ciphertext = Buffer.from(envelope.ciphertext, "base64url");
        const key = await deriveKey(passphrase, salt);
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from(`${FORMAT}:${envelope.version}`, "utf8"));
        decipher.setAuthTag(authTag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        const payload = JSON.parse(plaintext.toString("utf8"));
        if (payload.manifest?.formatVersion !== envelope.version) throw new Error("Unexpected manifest version");
        return payload;
    } catch {
        throw migrationError("迁移密码错误，或迁移包已经损坏", "MIGRATION_PACKAGE_DECRYPT_FAILED", 422);
    }
}

async function verifyManagerConfirmation(tx, {managerAccountId, schoolId, currentPin, requestId, reauthId}) {
    const manager = await lockSchoolManagement(tx, managerAccountId, schoolId);
    if (manager.role !== "OWNER") throw migrationError("只有学校所有者可以导出含账号凭据的迁移包", "SCHOOL_OWNER_REQUIRED", 403);
    await assertManagementWriteSession(tx, managerAccountId);
    const [account, school] = await Promise.all([
        tx.account.findUnique({where: {id: managerAccountId}}),
        tx.school.findUnique({where: {id: schoolId}}),
    ]);
    if (!school) throw migrationError("学校不存在", "SCHOOL_NOT_FOUND", 404);
    if (isSchoolLocalAccount(account, school)) {
        const matches = await bcrypt.compare(String(currentPin || ""), account.localPasswordHash || DUMMY_HASH);
        if (!matches || !account.localPasswordHash) throw migrationError("所有者本人 PIN 不正确", "MIGRATION_REAUTH_FAILED", 401);
    } else {
        consumeExportReauthentication({managerAccountId, schoolId, provider: account?.provider, subject: account?.providerId,
            requestId, reauthId});
    }
}

async function collectSchoolData(client, schoolId, includeImages = false) {
    const school = await client.school.findUnique({where: {id: schoolId}});
    if (!school) throw migrationError("学校不存在", "SCHOOL_NOT_FOUND", 404);
    const terms = await client.academicTerm.findMany({where: {schoolId}, orderBy: {id: "asc"}});
    const termIds = terms.map((item) => item.id);
    const [grades, subjects, workspaces, schoolMembers, screens, originalAudits, study] = await Promise.all([
        client.grade.findMany({where: {termId: {in: termIds}}, orderBy: {id: "asc"}}),
        client.subject.findMany({where: {schoolId}, orderBy: {id: "asc"}}),
        client.workspace.findMany({where: {termId: {in: termIds}}, orderBy: {id: "asc"}}),
        client.schoolMember.findMany({where: {schoolId}, orderBy: {accountId: "asc"}}),
        client.classroomScreenBinding.findMany({where: {schoolId}, orderBy: {id: "asc"}}),
        client.auditLog.findMany({where: {schoolId}, orderBy: [{createdAt: "asc"}, {id: "asc"}]}),
        readMigrationStudyData(client, schoolId, includeImages),
    ]);
    const auditLogs = originalAudits.filter(row => !retainedAudit(row));
    const gradeIds = grades.map((item) => item.id);
    const workspaceIds = workspaces.map((item) => item.id);
    const screenIds = screens.map((item) => item.id);
    const [workspaceSources, administrativeClassSubjects, workspaceMembers, teachingAssignments,
        gradeLeaderships, classLeaderships, workspaceInvites, publicationTargets, students, attendanceDays] =
        await Promise.all([
            client.workspaceSourceClass.findMany({where: {workspaceId: {in: workspaceIds}}, orderBy: {workspaceId: "asc"}}),
            client.administrativeClassSubject.findMany({where: {administrativeClassId: {in: workspaceIds}}, orderBy: {administrativeClassId: "asc"}}),
            client.workspaceMember.findMany({where: {workspaceId: {in: workspaceIds}}, orderBy: {workspaceId: "asc"}}),
            client.teachingAssignment.findMany({where: {workspaceId: {in: workspaceIds}}, orderBy: {id: "asc"}}),
            client.gradeLeadership.findMany({where: {gradeId: {in: gradeIds}}, orderBy: {id: "asc"}}),
            client.administrativeClassLeadership.findMany({where: {administrativeClassId: {in: workspaceIds}}, orderBy: {id: "asc"}}),
            client.workspaceMemberInvite.findMany({where: {workspaceId: {in: workspaceIds}}, orderBy: {id: "asc"}}),
            client.publicationTarget.findMany({where: {workspaceId: {in: workspaceIds}}, orderBy: {publicationId: "asc"}}),
            client.administrativeClassStudent.findMany({where: {administrativeClassId: {in: workspaceIds}}, orderBy: {id: "asc"}}),
            client.classAttendanceDay.findMany({where: {administrativeClassId: {in: workspaceIds}}, orderBy: {attendanceDate: "asc"}}),
        ]);
    const publicationIds = unique(publicationTargets.map((item) => item.publicationId));
    if (await client.publicationTarget.count({where: {publicationId: {in: publicationIds}, workspace: {term: {schoolId: {not: schoolId}}}}}))
        throw migrationError("存在跨校发布目标，请先核对这些发布记录后重新导出", "MIGRATION_SCOPE_INVALID", 422);
    const [publications, publicationRevisions, notificationDeliveries] = await Promise.all([
        client.publication.findMany({where: {id: {in: publicationIds}}, orderBy: {id: "asc"}}),
        client.publicationRevision.findMany({where: {publicationId: {in: publicationIds}}, orderBy: [{publicationId: "asc"}, {revision: "asc"}]}),
        client.notificationScreenDelivery.findMany({
            where: {publicationId: {in: publicationIds}, screenBindingId: {in: screenIds}},
            orderBy: {publicationId: "asc"},
        }),
    ]);
    const accountIds = unique([
        ...schoolMembers.map((item) => item.accountId),
        ...workspaceMembers.map((item) => item.accountId),
        ...teachingAssignments.map((item) => item.accountId),
        ...gradeLeaderships.map((item) => item.accountId),
        ...classLeaderships.map((item) => item.accountId),
        ...workspaceInvites.flatMap((item) => [item.invitedByAccountId, item.claimedByAccountId]),
        ...publications.flatMap((item) => [item.authorAccountId, item.certifiedByAccountId]),
        ...publicationRevisions.flatMap((item) => [item.editorAccountId, item.certifiedByAccountId]),
        ...screens.map((item) => item.createdByAccountId),
        ...attendanceDays.map((item) => item.updatedByAccountId),
        ...auditLogs.map((item) => item.actorAccountId),
    ]);
    const accounts = await client.account.findMany({
        where: {OR: [{id: {in: accountIds}}, {provider: "school-local", providerId: {startsWith: school.code + ":"}}]},
        orderBy: {id: "asc"},
        select: {
            id: true, provider: true, providerId: true, email: true, name: true, avatarUrl: true,
            createdAt: true, updatedAt: true, tokenVersion: true, localUsername: true,
            localPasswordHash: true, localDisabled: true, lastLoginAt: true,
        },
    });
    // Historical authors/audit references can bypass membership mutation checks.
    // Refuse inconsistent packages before serializing any foreign credentials.
    if (accounts.some((account) => account.provider === "school-local" && !isSchoolLocalAccount(account, school))) {
        throw migrationError("迁移数据引用了其他学校的本地账户，请先清理跨学校关联", "MIGRATION_FOREIGN_LOCAL_ACCOUNT", 409);
    }
    return {
        accounts: accounts.map((account) => ({
            ...account,
            providerData: account.provider === "school-local"
                ? {schoolCode: school.code, migrated: true}
                : null,
            accessToken: null,
            refreshToken: null,
            refreshTokenExpiry: null,
            tokenVersion: account.tokenVersion + 1,
            localLoginFailures: 0,
            localLockedUntil: null,
        })),
        school,
        schoolMembers,
        terms,
        grades,
        subjects,
        workspaces: workspaces.map((workspace) => ({...workspace, legacyDeviceId: null})),
        workspaceSources,
        administrativeClassSubjects,
        workspaceMembers,
        teachingAssignments,
        gradeLeaderships,
        classLeaderships,
        workspaceInvites,
        publications,
        publicationTargets,
        screens: screens.map(resetScreen),
        auditLogs,
        notificationDeliveries,
        students,
        attendanceDays,
        publicationRevisions,
        ...study,
    };
}

function resetScreen(screen) {
    return {...screen, deviceFingerprint: null, tokenHash: sha256(crypto.randomBytes(32)),
        loginFailures: 0, lockedUntil: null, credentialVersion: screen.credentialVersion + 1, activatedAt: null,
        lastUsedAt: null, lastHeartbeatAt: null, firstWebLoginAt: null, webLoginCredentialVersion: null,
        heartbeatBindingRevision: null, heartbeatCredentialVersion: null, runtimeStatus: null};
}

function summarize(data, version = FORMAT_VERSION) {
    return {
        accounts: data.accounts.length,
        administrators: data.schoolMembers.filter((item) => ["OWNER", "ADMIN"].includes(item.role)).length,
        terms: data.terms.length,
        grades: data.grades.length,
        subjects: data.subjects.length,
        workspaces: data.workspaces.length,
        teachers: data.teachingAssignments.length,
        screens: data.screens.length,
        students: data.students.length,
        attendanceDays: data.attendanceDays.length,
        publications: data.publications.length,
        revisions: data.publicationRevisions.length,
        auditLogs: data.auditLogs.length,
        ...(version === 1 ? {} : migrationStudyCounts(data)),
    };
}

export async function getSchoolMigrationReadiness({managerAccountId, schoolId}) {
    return prisma.$transaction(async tx => {
        const membership = await assertSchoolManager(managerAccountId, schoolId, tx);
        const data = await collectSchoolData(tx, schoolId);
        const account = data.accounts.find(row => row.id === managerAccountId);
        const reauthMethod = isSchoolLocalAccount(account, data.school) ? "PIN" :
            supportsExportReauthentication(account?.provider) ? "OAUTH" : "UNAVAILABLE";
        const {id, code, name, updatedAt} = data.school;
        return {format: FORMAT, formatVersion: FORMAT_VERSION, school: {id, code, name, updatedAt}, role: membership.role,
            reauthMethod, hasActiveTerm: data.terms.filter(row => row.status === "ACTIVE").length === 1,
            counts: summarize(data), retained: data.retained, screenActions: migrationScreenActions(data),
            exclusions, requiresEmptyTarget: true};
    }, {isolationLevel: "RepeatableRead", timeout: 120000});
}

export async function createSchoolMigrationPackage(input) {
    const {schoolId, passphrase, managerAccountId} = input;
    validatePassphrase(passphrase);
    const collected = await prisma.$transaction(async tx => {
        await verifyManagerConfirmation(tx, input);
        return collectSchoolData(tx, schoolId, true);
    }, {
        isolationLevel: "RepeatableRead",
        timeout: 120000,
    });
    const {school, retained, seatSize, ...transferred} = collected;
    const data = {...transferred, school, classCredentials: transferred.classCredentials.filter(portableCredential)};
    validateMigrationScope(data, FORMAT_VERSION);
    if (data.terms.filter(row => row.status === "ACTIVE").length !== 1)
        throw migrationError("源服务器需要正好一个启用学期。请先核对学期设置再导出", "MIGRATION_ACTIVE_TERM_MISSING", 422);
    const dataJson = JSON.stringify(data);
    const summary = summarize(data);
    const migrationId = crypto.randomUUID();
    const manifest = {
        format: FORMAT,
        formatVersion: FORMAT_VERSION,
        migrationId,
        exportedAt: new Date().toISOString(),
        applicationVersion: packageJson.version,
        databaseSchema: DATABASE_SCHEMAS[FORMAT_VERSION],
        school: {id: school.id, code: school.code, name: school.name},
        counts: summary,
        retained,
        dataSha256: sha256(dataJson),
        security: {
            sessionsIncluded: false,
            oauthTokensIncluded: false,
            screenDevicesRequireRebind: true,
        },
    };
    const buffer = await encryptMigrationPayload({manifest, data}, passphrase);
    await prisma.$transaction(async tx => {
        const member = await lockSchoolManagement(tx, managerAccountId, schoolId);
        if (member.role !== "OWNER") throw migrationError("本校所有者权限已变化，无法导出", "SCHOOL_OWNER_REQUIRED", 403);
        await assertManagementWriteSession(tx, managerAccountId);
    });
    return {
        buffer,
        filename: `${safeFilename(school.code)}-${new Date().toISOString().slice(0, 10)}.npcw-transfer`,
        manifest,
    };
}

function reviveDates(data) {
    const revived = {...data};
    const toDates = (record, fields) => {
        const row = {...record};
        for (const field of fields) {
            if (row[field] == null) continue;
            if (typeof row[field] !== "string" || !Number.isFinite(Date.parse(row[field])))
                throw migrationError("迁移包包含不可识别的日期。请在新版源服重导", "MIGRATION_PAYLOAD_INVALID", 422);
            row[field] = new Date(row[field]);
        }
        return row;
    };
    for (const [collection, fields] of Object.entries(DATE_FIELDS)) {
        revived[collection] = collection === "school" ? toDates(data.school, fields) : data[collection].map(row => toDates(row, fields));
    }
    return revived;
}

function validatePayload(payload) {
    const manifest = payload?.manifest;
    const data = payload?.data;
    const version = manifest?.formatVersion;
    if (manifest?.format !== FORMAT || ![1, FORMAT_VERSION].includes(version) || !data?.school ||
        !migrationIdPattern.test(manifest.migrationId ?? "") || !Number.isFinite(Date.parse(manifest.exportedAt))) {
        throw migrationError("迁移内容结构不受支持", "MIGRATION_PAYLOAD_UNSUPPORTED", 422);
    }
    const requiredCollections = [...Object.keys(DATE_FIELDS).filter(key => key !== "school"), ...(version === 1 ? [] : transferCollections)];
    if (!requiredCollections.every(key => Array.isArray(data[key]) &&
        data[key].every(row => row && typeof row === "object" && !Array.isArray(row))) ||
        Object.keys(data).some(key => key !== "school" && !requiredCollections.includes(key))) {
        throw migrationError("迁移包缺少必要的数据集合", "MIGRATION_PAYLOAD_INCOMPLETE", 422);
    }
    if (manifest.databaseSchema !== DATABASE_SCHEMAS[version]) {
        throw migrationError(
            "迁移包与当前数据库结构版本不兼容；请先将两台服务器升级到相同版本",
            "MIGRATION_SCHEMA_INCOMPATIBLE",
            409,
            {source: manifest.databaseSchema, target: DATABASE_SCHEMAS[FORMAT_VERSION]},
        );
    }
    const dataJson = JSON.stringify(data);
    if (sha256(dataJson) !== manifest.dataSha256) {
        throw migrationError("迁移内容完整性检查失败", "MIGRATION_CHECKSUM_MISMATCH", 422);
    }
    const actualCounts = summarize(data, version);
    if (!manifest.counts || Object.keys(actualCounts).length !== Object.keys(manifest.counts).length ||
        Object.entries(actualCounts).some(([key, value]) => manifest.counts[key] !== value)) {
        throw migrationError("迁移包数据计数与清单不一致", "MIGRATION_COUNT_MISMATCH", 422);
    }
    if (!data.schoolMembers.some((item) => item.schoolId === data.school.id && item.role === "OWNER")) {
        throw migrationError("迁移包没有学校所有者", "MIGRATION_OWNER_MISSING", 422);
    }
    if (data.terms.filter(item => item.schoolId === data.school.id && item.status === "ACTIVE").length !== 1)
        throw migrationError("迁移包必须有一个启用学期。请在源服务器核对学期状态并重新导出", "MIGRATION_ACTIVE_TERM_MISSING", 422);
    validateMigrationScope(data, version);
    if (manifest.school?.id !== data.school.id || manifest.school?.code !== data.school.code || manifest.school?.name !== data.school.name)
        throw migrationError("迁移清单的学校与包内记录不一致", "MIGRATION_SCOPE_INVALID", 422);
    const revived = reviveDates(data);
    if (version === 1) {
        for (const name of transferCollections) revived[name] = [];
    }
    revived.auditLogs = revived.auditLogs.filter(row => !retainedAudit(row));
    const ownerRoutes = migrationOwnerRoutes(revived);
    if (!ownerRoutes.some(row => row.available))
        throw migrationError("目标服没有可用的所有者登录途径。请启用对应身份提供方，或在源服确认可用的本地所有者后重导",
            "MIGRATION_NO_AVAILABLE_OWNER", 422);
    const retained = version !== 1 && [manifest.retained?.photos, manifest.retained?.exitEvents]
        .every(value => Number.isSafeInteger(value) && value >= 0) ? {photos: manifest.retained.photos, exitEvents: manifest.retained.exitEvents} : null;
    return {manifest: {format: FORMAT, formatVersion: version, migrationId: manifest.migrationId.toLowerCase(), exportedAt: manifest.exportedAt,
        applicationVersion: manifest.applicationVersion, databaseSchema: manifest.databaseSchema,
        school: {id: data.school.id, code: data.school.code, name: data.school.name}, counts: actualCounts,
        retained}, data: revived, counts: actualCounts, retained, ownerRoutes, screenActions: migrationScreenActions(revived)};
}

async function assertEmptyTarget(client = prisma, lockWrites = false) {
    // With Prisma-managed relations, even a table such as NpepStudyExitEvent can contain
    // records without their owning school/workspace. Only deployment metadata may preexist.
    const tables = await client.$queryRaw`
        SELECT format('%I.%I', schemaname, tablename) AS identifier
          FROM pg_catalog.pg_tables
         WHERE schemaname = current_schema()
           AND tablename NOT IN ('_prisma_migrations', 'NpepDeployment', 'NpepRateLimit', 'InstanceSchoolTransfer')
         ORDER BY tablename`;
    const identifiers = tables.map(({identifier}) => Prisma.raw(identifier));
    if (lockWrites) {
        // The setup lock serializes school creation. These locks also exclude independent
        // classroom writes between the emptiness check and the migration commit.
        await client.$executeRaw(Prisma.sql`LOCK TABLE ${Prisma.join(identifiers)} IN SHARE ROW EXCLUSIVE MODE`);
    }
    const checks = identifiers.map(table => Prisma.sql`SELECT 1 WHERE EXISTS (SELECT 1 FROM ${table})`);
    checks.push(Prisma.sql`SELECT 1 FROM "InstanceSchoolTransfer" WHERE "migrationId" IS NOT NULL`);
    const [{occupied}] = await client.$queryRaw(Prisma.sql`SELECT EXISTS (${Prisma.join(checks, " UNION ALL ")}) AS occupied`);
    if (!occupied) return;

    const [details] = await client.$queryRaw`
        SELECT (SELECT count(*)::int FROM "School") AS schools,
               (SELECT count(*)::int FROM "Account") AS accounts,
               (SELECT count(*)::int FROM "AcademicTerm") AS terms,
               (SELECT count(*)::int FROM "Workspace") AS workspaces,
               (SELECT count(*)::int FROM "Publication") AS publications`;
    throw migrationError("目标实例已有学校、账号或教室等业务数据。请使用空白实例迁入",
        "MIGRATION_TARGET_NOT_EMPTY", 409, details);
}

async function transferBoundary(client = prisma) {
    return (await client.$queryRaw`SELECT id,"migrationId","packageDigest",result FROM "InstanceSchoolTransfer" WHERE singleton`)[0];
}

function previewProof(target, packageDigest, setupNonce, expiresAt) {
    return crypto.createHmac("sha256", process.env.BOOTSTRAP_SETUP_KEY ?? "")
        .update(JSON.stringify(["school-transfer", target, packageDigest, setupNonce, expiresAt])).digest();
}

function checkPreview(proof, target, digest, setupNonce) {
    const [expires, signature, extra] = typeof proof === "string" ? proof.split(".") : [];
    const until = Number(expires);
    const proofBytes = Buffer.from(signature ?? "", "base64url");
    if (!Number.isSafeInteger(until) || until < Date.now() || until > Date.now() + 15 * 60_000 || extra ||
        proofBytes.length !== 32 || !setupNonce || !crypto.timingSafeEqual(proofBytes, previewProof(target, digest, setupNonce, until)))
        throw migrationError("请用本实例和这份文件重新预检后再迁入", "MIGRATION_PREVIEW_REQUIRED", 428);
}

export async function previewSchoolMigrationImport({packageBuffer, passphrase, setupNonce}) {
    await assertEmptyTarget();
    const payload = await decryptMigrationPackage(packageBuffer, passphrase);
    const {manifest, counts, screenActions, retained, ownerRoutes} = validatePayload(payload);
    const {id} = await transferBoundary();
    const expires = Date.now() + 15 * 60_000;
    return {
        valid: true,
        manifest,
        counts,
        screenActions,
        retained,
        ownerRoutes,
        previewToken: `${expires}.${previewProof(id, sha256(packageBuffer), setupNonce, expires).toString("base64url")}`,
        warnings: [
            "所有网页登录会话都会失效，用户需要重新登录。",
            "大屏账号和 PIN 会保留，但每台大屏需要重新绑定设备。",
            "OAuth 用户需要在新服务器重新完成授权。",
            "自习照片及退出记录留在源服务器。原生设备需要按现场流程重新配对。",
            ...(manifest.formatVersion === 1 ? ["旧包没有学校自习策略、座位表和班级管理口令。需要这些数据时，请在新版源服重新导出。"] : []),
        ],
    };
}

async function createMany(client, model, records) {
    if (!records?.length) return;
    await client[model].createMany({data: records});
}

export async function importSchoolMigrationPackage({packageBuffer, passphrase, setupNonce, previewToken}) {
    const payload = await decryptMigrationPackage(packageBuffer, passphrase);
    const {manifest, data, counts, screenActions, retained, ownerRoutes} = validatePayload(payload);
    const packageDigest = sha256(packageBuffer);
    return prisma.$transaction(async tx => {
        await lockInitialSchoolCreation(tx);
        const target = await transferBoundary(tx);
        if (target.migrationId === manifest.migrationId && target.packageDigest === packageDigest) return target.result;
        await assertEmptyTarget(tx, true);
        checkPreview(previewToken, target.id, packageDigest, setupNonce);
        await createMany(tx, "account", data.accounts.map(account => ({...account, accessToken: null, refreshToken: null,
            refreshTokenExpiry: null, tokenVersion: account.tokenVersion + 1, localLoginFailures: 0, localLockedUntil: null,
            localPasswordHash: account.provider === "school-local" ? account.localPasswordHash : null,
            providerData: account.provider === "school-local" ? {schoolCode: data.school.code, migrated: true} : null})));
        await tx.school.create({data: data.school});
        await createMany(tx, "schoolMember", data.schoolMembers);
        await createMany(tx, "academicTerm", data.terms);
        await createMany(tx, "grade", data.grades);
        await createMany(tx, "subject", data.subjects);
        await createMany(tx, "workspace", data.workspaces.map(row => ({...row, legacyDeviceId: null})));
        await createMany(tx, "workspaceSourceClass", data.workspaceSources);
        await createMany(tx, "administrativeClassSubject", data.administrativeClassSubjects);
        await createMany(tx, "workspaceMember", data.workspaceMembers);
        await createMany(tx, "teachingAssignment", data.teachingAssignments);
        await createMany(tx, "gradeLeadership", data.gradeLeaderships);
        await createMany(tx, "administrativeClassLeadership", data.classLeaderships);
        await createMany(tx, "workspaceMemberInvite", data.workspaceInvites);
        await createMany(tx, "classroomScreenBinding", data.screens.map(row => ({...resetScreen(row),
            npepPairingEnabled: row.npepPairingEnabled === true && data.classCredentials.some(item => item.classId === row.administrativeClassId)})));
        await createMany(tx, "publication", data.publications);
        await createMany(tx, "publicationTarget", data.publicationTargets);
        await createMany(tx, "publicationRevision", data.publicationRevisions);
        await createMany(tx, "notificationScreenDelivery", data.notificationDeliveries);
        await createMany(tx, "administrativeClassStudent", data.students);
        await createMany(tx, "classAttendanceDay", data.attendanceDays);
        await createMany(tx, "auditLog", data.auditLogs);
        await restoreMigrationStudyData(tx, {...data, managementAuthority: restoredAuthorities(data)});
        await tx.auditLog.create({
            data: {
                schoolId: data.school.id,
                actorType: "SETUP",
                action: "SCHOOL_MIGRATION_IMPORT_COMPLETED",
                entityType: "SCHOOL",
                entityId: data.school.id,
                success: true,
                summary: "从加密迁移包导入学校",
                metadata: {migrationId: manifest.migrationId, sourceVersion: manifest.applicationVersion, counts},
            },
        });
        await tx.instanceSetup.create({data: {id: "default", setupVersion: 2}});
        const result = {imported: true, school: manifest.school, manifest, counts, screenActions, retained, ownerRoutes,
            requiresOwnerLoginTest: true, screensRequireRebind: screenActions.filter(row => row.isActive).length};
        await tx.$executeRaw`UPDATE "InstanceSchoolTransfer" SET "migrationId"=${manifest.migrationId}::uuid,
            "packageDigest"=${packageDigest}, result=${JSON.stringify(result)}::jsonb WHERE id=${target.id}::uuid`;
        return result;
    }, {timeout: 180000});
}

export async function getSchoolMigrationReceipt(migrationId) {
    if (!migrationIdPattern.test(migrationId ?? ""))
        throw migrationError("迁移编号无效", "MIGRATION_REQUEST_INVALID", 422);
    const recorded = await transferBoundary();
    if (recorded.migrationId !== migrationId.toLowerCase())
        throw migrationError("此实例尚未确认迁入这份迁移包", "MIGRATION_RECEIPT_NOT_FOUND", 404);
    return recorded.result;
}

export {FORMAT, FORMAT_VERSION, MAX_PACKAGE_BYTES, MIN_PASSPHRASE_LENGTH};
