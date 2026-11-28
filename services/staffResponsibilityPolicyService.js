import {createHash} from "node:crypto";
import {buildStaffResponsibilityDiagnostics} from "../domain/staffResponsibilities.js";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {lockTermActivation, termActivationTransaction} from "./academicTermTransitionService.js";
import {getStaffResponsibilityOverview} from "./staffResponsibilityService.js";

const ruleCodes = {
    gradeLeaderMustBeHomeroom: "GRADE_LEADER_NOT_HOMEROOM",
    gradeLeaderMustTeach: "GRADE_LEADER_NOT_TEACHING",
    homeroomMustTeach: "HOMEROOM_NOT_TEACHING",
};
const fields = Object.keys(ruleCodes);
const teachingCodes = new Set([ruleCodes.gradeLeaderMustTeach, ruleCodes.homeroomMustTeach]);
const policySelect = Object.fromEntries(fields.map(field => [field, true]));
const termSelect = {id: true, name: true, status: true, academicYear: true, semester: true, updatedAt: true};
const hash = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const version = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = value => typeof value === "string" && value.length > 0 && value.length <= 191;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const error = (message, code, status = 422) => authorizationError(message, code, status);
const missing = () => error("暂未找到本账号的岗位联动规则保存回执。", "STAFF_POLICY_RECEIPT_NOT_FOUND", 404);
const readTransaction = {isolationLevel: "RepeatableRead", timeout: 15000};

function reviewInput(input, committing) {
    if (!object(input?.changes) || !object(input.expected) || typeof input.scopeVersion !== "string" ||
        !version.test(input.scopeVersion) || committing && (typeof input.previewVersion !== "string" || !version.test(input.previewVersion))) {
        throw error("此页面缺少有效的规则核对依据。请刷新或重新打开管理页，核对最新规则后再保存。",
            "STAFF_POLICY_REVIEW_REQUIRED", 409);
    }
    const changedFields = fields.filter(field => Object.hasOwn(input.changes, field));
    if ((!id(input.termId) && input.termId !== null) || !changedFields.length ||
        Object.keys(input.changes).length !== changedFields.length || Object.keys(input.expected).length !== changedFields.length ||
        changedFields.some(field => typeof input.changes[field] !== "boolean" || typeof input.expected[field] !== "boolean" ||
            input.changes[field] === input.expected[field]) ||
        committing && (typeof input.requestId !== "string" || !uuid.test(input.requestId))) {
        throw error("请核对所选学期、明确修改的规则和原值。", "STAFF_POLICY_INVALID");
    }
    const changed = field => [field, input.changes[field]];
    return {termId: input.termId, scopeVersion: input.scopeVersion, changedFields,
        changes: Object.fromEntries(changedFields.map(changed)),
        expected: Object.fromEntries(changedFields.map(field => [field, input.expected[field]]))};
}

function issuesFor(overview, policies) {
    if (!overview) return [];
    const {grades, administrativeClasses, teacherAccounts} = overview;
    const gradeById = new Map(grades.map(row => [row.id, row]));
    const classById = new Map(administrativeClasses.map(row => [row.id, row]));
    const accountById = new Map(teacherAccounts.map(row => [row.id, row]));
    return buildStaffResponsibilityDiagnostics({school: policies, grades, administrativeClasses}).map(issue => {
        const grade = gradeById.get(issue.gradeId);
        const room = classById.get(issue.administrativeClassId);
        const role = (room ?? grade)?.leaderships?.find(row => row.accountId === issue.accountId);
        const account = role?.account ?? accountById.get(issue.accountId);
        return {key: [issue.code, issue.gradeId, room?.id, issue.accountId].filter(Boolean).join(":"),
            code: issue.code, severity: issue.severity, message: issue.message, gradeId: grade?.id ?? null,
            gradeName: grade?.name ?? "未设年级",
            classId: room?.id ?? null, className: room?.name ?? null, accountId: issue.accountId ?? null,
            teacherName: account?.name || account?.localUsername || (account ? "教师" : null),
            teacherLabel: account ? account.localUsername || account.email || ("账号 " + account.id.slice(-8)) : null,
            action: grade && teachingCodes.has(issue.code) && !account?.localDisabled ? "TEACHING" : room ? "CLASS_STAFF" : "GRADE_STAFF"};
    }).sort((left, right) => left.gradeName.localeCompare(right.gradeName) ||
        (left.className ?? "").localeCompare(right.className ?? "", "zh-CN", {numeric: true}) || left.key.localeCompare(right.key));
}

async function stateFor(tx, args, requestedTerm) {
    const {schoolId} = args;
    const [policies, terms] = await Promise.all([
        tx.school.findUniqueOrThrow({where: {id: schoolId}, select: policySelect}),
        tx.academicTerm.findMany({where: {schoolId}, select: termSelect, orderBy: [{academicYear: "desc"}, {semester: "desc"}, {id: "asc"}]}),
    ]);
    const active = terms.find(row => row.status === "ACTIVE") ?? null;
    const term = requestedTerm == null ? active : terms.find(row => row.id === requestedTerm);
    if (requestedTerm != null && !term)
        throw error("未找到本校的所选学期。", "STAFF_POLICY_TERM_NOT_FOUND", 404);
    const overview = term ? await getStaffResponsibilityOverview({...args, termId: term.id}, tx, {includePeople: false}) : null;
    const scopeVersion = hash([schoolId, term, active]);
    const termView = ({id, name, status, academicYear, semester}) => ({id, name, status, academicYear, semester});
    return {overview, current: {schoolId, policies, terms: terms.map(termView), term: term ? termView(term) : null,
        scopeVersion, issues: issuesFor(overview, policies)}};
}

function review({overview, current}, patch) {
    const staleFields = patch.changedFields.filter(field => patch.expected[field] !== current.policies[field]);
    const staleScope = current.term?.id !== (patch.termId ?? undefined) || current.scopeVersion !== patch.scopeVersion;
    if (staleFields.length || staleScope)
        return {state: "STALE", current, version: null, added: [], removed: [], changedFields: staleFields};
    const codes = new Set(patch.changedFields.map(field => ruleCodes[field]));
    const before = current.issues.filter(issue => codes.has(issue.code));
    const after = issuesFor(overview, {...current.policies, ...patch.changes}).filter(issue => codes.has(issue.code));
    const beforeKeys = new Set(before.map(issue => issue.key));
    const afterKeys = new Set(after.map(issue => issue.key));
    return {state: "READY", current, version: hash([patch, before, after]),
        added: after.filter(issue => !beforeKeys.has(issue.key)), removed: before.filter(issue => !afterKeys.has(issue.key)),
        changedFields: patch.changedFields};
}

export function getStaffResponsibilityPolicy(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        return (await stateFor(tx, args, args.termId)).current;
    }, readTransaction);
}

export function previewStaffResponsibilityPolicy(args) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(args.managerAccountId, args.schoolId, tx);
        const patch = reviewInput(args.input, false);
        return review(await stateFor(tx, args, patch.termId), patch);
    }, readTransaction);
}

async function findReceipt(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", digest, result FROM "SchoolStaffPolicyReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

export function getStaffResponsibilityPolicyReceipt({managerAccountId, schoolId, requestId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        if (!uuid.test(requestId ?? "")) throw missing();
        const row = await findReceipt(tx, schoolId, requestId);
        if (row?.actorId !== managerAccountId) throw missing();
        return row.result;
    }, readTransaction);
}

export function saveStaffResponsibilityPolicy(args) {
    const {schoolId, managerAccountId, actorToken, input} = args;
    return prisma.$transaction(async tx => {
        await lockTermActivation(tx, managerAccountId, schoolId, actorToken);
        const patch = reviewInput(input, true);
        const requestId = input.requestId.toLowerCase();
        const digest = hash([patch, input.previewVersion]);
        const previous = await findReceipt(tx, schoolId, requestId);
        if (previous && (previous.actorId !== managerAccountId || previous.digest !== digest))
            throw error("此编号已用于另一项操作，请重新核对。", "STAFF_POLICY_REQUEST_CONFLICT", 409);
        const observed = await stateFor(tx, args, patch.termId);
        if (previous) return {state: "APPLIED", current: observed.current, changedFields: patch.changedFields, receipt: previous.result};
        const preview = review(observed, patch);
        if (preview.state !== "READY" || preview.version !== input.previewVersion)
            return {state: "STALE", current: preview.current,
                changedFields: preview.state === "STALE" ? preview.changedFields : patch.changedFields, receipt: null,
                currentImpact: preview.state === "READY" ? {added: preview.added, removed: preview.removed} : null};
        const policies = await tx.school.update({where: {id: schoolId}, data: patch.changes, select: policySelect});
        const receipt = {requestId, schoolId, policies, changedFields: patch.changedFields, savedAt: new Date().toISOString()};
        await tx.$executeRaw`INSERT INTO "SchoolStaffPolicyReceipt" ("schoolId", "requestId", "actorId", digest, result)
            VALUES (${schoolId}, ${requestId}::uuid, ${managerAccountId}, ${digest}, ${JSON.stringify(receipt)}::jsonb)`;
        const current = {...observed.current, policies, issues: issuesFor(observed.overview, policies)};
        return {state: "APPLIED", current, changedFields: patch.changedFields, receipt};
    }, termActivationTransaction);
}
