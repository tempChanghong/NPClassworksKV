import {createHash} from "node:crypto";
import {normalizeWorkspaceCode, validateWorkspaceCode} from "../domain/academicStructureManagement.js";
import {prisma} from "../utils/prisma.js";
import {authorizationError} from "./academicAuthorizationService.js";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {assertScopedTerm, readScopedTerm} from "./scopedTermStructure.js";
import {writeAuditLog} from "./auditLogService.js";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validId = value => typeof value === "string" && value.trim() && value.length <= 191;
const classSelect = {id: true, code: true, name: true, isStudentSelectable: true};

function checkScope({termId, gradeId, requestId}, needsReceipt) {
    if (!validId(termId) || !validId(gradeId) || (needsReceipt &&
        (typeof requestId !== "string" || !UUID_V4.test(requestId)))) {
        throw authorizationError("请核对当前学期、年级与批次编号", "ADMIN_CLASS_BATCH_INVALID", 422);
    }
}

function readRows(classes) {
    if (!Array.isArray(classes) || classes.length < 1 || classes.length > 100) {
        throw authorizationError("批量行政班数量必须为1至100个", "ADMIN_CLASS_BATCH_INVALID", 422);
    }
    const counts = new Map();
    const issues = [];
    const rows = classes.map((item, index) => {
        const row = index + 1;
        const rawCode = typeof item?.code === "string" ? item.code.trim() : "";
        const code = normalizeWorkspaceCode(rawCode);
        const name = typeof item?.name === "string" ? item.name.trim() : "";
        const isStudentSelectable = item?.isStudentSelectable;
        if (!/^[\x00-\x7F]*$/.test(rawCode) || !validateWorkspaceCode(code)) {
            issues.push({row, field: "code", code: "INVALID_CODE", message: "班级代码需为2至64位，以字母或数字开头，可使用点、横线或下划线。"});
        } else {
            counts.set(code, (counts.get(code) ?? 0) + 1);
        }
        if (!name || name.length > 191) {
            issues.push({row, field: "name", code: "INVALID_NAME", message: "班级名称不能为空且不能超过191个字符。"});
        }
        if (typeof isStudentSelectable !== "boolean") {
            issues.push({row, field: "isStudentSelectable", code: "INVALID_SELECTABLE", message: "请确认是否允许学生自行选择。"});
        }
        return {code, name, isStudentSelectable};
    });
    rows.forEach(({code}, index) => {
        if (counts.get(code) > 1) {
            issues.push({row: index + 1, field: "code", code: "DUPLICATE_CODE", message: `批次内代码重复：${code}。`});
        }
    });
    if (issues.length) {
        throw authorizationError("请修正标记的班级后再提交", "ADMIN_CLASS_BATCH_INVALID", 422, {rows: issues});
    }
    return rows;
}

async function lockBatchGrade(tx, {schoolId, termId, gradeId, termScope}) {
    if (termScope) await assertScopedTerm(tx, schoolId, termId, termScope);
    else {
        const terms = await tx.$queryRaw`SELECT id FROM "AcademicTerm"
            WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`;
        if (terms.length !== 1 || terms[0].id !== termId) {
            throw authorizationError("启用学期已改变，请刷新后重新选择年级", "CLASS_BATCH_TERM_CHANGED", 409);
        }
    }
    const [grade] = await tx.$queryRaw`SELECT id FROM "Grade" WHERE id = ${gradeId} AND "termId" = ${termId} FOR SHARE`;
    if (!grade) throw authorizationError("年级不存在或不属于该学期", "GRADE_INVALID", 404);
}

function rejectOccupied(rows, codeInUse) {
    const issues = rows.flatMap(({code}, index) => codeInUse(code)
        ? [{row: index + 1, field: "code", code: "WORKSPACE_CODE_EXISTS", message: `本学期已有教学空间使用代码 ${code}。`}]
        : []);
    if (issues.length) {
        throw authorizationError("请修改已占用的教学空间代码", "WORKSPACE_CODE_EXISTS", 409, {rows: issues});
    }
}

async function checkExistingCodes(tx, termId, rows) {
    const existing = await tx.workspace.findMany({
        where: {termId, code: {in: rows.map(({code}) => code)}}, select: {code: true},
    });
    const occupied = new Set(existing.map(({code}) => code));
    rejectOccupied(rows, code => occupied.has(code));
}

async function readReceipt(tx, {schoolId, requestId, managerAccountId, termId, gradeId}, privateLookup = false) {
    const [prior] = await tx.$queryRaw`SELECT "actorId", "termId", "gradeId", digest, classes
        FROM "AdministrativeClassBatchCreation" WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    if (prior && (prior.actorId !== managerAccountId || prior.termId !== termId || prior.gradeId !== gradeId)) {
        if (privateLookup) return null;
        throw authorizationError("此批次编号已用于其他操作", "CLASS_BATCH_REQUEST_CONFLICT", 409);
    }
    return prior;
}

export async function validateCurrentClassBatch(args) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, args.managerAccountId, args.schoolId);
        checkScope(args, false);
        await lockBatchGrade(tx, args);
        await checkExistingCodes(tx, args.termId, readRows(args.classes));
    });
}

export async function getCurrentClassBatchReceipt(args) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, args.managerAccountId, args.schoolId);
        checkScope(args, true);
        if (args.termScope) await readScopedTerm(tx, args.schoolId, args.termId);
        return (await readReceipt(tx, args, Boolean(args.termScope)))?.classes ?? null;
    });
}

export async function createCurrentClassBatch(args) {
    const {managerAccountId, schoolId, termId, gradeId, requestId, clientIp, userAgent} = args;
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        checkScope(args, true);
        const prior = await readReceipt(tx, args);
        const rows = readRows(args.classes);
        const digest = createHash("sha256").update(JSON.stringify([termId, gradeId, rows])).digest("hex");
        if (prior) {
            if (prior.digest !== digest) {
                throw authorizationError("此批次编号已用于其他操作", "CLASS_BATCH_REQUEST_CONFLICT", 409);
            }
            return {classes: prior.classes, replay: true};
        }
        await lockBatchGrade(tx, args);
        await checkExistingCodes(tx, termId, rows);
        const inserted = await tx.workspace.createManyAndReturn({
            data: rows.map(row => ({...row, termId, gradeId, type: "ADMIN_CLASS"})), select: classSelect,
            skipDuplicates: true,
        });
        // The unique index also arbitrates races with legacy writers. Any missing
        // row must abort the transaction, including rows successfully inserted above.
        const byCode = new Map(inserted.map(item => [item.code, item]));
        rejectOccupied(rows, code => !byCode.has(code));
        const classes = rows.map(({code}) => byCode.get(code));
        await tx.$executeRaw`INSERT INTO "AdministrativeClassBatchCreation"
            ("schoolId", "requestId", "actorId", "termId", "gradeId", digest, classes)
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${termId}, ${gradeId}, ${digest}, ${JSON.stringify(classes)}::jsonb)`;
        await writeAuditLog({
            schoolId, actorType: "ACCOUNT", actorAccountId: managerAccountId, action: "ADMIN_CLASSES_BATCH_CREATED",
            entityType: "GRADE", entityId: gradeId, summary: `批量创建 ${classes.length} 个行政班`,
            metadata: {requestId, termId, gradeId, count: classes.length}, clientIp, userAgent, requestMethod: "POST",
            requestPath: args.termScope ? `/api/v2/admin/schools/${schoolId}/academic-terms/${termId}/structure/classes/batch`
                : `/api/v2/admin/schools/${schoolId}/current-term/administrative-classes/batch`, statusCode: 201,
        }, tx);
        return {classes, replay: false};
    }, {timeout: 30000});
}
