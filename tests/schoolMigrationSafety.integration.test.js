import assert from "node:assert/strict";
import {test, before, after} from "node:test";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {png} from "./helpers/npepSeatingFixture.js";
import bcrypt from "bcrypt";
import express from "express";
import {prisma} from "../utils/prisma.js";
import {generateTokenPair} from "../utils/jwt.js";
import {createSetupToken} from "../utils/setupToken.js";
import {localProviderId} from "../domain/localAccount.js";
import {
    decryptMigrationPackage,
    encryptMigrationPayload,
    FORMAT_VERSION,
} from "../services/schoolMigrationService.js";
import errorHandler from "../middleware/errorHandler.js";

// 首次建校与整校迁入的安全回归：只在临时隔离库上跑。
// 覆盖：准备信息对管理员可见但导出仅 OWNER+PIN；包内不含自习照片/退出记录/座位图；
// 座位图与策略恢复（产品补上 package 支持后才严格断言）；另一校与共享 OAuth 账号只在本校作用域；
// 旧包/损坏包/结构不符被拒；迁入要求空白实例；并发迁入只有一个成功；迟到成功只读回执（接口就绪后）。
const RUN = process.env.RUN_DATABASE_TESTS === "true" &&
    /^\/npclassworks_test(?:_[a-z0-9_]+)?$/.test((() => {
        try {
            return new URL(process.env.DATABASE_URL ?? "").pathname;
        } catch {
            return "";
        }
    })());
const PREFIX = `MIG${randomBytes(3).toString("hex").toUpperCase()}`;
const PASS = "migration-passphrase-2026";
const PIN = "246813";
const TRANSFER = "application/vnd.npclassworks.transfer+json";

let server, origin, setupToken;
let school, otherSchool, owner, admin, viewer, otherOwner;
let ownerToken, adminToken, viewerToken, otherOwnerToken;
let term, grade, subject, classroom, student, publication, screen;
let photo, exitEvent, seatingVersion, seatingReceipt;
let packageBuffer, packagePayload;

const sha = (value) => createHash("sha256").update(value).digest("hex");

function jsonHeaders(actor) {
    return {
        "content-type": "application/json",
        ...(actor?.accessToken ? {authorization: `Bearer ${actor.accessToken}`} : {}),
    };
}

async function call(actor, method, path, body) {
    const response = await fetch(origin + "/api/v2/admin" + path, {
        method,
        headers: jsonHeaders(actor),
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let payload = null;
    try {
        payload = text ? JSON.parse(text) : null;
    } catch {
        payload = text;
    }
    return {status: response.status, body: payload};
}

const data = (response, label) => {
    assert.ok(response.status >= 200 && response.status < 300, `${label}: ${response.status} ${JSON.stringify(response.body)}`);
    assert.equal(response.body?.success, true, `${label}: success=false`);
    return response.body.data;
};

async function exportPackage(actor, {pin = PIN, passphrase = PASS, schoolCode = school.code} = {}) {
    const response = await fetch(origin + `/api/v2/admin/schools/${school.id}/migration/export`, {
        method: "POST",
        headers: jsonHeaders(actor),
        body: JSON.stringify({currentPin: pin, confirmationSchoolCode: schoolCode, passphrase}),
    });
    if (response.status !== 200) {
        const text = await response.text();
        let body = null;
        try {
            body = text ? JSON.parse(text) : null;
        } catch {
            body = text;
        }
        return {status: response.status, headers: response.headers, buffer: null, body};
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    return {status: 200, headers: response.headers, buffer, body: null};
}

async function setupPost(path, buffer, {passphrase = PASS, token = setupToken, previewToken = null} = {}) {
    const headers = {
        "content-type": TRANSFER,
        "x-classworks-setup-token": token,
        "x-npclassworks-migration-passphrase": passphrase,
    };
    if (previewToken) headers["x-npclassworks-migration-preview"] = previewToken;
    const response = await fetch(origin + "/api/v2/setup" + path, {
        method: "POST",
        headers,
        body: buffer,
    });
    const text = await response.text();
    let payload = null;
    try {
        payload = text ? JSON.parse(text) : null;
    } catch {
        payload = text;
    }
    return {status: response.status, body: payload};
}

// 20261122120000 之后：迁入必须先在同一实例、同一份包上预检，凭 HMAC 证明才允许写入。
async function freshPreview(buffer, {passphrase = PASS} = {}) {
    const result = await setupPost("/migration/preview", buffer, {passphrase});
    if (result.status !== 200) {
        throw new Error(`预检失败（${result.status}）：${JSON.stringify(result.body)}`);
    }
    return result.body?.data?.previewToken;
}

async function setupGet(path, token = setupToken) {
    const headers = token ? {"x-classworks-setup-token": token} : {};
    const response = await fetch(origin + "/api/v2/setup" + path, {headers});
    const text = await response.text();
    let payload = null;
    try {
        payload = text ? JSON.parse(text) : null;
    } catch {
        payload = text;
    }
    return {status: response.status, body: payload};
}

async function wipeInstance() {
    const rows = await prisma.$queryRawUnsafe(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' AND tablename <> 'InstanceSchoolTransfer'`,
    );
    if (rows.length) {
        const list = rows.map((row) => `"public"."${row.tablename}"`).join(", ");
        await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
    }
    // 迁移边界表是单例行：不删行，只清回执三列，等于「全新实例」。
    const boundary = await prisma.$queryRawUnsafe(
        `SELECT to_regclass('public."InstanceSchoolTransfer"')::text AS name`,
    );
    if (boundary[0]?.name) {
        const cleared = await prisma.$executeRawUnsafe(
            `UPDATE "InstanceSchoolTransfer" SET "migrationId"=NULL, "packageDigest"=NULL, result=NULL`,
        );
        if (cleared === 0) await prisma.$executeRawUnsafe(`INSERT INTO "InstanceSchoolTransfer" DEFAULT VALUES`);
    }
}

// 迁移包只接受「与包内 databaseSchema 完全一致」的目标库，所以在跑用例前先确认库已迁移到位。
// 注意：本仓库的隔离库是用 psql 直接执行 prisma/migrations/*/migration.sql 建的，
// 不一定会写入 _prisma_migrations，因此两种口径都要认。
const REQUIRED_SCHEMA = "20260822173000_default_notice_expiry";

async function relationExists(name) {
    const rows = await prisma.$queryRawUnsafe(`SELECT to_regclass($1)::text AS name`, `public."${name}"`);
    return Boolean(rows[0]?.name);
}

async function checkPrerequisite() {
    if (!process.env.BOOTSTRAP_SETUP_KEY) return "缺少 BOOTSTRAP_SETUP_KEY，无法签发初始化会话";
    const hasLedger = await relationExists("_prisma_migrations");
    if (hasLedger) {
        const applied = await prisma.$queryRawUnsafe(
            `SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL`,
        );
        const names = applied.map((row) => row.migration_name);
        if (!names.includes(REQUIRED_SCHEMA)) {
            return `数据库未迁移到 ${REQUIRED_SCHEMA}，请先应用 prisma/migrations 全部脚本（参考 .artifacts/school-migration/apply.sql）`;
        }
        const unfinished = await prisma.$queryRawUnsafe(
            `SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL`,
        );
        if (unfinished.length) {
            return `数据库有未完成的迁移：${unfinished.map((row) => row.migration_name).join(", ")}`;
        }
        return "";
    }
    // 没有迁移账本（psql 直跑）：用最新迁移建的表做结构探针。
    if (!(await relationExists("InstanceSchoolTransfer"))) {
        return "数据库结构过旧：缺少 InstanceSchoolTransfer（20261122120000_school_transfer_boundary），请按 .artifacts/school-migration/apply.sql 重建隔离库";
    }
    if (!(await relationExists("SchoolManagementAuthority"))) {
        return "数据库结构过旧：缺少 SchoolManagementAuthority，请重建隔离库";
    }
    return "";
}

before(async () => {
    if (!RUN) return;
    process.env.FRONTEND_URL = "https://school.example.test/";
    process.env.BOOTSTRAP_SETUP_KEY = `setup-${randomBytes(8).toString("hex")}`;
    assert.equal(await checkPrerequisite(), "", "The isolated database must have all migrations applied");
    await wipeInstance();
    setupToken = createSetupToken().token;

    const app = express();
    app.use(express.json({limit: "2mb"}));
    const adminRouter = (await import("../routes/v2/academic-admin.js")).default;
    const setupRouter = (await import("../routes/v2/setup.js")).default;
    app.use("/api/v2/admin", adminRouter);
    app.use("/api/v2/setup", setupRouter);
    app.use(errorHandler);
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", () => {
            origin = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });

    const code = `${PREFIX}SRC`;
    school = await prisma.school.create({data: {code, name: "迁移源学校"}});

    async function makeAccount(username, name, role, {schoolId = school.id, schoolCode = code, pin = PIN} = {}) {
        const account = await prisma.account.create({
            data: {
                provider: "school-local",
                providerId: localProviderId(schoolCode, username),
                name,
                localUsername: username,
                localPasswordHash: await bcrypt.hash(pin, 4),
                providerData: {schoolCode},
            },
        });
        if (schoolId) {
            await prisma.schoolMember.create({data: {schoolId, accountId: account.id, role}});
        }
        account.accessToken = (await generateTokenPair(account)).accessToken;
        return account;
    }

    owner = await makeAccount("owner", "所有者", "OWNER");
    admin = await makeAccount("admin", "管理员", "ADMIN");
    viewer = await makeAccount("viewer", "只读", "VIEWER");

    otherSchool = await prisma.school.create({data: {code: `${PREFIX}OTH`, name: "另一所学校"}});
    otherOwner = await makeAccount("otherowner", "外校所有者", "OWNER", {
        schoolId: otherSchool.id,
        schoolCode: otherSchool.code,
    });

    term = await prisma.academicTerm.create({
        data: {
            schoolId: school.id,
            academicYear: 2099,
            semester: 1,
            name: "2099 秋季学期",
            status: "ACTIVE",
            startsAt: new Date("2099-09-01T00:00:00Z"),
            endsAt: new Date("2100-01-31T00:00:00Z"),
        },
    });
    grade = await prisma.grade.create({data: {termId: term.id, code: "G7", name: "七年级", sortOrder: 1}});
    subject = await prisma.subject.create({data: {schoolId: school.id, code: "MATH", name: "数学", category: "CORE", sortOrder: 1}});
    classroom = await prisma.workspace.create({
        data: {termId: term.id, gradeId: grade.id, name: "七年级（1）班", code: "C71", type: "ADMIN_CLASS", isActive: true},
    });
    await prisma.administrativeClassSubject.create({
        data: {administrativeClassId: classroom.id, subjectId: subject.id, deliveryMode: "ADMIN_CLASS", isCompulsory: true},
    });
    await prisma.workspaceMember.create({data: {workspaceId: classroom.id, accountId: viewer.id, role: "VIEWER"}});
    student = await prisma.administrativeClassStudent.create({
        data: {administrativeClassId: classroom.id, name: "张三", studentNumber: "1"},
    });
    publication = await prisma.publication.create({
        data: {
            authorAccountId: admin.id,
            type: "NOTICE",
            subjectId: subject.id,
            title: "开学通知",
            content: "请准时到校。",
            status: "PUBLISHED",
            priority: "NORMAL",
            targets: {create: [{workspaceId: classroom.id}]},
        },
    });
    screen = await prisma.classroomScreenBinding.create({
        data: {
            schoolId: school.id,
            administrativeClassId: classroom.id,
            name: "前大屏",
            loginCode: "SCREEN01",
            pinHash: await bcrypt.hash("1234", 4),
            tokenHash: sha(randomBytes(16)),
            deviceFingerprint: sha(randomBytes(16)),
            createdByAccountId: owner.id,
        },
    });
    photo = await prisma.npepStudyPhoto.create({
        data: {
            eventId: randomUUID(),
            deviceId: randomUUID(),
            schoolId: school.id,
            termId: term.id,
            classId: classroom.id,
            leaseId: randomUUID(),
            version: "v1",
            metadata: {sessionId: "session-1", unit: "MATH"},
            digest: sha("photo"),
            storedHash: sha("bytes"),
            width: 2,
            height: 2,
            byteCount: 4,
            capturedAt: new Date("2099-10-01T08:00:00Z"),
            expiresAt: new Date("2099-11-01T08:00:00Z"),
            state: "Stored",
        },
    });
    exitEvent = await prisma.npepStudyExitEvent.create({
        data: {
            eventId: photo.eventId,
            deviceId: photo.deviceId,
            schoolId: school.id,
            termId: term.id,
            classId: classroom.id,
            digest: sha("exit"),
            metadata: {sessionId: "session-1"},
            createdAt: new Date("2099-10-01T08:05:00Z"),
            expiresAt: new Date("2099-11-01T08:05:00Z"),
        },
    });
    const device = await prisma.npepDevice.create({
        data: {
            id: randomUUID(),
            installationId: randomUUID(),
            credentialId: randomUUID(),
            secretHash: sha("secret"),
            serverInstanceId: randomUUID(),
            deploymentEpoch: randomUUID(),
            schoolId: school.id,
            administrativeClassId: classroom.id,
            screenBindingId: screen.id,
            bindingRevision: 1,
            deviceName: "前大屏设备",
            credentialExpiresAt: new Date("2100-01-01T00:00:00Z"),
        },
    });
    // 座位图字节要经 domain/npep/seating.js 的 readSeatingPng（签名/CRC/inflate/宽高都校验），夹具用真实合成 PNG。
    const seatBytes = png(1, 1);
    seatingVersion = await prisma.npepSeatingVersion.create({
        data: {
            schoolId: school.id,
            termId: term.id,
            classId: classroom.id,
            revision: 1,
            hash: createHash("sha256").update(seatBytes).digest("hex"),
            width: 1,
            height: 1,
            imageBytes: seatBytes,
            requestId: randomUUID(),
            digest: sha("seating-digest"),
            actorId: owner.id,
        },
    });
    seatingReceipt = await prisma.npepSeatingReceipt.create({
        data: {
            deviceId: device.id, schoolId: school.id, termId: term.id, classId: classroom.id, data: {revision: 1},
        },
    });
});

after(async () => {
    if (!RUN) return;
    if (server) await new Promise((resolve) => server.close(resolve));
    try {
        await wipeInstance();
    } catch {
        // 清理失败不影响断言结果。
    }
    await prisma.$disconnect();
});

test("school migration safety", async (t) => {
    if (!RUN) {
        t.skip("未设置 RUN_DATABASE_TESTS=true 或数据库不是隔离库");
        return;
    }

    // 真实 v1 包（旧格式）在下面「legacy…」用例里构造，供后续导入用例复用。
    let v1PackageBuffer = null;

    await t.test("readiness is visible to school administrators but export is not", async () => {
        const ownerReadiness = data(await call(owner, "GET", `/schools/${school.id}/migration/readiness`), "owner readiness");
        assert.equal(ownerReadiness.format, "npclassworks-school-transfer");
        assert.equal(ownerReadiness.formatVersion, FORMAT_VERSION);
        assert.equal(ownerReadiness.role, "OWNER");
        assert.equal(ownerReadiness.reauthMethod, "PIN");
        assert.equal(ownerReadiness.requiresEmptyTarget, true);
        assert.ok(ownerReadiness.exclusions.includes("LEGACY_CLASSWORKS_1"));
        assert.ok(ownerReadiness.counts.accounts >= 3);
        assert.equal(ownerReadiness.counts.screens, 1);
        // v2 readiness 直接给出留源与逐屏动作，便于向导在导出前就把「要重接什么」讲清楚。
        assert.equal(ownerReadiness.retained.photos, 1);
        assert.equal(ownerReadiness.retained.exitEvents, 1);
        assert.equal(ownerReadiness.screenActions.length, 1);
        assert.equal(ownerReadiness.screenActions[0].id, screen.id);
        assert.equal(ownerReadiness.screenActions[0].nativeNeedsPairing, true);
        assert.equal(ownerReadiness.counts.publications, 1);

        const adminReadiness = data(await call(admin, "GET", `/schools/${school.id}/migration/readiness`), "admin readiness");
        assert.equal(adminReadiness.role, "ADMIN");
        assert.equal(adminReadiness.counts.screens, 1);

        const adminExport = await exportPackage(admin);
        assert.equal(adminExport.status, 403);
        assert.equal(adminExport.body?.code, "SCHOOL_OWNER_REQUIRED");
        assert.match(String(adminExport.body?.message), /所有/);

        const viewerReadiness = await call(viewer, "GET", `/schools/${school.id}/migration/readiness`);
        assert.equal(viewerReadiness.status, 403);
        assert.equal(viewerReadiness.body?.code, "SCHOOL_ADMIN_REQUIRED");

        const anonymous = await fetch(origin + `/api/v2/admin/schools/${school.id}/migration/readiness`);
        assert.equal(anonymous.status, 401);

        const otherSchoolReadiness = await call(otherOwner, "GET", `/schools/${school.id}/migration/readiness`);
        assert.equal(otherSchoolReadiness.status, 403);
    });

    await t.test("export requires the owner pin and a fresh passphrase", async () => {
        const wrongPin = await exportPackage(owner, {pin: "000000"});
        assert.equal(wrongPin.status, 401);
        assert.equal(wrongPin.body?.code, "MIGRATION_REAUTH_FAILED");

        const shortPassphrase = await exportPackage(owner, {passphrase: "short"});
        assert.equal(shortPassphrase.status, 422, JSON.stringify(shortPassphrase.body));
        assert.equal(shortPassphrase.body?.code, "MIGRATION_PASSPHRASE_INVALID");

        const exported = await exportPackage(owner);
        assert.equal(exported.status, 200);
        assert.equal(exported.headers.get("content-type"), TRANSFER);
        assert.match(exported.headers.get("content-disposition") ?? "", /attachment; filename=".+\.npcw-transfer"/);
        assert.equal(/^[0-9a-f-]{36}$/.test(exported.headers.get("x-npclassworks-migration-id") ?? ""), true);
        packageBuffer = exported.buffer;
        assert.ok(packageBuffer.length > 0);

        packagePayload = await decryptMigrationPackage(packageBuffer, PASS);
        assert.equal(packagePayload.manifest.formatVersion, FORMAT_VERSION);
        assert.equal(packagePayload.manifest.security.sessionsIncluded, false);
        assert.equal(packagePayload.manifest.security.screenDevicesRequireRebind, true);
        assert.equal(packagePayload.data.school.id, school.id);
    });

    await t.test("the package keeps only this school's records and leaves photos and exits behind", async () => {
        const bundle = packagePayload.data;
        const collections = Object.keys(bundle);
        for (const forbidden of ["studyPhotos", "studyPhoto", "npepStudyPhotos", "studyExitEvents"]) {
            assert.equal(collections.includes(forbidden), false, `迁移包不应包含 ${forbidden}`);
        }
        assert.equal(bundle.school.id, school.id);
        assert.equal(bundle.terms.length, 1);
        assert.equal(bundle.workspaces.length, 1);
        assert.equal(bundle.screens.length, 1);
        assert.equal(bundle.screens[0].deviceFingerprint, null);
        assert.equal(bundle.screens[0].activatedAt, null);
        assert.notEqual(bundle.screens[0].tokenHash, screen.tokenHash);

        // v2 包会带走座位图本身（字节 + 宽高 + 哈希），但不带走设备回执。
        assert.equal(bundle.seatVersions.length, 1);
        const packedSeat = bundle.seatVersions[0];
        assert.equal(createHash("sha256").update(Buffer.from(packedSeat.imageBase64, "base64")).digest("hex"), packedSeat.hash);
        assert.equal(packedSeat.width, 1);
        assert.equal(packedSeat.height, 1);
        assert.equal(collections.includes("seatingReceipts"), false);

        const accountIds = bundle.accounts.map((row) => row.id);
        assert.ok(accountIds.includes(owner.id));
        assert.equal(accountIds.includes(otherOwner.id), false, "包内不应出现其他学校的账号");

        // 源库仍然保留照片与退出记录（导出只是读取，不搬走）。
        assert.equal(await prisma.npepStudyPhoto.count({where: {schoolId: school.id}}), 1);
        assert.equal(await prisma.npepStudyExitEvent.count({where: {schoolId: school.id}}), 1);
        assert.equal(await prisma.npepSeatingVersion.count({where: {schoolId: school.id}}), 1);

        // 共享 OAuth 账号：同一个人在两校都是成员时，只带本校成员关系。
        const oauth = await prisma.account.create({
            data: {
                provider: "hly",
                providerId: `${PREFIX}-shared`,
                email: `${PREFIX.toLowerCase()}-shared@example.test`,
                name: "共享教师",
                providerData: {email_verified: true},
            },
        });
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: oauth.id, role: "VIEWER"}});
        await prisma.schoolMember.create({data: {schoolId: otherSchool.id, accountId: oauth.id, role: "VIEWER"}});
        const sharedExport = await exportPackage(owner);
        assert.equal(sharedExport.status, 200);
        const shared = await decryptMigrationPackage(sharedExport.buffer, PASS);
        assert.equal(shared.data.accounts.filter((row) => row.id === oauth.id).length, 1);
        assert.equal(shared.data.schoolMembers.filter((row) => row.accountId === oauth.id).length, 1);
        assert.equal(shared.data.schoolMembers.find((row) => row.accountId === oauth.id).schoolId, school.id);
        await prisma.schoolMember.deleteMany({where: {accountId: oauth.id}});
        await prisma.account.delete({where: {id: oauth.id}});

        // 本校数据里引用了他校的本地账号时，导出必须拒绝而不是把别人的凭据带走。
        await prisma.workspaceMember.create({data: {workspaceId: classroom.id, accountId: otherOwner.id, role: "VIEWER"}});
        const foreign = await exportPackage(owner);
        assert.equal(foreign.status, 409);
        assert.equal(foreign.body?.code, "MIGRATION_FOREIGN_LOCAL_ACCOUNT");
        await prisma.workspaceMember.deleteMany({where: {workspaceId: classroom.id, accountId: otherOwner.id}});
    });

    await t.test("packages are refused before import when the instance is not empty", async () => {
        const preview = await setupPost("/migration/preview", packageBuffer);
        assert.equal(preview.status, 409);
        assert.equal(preview.body?.code, "MIGRATION_TARGET_NOT_EMPTY");
        assert.equal(preview.body?.details?.schools, 2);

        // 空白实例判定先于预检证明：即使不带预检也应是 409，而不是只在预检阶段拦。
        const imported = await setupPost("/migration/import", packageBuffer);
        assert.equal(imported.status, 409);
        assert.equal(imported.body?.code, "MIGRATION_TARGET_NOT_EMPTY");
    });

    await t.test("one orphaned classroom record blocks preview on an otherwise blank target", async () => {
        await wipeInstance();
        await prisma.npepStudyExitEvent.create({data: exitEvent});

        const preview = await setupPost("/migration/preview", packageBuffer);
        assert.equal(preview.status, 409);
        assert.equal(preview.body?.code, "MIGRATION_TARGET_NOT_EMPTY");
        assert.equal(preview.body?.details?.schools, 0);
        assert.deepEqual(await prisma.npepStudyExitEvent.findMany(), [exitEvent]);
    });

    await t.test("a target classroom record added after preview prevents any import writes", async () => {
        await wipeInstance();
        const previewToken = await freshPreview(packageBuffer);
        await prisma.npepStudyExitEvent.create({data: exitEvent});

        const response = await setupPost("/migration/import", packageBuffer, {previewToken});
        assert.equal(response.status, 409);
        assert.equal(response.body?.code, "MIGRATION_TARGET_NOT_EMPTY");
        assert.deepEqual(await prisma.npepStudyExitEvent.findMany(), [exitEvent]);
        assert.equal(await prisma.school.count(), 0);
        assert.equal(await prisma.account.count(), 0);
        assert.equal(await prisma.workspace.count(), 0);
        assert.equal(await prisma.instanceSetup.count(), 0);
        assert.equal((await prisma.$queryRaw`SELECT "migrationId" FROM "InstanceSchoolTransfer" WHERE singleton`)[0].migrationId, null);
    });

    await t.test("deployment identity and rate limiting metadata allow a blank target to import", async () => {
        await wipeInstance();
        const deployment = await prisma.npepDeployment.create({data: {
            id: "current", serverInstanceId: randomUUID(), deploymentEpoch: randomUUID(),
        }});
        const rateLimit = await prisma.npepRateLimit.create({data: {
            key: "fixture:deployment", count: 1, expiresAt: new Date(Date.now() + 60_000),
        }});

        const previewToken = await freshPreview(packageBuffer);
        const response = await setupPost("/migration/import", packageBuffer, {previewToken});
        assert.equal(response.status, 201);
        assert.equal(response.body?.data?.school.id, school.id);
        assert.deepEqual(await prisma.npepDeployment.findMany(), [deployment]);
        assert.deepEqual(await prisma.npepRateLimit.findMany(), [rateLimit]);
    });

    await t.test("legacy, tampered and incompatible packages are refused after wiping", async () => {
        await wipeInstance();

        const wrongPassphrase = await setupPost("/migration/preview", packageBuffer, {passphrase: "wrong-passphrase"});
        assert.equal(wrongPassphrase.status, 422);
        assert.equal(wrongPassphrase.body?.code, "MIGRATION_PACKAGE_DECRYPT_FAILED");

        // 更新版本的信封：版本头不在白名单里，应在解密前就被拒绝。
        const newerPreview = await setupPost("/migration/preview", Buffer.from(await encryptMigrationPayload(packagePayload, PASS, FORMAT_VERSION + 1)));
        assert.equal(newerPreview.status, 422);
        assert.equal(newerPreview.body?.code, "MIGRATION_PACKAGE_UNSUPPORTED");

        // 真实 v1 包：删掉 6 个 v2 新集合、回到 legacy schema、去掉 v2 新计数、重算 dataSha256，再用版本 1 的信封加密。
        const legacyPayload = structuredClone(packagePayload);
        legacyPayload.manifest.formatVersion = 1;
        legacyPayload.manifest.databaseSchema = "20260822173000_default_notice_expiry";
        for (const name of ["managementAuthority", "studySettings", "legacyNoiseSchedules",
            "noiseDisplaySettings", "classCredentials", "seatVersions"]) {
            delete legacyPayload.data[name];
            delete legacyPayload.manifest.counts?.[name];
            delete legacyPayload.manifest.counts?.portableClassCredentials;
            delete legacyPayload.manifest.counts?.seatImages;
        }
        legacyPayload.manifest.dataSha256 = createHash("sha256")
            .update(JSON.stringify(legacyPayload.data)).digest("hex");
        v1PackageBuffer = await encryptMigrationPayload(legacyPayload, PASS, 1);
        const legacyPreview = await setupPost("/migration/preview", Buffer.from(v1PackageBuffer));
        assert.equal(legacyPreview.status, 200, JSON.stringify(legacyPreview.body));
        const legacyData = data(legacyPreview, "legacy preview");
        assert.equal(legacyData.valid, true);
        assert.equal(legacyData.manifest.formatVersion, 1);
        assert.match(legacyData.warnings.join(" "), /旧包/);

        // 平台标识不符：改信封本身（不在 GCM AAD 里），密文保持有效。
        const envelope = JSON.parse(packageBuffer.toString("utf8"));
        envelope.format = "classworks-1";
        const oldPlatformPreview = await setupPost("/migration/preview", Buffer.from(JSON.stringify(envelope)));
        assert.equal(oldPlatformPreview.status, 422);
        assert.equal(oldPlatformPreview.body?.code, "MIGRATION_PACKAGE_UNSUPPORTED");

        const incomplete = structuredClone(packagePayload);
        incomplete.data.screens = undefined;
        const incompletePreview = await setupPost("/migration/preview", Buffer.from(await encryptMigrationPayload(incomplete, PASS)));
        assert.equal(incompletePreview.status, 422);
        assert.equal(incompletePreview.body?.code, "MIGRATION_PAYLOAD_INCOMPLETE");

        const staleSchema = structuredClone(packagePayload);
        staleSchema.manifest.databaseSchema = "20260101000000_old";
        const stalePreview = await setupPost("/migration/preview", Buffer.from(await encryptMigrationPayload(staleSchema, PASS)));
        assert.equal(stalePreview.status, 409);
        assert.equal(stalePreview.body?.code, "MIGRATION_SCHEMA_INCOMPATIBLE");

        const tampered = structuredClone(packagePayload);
        tampered.data.school.name = "被改过的学校";
        const tamperedPreview = await setupPost("/migration/preview", Buffer.from(await encryptMigrationPayload(tampered, PASS)));
        assert.equal(tamperedPreview.status, 422);
        assert.equal(tamperedPreview.body?.code, "MIGRATION_CHECKSUM_MISMATCH");
    });

    await t.test("a version 1 package still imports and materialises a management version", async () => {
        assert.ok(v1PackageBuffer, "legacy package must be built before this test");
        await wipeInstance();

        const legacy = Buffer.from(v1PackageBuffer);
        const imported = data(await setupPost("/migration/import", legacy, {
            previewToken: await freshPreview(legacy),
        }), "version 1 import");
        assert.equal(imported.manifest.formatVersion, 1);
        assert.equal(imported.manifest.migrationId, imported.migrationId ?? imported.manifest.migrationId);

        const authority = await prisma.$queryRawUnsafe(
            'SELECT count(*)::int AS "count" FROM "SchoolManagementAuthority" WHERE "schoolId" = $1',
            school.id,
        );
        assert.ok(authority[0].count >= 1, "v1 迁入也要显式生成管理版本");
        assert.equal(await prisma.npepSeatingVersion.count(), 0, "v1 包不带座位图");
        assert.equal(await prisma.academicTerm.count(), 1);
        assert.equal(await prisma.workspace.count(), 1);
    });

    await t.test("import restores the same school and leaves photo history out of the target", async () => {
        await wipeInstance();
        const preview = data(await setupPost("/migration/preview", packageBuffer), "preview");
        assert.equal(preview.valid, true);
        assert.equal(preview.manifest.formatVersion, FORMAT_VERSION);
        assert.equal(preview.counts.screens, 1);

        const imported = await setupPost("/migration/import", packageBuffer, {previewToken: await freshPreview(packageBuffer)});
        assert.equal(imported.status, 201, JSON.stringify(imported.body));
        const result = data(imported, "import");
        assert.equal(result.imported, true);
        assert.equal(result.requiresOwnerLoginTest, true);
        assert.equal(result.screensRequireRebind, 1);
        assert.equal(result.school.id, school.id);

        const restoredSchool = await prisma.school.findUnique({where: {id: school.id}});
        assert.equal(restoredSchool.code, school.code);
        assert.equal(await prisma.academicTerm.count(), 1);
        assert.equal(await prisma.workspace.count(), 1);
        assert.equal(await prisma.administrativeClassStudent.count(), 1);
        assert.equal(await prisma.workspace.count({where: {type: "ADMIN_CLASS"}}), 1);
        assert.equal(await prisma.subject.count(), 1);
        assert.equal(await prisma.publication.count(), 1);

        const restoredScreen = await prisma.classroomScreenBinding.findFirst();
        assert.equal(restoredScreen.id, screen.id);
        assert.equal(restoredScreen.deviceFingerprint, null);
        assert.equal(restoredScreen.activatedAt, null);
        assert.equal(restoredScreen.credentialVersion, packagePayload.data.screens[0].credentialVersion + 1);
        assert.notEqual(restoredScreen.tokenHash, packagePayload.data.screens[0].tokenHash);

        const restoredOwner = await prisma.account.findUnique({where: {id: owner.id}});
        assert.equal(restoredOwner.tokenVersion, packagePayload.data.accounts.find((row) => row.id === owner.id).tokenVersion + 1);
        assert.equal(restoredOwner.localLoginFailures, 0);
        // 迁入会为包内管理账号显式建立管理版本（权限 epoch），否则接管路径无法核对。
        const authorityRows = await prisma.schoolManagementAuthority.findMany({where: {schoolId: school.id}});
        assert.ok(authorityRows.length >= 1, "迁入后应为管理账号写入 SchoolManagementAuthority，实际 ${authorityRows.length} 行");
        assert.ok(authorityRows.some((row) => row.adminEpoch && row.ownerEpoch), "至少一位管理账号要带完整权限 epoch");
        // 至少一条可用的所有者登录途径，否则迁入后没人能接管。
        assert.ok(packagePayload.data.schoolMembers.length > 0);
        // 迁移包里的凭据必须真的能登录：这里用同一份 bcrypt 口令直接校验，避免只信任包内声明。
        assert.equal(await bcrypt.compare(PIN, (await prisma.account.findUnique({where: {id: owner.id}})).localPasswordHash), true);

        // 自习照片/退出记录/座位图不随迁入进入目标实例。
        assert.equal(await prisma.npepStudyPhoto.count(), 0);
        assert.equal(await prisma.npepStudyExitEvent.count(), 0);

        const setupStatus = await prisma.instanceSetup.findUnique({where: {id: "default"}});
        assert.equal(setupStatus.setupVersion, 2);

        const audit = await prisma.auditLog.findFirst({where: {action: "SCHOOL_MIGRATION_IMPORT_COMPLETED"}});
        assert.ok(audit, "导入完成应写入审计");
        assert.equal(audit.metadata.migrationId, packagePayload.manifest.migrationId);

        const setupSession = await setupGet("/status");
        assert.equal(setupSession.status, 200);
        // 迁入只写 setupVersion=2，不等于管理员已点「完成初始化」：状态应停在 CONFIGURING。
        assert.equal(setupSession.body?.data?.state, "CONFIGURING");
        assert.equal(setupSession.body?.data?.completedAt, null);
        assert.equal(setupSession.body?.data?.setupVersion, 2);
        assert.equal(setupSession.body?.data?.counts?.schools, 1);

        // 迁入边界表（20261122120000_school_transfer_boundary）应记下本次迁移的回执。
        const [boundary] = await prisma.$queryRaw`SELECT "migrationId","packageDigest",result FROM "InstanceSchoolTransfer" WHERE singleton`;
        assert.equal(boundary.migrationId, packagePayload.manifest.migrationId);
        assert.match(boundary.packageDigest, /^[0-9a-f]{64}$/);
        assert.ok(boundary.result, "边界表应保留可读回执");

        const seatingRestored = await prisma.npepSeatingVersion.count();
        assert.equal(seatingRestored, 1);
        const restoredVersion = await prisma.npepSeatingVersion.findFirstOrThrow();
        assert.equal(restoredVersion.hash, seatingVersion.hash);
        assert.equal(restoredVersion.width, 1);
        assert.equal(restoredVersion.height, 1);
        assert.equal(createHash("sha256").update(restoredVersion.imageBytes).digest("hex"), seatingVersion.hash);
        assert.equal(await prisma.npepSeatingReceipt.count(), 0);
    });

    await t.test("the same package replayed concurrently is idempotent, a different package loses", async () => {
        await wipeInstance();

        // 同一份包同时来两次：应视为幂等重放，两次都成功且只落一份数据。
        const samePreview = await freshPreview(packageBuffer);
        const [first, second] = await Promise.all([
            setupPost("/migration/import", packageBuffer, {previewToken: samePreview}),
            setupPost("/migration/import", packageBuffer, {previewToken: samePreview}),
        ]);
        assert.equal([first.status, second.status].join("/"), "201/201",
            `同一份包的并发重放应幂等，实际 ${[first.status, second.status].join("/")}`);
        assert.equal(await prisma.school.count(), 1);
        assert.equal(await prisma.academicTerm.count(), 1);

        // 另一份包（另一个 migrationId）同时迁入同一空白实例：只能有一个成功，另一个必须 409。
        await wipeInstance();
        const otherPayload = structuredClone(packagePayload);
        otherPayload.manifest.migrationId = randomUUID();
        const otherBuffer = Buffer.from(await encryptMigrationPayload(otherPayload, PASS));
        const [minePreview, otherPreview] = await Promise.all([freshPreview(packageBuffer), freshPreview(otherBuffer)]);
        const [mine, other] = await Promise.all([
            setupPost("/migration/import", packageBuffer, {previewToken: minePreview}),
            setupPost("/migration/import", otherBuffer, {previewToken: otherPreview}),
        ]);
        const statuses = [mine.status, other.status];
        const afterRace = {schools: await prisma.school.count(), terms: await prisma.academicTerm.count()};
        assert.equal(statuses.filter((status) => status === 201).length, 1,
            `两个不同迁移包竞争同一空白实例时只能有一个成功，实际 ${statuses.join("/")}；落库 schools=${afterRace.schools} terms=${afterRace.terms}`);
        const loser = mine.status === 201 ? other : mine;
        assert.equal(loser.status, 409, `落败的一方应是 409，实际 ${loser.status} ${JSON.stringify(loser.body)}`);
        assert.equal(loser.body?.code, "MIGRATION_TARGET_NOT_EMPTY");
        assert.equal(await prisma.school.count(), 1);
        assert.equal(await prisma.schoolMember.count(), 3);
    });

    await t.test("simultaneous new-school initialization and migration cannot both write", async () => {
        await wipeInstance();
        const previewToken = await freshPreview(packageBuffer);
        const newSchoolCode = `${PREFIX}NEW`;
        const [incoming, fresh] = await Promise.all([
            setupPost("/migration/import", packageBuffer, {previewToken}),
            fetch(origin + "/api/v2/setup/initialize", {method: "POST", headers: {
                "Content-Type": "application/json", "X-Classworks-Setup-Token": setupToken,
            }, body: JSON.stringify({schoolCode: newSchoolCode, schoolName: "并发首次建校", username: "founder",
                administratorName: "并发所有者", pin: PIN, termName: "首学期", academicYear: 2026, semester: 1})}),
        ]);
        assert.deepEqual([incoming.status, fresh.status].sort(), [201, 409]);
        const present = await prisma.school.findMany();
        assert.deepEqual(present.map(item => item.code), [fresh.status === 201 ? newSchoolCode : school.code]);
        assert.equal(await prisma.schoolMember.count({where: {role: "OWNER"}}), 1);
        assert.equal(await prisma.academicTerm.count(), 1);
        const [receipt] = await prisma.$queryRaw`SELECT "migrationId" FROM "InstanceSchoolTransfer" WHERE singleton`;
        assert.equal(receipt.migrationId, incoming.status === 201 ? packagePayload.manifest.migrationId : null);
    });

    await t.test("the target deployment key recovers the exact migration receipt after a lost response", async () => {
        await wipeInstance();
        const imported = data(await setupPost("/migration/import", packageBuffer, {previewToken: await freshPreview(packageBuffer)}), "import receipt run");
        const migrationId = imported.manifest.migrationId;

        const receipt = await setupGet(`/migration/receipts/${migrationId}`);
        assert.equal(receipt.status, 200);
        const stored = receipt.body?.data;
        assert.ok(stored, "回执应带回执本体");
        assert.equal(stored.school?.id, imported.school.id);
        assert.equal(stored.manifest?.migrationId ?? stored.migrationId, migrationId);

        // 没有初始化会话就不能读回执；不知道的编号也不该回 200。
        // 目标部署密钥重新登录（新 setup token）仍能按确切 migrationId 找回；伪造或外服 token 一律拒绝。
        const reLoggedIn = await setupGet(`/migration/receipts/${migrationId}`, createSetupToken().token);
        assert.equal(reLoggedIn.status, 200, JSON.stringify(reLoggedIn.body));
        assert.equal(reLoggedIn.body?.data?.manifest?.migrationId ?? reLoggedIn.body?.data?.migrationId, migrationId);

        const malformedToken = await setupGet(`/migration/receipts/${migrationId}`, "not-a-setup-token");
        assert.equal(malformedToken.status, 401);

        const deploymentKey = process.env.BOOTSTRAP_SETUP_KEY;
        process.env.BOOTSTRAP_SETUP_KEY = "foreign-deployment-key";
        const foreignToken = createSetupToken().token;
        process.env.BOOTSTRAP_SETUP_KEY = deploymentKey;
        const foreignServer = await setupGet(`/migration/receipts/${migrationId}`, foreignToken);
        assert.equal(foreignServer.status, 401);

        const anonymous = await setupGet(`/migration/receipts/${migrationId}`, null);
        assert.equal(anonymous.status, 401);
        const unknown = await setupGet(`/migration/receipts/${randomUUID()}`);
        assert.equal(unknown.status, 404);
    });
});
