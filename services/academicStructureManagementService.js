import {historicalPublicationTargets} from "./courseGroupPublicationHistory.js";
import {workspaceIdentityConflict} from "../domain/workspaceIdentity.js";
import {createHash} from "node:crypto";
import {lockSchoolManagement} from "./schoolOwnerPolicy.js";
import {assertScopedTerm, readScopedTerm} from "./scopedTermStructure.js";
import {writeAuditLog} from "./auditLogService.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {
    normalizeSourceClassIds,
    normalizeSubjectRules,
    normalizeWorkspaceCode,
    validateAdministrativeClassFields,
    validateCourseGroupFields,
    validateGradeFields,
    validateSubjectFields,
    validGradeName,
} from "../domain/academicStructureManagement.js";
import {assertRecordVersion, parseExpectedUpdatedAt, updateVersionedRecord} from "./optimisticConcurrencyService.js";
import {readClassDeactivationImpact} from "./classDeactivationImpact.js";

const managedWorkspaceInclude = {
    grade: {select: {id: true, code: true, name: true}},
    subject: {select: {id: true, code: true, name: true, category: true, sortOrder: true}},
    subjectRules: {
        include: {subject: {select: {id: true, code: true, name: true, category: true, sortOrder: true}}},
        orderBy: {subject: {sortOrder: "asc"}},
    },
    sourceClasses: {
        include: {administrativeClass: {select: {id: true, code: true, name: true, isActive: true}}},
        orderBy: {administrativeClass: {code: "asc"}},
    },
    _count: {select: {members: true, publicationTargets: true}},
};

function structureError(message, code, statusCode = 422, details = null) {
    return authorizationError(message, code, statusCode, details);
}

async function requireManagedTerm(client, schoolId, termId) {
    const term = await client.academicTerm.findFirst({where: {id: termId, schoolId}});
    if (!term) throw structureError("学期不存在或不属于该学校", "TERM_NOT_FOUND", 404);
    return term;
}

async function requireAdministrativeClass(client, schoolId, classId) {
    const administrativeClass = await client.workspace.findFirst({
        where: {id: classId, type: "ADMIN_CLASS", term: {schoolId}},
        include: {term: true, grade: true, subjectRules: true},
    });
    if (!administrativeClass) {
        throw structureError("行政班不存在或不属于该学校", "ADMIN_CLASS_NOT_FOUND", 404);
    }
    return administrativeClass;
}

async function validateSubjects(client, schoolId, subjectIds) {
    const subjects = await client.subject.findMany({where: {schoolId, id: {in: subjectIds}}});
    if (subjects.length !== new Set(subjectIds).size) {
        throw structureError("授课规则包含不属于该学校的科目", "SUBJECT_INVALID");
    }
    return subjects;
}

async function validateCourseGroupSources(client, {schoolId, termId, gradeId, subjectId, sourceClassIds}) {
    const ids = normalizeSourceClassIds(sourceClassIds);
    const sourceClasses = await client.workspace.findMany({
        where: {
            id: {in: ids},
            termId,
            gradeId,
            type: "ADMIN_CLASS",
            term: {schoolId},
        },
        include: {subjectRules: true},
    });
    if (sourceClasses.length !== ids.length) {
        throw structureError("来源行政班必须属于同一学校、学期和年级", "SOURCE_CLASS_INVALID");
    }
    const conflicts = sourceClasses.filter((source) => !source.subjectRules.some(
        (rule) => rule.subjectId === subjectId && rule.deliveryMode === "COURSE_GROUP",
    ));
    if (conflicts.length) {
        throw structureError(
            "部分来源行政班没有将该科设置为走班",
            "SOURCE_CLASS_DELIVERY_CONFLICT",
            409,
            {administrativeClasses: conflicts.map((item) => ({id: item.id, code: item.code, name: item.name}))},
        );
    }
    return sourceClasses;
}

export async function getManagedAcademicStructure({managerAccountId, schoolId, termId}) {
    await assertSchoolManager(managerAccountId, schoolId);
    const term = await requireManagedTerm(prisma, schoolId, termId);
    const [subjects, grades, workspaces] = await Promise.all([
        prisma.subject.findMany({where: {schoolId}, orderBy: [{sortOrder: "asc"}, {code: "asc"}]}),
        prisma.grade.findMany({where: {termId}, orderBy: [{sortOrder: "asc"}, {code: "asc"}]}),
        prisma.workspace.findMany({
            where: {termId, type: {in: ["ADMIN_CLASS", "COURSE_GROUP"]}},
            include: managedWorkspaceInclude,
            orderBy: [{type: "asc"}, {code: "asc"}],
        }),
    ]);
    return {
        term,
        subjects,
        grades,
        administrativeClasses: workspaces.filter((item) => item.type === "ADMIN_CLASS"),
        courseGroups: workspaces.filter((item) => item.type === "COURSE_GROUP"),
    };
}

function gradeInput({code, name, sortOrder = 0}) {
    const input = {
        code: normalizeWorkspaceCode(code),
        name: typeof name === "string" ? name.trim() : "",
        sortOrder: Number(sortOrder),
    };
    const validationErrors = validateGradeFields(input);
    if (validationErrors.length) throw structureError("年级配置无效", "GRADE_INVALID", 422, {errors: validationErrors});
    return input;
}

async function insertGrade(client, termId, input) {
    try {
        return await client.grade.create({data: {termId, ...input}});
    } catch (error) {
        if (error.code === "P2002") throw structureError("该年级代码已存在", "GRADE_CODE_EXISTS", 409);
        throw error;
    }
}

export async function createManagedGrade({managerAccountId, schoolId, termId, ...fields}) {
    await assertSchoolManager(managerAccountId, schoolId);
    await requireManagedTerm(prisma, schoolId, termId);
    return insertGrade(prisma, termId, gradeInput(fields));
}

const gradeCreationDigest = (termId, code, name) => createHash("sha256").update(JSON.stringify([termId, code, name])).digest("hex");
const scopedGradeDigest = (termId, {code, name, sortOrder}) =>
    createHash("sha256").update(JSON.stringify(["scoped", termId, code, name, sortOrder])).digest("hex");

async function currentGradeCreation(tx, {managerAccountId, schoolId, termId, requestId, termScope}, reading = false) {
    await lockSchoolManagement(tx, managerAccountId, schoolId);
    if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
        typeof termId !== "string" || !termId.trim() || termId.length > 191) {
        throw structureError("年级创建请求参数无效", "GRADE_INVALID");
    }
    const [receipt] = await tx.$queryRaw`SELECT "actorId", "termId", digest, "gradeId" FROM "CurrentGradeCreation"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    if (receipt && (receipt.actorId !== managerAccountId || receipt.termId !== termId)) {
        if (reading && termScope) return null;
        throw structureError("此请求已用于其他年级创建操作", "GRADE_CREATION_REQUEST_CONFLICT", 409);
    }
    if (termScope) {
        if (reading || receipt) await readScopedTerm(tx, schoolId, termId);
        else await assertScopedTerm(tx, schoolId, termId, termScope);
        return receipt;
    }
    const terms = await tx.$queryRaw`SELECT id FROM "AcademicTerm" WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`;
    if (terms.length !== 1 || terms[0].id !== termId) {
        if (receipt) throw structureError("年级已在原学期创建，请核对当前学期", "GRADE_CREATION_TARGET_CHANGED", 409);
        throw structureError("启用学期已改变，请刷新后重新确认", "GRADE_CREATION_TERM_CHANGED", 409);
    }
    return receipt;
}

async function confirmedGrade(tx, receipt) {
    const [grade] = await tx.$queryRaw`SELECT id, code, name FROM "Grade" WHERE id = ${receipt.gradeId} AND "termId" = ${receipt.termId} FOR SHARE`;
    if (!grade || gradeCreationDigest(receipt.termId, grade.code, grade.name) !== receipt.digest)
        throw structureError("年级已创建，但原记录已变化，请核对年级列表", "GRADE_CREATION_TARGET_CHANGED", 409);
    return grade;
}

export async function getCurrentGradeCreationResult(args) {
    return prisma.$transaction(async tx => {
        const receipt = await currentGradeCreation(tx, args, true);
        if (!receipt) return null;
        return args.termScope
            ? tx.grade.findFirst({where: {id: receipt.gradeId, termId: args.termId}})
            : confirmedGrade(tx, receipt);
    });
}

export async function createCurrentGrade(args) {
    const {managerAccountId, schoolId, termId, requestId, code, name, termScope, clientIp, userAgent} = args;
    return prisma.$transaction(async tx => {
        const receipt = await currentGradeCreation(tx, args);
        const input = gradeInput({code, name, sortOrder: termScope ? args.sortOrder : undefined});
        const digest = termScope ? scopedGradeDigest(termId, input) : gradeCreationDigest(termId, input.code, input.name);
        if (receipt) {
            if (receipt.digest !== digest) throw structureError("此请求已用于其他年级创建操作", "GRADE_CREATION_REQUEST_CONFLICT", 409);
            const grade = termScope
                ? await tx.grade.findFirst({where: {id: receipt.gradeId, termId}})
                : await confirmedGrade(tx, receipt);
            if (!grade) throw structureError("原年级已不可用，请刷新年级列表", "GRADE_CREATION_TARGET_CHANGED", 409);
            return {grade, replay: true};
        }
        const grade = await insertGrade(tx, termId, input);
        const {id, code: savedCode, name: savedName} = grade;
        await tx.$executeRaw`INSERT INTO "CurrentGradeCreation" ("schoolId", "requestId", "actorId", "termId", digest, "gradeId")
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${termId}, ${digest}, ${id})`;
        await writeAuditLog({schoolId, actorType: "ACCOUNT", actorAccountId: managerAccountId,
            action: "GRADE_CREATED", entityType: "GRADE", entityId: id, summary: `创建年级（${savedName}）`,
            metadata: {termId, ...input}, clientIp, userAgent, requestMethod: "POST", statusCode: 201,
            requestPath: termScope ? `/api/v2/admin/schools/${schoolId}/academic-terms/${termId}/structure/grades`
                : `/api/v2/admin/schools/${schoolId}/current-term/grades`}, tx);
        return {grade: termScope ? grade : {id, code: savedCode, name: savedName}, replay: false};
    });
}

async function lockManagedGrade(tx, schoolId, gradeId) {
    const [match] = await tx.$queryRaw`SELECT g.id FROM "Grade" g
        JOIN "AcademicTerm" t ON t.id = g."termId" WHERE g.id = ${gradeId} AND t."schoolId" = ${schoolId}
        FOR UPDATE OF g`;
    if (!match) throw structureError("年级不存在或不属于该学校", "GRADE_NOT_FOUND", 404);
    return tx.grade.findUniqueOrThrow({where: {id: match.id}});
}

async function saveLockedGrade(tx, current, expected, data) {
    // Prisma exposes millisecond timestamps, including for older rows whose
    // database default stored microseconds. The row lock makes this comparison atomic.
    assertRecordVersion(current, expected);
    const updatedAt = new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1));
    try {
        return await tx.grade.update({where: {id: current.id}, data: {...data, updatedAt}});
    } catch (error) {
        if (error.code === "P2002") throw structureError("该年级代码已存在", "GRADE_CODE_EXISTS", 409);
        throw error;
    }
}

export async function updateManagedGrade({managerAccountId, schoolId, termId, termScope, gradeId, code, name, sortOrder, expectedUpdatedAt}) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        if (termScope) await assertScopedTerm(tx, schoolId, termId, termScope);
        const existing = await lockManagedGrade(tx, schoolId, gradeId);
        if (termScope && existing.termId !== termId)
            throw structureError("该年级不属于所选学期", "GRADE_NOT_FOUND", 404);
        if (termScope && (typeof expectedUpdatedAt !== "string" || !expectedUpdatedAt))
            throw structureError("请重新载入年级后再保存", "EXPECTED_UPDATED_AT_INVALID");
        const input = {
            code: code === undefined ? existing.code : normalizeWorkspaceCode(code),
            name: name === undefined ? existing.name : String(name).trim(),
            sortOrder: sortOrder === undefined ? existing.sortOrder : Number(sortOrder),
        };
        const validationErrors = validateGradeFields(input);
        if (validationErrors.length) throw structureError("年级配置无效", "GRADE_INVALID", 422, {errors: validationErrors});
        return saveLockedGrade(tx, existing, parseExpectedUpdatedAt(expectedUpdatedAt), input);
    });
}

export async function renameCurrentGrade({managerAccountId, schoolId, termId, gradeId, name, expectedUpdatedAt, clientIp, userAgent}) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        if (typeof termId !== "string" || !termId.trim() || termId.length > 191 || !validGradeName(name)) {
            throw structureError("请核对学期与年级名称，名称不能为空且不能超过191个字符", "GRADE_INVALID");
        }
        const expected = typeof expectedUpdatedAt === "string" ? parseExpectedUpdatedAt(expectedUpdatedAt) : null;
        if (!expected || expected.toISOString() !== expectedUpdatedAt) {
            throw structureError("年级版本无效，请重新载入后再保存", "EXPECTED_UPDATED_AT_INVALID");
        }

        // Activation must update the formerly active row before it can commit.
        const terms = await tx.$queryRaw`SELECT id FROM "AcademicTerm"
            WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`;
        if (terms.length !== 1 || terms[0].id !== termId) {
            throw structureError("启用学期已改变，请刷新后重新确认", "GRADE_RENAME_TERM_CHANGED", 409);
        }
        const existing = await lockManagedGrade(tx, schoolId, gradeId);
        if (existing.termId !== termId) throw structureError("年级不属于当前学期", "GRADE_NOT_FOUND", 404);
        const updated = await saveLockedGrade(tx, existing, expected, {name: name.trim()});
        await writeAuditLog({schoolId, actorType: "ACCOUNT", actorAccountId: managerAccountId,
            action: "GRADE_UPDATED", entityType: "GRADE", entityId: gradeId, summary: `修改年级名称（${updated.name}）`,
            metadata: {termId, previousName: existing.name, name: updated.name}, clientIp, userAgent,
            requestMethod: "PATCH", statusCode: 200,
            requestPath: `/api/v2/admin/schools/${schoolId}/current-term/grades/${gradeId}/name`}, tx);
        const {id, code, name: savedName, updatedAt} = updated;
        return {id, code, name: savedName, updatedAt};
    });
}

export async function listManagedSubjects({managerAccountId, schoolId}) {
    await assertSchoolManager(managerAccountId, schoolId);
    const subjects = await prisma.subject.findMany({where: {schoolId}, orderBy: [{sortOrder: "asc"}, {code: "asc"}]});
    return {schoolId, subjects};
}

function validateSubjectRequestId(requestId) {
    if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
        throw structureError("学科创建请求编号无效", "SUBJECT_CREATION_REQUEST_INVALID");
    }
}

async function readSubjectCreation(client, schoolId, requestId) {
    const [receipt] = await client.$queryRaw`SELECT "actorId", "subjectId", digest FROM "SchoolSubjectCreation"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return receipt;
}

async function subjectFromReceipt(client, schoolId, receipt) {
    const subject = await client.subject.findFirst({where: {schoolId, id: receipt.subjectId}});
    if (!subject) throw structureError("创建已确认，但原学科记录已不存在，请核对目录", "SUBJECT_CREATION_TARGET_CHANGED", 409);
    return subject;
}

export async function getManagedSubjectCreation({managerAccountId, schoolId, requestId}) {
    await assertSchoolManager(managerAccountId, schoolId);
    validateSubjectRequestId(requestId);
    const receipt = await readSubjectCreation(prisma, schoolId, requestId);
    if (receipt?.actorId !== managerAccountId) {
        throw structureError("暂未找到本次学科创建的回执", "SUBJECT_CREATION_NOT_FOUND", 404);
    }
    return {requestId, subject: await subjectFromReceipt(prisma, schoolId, receipt)};
}

export async function createManagedSubject({managerAccountId, schoolId, code, name, category = "OTHER", sortOrder = 0, requestId}) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        return insertManagedSubject(tx, {managerAccountId, schoolId, code, name, category, sortOrder, requestId});
    });
}

async function insertManagedSubject(tx, {managerAccountId, schoolId, code, name, category, sortOrder, requestId}) {
    const input = {
        code: normalizeWorkspaceCode(code),
        name: typeof name === "string" ? name.trim() : "",
        category: String(category || "OTHER").trim().toUpperCase(),
        sortOrder: Number(sortOrder),
    };
    const validationErrors = validateSubjectFields(input);
    if (validationErrors.length) throw structureError("学科配置无效", "SUBJECT_INVALID", 422, {errors: validationErrors});
    let digest;
    if (requestId !== undefined) {
        validateSubjectRequestId(requestId);
        digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const receipt = await readSubjectCreation(tx, schoolId, requestId);
        if (receipt) {
            if (receipt.actorId !== managerAccountId || receipt.digest !== digest) {
                throw structureError("此请求编号已用于其他学科创建操作", "SUBJECT_CREATION_REQUEST_CONFLICT", 409);
            }
            return subjectFromReceipt(tx, schoolId, receipt);
        }
    }
    let subject;
    try {
        subject = await tx.subject.create({data: {schoolId, ...input}});
    } catch (error) {
        if (error.code === "P2002") throw structureError("该学科代码已存在", "SUBJECT_CODE_EXISTS", 409);
        throw error;
    }
    if (digest !== undefined) {
        await tx.$executeRaw`INSERT INTO "SchoolSubjectCreation" ("schoolId", "requestId", "actorId", "subjectId", digest)
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${subject.id}, ${digest})`;
    }
    return subject;
}

export async function updateManagedSubject({
    managerAccountId, schoolId, subjectId, code, name, category, sortOrder, expectedUpdatedAt,
}) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        const [match] = await tx.$queryRaw`SELECT id FROM "Subject" WHERE id = ${subjectId} AND "schoolId" = ${schoolId} FOR UPDATE`;
        if (!match) throw structureError("学科不存在或不属于该学校", "SUBJECT_NOT_FOUND", 404);
        const existing = await tx.subject.findUniqueOrThrow({where: {id: match.id}});
        assertRecordVersion(existing, parseExpectedUpdatedAt(expectedUpdatedAt));
        const input = {
            code: code === undefined ? existing.code : normalizeWorkspaceCode(code),
            name: name === undefined ? existing.name : String(name).trim(),
            category: category === undefined ? existing.category : String(category).trim().toUpperCase(),
            sortOrder: sortOrder === undefined ? existing.sortOrder : Number(sortOrder),
        };
        const validationErrors = validateSubjectFields(input);
        if (validationErrors.length) throw structureError("学科配置无效", "SUBJECT_INVALID", 422, {errors: validationErrors});
        const updatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
        try {
            return await tx.subject.update({where: {id: existing.id}, data: {...input, updatedAt}});
        } catch (error) {
            if (error.code === "P2002") throw structureError("该学科代码已存在", "SUBJECT_CODE_EXISTS", 409);
            throw error;
        }
    });
}

function administrativeClassInput({gradeId, code, name, isStudentSelectable = true}) {
    const input = {
        code: normalizeWorkspaceCode(code),
        name: typeof name === "string" ? name.trim() : "",
        gradeId,
        isStudentSelectable: Boolean(isStudentSelectable),
    };
    const validationErrors = validateAdministrativeClassFields(input);
    if (validationErrors.length) {
        throw structureError("行政班配置无效", "ADMIN_CLASS_INVALID", 422, {errors: validationErrors});
    }
    return input;
}

async function insertAdministrativeClass(client, termId, input) {
    try {
        return await client.workspace.create({
            data: {termId, ...input, type: "ADMIN_CLASS"},
            include: managedWorkspaceInclude,
        });
    } catch (error) {
        if (error.code === "P2002") throw structureError("该教学空间代码已存在", "WORKSPACE_CODE_EXISTS", 409);
        throw error;
    }
}

export async function createManagedAdministrativeClass({managerAccountId, schoolId, termId, ...fields}) {
    await assertSchoolManager(managerAccountId, schoolId);
    await requireManagedTerm(prisma, schoolId, termId);
    const input = administrativeClassInput(fields);
    const grade = await prisma.grade.findFirst({where: {id: input.gradeId, termId}, select: {id: true}});
    if (!grade) throw structureError("年级不存在或不属于该学期", "GRADE_INVALID", 404);
    return insertAdministrativeClass(prisma, termId, input);
}

export async function getCurrentClassCreationContext({managerAccountId, schoolId}) {
    await assertSchoolManager(managerAccountId, schoolId);
    const terms = await prisma.academicTerm.findMany({
        where: {schoolId, status: "ACTIVE"}, take: 2,
        select: {id: true, schoolId: true, name: true, status: true, grades: {
            orderBy: [{sortOrder: "asc"}, {code: "asc"}],
            select: {id: true, termId: true, code: true, name: true, updatedAt: true},
        }},
    });
    if (terms.length > 1) throw structureError("学校有多个启用学期，请先核对学期设置", "CLASS_CREATION_TERM_CHANGED", 409);
    if (!terms.length) return {term: null, grades: []};
    const {grades, ...term} = terms[0];
    return {term, grades};
}

export async function createCurrentAdministrativeClass({managerAccountId, schoolId, termId, termScope, requestId, clientIp, userAgent, ...fields}) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
            typeof termId !== "string" || !termId.trim() || typeof fields.isStudentSelectable !== "boolean") {
            throw structureError("建班请求参数无效", "ADMIN_CLASS_INVALID");
        }
        const input = administrativeClassInput(fields);
        const digest = createHash("sha256").update(JSON.stringify([termId, input])).digest("hex");
        const [prior] = await tx.$queryRaw`SELECT "actorId", digest, "classId" FROM "AdministrativeClassCreation"
            WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
        if (prior && (prior.actorId !== managerAccountId || prior.digest !== digest))
            throw structureError("此建班请求已用于其他操作", "CLASS_CREATION_REQUEST_CONFLICT", 409);
        if (termScope) {
            if (prior) await readScopedTerm(tx, schoolId, termId);
            else await assertScopedTerm(tx, schoolId, termId, termScope);
        } else {
            const terms = await tx.$queryRaw`SELECT id FROM "AcademicTerm"
                WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`;
            if (terms.length !== 1 || terms[0].id !== termId) {
                if (prior) throw structureError("该请求已在原学期建班，请核对班级列表", "CLASS_CREATION_TARGET_CHANGED", 409);
                throw structureError("启用学期已改变，请重新选择年级", "CLASS_CREATION_TERM_CHANGED", 409);
            }
        }
        if (prior) {
            const target = await tx.workspace.findFirst({
                where: {id: prior.classId, termId, ...input, type: "ADMIN_CLASS", isActive: true}, select: {id: true},
            });
            if (!target) throw structureError("该请求已建班，班级现状已改变，请刷新班级列表", "CLASS_CREATION_TARGET_CHANGED", 409);
            return {id: target.id, replay: true};
        }
        // Grade and workspace use Prisma-emulated relations; hold the grade through the insert.
        const grades = await tx.$queryRaw`SELECT id FROM "Grade" WHERE id = ${input.gradeId} AND "termId" = ${termId} FOR SHARE`;
        if (!grades.length) throw structureError("年级不存在或不属于该学期", "GRADE_INVALID", 404);
        const room = await insertAdministrativeClass(tx, termId, input);
        await tx.$executeRaw`INSERT INTO "AdministrativeClassCreation" ("schoolId", "requestId", "actorId", digest, "classId")
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${digest}, ${room.id})`;
        await writeAuditLog({
            schoolId, actorType: "ACCOUNT", actorAccountId: managerAccountId, action: "ADMIN_CLASS_CREATED",
            entityType: "WORKSPACE", entityId: room.id, summary: `创建行政班（${room.name}）`,
            metadata: {termId, ...input}, clientIp, userAgent, requestMethod: "POST", statusCode: 201,
            requestPath: termScope ? `/api/v2/admin/schools/${schoolId}/academic-terms/${termId}/structure/classes`
                : `/api/v2/admin/schools/${schoolId}/current-term/administrative-classes`,
        }, tx);
        return {id: room.id, replay: false};
    });
}

export async function readScopedClassCreationResult({managerAccountId, schoolId, termId, gradeId, requestId}) {
    if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
        typeof gradeId !== "string" || !gradeId.trim() || gradeId.length > 191)
        throw structureError("建班请求参数无效", "ADMIN_CLASS_INVALID");
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        await readScopedTerm(tx, schoolId, termId);
        const [prior] = await tx.$queryRaw`SELECT "classId" FROM "AdministrativeClassCreation"
            WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid AND "actorId" = ${managerAccountId}`;
        if (!prior) return null;
        return tx.workspace.findFirst({where: {id: prior.classId, termId, gradeId, type: "ADMIN_CLASS"}, select: {id: true}});
    });
}

export async function createManagedAdministrativeClassesBatch({managerAccountId, schoolId, termId, classes}) {
    await assertSchoolManager(managerAccountId, schoolId);
    await requireManagedTerm(prisma, schoolId, termId);
    if (!Array.isArray(classes) || classes.length < 1 || classes.length > 100) {
        throw structureError("批量行政班数量必须为1至100个", "ADMIN_CLASS_BATCH_INVALID");
    }
    const normalized = classes.map((item) => ({
        gradeId: item?.gradeId,
        code: normalizeWorkspaceCode(item?.code),
        name: typeof item?.name === "string" ? item.name.trim() : "",
        isStudentSelectable: item?.isStudentSelectable !== false,
    }));
    const validationErrors = normalized.flatMap((item, index) =>
        validateAdministrativeClassFields(item).map((message) => `第${index + 1}个班级：${message}`));
    const duplicateCodes = normalized.map((item) => item.code)
        .filter((code, index, all) => all.indexOf(code) !== index);
    if (duplicateCodes.length) validationErrors.push(`批次内代码重复：${[...new Set(duplicateCodes)].join("、")}`);
    if (validationErrors.length) {
        throw structureError("批量行政班配置无效", "ADMIN_CLASS_BATCH_INVALID", 422, {errors: validationErrors});
    }
    const gradeIds = [...new Set(normalized.map((item) => item.gradeId))];
    const [gradeCount, existingWorkspaces] = await Promise.all([
        prisma.grade.count({where: {id: {in: gradeIds}, termId}}),
        prisma.workspace.findMany({where: {termId, code: {in: normalized.map((item) => item.code)}}, select: {code: true}}),
    ]);
    if (gradeCount !== gradeIds.length) throw structureError("部分年级不存在或不属于该学期", "GRADE_INVALID", 404);
    if (existingWorkspaces.length) {
        throw structureError(
            `教学空间代码已存在：${existingWorkspaces.map((item) => item.code).join("、")}`,
            "WORKSPACE_CODE_EXISTS",
            409,
        );
    }
    return prisma.$transaction(async (tx) => {
        const created = [];
        for (const item of normalized) {
            created.push(await tx.workspace.create({
                data: {termId, ...item, type: "ADMIN_CLASS"},
                include: managedWorkspaceInclude,
            }));
        }
        return {count: created.length, classes: created};
    }, {timeout: 30000});
}

export async function getWorkspaceChangeImpact({managerAccountId, schoolId, workspaceId}, client = prisma) {
    await assertSchoolManager(managerAccountId, schoolId, client);
    const workspace = await client.workspace.findFirst({
        where: {id: workspaceId, term: {schoolId}},
        select: {id: true, code: true, name: true, type: true, isActive: true},
    });
    if (!workspace) throw structureError("教学空间不存在或不属于该学校", "WORKSPACE_NOT_FOUND", 404);
    const now = new Date();
    const [workspaceMembers, teachingAssignments, pendingInvitations, publicationHistory, activePublications,
        screenBindings, students, leaderships, sourceLinks] = await Promise.all([
        client.workspaceMember.count({where: {workspaceId}}),
        client.teachingAssignment.count({where: {workspaceId, isActive: true}}),
        client.workspaceMemberInvite.count({where: {workspaceId, claimedAt: null}}),
        client.publicationTarget.count({where: {workspaceId}}),
        client.publicationTarget.count({where: {
            workspaceId,
            publication: {status: "PUBLISHED", OR: [{expiresAt: null}, {expiresAt: {gt: now}}]},
        }}),
        workspace.type === "ADMIN_CLASS"
            ? client.classroomScreenBinding.count({where: {administrativeClassId: workspaceId, isActive: true}})
            : 0,
        workspace.type === "ADMIN_CLASS"
            ? client.administrativeClassStudent.count({where: {administrativeClassId: workspaceId}})
            : 0,
        workspace.type === "ADMIN_CLASS"
            ? client.administrativeClassLeadership.count({where: {administrativeClassId: workspaceId, isActive: true}})
            : 0,
        workspace.type === "ADMIN_CLASS"
            ? client.workspaceSourceClass.count({where: {administrativeClassId: workspaceId}})
            : client.workspaceSourceClass.count({where: {workspaceId}}),
    ]);
    const counts = {workspaceMembers, teachingAssignments, pendingInvitations, publicationHistory,
        activePublications, screenBindings, students, leaderships, sourceLinks};
    const warnings = [];
    if (activePublications) warnings.push(`仍有 ${activePublications} 条正在生效的作业或通知`);
    if (screenBindings) warnings.push(`仍绑定 ${screenBindings} 台启用中的班级大屏`);
    if (students) warnings.push(`仍有 ${students} 条学生行政班归属记录`);
    if (teachingAssignments || workspaceMembers) warnings.push(`仍关联教师访问或任课关系`);
    if (leaderships) warnings.push(`仍有 ${leaderships} 条班主任职责记录`);
    if (sourceLinks) warnings.push(workspace.type === "ADMIN_CLASS"
        ? `仍被 ${sourceLinks} 个走班教学班作为来源`
        : `仍关联 ${sourceLinks} 个来源行政班`);
    return {workspace, counts, warnings, requiresConfirmation: warnings.length > 0};
}

async function lockAdministrativeClass(tx, schoolId, classId) {
    const [row] = await tx.$queryRaw`SELECT w.id FROM "Workspace" w JOIN "AcademicTerm" t ON t.id = w."termId"
        WHERE w.id = ${classId} AND w.type = 'ADMIN_CLASS' AND t."schoolId" = ${schoolId} FOR UPDATE OF w`;
    if (!row) throw structureError("行政班不存在或不属于该学校", "ADMIN_CLASS_NOT_FOUND", 404);
    return requireAdministrativeClass(tx, schoolId, row.id);
}

function administrativeClassFields(existing, {code, name, isStudentSelectable}) {
    const input = {
        code: code === undefined ? existing.code : normalizeWorkspaceCode(code),
        name: name === undefined ? existing.name : String(name).trim(),
        gradeId: existing.gradeId,
    };
    const validationErrors = validateAdministrativeClassFields(input);
    if (validationErrors.length) {
        throw structureError("行政班配置无效", "ADMIN_CLASS_INVALID", 422, {errors: validationErrors});
    }
    return {code: input.code, name: input.name,
        ...(isStudentSelectable === undefined ? {} : {isStudentSelectable: Boolean(isStudentSelectable)})};
}

async function saveLockedAdministrativeClass(tx, existing, data) {
    const updatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
    try {
        return await tx.workspace.update({where: {id: existing.id}, data: {...data, updatedAt},
            include: {term: true, grade: true, subjectRules: true}});
    } catch (error) {
        if (error.code === "P2002") throw structureError("该教学空间代码已存在", "WORKSPACE_CODE_EXISTS", 409);
        throw error;
    }
}

export async function updateManagedAdministrativeClass({managerAccountId, schoolId, administrativeClassId,
    code, name, isStudentSelectable, isActive, confirmImpact = false, expectedUpdatedAt}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const existing = await lockAdministrativeClass(tx, schoolId, administrativeClassId);
        if (existing.isActive && isActive === false && !confirmImpact) {
            const impact = await getWorkspaceChangeImpact({managerAccountId, schoolId, workspaceId: existing.id}, tx);
            if (impact.requiresConfirmation) {
                throw structureError("停用行政班前需要确认影响", "ORGANIZATION_CHANGE_CONFIRMATION_REQUIRED", 409, impact);
            }
        }
        assertRecordVersion(existing, parseExpectedUpdatedAt(expectedUpdatedAt));
        return saveLockedAdministrativeClass(tx, existing, {
            ...administrativeClassFields(existing, {code, name, isStudentSelectable}),
            ...(isActive === undefined ? {} : {isActive: Boolean(isActive)}),
        });
    });
}

const maintenanceClassInclude = {grade: {select: {id: true, name: true}}};

function maintenanceClass({id, termId, grade, code, name, isStudentSelectable, isActive, updatedAt}) {
    return {id, termId, gradeName: grade?.name ?? null, code, name, isStudentSelectable, isActive, updatedAt};
}

async function lockMaintenanceTerm(tx, schoolId, expectedTermId) {
    const terms = await tx.$queryRaw`SELECT id, name FROM "AcademicTerm"
        WHERE "schoolId" = ${schoolId} AND status = 'ACTIVE' FOR SHARE`;
    const term = terms.length === 1 ? terms[0] : null;
    if (expectedTermId !== undefined && term?.id !== expectedTermId) {
        throw structureError("当前启用学期已改变，请刷新后重新选择班级", "CLASS_MAINTENANCE_TERM_CHANGED", 409);
    }
    return term;
}

function requireMaintenanceTermId(termId) {
    if (typeof termId !== "string" || !termId.trim() || termId.length > 191) {
        throw structureError("请提供当前学期", "ADMIN_CLASS_INVALID");
    }
}

export async function listInactiveCurrentClasses({managerAccountId, schoolId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const term = await lockMaintenanceTerm(tx, schoolId);
        const classes = term ? await tx.workspace.findMany({where: {termId: term.id, type: "ADMIN_CLASS", isActive: false},
            include: maintenanceClassInclude, orderBy: [{grade: {sortOrder: "asc"}}, {code: "asc"}]}) : [];
        return {schoolId, term, classes: classes.map(maintenanceClass)};
    });
}

export async function readCurrentClassMaintenance({managerAccountId, schoolId, termId, termScope, classId, preview = false}) {
    requireMaintenanceTermId(termId);
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const scope = termScope ? await readScopedTerm(tx, schoolId, termId) : await lockMaintenanceTerm(tx, schoolId, termId);
        const workspace = await tx.workspace.findFirst({where: {id: classId, termId, type: "ADMIN_CLASS"},
            include: maintenanceClassInclude});
        if (!workspace) throw structureError("该行政班不属于当前学期", "ADMIN_CLASS_NOT_FOUND", 404);
        const result = {schoolId, administrativeClass: maintenanceClass(workspace),
            ...(termScope ? {scopeVersion: scope.scopeVersion} : {})};
        if (!preview) return result;
        if (!workspace.isActive) throw structureError("该行政班已停用", "CLASS_MAINTENANCE_STATE_CHANGED", 409);
        return {...result, ...await readClassDeactivationImpact(tx, {managerAccountId, schoolId, workspace})};
    });
}

export async function maintainCurrentClass({managerAccountId, schoolId, termId, termScope, classId, action,
    expectedUpdatedAt, name, code, isStudentSelectable, impactToken, clientIp, userAgent}) {
    return prisma.$transaction(async tx => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        requireMaintenanceTermId(termId);
        const scope = termScope ? await assertScopedTerm(tx, schoolId, termId, termScope) : await lockMaintenanceTerm(tx, schoolId, termId);
        const existing = await lockAdministrativeClass(tx, schoolId, classId);
        if (existing.termId !== termId) throw structureError("该行政班不属于当前学期", "ADMIN_CLASS_NOT_FOUND", 404);
        const expected = typeof expectedUpdatedAt === "string" ? parseExpectedUpdatedAt(expectedUpdatedAt) : null;
        if (!expected || expected.toISOString() !== expectedUpdatedAt) {
            throw structureError("行政班版本无效，请刷新后再保存", "EXPECTED_UPDATED_AT_INVALID");
        }
        assertRecordVersion(existing, expected);

        let data, counts, change;
        if (action === "EDIT" && typeof name === "string" && typeof code === "string" && typeof isStudentSelectable === "boolean") {
            if (!existing.isActive) throw structureError("请先重新启用该行政班", "CLASS_MAINTENANCE_STATE_CHANGED", 409);
            data = administrativeClassFields(existing, {name, code, isStudentSelectable});
            change = "修改行政班";
        } else if (action === "DEACTIVATE" || action === "REACTIVATE") {
            const isActive = action === "REACTIVATE";
            if (existing.isActive === isActive) throw structureError("行政班启用状态已改变，请刷新后核对", "CLASS_MAINTENANCE_STATE_CHANGED", 409);
            if (!isActive) {
                if (typeof impactToken !== "string" || !/^[a-f0-9]{64}$/.test(impactToken)) {
                    throw structureError("停用前请先读取并核对影响", "CLASS_DEACTIVATION_PREVIEW_REQUIRED", 409);
                }
                // Screen creation and moves into this class must take a shared lock on the same
                // Workspace row. Changes they commit before we acquire it are visible here.
                const impact = await readClassDeactivationImpact(tx, {managerAccountId, schoolId, workspace: existing});
                if (impactToken !== impact.impactToken) {
                    throw structureError("关联数据已变化，请重新核对停用影响", "CLASS_DEACTIVATION_IMPACT_CHANGED", 409);
                }
                counts = impact.counts;
            }
            data = {isActive};
            change = isActive ? "重新启用行政班" : "停用行政班";
        } else {
            throw structureError("请核对行政班修改内容", "ADMIN_CLASS_INVALID");
        }
        const updated = await saveLockedAdministrativeClass(tx, existing, data);
        await writeAuditLog({schoolId, actorType: "ACCOUNT", actorAccountId: managerAccountId,
            action: "ADMIN_CLASS_UPDATED", entityType: "WORKSPACE", entityId: classId, summary: `${change}（${updated.name}）`,
            metadata: {termId, operation: action, before: {name: existing.name, code: existing.code,
                isStudentSelectable: existing.isStudentSelectable, isActive: existing.isActive}, ...data,
                ...(counts ? {impact: counts} : {})}, clientIp, userAgent, requestMethod: "PATCH", statusCode: 200,
            requestPath: termScope ? `/api/v2/admin/schools/${schoolId}/academic-terms/${termId}/structure/classes/${classId}/maintenance`
                : `/api/v2/admin/schools/${schoolId}/current-term/administrative-classes/maintenance/${classId}`}, tx);
        return {schoolId, administrativeClass: maintenanceClass(updated), ...(termScope ? {scopeVersion: scope.scopeVersion} : {})};
    });
}

export async function replaceAdministrativeClassSubjectRules({
    managerAccountId,
    schoolId,
    administrativeClassId,
    subjectRules,
    removeConflictingSources = false,
    expectedUpdatedAt,
}) {
    await assertSchoolManager(managerAccountId, schoolId);
    const normalized = normalizeSubjectRules(subjectRules);
    if (!normalized.valid) {
        throw structureError("行政班授课规则无效", "SUBJECT_RULES_INVALID", 422, {errors: normalized.errors});
    }
    const walkingSubjectIds = new Set(normalized.rules
        .filter((item) => item.deliveryMode === "COURSE_GROUP")
        .map((item) => item.subjectId));
    return prisma.$transaction(async (tx) => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        const administrativeClass = await requireAdministrativeClass(tx, schoolId, administrativeClassId);
        await validateSubjects(tx, schoolId, normalized.rules.map((item) => item.subjectId));
        const conflictingSources = await tx.workspaceSourceClass.findMany({
            where: {
                administrativeClassId,
                workspace: {
                    type: "COURSE_GROUP",
                    ...(walkingSubjectIds.size > 0 ? {subjectId: {notIn: [...walkingSubjectIds]}} : {}),
                },
            },
            include: {workspace: {select: {id: true, code: true, name: true, subjectId: true}}},
        });
        if (conflictingSources.length && !removeConflictingSources) {
            throw structureError("新的授课规则与现有走班来源关系冲突", "SUBJECT_RULE_SOURCE_CONFLICT", 409,
                {courseGroups: conflictingSources.map((item) => item.workspace)});
        }
        await updateVersionedRecord({
            client: tx,
            model: "workspace",
            id: administrativeClass.id,
            expectedUpdatedAt,
            data: {updatedAt: new Date()},
        });
        if (conflictingSources.length) {
            await tx.workspaceSourceClass.deleteMany({
                where: {
                    administrativeClassId,
                    workspaceId: {in: conflictingSources.map((item) => item.workspaceId)},
                },
            });
        }
        await tx.administrativeClassSubject.deleteMany({where: {administrativeClassId}});
        if (normalized.rules.length) {
            await tx.administrativeClassSubject.createMany({
                data: normalized.rules.map((rule) => ({administrativeClassId, ...rule})),
            });
        }
        return requireAdministrativeClass(tx, schoolId, administrativeClass.id);
    });
}

const COURSE_GROUP_CODE_EXISTS = () => structureError("该教学空间代码已存在", "WORKSPACE_CODE_EXISTS", 409);

async function insertCourseGroup(tx, {termId, gradeId, subjectId, code, name, isStudentSelectable}) {
    try {
        return await tx.workspace.create({
            data: {termId, gradeId, subjectId, code, name, type: "COURSE_GROUP", isStudentSelectable: Boolean(isStudentSelectable)},
        });
    } catch (error) {
        if (error.code === "P2002") throw COURSE_GROUP_CODE_EXISTS();
        throw error;
    }
}

export async function createManagedCourseGroup({
    managerAccountId,
    schoolId,
    termId,
    gradeId,
    code,
    name,
    subjectId,
    sourceClassIds,
    isStudentSelectable = true,
}) {
    await assertSchoolManager(managerAccountId, schoolId);
    await requireManagedTerm(prisma, schoolId, termId);
    const cleanCode = normalizeWorkspaceCode(code);
    const cleanName = typeof name === "string" ? name.trim() : "";
    const sources = normalizeSourceClassIds(sourceClassIds);
    const errors = validateCourseGroupFields({code: cleanCode, name: cleanName, subjectId, sourceClassIds: sources});
    if (errors.length) throw structureError("走班教学班配置无效", "COURSE_GROUP_INVALID", 422, {errors});
    const [grade, subject, duplicate] = await Promise.all([
        prisma.grade.findFirst({where: {id: gradeId, termId}}),
        prisma.subject.findFirst({where: {id: subjectId, schoolId}}),
        prisma.workspace.findUnique({where: {termId_code: {termId, code: cleanCode}}}),
    ]);
    if (!grade) throw structureError("年级不存在或不属于该学期", "GRADE_INVALID");
    if (!subject) throw structureError("科目不存在或不属于该学校", "SUBJECT_INVALID");
    if (duplicate) throw structureError("该教学空间代码已存在", "WORKSPACE_CODE_EXISTS", 409);
    return prisma.$transaction(async (tx) => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        await validateCourseGroupSources(tx, {schoolId, termId, gradeId, subjectId, sourceClassIds: sources});
        // The duplicate check above runs before the school lock, so a code that
        // another administrator created while this request waited is only
        // refused by the unique index. Report it as a conflict, not a crash.
        const workspace = await insertCourseGroup(tx, {
            termId,
            gradeId,
            subjectId,
            code: cleanCode,
            name: cleanName,
            isStudentSelectable: Boolean(isStudentSelectable),
        });
        await tx.workspaceSourceClass.createMany({
            data: sources.map((administrativeClassId) => ({workspaceId: workspace.id, administrativeClassId})),
        });
        return tx.workspace.findUnique({where: {id: workspace.id}, include: managedWorkspaceInclude});
    });
}

export async function updateManagedCourseGroup({
    managerAccountId,
    schoolId,
    courseGroupId,
    code,
    name,
    subjectId,
    sourceClassIds,
    isStudentSelectable,
    isActive,
    confirmImpact = false,
    expectedUpdatedAt,
}) {
    await assertSchoolManager(managerAccountId, schoolId);
    const existing = await prisma.workspace.findFirst({
        where: {id: courseGroupId, type: "COURSE_GROUP", term: {schoolId}},
        include: {sourceClasses: true, _count: {select: {publicationTargets: true, teachingAssignments: true}}},
    });
    if (!existing) throw structureError("走班教学班不存在", "COURSE_GROUP_NOT_FOUND", 404);
    if (existing.isActive && isActive === false && !confirmImpact) {
        const impact = await getWorkspaceChangeImpact({managerAccountId, schoolId, workspaceId: existing.id});
        if (impact.requiresConfirmation) {
            throw structureError("停用走班教学班前需要确认影响", "ORGANIZATION_CHANGE_CONFIRMATION_REQUIRED", 409, impact);
        }
    }
    const next = {
        code: code === undefined ? existing.code : normalizeWorkspaceCode(code),
        name: name === undefined ? existing.name : String(name).trim(),
        subjectId: subjectId === undefined ? existing.subjectId : subjectId,
        sourceClassIds: sourceClassIds === undefined
            ? existing.sourceClasses.map((item) => item.administrativeClassId)
            : normalizeSourceClassIds(sourceClassIds),
    };
    const errors = validateCourseGroupFields(next);
    if (errors.length) throw structureError("走班教学班配置无效", "COURSE_GROUP_INVALID", 422, {errors});
    const identityError = workspaceIdentityConflict(existing, {...existing, subjectId: next.subjectId});
    if (identityError) throw structureError(identityError.message, identityError.code, 409);
    const duplicate = await prisma.workspace.findFirst({
        where: {termId: existing.termId, code: next.code, NOT: {id: existing.id}},
    });
    if (duplicate) throw structureError("该教学空间代码已存在", "WORKSPACE_CODE_EXISTS", 409);
    const subject = await prisma.subject.findFirst({where: {id: next.subjectId, schoolId}});
    if (!subject) throw structureError("科目不存在或不属于该学校", "SUBJECT_INVALID");
    return prisma.$transaction(async (tx) => {
        await lockSchoolManagement(tx, managerAccountId, schoolId);
        await validateCourseGroupSources(tx, {
            schoolId, termId: existing.termId, gradeId: existing.gradeId,
            subjectId: next.subjectId, sourceClassIds: next.sourceClassIds,
        });
        await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${existing.id} FOR UPDATE`;
        const current = await tx.workspace.findUnique({where: {id: existing.id},
            include: {_count: {select: {publicationTargets: true, teachingAssignments: true}}}});
        if (!current) throw structureError("走班教学班不存在", "COURSE_GROUP_NOT_FOUND", 404);
        if (current.subjectId !== next.subjectId && !current._count.publicationTargets)
            current._count.publicationTargets = (await historicalPublicationTargets(tx, [current.id])).length;
        const conflict = workspaceIdentityConflict(current, {...existing, subjectId: next.subjectId});
        if (conflict) throw structureError(conflict.message, conflict.code, 409);
        await updateVersionedRecord({
            client: tx,
            model: "workspace",
            id: existing.id,
            expectedUpdatedAt,
            data: {
                code: next.code,
                name: next.name,
                subjectId: next.subjectId,
                ...(isStudentSelectable === undefined ? {} : {isStudentSelectable: Boolean(isStudentSelectable)}),
                ...(isActive === undefined ? {} : {isActive: Boolean(isActive)}),
            },
        }).catch((error) => {
            // The code uniqueness check ran before the school lock; a code that
            // appeared while this request waited surfaces here as a raw P2002.
            if (error.code === "P2002") throw COURSE_GROUP_CODE_EXISTS();
            throw error;
        });
        if (sourceClassIds !== undefined) {
            await tx.workspaceSourceClass.deleteMany({where: {workspaceId: existing.id}});
            await tx.workspaceSourceClass.createMany({
                data: next.sourceClassIds.map((administrativeClassId) => ({
                    workspaceId: existing.id,
                    administrativeClassId,
                })),
            });
        }
        return tx.workspace.findUnique({where: {id: existing.id}, include: managedWorkspaceInclude});
    });
}
