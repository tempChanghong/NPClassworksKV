import {createHash} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {presentTerm} from "./termPreparationService.js";

const fail = authorizationError;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const fingerprint = /^[a-f0-9]{64}$/;

function requestIdOf(value) {
    if (typeof value !== "string" || !uuid.test(value)) throw fail("无效的学期操作编号", "TERM_DETAILS_REQUEST_INVALID", 422);
    return value.toLowerCase();
}

function readDate(value) {
    if (value == null) return value;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
        throw fail("日期请使用 YYYY-MM-DD 格式", "INVALID_TARGET_TERM_DATE", 400);
    const date = new Date(value + "T00:00:00.000Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value)
        throw fail("请输入真实存在的日期", "INVALID_TARGET_TERM_DATE", 400);
    return date;
}

function fields(input) {
    const {termId = null, name, academicYear, semester, startsAt, endsAt} = input ?? {};
    if ((termId === null || name !== undefined) && (typeof name !== "string" || !name.trim() || name.trim().length > 191) ||
        termId !== null && (typeof termId !== "string" || !termId || termId.length > 191) ||
        termId === null && (!Number.isInteger(academicYear) || academicYear < 2000 || academicYear > 2200 ||
            !Number.isInteger(semester) || semester < 1 || semester > 3))
        throw fail("请核对学期名称、学年和期序", "INVALID_TARGET_TERM", 400);
    return {termId, name: name?.trim(), academicYear, semester, startsAt: readDate(startsAt), endsAt: readDate(endsAt)};
}

async function observe(tx, schoolId, accountId, proposed) {
    const {termId, name, academicYear, semester} = proposed;
    const current = termId === null ? null : await tx.academicTerm.findFirst({where: {schoolId, id: termId}});
    if (termId !== null && !current) throw fail("原学期不存在或不属于本校", "TERM_NOT_FOUND", 404);
    if (!current && await tx.academicTerm.findUnique({where: {schoolId_academicYear_semester: {schoolId, academicYear, semester}}, select: {id: true}}))
        throw fail("此学年及期序已存在，请返回并明确选择该学期", "TARGET_TERM_EXISTS", 409);
    const after = {name: name ?? current.name, academicYear: current?.academicYear ?? academicYear, semester: current?.semester ?? semester,
        status: current?.status ?? "DRAFT", startsAt: proposed.startsAt === undefined ? current?.startsAt ?? null : proposed.startsAt,
        endsAt: proposed.endsAt === undefined ? current?.endsAt ?? null : proposed.endsAt};
    if (after.startsAt && after.endsAt && after.endsAt < after.startsAt)
        throw fail("结束日期不能早于开始日期", "INVALID_TARGET_TERM_RANGE", 400);
    const before = presentTerm(current);
    return {schoolId, before, after, version: hash([schoolId, accountId, before, after, current?.updatedAt ?? null])};
}

export function previewTermDetails({accountId, schoolId, input}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(accountId, schoolId, tx);
        return observe(tx, schoolId, accountId, fields(input));
    }, {isolationLevel: "RepeatableRead"});
}

async function findReceipt(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", digest, result FROM "TermDetailsReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

export function getTermDetailsReceipt({accountId, schoolId, requestId: raw}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(accountId, schoolId, tx);
        const known = await findReceipt(tx, schoolId, requestIdOf(raw));
        if (known?.actorId !== accountId) throw fail("暂未找到本次学期资料回执", "TERM_DETAILS_RECEIPT_NOT_FOUND", 404);
        return known.result;
    });
}

export function commitTermDetails({accountId, schoolId, input, actorToken}) {
    return prisma.$transaction(async tx => {
        await lockTermActivation(tx, accountId, schoolId, actorToken);
        const draft = fields(input);
        const requestId = requestIdOf(input?.requestId);
        if (typeof input.expectedVersion !== "string" || !fingerprint.test(input.expectedVersion))
            throw fail("请先预览学期资料", "TERM_DETAILS_REQUEST_INVALID", 422);
        const digest = hash([draft, input.expectedVersion]);
        const known = await findReceipt(tx, schoolId, requestId);
        if (known) {
            if (known.actorId !== accountId || known.digest !== digest)
                throw fail("操作编号已用于其他请求", "TERM_DETAILS_REQUEST_CONFLICT", 409);
            return {state: "APPLIED", receipt: known.result};
        }
        const preview = await observe(tx, schoolId, accountId, draft);
        if (preview.version !== input.expectedVersion) return {state: "STALE", preview};
        const {name, startsAt, endsAt, academicYear, semester} = preview.after;
        const term = draft.termId === null
            ? await tx.academicTerm.create({data: {schoolId, name, startsAt, endsAt, academicYear, semester, status: "DRAFT"}})
            : await tx.academicTerm.update({where: {id: draft.termId}, data: {...(draft.name !== undefined && {name}),
                ...(draft.startsAt !== undefined && {startsAt}), ...(draft.endsAt !== undefined && {endsAt})}});
        const receipt = {requestId, schoolId, term: presentTerm(term)};
        await tx.$executeRaw`INSERT INTO "TermDetailsReceipt" ("schoolId", "requestId", "actorId", digest, result)
            VALUES (${schoolId}, ${requestId}::uuid, ${accountId}, ${digest}, ${JSON.stringify(receipt)}::jsonb)`;
        return {state: "APPLIED", receipt};
    }, termActivationTransaction);
}
