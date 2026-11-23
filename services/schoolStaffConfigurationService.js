import {randomInt} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {mapWithConcurrency} from "../utils/asyncPool.js";
import {organizationRequestId, organizationVersion} from "../domain/schoolOrganizationImport.js";
import {validateStaffConfigurationImport} from "../domain/staffConfigurationImport.js";
import {activationHash, lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {hashLocalPin} from "./localAccountService.js";
import {insertTeacherWithHash} from "./schoolTeacherAccountsService.js";
import {planStaff, publicDefinition} from "./schoolStaffConfigurationPlan.js";

const readOptions = {isolationLevel: "RepeatableRead", timeout: 30000};
const fail = (code, message, status = 409) => authorizationError(message, "STAFF_CONFIGURATION_" + code, status);
const cancelled = () => fail("CANCELLED", "本人已结束此申请。请重新预览后使用新的请求编号。");
const stale = () => fail("STALE", "学期、人员或教学安排已变化。原确认没有写入，请重新预览。");
const termFields = {
    id: true,
    name: true,
    status: true,
    academicYear: true,
    semester: true,
    startsAt: true,
    endsAt: true,
    updatedAt: true,
};

async function context(tx, schoolId) {
    const school = await tx.school.findUniqueOrThrow({
        where: {id: schoolId},
        select: {id: true, code: true, teacherAuthMode: true},
    });
    const active = await tx.academicTerm.findMany({where: {schoolId, status: "ACTIVE"}, select: termFields, take: 2});
    return {school, term: active.length === 1 ? active[0] : null};
}
export function staffConfigurationContext({managerAccountId, schoolId}) {
    return prisma.$transaction(async (tx) => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const {school, term} = await context(tx, schoolId);
        return {schoolId, schoolCode: school.code, mode: school.teacherAuthMode, term};
    }, readOptions);
}
function validateDocument(document, mode) {
    if (Array.isArray(document?.teachers) && document.teachers.length > 500)
        throw fail("DOCUMENT_LIMIT", "一次最多导入 500 名教师。", 422);
    const report = validateStaffConfigurationImport(document, mode);
    if (document && Object.hasOwn(document, "assignments"))
        report.errors.push({
            path: "assignments",
            code: "AMBIGUOUS_DOCUMENT",
            message: "请分别使用完整师资文件和普通教师分配文件。",
        });
    // The original file format defaults omitted lists to empty. A mistyped list must not lose a teacher's assignments.
    for (const [i, t] of (Array.isArray(document?.teachers) ? document.teachers : []).entries()) {
        for (const [field, value, list] of [
            ["teachingAssignments", t?.teachingAssignments, true],
            ["responsibilities", t?.responsibilities, false],
            ["responsibilities.gradeLeaderships", t?.responsibilities?.gradeLeaderships, true],
            ["responsibilities.classLeaderships", t?.responsibilities?.classLeaderships, true],
            ["credential", t?.credential, false],
        ]) {
            if (
                value !== undefined &&
                (list ? !Array.isArray(value) : !value || typeof value !== "object" || Array.isArray(value))
            )
                report.errors.push({
                    path: "teachers[" + i + "]." + field,
                    code: "INVALID_FIELD",
                    message: "该字段格式与完整师资文件不符。",
                });
        }
    }
    return report;
}
async function readPlan(tx, schoolId, input, submitting = false) {
    const {term, school} = await context(tx, schoolId);
    if (!term || input?.termId !== term.id)
        throw submitting ? stale() : fail("TERM_CHANGED", "当前学校的启用学期已变化，请重新打开开学配置。");
    const plan = await planStaff(tx, school, term, validateDocument(input.document, school.teacherAuthMode));
    return {...plan, school};
}
export function previewStaffConfiguration({managerAccountId, schoolId, input}) {
    return prisma.$transaction(async (tx) => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        return (await readPlan(tx, schoolId, input)).preview;
    }, readOptions);
}
async function receiptRow(tx, schoolId, id) {
    const [row] =
        await tx.$queryRaw`SELECT "actorId",digest,result FROM "StaffConfigurationReceipt" WHERE "schoolId"=${schoolId} AND "requestId"=${id}::uuid`;
    return row;
}
export function getStaffConfigurationReceipt({managerAccountId, schoolId, requestId}) {
    return prisma.$transaction(async (tx) => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const row = organizationRequestId(requestId) ? await receiptRow(tx, schoolId, requestId) : null;
        if (!row || row.actorId !== managerAccountId) throw fail("RECEIPT_NOT_FOUND", "未找到本人的这次师资导入回执。", 404);
        if (row.result.state === "CANCELLED") throw cancelled();
        return {state: "APPLIED", receipt: row.result};
    }, readOptions);
}
async function priorResult(tx, schoolId, requestId, actor, digest) {
    const prior = await receiptRow(tx, schoolId, requestId);
    if (!prior) return null;
    if (prior.actorId === actor && prior.result.state === "CANCELLED") throw cancelled();
    if (prior.actorId !== actor || prior.digest !== digest) throw fail("REQUEST_CONFLICT", "此请求编号已用于另一项办理。");
    return {state: "APPLIED", receipt: prior.result};
}
// A 404 is only an observation. Serialize cancellation with the original POST before allowing a new request.
export async function cancelStaffConfiguration({managerAccountId, schoolId, actorToken, requestId, input}) {
    if (
        !organizationRequestId(requestId) ||
        !organizationVersion(input?.expectedVersion) ||
        typeof input.termId !== "string" ||
        !input.termId ||
        input.termId.length > 191
    )
        throw fail("PREVIEW_REQUIRED", "请使用原申请的学期和核对编号。", 422);
    const termId = input.termId;
    requestId = requestId.toLowerCase();
    const digest = activationHash(["CANCELLED", termId, input.expectedVersion]);
    return prisma.$transaction(async (tx) => {
        await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
        const prior = await receiptRow(tx, schoolId, requestId);
        if (prior) {
            if (
                prior.actorId !== managerAccountId ||
                prior.result.termId !== termId ||
                (prior.result.state === "CANCELLED" && prior.digest !== digest)
            )
                throw fail("REQUEST_CONFLICT", "该请求已用于另一项办理。");
            return prior.result.state === "CANCELLED" ? prior.result : {state: "APPLIED", receipt: prior.result};
        }
        if (!(await tx.academicTerm.findFirst({where: {id: termId, schoolId}, select: {id: true}})))
            throw fail("TERM_CHANGED", "无法核对该请求原来的学校与学期。");
        const result = {state: "CANCELLED", schoolId, termId, requestId};
        await tx.$executeRaw`INSERT INTO "StaffConfigurationReceipt" ("schoolId","requestId","actorId",result,digest)
            VALUES (${schoolId},${requestId}::uuid,${managerAccountId},${JSON.stringify(result)}::jsonb,${digest})`;
        return result;
    }, termActivationTransaction);
}
function checkPlan(preview, expected) {
    if (preview.version !== expected) throw stale();
    if (!preview.canApply) throw fail("BLOCKED", "完整师资方案还有冲突，请修正后重新预览。", 422);
}
async function prepareNewTeachers(writes) {
    const used = new Set(writes.map((w) => w.person.credential.pin).filter(Boolean));
    const ready = await mapWithConcurrency(
        writes.filter((w) => !w.accountId),
        4,
        async ({person}) => {
            const credential = person.credential;
            let pin = credential.mode === "FIXED_PIN" ? credential.pin : null;
            if (credential.mode === "GENERATE_PIN") {
                do pin = String(randomInt(100000, 1000000));
                while (used.has(pin));
                used.add(pin);
            }
            return [person.username, {pin, hash: pin ? await hashLocalPin(pin) : null}];
        },
    );
    return new Map(ready);
}
async function applyRelation(tx, op, accountId) {
    if (op.kind === "ACCESS") {
        const row = {workspaceId: op.targetId, accountId};
        await tx.workspaceMember.upsert({
            where: {workspaceId_accountId: row},
            create: {...row, role: op.role},
            update: {role: op.role},
        });
        return;
    }
    if (op.kind === "TEACHING") {
        const row = {workspaceId: op.targetId, subjectId: op.subjectId, accountId};
        await tx.teachingAssignment.upsert({
            where: {workspaceId_subjectId_accountId: row},
            create: {...row, position: op.position},
            update: {position: op.position, isActive: true},
        });
        return;
    }
    const grade = op.kind === "GRADE_DUTY";
    const row = {[grade ? "gradeId" : "administrativeClassId"]: op.targetId, accountId};
    const model = grade ? tx.gradeLeadership : tx.administrativeClassLeadership;
    await model.upsert({
        where: {[grade ? "gradeId_accountId" : "administrativeClassId_accountId"]: row},
        create: {...row, position: op.position},
        update: {position: op.position, isActive: true},
    });
}
export async function commitStaffConfiguration({managerAccountId, schoolId, actorToken, input}) {
    if (!organizationRequestId(input?.requestId) || !organizationVersion(input?.expectedVersion))
        throw fail("PREVIEW_REQUIRED", "请先核对整份师资方案。", 422);
    const requestId = input.requestId.toLowerCase();
    // Tie replays to the non-secret file and original proof, even if school policy later changes.
    const digest = activationHash([
        input.termId,
        input.expectedVersion,
        publicDefinition(validateDocument(input.document, "LOCAL_PIN").normalized),
    ]);
    const checked = await prisma.$transaction(async (tx) => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const prior = await priorResult(tx, schoolId, requestId, managerAccountId, digest);
        if (prior) return prior;
        const plan = await readPlan(tx, schoolId, input, true);
        checkPlan(plan.preview, input.expectedVersion);
        return plan;
    }, readOptions);
    if (checked.receipt) return checked;
    // bcrypt runs outside the school write lock. Every target is checked again before using any of these hashes.
    const secrets = await prepareNewTeachers(checked.writes);
    try {
        return await prisma.$transaction(
            async (tx) => {
                await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
                const prior = await priorResult(tx, schoolId, requestId, managerAccountId, digest);
                if (prior) return prior;
                // Coordinate with established per-workspace editors that lock a class before changing its rules.
                await tx.$queryRaw`SELECT id FROM "AcademicTerm" WHERE id=${input.termId} AND "schoolId"=${schoolId} FOR SHARE`;
                const roomIds = [
                    ...new Set(
                        checked.preview.teachers
                            .flatMap((t) => t.changes)
                            .filter((change) => ["ACCESS", "TEACHING", "CLASS_DUTY"].includes(change.kind))
                            .map((change) => change.targetId),
                    ),
                ];
                if (roomIds.length)
                    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE "termId"=${input.termId} AND id=ANY(${roomIds}::varchar[]) ORDER BY id FOR SHARE`;
                const ids = checked.writes.map((w) => w.accountId).filter(Boolean);
                if (ids.length)
                    await tx.$queryRaw`SELECT id FROM "Account" WHERE id=ANY(${ids}::varchar[]) ORDER BY id FOR SHARE`;
                const {school, writes, preview} = await readPlan(tx, schoolId, input, true);
                checkPlan(preview, input.expectedVersion);
                const teachers = [],
                    appliedPins = [];
                for (const [index, {person, accountId, operations}] of writes.entries()) {
                    const fresh = !accountId,
                        secret = secrets.get(person.username);
                    const id = accountId ?? (await insertTeacherWithHash(tx, school, person.username, person.name, secret.hash));
                    for (const op of operations) await applyRelation(tx, op, id);
                    const changes = preview.teachers[index].changes.map((change) =>
                        change.kind === "ACCOUNT" ? {...change, targetId: id} : change,
                    );
                    teachers.push({username: person.username, name: person.name, accountId: id, created: fresh, changes});
                    if (fresh && secret.pin && input.requestPinDelivery === true) {
                        const {tokenVersion} = await tx.account.findUniqueOrThrow({where: {id}, select: {tokenVersion: true}});
                        appliedPins.push({username: person.username, accountId: id, version: tokenVersion, pin: secret.pin});
                    }
                }
                const receipt = {requestId, schoolId, termId: input.termId, teachers};
                await tx.$executeRaw`INSERT INTO "StaffConfigurationReceipt" ("schoolId","requestId","actorId",result,digest)
                VALUES (${schoolId},${requestId}::uuid,${managerAccountId},${JSON.stringify(receipt)}::jsonb,${digest})`;
                return {state: "APPLIED", receipt, ...(appliedPins.length ? {appliedPins} : {})};
            },
            {...termActivationTransaction, timeout: 120000},
        );
    } catch (error) {
        if (["P2002", "P2034"].includes(error.code)) throw stale();
        throw error;
    }
}
