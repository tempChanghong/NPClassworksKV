import {createHash} from "node:crypto";
import {localProviderId, normalizeLocalUsername, normalizeSchoolCode, TEACHER_AUTH_MODES,
    validateLocalUsername, validateTeacherPin} from "../domain/localAccount.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {hashLocalPin, revokeReplacedCredentialSessions, validateAccountName} from "./localAccountService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";

const provider = "school-local";
const actions = new Set(["DISABLE", "RESTORE", "RESET_PIN"]);
const privileged = ["OWNER", "ADMIN"];
const fail = (message, code, status = 422) => authorizationError(message, code, status);
const absent = () => fail("该账号不在本校普通本地教师目录中，请在对应管理入口核对", "TEACHER_ACCOUNT_NOT_FOUND", 404);
const duplicate = () => fail("本校已有此短账号。请在目录或管理员入口查看原账号，或更换短账号", "TEACHER_USERNAME_EXISTS", 409);
const digestOf = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");

function requestIdOf(value) {
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        throw fail("教师账号请求编号无效", "TEACHER_INPUT_INVALID");
    }
    return value.toLowerCase();
}

async function schoolContext(client, schoolId) {
    const school = await client.school.findUniqueOrThrow({where: {id: schoolId}, select: {id: true, code: true, teacherAuthMode: true}});
    const active = await client.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: {id: true}, take: 2});
    return {...school, activeTermId: active.length === 1 ? active[0].id : null};
}

export function teacherScope(school) {
    return {
        provider, providerId: {startsWith: `${normalizeSchoolCode(school.code)}:`}, localUsername: {not: null},
        schoolMemberships: {none: {role: {in: privileged}}},
        OR: [{schoolMemberships: {some: {schoolId: school.id, role: "VIEWER"}}},
            {workspaceMemberships: {some: {workspace: {term: {schoolId: school.id}}}}}],
    };
}

function projection(termId) {
    const term = termId ?? "";
    return {
        id: true, providerId: true, name: true, localUsername: true, localDisabled: true, lastLoginAt: true, tokenVersion: true,
        teachingAssignments: {where: {isActive: true, workspace: {termId: term, isActive: true}}, orderBy: {id: "asc"},
            select: {position: true, workspace: {select: {id: true, name: true, type: true, termId: true}}, subject: {select: {id: true, name: true}}}},
        gradeLeaderships: {where: {isActive: true, grade: {termId: term}}, orderBy: {id: "asc"},
            select: {position: true, grade: {select: {id: true, name: true}}}},
        administrativeClassLeaderships: {where: {isActive: true, administrativeClass: {termId: term, isActive: true}}, orderBy: {id: "asc"},
            select: {position: true, administrativeClass: {select: {id: true, name: true}}}},
    };
}

function presentAccount(account) {
    const {id, localUsername: username, localDisabled: disabled, lastLoginAt, tokenVersion} = account;
    const name = account.name || username;
    const version = digestOf([id, username, name, disabled, tokenVersion]);
    return {id, name, username, disabled, lastLoginAt, version,
        assignments: account.teachingAssignments.map(({workspace, subject, position}) => ({termId: workspace.termId,
            workspaceId: workspace.id, workspaceName: workspace.name, workspaceType: workspace.type,
            subjectId: subject.id, subjectName: subject.name, position})),
        duties: [
            ...account.gradeLeaderships.map(({grade, position}) => ({kind: "grades", targetId: grade.id, targetName: grade.name, position})),
            ...account.administrativeClassLeaderships.map(({administrativeClass, position}) => ({kind: "classes",
                targetId: administrativeClass.id, targetName: administrativeClass.name, position})),
        ]};
}

async function readTeacher(client, school, accountId) {
    const account = await client.account.findFirst({where: {id: accountId, ...teacherScope(school)}, select: projection(school.activeTermId)});
    if (!account || account.providerId !== localProviderId(school.code, account.localUsername)) throw absent();
    return presentAccount(account);
}

const readOptions = {isolationLevel: "RepeatableRead", timeout: 15000};

export async function listManagedTeachers({managerAccountId, schoolId, adminUrl}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const school = await schoolContext(tx, schoolId);
        const accounts = await tx.account.findMany({where: teacherScope(school), select: projection(school.activeTermId),
            orderBy: [{name: "asc"}, {localUsername: "asc"}, {id: "asc"}]});
        return {schoolId, schoolCode: school.code, mode: school.teacherAuthMode, activeTermId: school.activeTermId, adminUrl,
            accounts: accounts.filter(account => account.providerId === localProviderId(school.code, account.localUsername)).map(presentAccount)};
    }, readOptions);
}

async function lookupReceipt(tx, schoolId, requestId) {
    const [receipt] = await tx.$queryRaw`SELECT "actorId", "accountId", action, digest FROM "SchoolTeacherAccountReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return receipt;
}

export async function getManagedTeacherReceipt({managerAccountId, schoolId, requestId: id}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const requestId = requestIdOf(id);
        const receipt = await lookupReceipt(tx, schoolId, requestId);
        if (receipt?.actorId !== managerAccountId) throw fail("暂未找到本次教师账号操作回执", "TEACHER_RECEIPT_NOT_FOUND", 404);
        const school = await schoolContext(tx, schoolId);
        return {requestId, action: receipt.action, account: await readTeacher(tx, school, receipt.accountId)};
    }, readOptions);
}

function checkMode(school, expectedMode, action, pin) {
    if (!TEACHER_AUTH_MODES.has(expectedMode)) throw fail("请重新读取学校登录方式", "TEACHER_INPUT_INVALID");
    if (school.teacherAuthMode !== expectedMode) throw fail("学校登录方式已变更，请重新载入后核对", "TEACHER_MODE_CHANGED", 409);
    if (expectedMode === "OAUTH_EMAIL" || action === "RESET_PIN" && expectedMode !== "LOCAL_PIN") {
        throw fail("当前学校登录方式不支持这项本地教师账号操作", "TEACHER_MODE_UNSUPPORTED", 409);
    }
    if (action === "RESET_PIN" || action === "CREATE" && expectedMode === "LOCAL_PIN") {
        if (!validateTeacherPin(pin)) throw fail("个人 PIN 需为 4 至 8 位数字", "INVALID_TEACHER_PIN");
    } else if (pin !== undefined) throw fail("当前操作无需个人 PIN", "TEACHER_PIN_NOT_ALLOWED");
}

export function createManagedTeacher(args) {
    return writeManagedTeacher(args, "CREATE");
}

export function updateManagedTeacher(args) {
    return writeManagedTeacher(args, args.input?.action);
}

async function writeManagedTeacher({managerAccountId, schoolId, accountId, input}, action) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        const school = await schoolContext(tx, schoolId);
        const {expectedMode, expectedVersion, pin} = input ?? {};
        const requestId = requestIdOf(input?.requestId);
        const create = action === "CREATE" && accountId === undefined;
        if (!create && (!actions.has(action) || typeof expectedVersion !== "string" || !/^[0-9a-f]{64}$/.test(expectedVersion))) {
            throw fail("请核对目标教师、操作和账号版本", "TEACHER_INPUT_INVALID");
        }
        checkMode(school, expectedMode, action, pin);
        const username = create ? normalizeLocalUsername(input.username) : null;
        const name = create ? validateAccountName(input.name) : null;
        if (create && !validateLocalUsername(username)) throw fail("短账号为 2 至 32 位，以字母或数字开头", "INVALID_LOCAL_USERNAME");
        // Never fingerprint a low-entropy PIN. A replay only retrieves the original result.
        const digest = digestOf(create ? [action, expectedMode, username, name] : [action, expectedMode, accountId, expectedVersion]);
        const existing = await lookupReceipt(tx, schoolId, requestId);
        if (existing) {
            if (existing.actorId !== managerAccountId || existing.digest !== digest) {
                throw fail("此请求编号已用于其他账号操作", "TEACHER_REQUEST_CONFLICT", 409);
            }
            return {requestId, action: existing.action, account: await readTeacher(tx, school, existing.accountId)};
        }
        const targetId = create ? await insertTeacher(tx, school, username, name, pin) : accountId;
        if (!create) await changeTeacher(tx, school, targetId, action, expectedVersion, pin);
        await tx.$executeRaw`INSERT INTO "SchoolTeacherAccountReceipt" ("schoolId", "requestId", "actorId", "accountId", action, digest)
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${targetId}, ${action}, ${digest})`;
        return {requestId, action, account: await readTeacher(tx, school, targetId),
            ...(input.requestPinDelivery === true && typeof pin === "string" && (create || action === "RESET_PIN") ? {pinApplied: true} : {})};
    }, {timeout: 15000});
}

export async function insertTeacher(tx, school, username, name, pin) {
    return insertTeacherWithHash(tx, school, username, name, pin === undefined ? null : await hashLocalPin(pin));
}

export async function insertTeacherWithHash(tx, school, username, name, hash) {
    const providerId = localProviderId(school.code, username);
    if (await tx.account.findUnique({where: {provider_providerId: {providerId, provider}}, select: {id: true}})) throw duplicate();
    let account;
    try {
        account = await tx.account.create({data: {provider, providerId, localUsername: username, name, localPasswordHash: hash,
            providerData: {schoolCode: school.code}}, select: {id: true}});
    } catch (error) {
        if (error.code === "P2002") throw duplicate();
        throw fail("教师账号暂时无法创建", "TEACHER_WRITE_UNAVAILABLE", 503);
    }
    await tx.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "VIEWER"}});
    return account.id;
}

async function changeTeacher(tx, school, accountId, action, expectedVersion, pin) {
    // Serialize credential changes with successful sign-in and existing credential writers.
    const [match] = await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${accountId} FOR UPDATE`;
    if (!match) throw absent();
    const current = await readTeacher(tx, school, accountId);
    if (current.version !== expectedVersion) throw fail("账号状态已变化，请重新核对学校当前值", "TEACHER_VERSION_CHANGED", 409);
    if (action !== "RESET_PIN" && current.disabled === (action === "DISABLE")) return;
    const data = {localLoginFailures: 0, localLockedUntil: null};
    if (action === "RESET_PIN") data.localPasswordHash = await hashLocalPin(pin);
    else data.localDisabled = action === "DISABLE";
    try {
        await tx.account.update({where: {id: accountId}, data, select: {id: true}});
    } catch {
        throw fail("教师账号暂时无法更新", "TEACHER_WRITE_UNAVAILABLE", 503);
    }
    await revokeReplacedCredentialSessions(tx, accountId);
}
