import {createHash} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {sanitizeHomeworkQuickDeadlines, sanitizeHomeworkQuickInputs} from "../domain/schoolHomeworkSettings.js";

const fields = {
    quickInputs: {column: "homeworkQuickInputs", version: "homeworkInputsVersion", sanitize: sanitizeHomeworkQuickInputs},
    quickDeadlines: {column: "homeworkQuickDeadlines", version: "homeworkDeadlinesVersion", sanitize: sanitizeHomeworkQuickDeadlines},
};
const sections = Object.keys(fields);
const content = {homeworkQuickDeadlines: true, homeworkQuickInputs: true};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = value => value && typeof value === "object" && !Array.isArray(value);
const invalid = (message, details = null) => authorizationError(message, "HOMEWORK_SETTINGS_INVALID", 422, details);
const baselineRequired = () => authorizationError(
    "此页缺少配置版本。请刷新或重新打开管理页并核对当前配置，再提交修改。", "HOMEWORK_SETTINGS_BASELINE_REQUIRED", 428);
const missingReceipt = () => authorizationError("未找到本人这次保存的回执", "HOMEWORK_SETTINGS_RECEIPT_NOT_FOUND", 404);

export async function getSchoolHomeworkSettings({managerAccountId, schoolId}) {
    await assertSchoolManager(managerAccountId, schoolId);
    return managementSettings(prisma, schoolId);
}

export async function getPublicSchoolHomeworkSettings(schoolId) {
    const school = await prisma.school.findUnique({
        where: {id: schoolId},
        select: content,
    });
    if (!school) throw authorizationError("学校不存在", "SCHOOL_NOT_FOUND", 404);
    return schoolSettings(school);
}

function schoolSettings(school) {
    return {
        quickDeadlines: sanitizeHomeworkQuickDeadlines(school?.homeworkQuickDeadlines),
        quickInputs: sanitizeHomeworkQuickInputs(school?.homeworkQuickInputs),
    };
}

async function managementSettings(client, schoolId) {
    const school = await client.school.findUnique({
        where: {id: schoolId},
        select: {...content, homeworkDeadlinesVersion: true, homeworkInputsVersion: true,
            subjects: {orderBy: [{sortOrder: "asc"}, {code: "asc"}], select: {id: true, name: true, code: true}}},
    });
    if (!school) throw authorizationError("学校不存在", "SCHOOL_NOT_FOUND", 404);
    return {schoolId, ...schoolSettings(school),
        versions: {quickInputs: school.homeworkInputsVersion, quickDeadlines: school.homeworkDeadlinesVersion},
        defaults: schoolSettings(null), subjects: school.subjects};
}

function readChanges(body) {
    if (!object(body?.expectedVersions) || !Object.hasOwn(body, "requestId")) throw baselineRequired();
    const requested = sections.filter(section => Object.hasOwn(body, section));
    if (!requested.length || Object.keys(body).some(key => !["requestId", "expectedVersions", ...sections].includes(key)))
        throw invalid("请选择需要保存的配置分区");
    if (Object.keys(body.expectedVersions).length !== requested.length ||
        requested.some(section => !Number.isInteger(body.expectedVersions[section]) ||
            body.expectedVersions[section] < 0 || body.expectedVersions[section] > 2147483647)) throw baselineRequired();
    if (typeof body.requestId !== "string" || !uuid.test(body.requestId)) throw invalid("保存请求编号无效");
    return requested.map(section => {
        try {
            return {section, expected: body.expectedVersions[section], value: fields[section].sanitize(body[section], {strict: true})};
        } catch (error) {
            throw invalid(error.message, {section});
        }
    });
}

async function validateSubjects(tx, schoolId, words) {
    const ids = [...new Set(words.flatMap(word => word.subjectIds))].sort();
    if (!ids.length) return;
    const matches = await tx.$queryRaw`SELECT id FROM "Subject"
        WHERE "schoolId" = ${schoolId} AND id = ANY(${ids}::varchar[]) ORDER BY id FOR KEY SHARE`;
    const known = new Set(matches.map(subject => subject.id));
    const rows = words.flatMap((word, index) => word.subjectIds.some(id => !known.has(id)) ? [index + 1] : []);
    if (rows.length) throw invalid("部分词条引用了已失效或不属于本校的学科，请重新选择。", {section: "quickInputs", rows});
}

export async function updateSchoolHomeworkSettings({managerAccountId, schoolId, body}) {
    return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "School" WHERE id = ${schoolId} FOR NO KEY UPDATE`;
        await tx.$queryRaw`SELECT "accountId" FROM "SchoolMember"
            WHERE "schoolId" = ${schoolId} AND "accountId" = ${managerAccountId} FOR SHARE`;
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const changes = readChanges(body);
        const requestId = body.requestId.toLowerCase();
        const digest = createHash("sha256").update(JSON.stringify(changes)).digest("hex");
        const key = {schoolId, requestId};
        const existing = await tx.schoolHomeworkSettingsReceipt.findUnique({where: {schoolId_requestId: key}});
        if (existing) {
            if (existing.actorId !== managerAccountId || existing.digest !== digest)
                throw authorizationError("此保存编号已关联另一项操作，请重新核对。", "HOMEWORK_SETTINGS_REQUEST_CONFLICT", 409);
            return existing.result;
        }
        const current = await managementSettings(tx, schoolId);
        const conflicts = changes.filter(change => change.expected !== current.versions[change.section]).map(change => change.section);
        if (conflicts.length) throw authorizationError("配置分区已被修改。本次未保存，请对照服务器当前配置。",
            "HOMEWORK_SETTINGS_CONFLICT", 409, {sections: conflicts, current});
        const words = changes.find(change => change.section === "quickInputs");
        if (words) await validateSubjects(tx, schoolId, words.value);
        const data = {};
        const applied = changes.filter(({section, value}) => JSON.stringify(current[section]) !== JSON.stringify(value));
        for (const {section, value} of applied) {
            data[fields[section].column] = value;
            data[fields[section].version] = {increment: 1};
        }
        if (applied.length) await tx.school.update({where: {id: schoolId}, data});
        const result = {requestId, applied: applied.map(change => change.section), settings: await managementSettings(tx, schoolId)};
        await tx.schoolHomeworkSettingsReceipt.create({data: {...key, actorId: managerAccountId, digest, result}});
        return result;
    });
}

export async function getSchoolHomeworkSettingsReceipt({managerAccountId, schoolId, requestId}) {
    await assertSchoolManager(managerAccountId, schoolId);
    if (typeof requestId !== "string" || !uuid.test(requestId)) throw missingReceipt();
    const row = await prisma.schoolHomeworkSettingsReceipt.findUnique({where: {schoolId_requestId: {schoolId, requestId}}});
    if (row?.actorId !== managerAccountId) throw missingReceipt();
    return row.result;
}
