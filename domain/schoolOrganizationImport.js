import {normalizeWorkspaceCode, validateWorkspaceCode, validGradeName} from "./academicStructureManagement.js";

const clean = value => typeof value === "string" ? value.trim() : "";
const code = normalizeWorkspaceCode;
const categories = new Set(["CORE", "ELECTIVE", "OTHER"]);
const deliveryModes = new Set(["ADMIN_CLASS", "COURSE_GROUP"]);

export const organizationTermStatuses = ["DRAFT", "ACTIVE"];
// Comparing a proposed new subject with a missing existing subject is still an identity change.
export const pendingOrganizationSubject = Symbol("pending organization subject");
export const organizationRequestId = value => typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export const organizationVersion = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function normalizeSchoolOrganization(input) {
    const issues = [];
    const issue = (path, message) => issues.push({path, message});
    function list(value, path, max) {
        if (!Array.isArray(value) || value.length > max) {
            issue(path, "此表格式无效，或超过 " + max + " 行。");
            return [];
        }
        return value;
    }
    function readCode(value, path) {
        const normalized = code(value);
        if (!validateWorkspaceCode(normalized))
            issue(path, "代码需为 2 至 64 位，使用字母、数字、点、横线或下划线，并以字母或数字开头。");
        return normalized;
    }
    function fields(row, path) {
        const name = clean(row?.name);
        if (!validGradeName(name)) issue(path + ".name", "名称不能为空且不能超过 191 个字符。");
        return {code: readCode(row?.code, path + ".code"), name};
    }
    function order(value, path) {
        if (value === undefined) return 0;
        if (!Number.isInteger(value) || Math.abs(value) > 10000) issue(path, "排序需为 -10000 至 10000 的整数。");
        return value;
    }
    function flag(value, path, fallback) {
        if (value === undefined || value === null) return fallback;
        if (typeof value !== "boolean") issue(path, "请选择是或否。");
        return value === true;
    }
    function unique(rows, path, field) {
        const seen = new Set();
        for (const [index, row] of rows.entries()) {
            const value = row[field];
            if (value && seen.has(value)) issue(path + "[" + index + "]." + field, "此表中已有相同代码。");
            seen.add(value);
        }
    }
    const termId = clean(input?.termId);
    const termStatus = clean(input?.termStatus);
    const archivedCorrection = input?.archivedCorrection === true;
    const targetGradeId = archivedCorrection ? clean(input?.targetGradeId) || null : null;
    if (targetGradeId?.length > 191) issue("grade", "年级编号无效。请重新选择年级。");
    const declaration = {};
    const declared = input?.declaration;
    for (const key of ["schoolId", "schoolCode", "schoolName", "termId", "termName", "gradeCode", "gradeName"]) {
        if (declared?.[key] == null) continue;
        if (!validGradeName(declared[key])) issue("declaration." + key, "文件中的目标声明无效。");
        else declaration[key] = key === "schoolCode" || key === "gradeCode" ? code(declared[key]) : clean(declared[key]);
    }
    for (const key of ["academicYear", "semester"]) {
        if (declared?.[key] == null) continue;
        if (!Number.isInteger(declared[key])) issue("declaration." + key, "文件中的学期数字无效。");
        else declaration[key] = declared[key];
    }
    const grade = {...fields(input?.grade, "grade"), sortOrder: order(input?.grade?.sortOrder, "grade.sortOrder")};
    const subjects = list(input?.subjects ?? [], "subjects", 100).map((row, index) => {
        const path = "subjects[" + index + "]";
        const category = code(row?.category) || "OTHER";
        if (!categories.has(category)) issue(path + ".category", "学科类别需为 CORE、ELECTIVE 或 OTHER。");
        return {...fields(row, path), category, sortOrder: order(row?.sortOrder, path + ".sortOrder")};
    });
    const administrativeClasses = list(input?.administrativeClasses ?? [], "administrativeClasses", 100).map((row, index) => {
        const path = "administrativeClasses[" + index + "]";
        const rulePath = path + ".subjectRules";
        const subjectRules = list(row?.subjectRules ?? [], rulePath, 100).map((rule, ruleIndex) => {
            const at = rulePath + "[" + ruleIndex + "]";
            const deliveryMode = code(rule?.deliveryMode);
            if (!deliveryModes.has(deliveryMode)) issue(at + ".deliveryMode", "授课方式需为随行政班或走班。");
            if (archivedCorrection && deliveryMode === "ADMIN_CLASS" && rule?.isCompulsory == null)
                issue(at + ".isCompulsory", "旧文件未指明随班科目是必修还是选修，请明确选择。");
            return {subjectCode: readCode(rule?.subjectCode, at + ".subjectCode"), deliveryMode,
                isCompulsory: flag(rule?.isCompulsory, at + ".isCompulsory", deliveryMode === "ADMIN_CLASS")};
        });
        unique(subjectRules, rulePath, "subjectCode");
        return {...fields(row, path), subjectRules,
            isStudentSelectable: flag(row?.isStudentSelectable, path + ".isStudentSelectable", null),
            replaceSubjectRules: flag(row?.replaceSubjectRules, path + ".replaceSubjectRules", false)};
    });
    const courseGroups = list(input?.courseGroups ?? [], "courseGroups", 200).map((row, index) => {
        const path = "courseGroups[" + index + "]";
        const sourceClassCodes = list(row?.sourceClassCodes ?? [], path + ".sourceClassCodes", 100)
            .map(value => readCode(value, path + ".sourceClassCodes"));
        if (new Set(sourceClassCodes).size !== sourceClassCodes.length)
            issue(path + ".sourceClassCodes", "已重复选择同一来源班。");
        return {...fields(row, path), subjectCode: readCode(row?.subjectCode, path + ".subjectCode"), sourceClassCodes,
            isStudentSelectable: flag(row?.isStudentSelectable, path + ".isStudentSelectable", null),
            replaceSources: flag(row?.replaceSources, path + ".replaceSources", false)};
    });
    unique(subjects, "subjects", "code");
    unique(administrativeClasses, "administrativeClasses", "code");
    unique(courseGroups, "courseGroups", "code");
    const classCodes = new Set(administrativeClasses.map(row => row.code));
    courseGroups.forEach((row, i) => {
        if (classCodes.has(row.code)) issue("courseGroups[" + i + "].code", "同一学期内行政班与教学班不能共用代码。");
    });
    if (!archivedCorrection && !administrativeClasses.length && !courseGroups.length)
        issue("administrativeClasses", "至少填写一条行政班或教学班。");
    if (administrativeClasses.reduce((total, row) => total + row.subjectRules.length, 0) > 2500 ||
        courseGroups.reduce((total, row) => total + row.sourceClassCodes.length, 0) > 2500)
        issue("administrativeClasses", "本次授课规则或来源关系过多，请分表导入同一年级。");
    return {draft: {termId, termStatus, declaration, grade, subjects, administrativeClasses, courseGroups,
        ...(archivedCorrection ? {archivedCorrection, targetGradeId} : {})}, issues};
}
