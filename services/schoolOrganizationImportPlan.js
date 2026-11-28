import {activationHash as hash} from "./academicTermTransitionService.js";
import {pendingOrganizationSubject} from "../domain/schoolOrganizationImport.js";
import {workspaceIdentityConflict} from "../domain/workspaceIdentity.js";

const sorted = set => [...set].sort();
const selection = value => value ? "允许学生自选" : "学生不可自选";
const workspaceText = row => row ? row.name + " · " + selection(row.isStudentSelectable) : null;
const ruleText = row => row ? (row.deliveryMode === "ADMIN_CLASS" ? "随行政班" : "走班") + (row.isCompulsory ? " · 必修" : " · 非必修") : null;
const termFields = row => [row.id, row.academicYear, row.semester, row.name, row.status];

export function organizationDeclarationChanges(school, term, grade, declaration) {
    const expected = {schoolId: school.id, schoolCode: school.code, schoolName: school.name,
        termId: term.id, academicYear: term.academicYear, semester: term.semester, termName: term.name};
    const labels = {schoolId: "学校编号", schoolCode: "学校代码", schoolName: "学校名称", termId: "学期编号",
        academicYear: "学年", semester: "学期序号", termName: "学期名称"};
    const mismatches = Object.entries(declaration).filter(([key, value]) => key in expected && expected[key] !== value).map(([key, value]) => ({
        key: "declaration:" + key, path: "declaration." + key, action: "BLOCK", object: labels[key],
        message: "所选目标与文件声明不符。请核对文件或重新选择目标。", current: String(expected[key]), after: String(value)}));
    if ((declaration.gradeCode && declaration.gradeCode !== grade.code) ||
        (declaration.gradeName && declaration.gradeName !== grade.name)) {
        const display = (code, name) => [name, code].filter(Boolean).join(" · ");
        mismatches.push({key: "declaration:grade", path: "declaration.gradeCode", action: "BLOCK", object: "年级声明",
            message: "所选年级与文件声明不符。请选择文件所属年级，或换一份文件。",
            current: display(grade.code, grade.name), after: display(declaration.gradeCode, declaration.gradeName)});
    }
    return mismatches;
}

export function planSchoolOrganization(context, draft, issues) {
    const {school, term, grade, subjects, workspaces, historicalTargets, changedSubjectAccess, sourceDuties = []} = context;
    const changes = organizationDeclarationChanges(school, term, draft.grade, draft.declaration), evidence = [];
    const subjectsByCode = new Map(subjects.map(row => [row.code, row]));
    const workspacesByCode = new Map(workspaces.map(row => [row.code, row]));
    const subjectCodesById = new Map(subjects.map(row => [row.id, row.code]));
    const referencedSubjects = new Set(draft.subjects.map(row => row.code));
    const classPlans = new Map(), groupPlans = new Map(), groupDutyEvidence = new Map();
    const subjectPlans = new Map();
    const observe = (key, observed) => evidence.push({key, version: hash(observed)});
    const add = (key, path, action, object, current, after, message = null) =>
        changes.push({key, path, action, object, current, after, message});
    function diff(key, path, name, before, after, message = null) {
        add(key, path, before === after ? "KEEP" : before === null ? "ADD" : after === null ? "REMOVE" : "CHANGE",
            name, before, after, message);
    }
    function block(key, path, name, message, current = null, after = null) {
        add(key, path, "BLOCK", name, current, after, message);
    }
    observe("term", draft.archivedCorrection ? [...termFields(term), term.updatedAt] : termFields(term));
    observe("grade", grade ? [grade.id, grade.name, grade.sortOrder] : null);
    for (const [index, issue] of issues.entries())
        block("validation:" + index, issue.path, "表格输入", issue.message);

    const finish = () => {
        evidence.sort((a, b) => a.key.localeCompare(b.key));
        return {preview: {termId: term.id, termStatus: term.status, gradeCode: draft.grade.code,
            canApply: changes.every(row => row.action !== "BLOCK"),
            version: hash([draft, evidence]), evidence, changes}, subjectPlans, classPlans, groupPlans, grade};
    };
    if (changes.length) return finish();

    if (draft.archivedCorrection)
        diff("grade", "grade", "年级 " + draft.grade.code, grade ? `${grade.name} · 顺序 ${grade.sortOrder}` : null,
            `${draft.grade.name} · 顺序 ${draft.grade.sortOrder}`);
    else if (grade && grade.name !== draft.grade.name)
        block("grade", "grade.name", draft.grade.code, "此代码已属于所选学期的年级。请使用其现有名称，或先在年级管理修改名称。", grade.name, draft.grade.name);
    else diff("grade", "grade", "年级 " + draft.grade.code, grade?.name ?? null, draft.grade.name);

    draft.subjects.forEach((item, index) => {
        const current = subjectsByCode.get(item.code);
        const key = "subject:" + item.code, path = "subjects[" + index + "]";
        const label = "学科 " + item.code;
        if (!draft.archivedCorrection || current) subjectPlans.set(item.code, {item, current});
        if (draft.archivedCorrection && !current)
            block(key, path + ".code", label, "此代码尚未建在全校学科目录。请先补设学科，再返回预览。", null, item.name);
        else if (current && current.name !== item.name)
            block(key, path + ".name", label, "同代码学科名称不同。请用全校现有名称，或在学科目录核对后修改。", current.name, item.name);
        else diff(key, path, label, current?.name ?? null, item.name,
            current ? "沿用全校学科及其类别和顺序。" : "新增后全校可见。");
    });
    function knownSubject(code) {
        referencedSubjects.add(code);
        return subjectsByCode.has(code) || subjectPlans.has(code);
    }
    function currentRules(room) {
        return new Map((room?.subjectRules ?? []).map(rule => [subjectCodesById.get(rule.subjectId), rule]));
    }
    function checkWorkspace(item, current, type, key, path) {
        if (!current) return true;
        const identity = workspaceIdentityConflict({...current, _count: {...current._count,
            publicationTargets: current._count.publicationTargets || Number(historicalTargets.has(current.id))}},
        {type, gradeId: grade?.id ?? null, subjectId: type === "COURSE_GROUP" ?
            subjectsByCode.get(item.subjectCode)?.id ?? pendingOrganizationSubject : null});
        if (identity) {
            block(key, path + (identity.code === "COURSE_GROUP_SUBJECT_LOCKED" ? ".subjectCode" : ".code"),
                item.name + "（" + item.code + "）", identity.message, current.name, item.name);
            return false;
        }
        if (!current.isActive) {
            block(key, path + ".code", item.code, "同代码对象已停用。请先单独恢复原对象，或改用新代码。", current.name, item.name);
            return false;
        }
        return true;
    }

    draft.administrativeClasses.forEach((item, index) => {
        const key = "class:" + item.code, path = "administrativeClasses[" + index + "]";
        const current = workspacesByCode.get(item.code), beforeRules = currentRules(current);
        const selectable = item.isStudentSelectable ?? current?.isStudentSelectable ?? true;
        const rules = item.replaceSubjectRules ? new Map() : new Map(beforeRules);
        const row = {item, current, selectable, rules, beforeRules, path};
        classPlans.set(item.code, row);
        if (!checkWorkspace(item, current, "ADMIN_CLASS", key, path)) return;
        diff(key, path, "行政班 " + item.code, workspaceText(current), workspaceText({...item, isStudentSelectable: selectable}));
        item.subjectRules.forEach((rule, ruleIndex) => {
            const at = path + ".subjectRules[" + ruleIndex + "]";
            if (knownSubject(rule.subjectCode)) rules.set(rule.subjectCode, rule);
            else block(key, at + ".subjectCode", item.name + " · " + rule.subjectCode, draft.archivedCorrection ?
                "本校无此学科。请先到学科目录补设。" : "本校未找到该学科，请先在表中填写学科名称，或选用目录中的学科。");
        });
        const touched = item.replaceSubjectRules ? new Set([...beforeRules.keys(), ...rules.keys()]) :
            new Set(item.subjectRules.map(rule => rule.subjectCode).filter(subjectCode => rules.has(subjectCode)));
        for (const subjectCode of sorted(touched)) {
            const before = beforeRules.get(subjectCode), after = rules.get(subjectCode);
            if (before) referencedSubjects.add(subjectCode);
            const ruleIndex = item.subjectRules.findIndex(rule => rule.subjectCode === subjectCode);
            const at = ruleIndex < 0 ? path + ".replaceSubjectRules" : path + ".subjectRules[" + ruleIndex + "].deliveryMode";
            const label = item.name + " · " + (subjectsByCode.get(subjectCode)?.name ?? subjectPlans.get(subjectCode)?.item.name ?? subjectCode);
            diff(key, at, label, ruleText(before), ruleText(after));
            const subjectId = subjectsByCode.get(subjectCode)?.id;
            if (after?.deliveryMode !== "ADMIN_CLASS" && current?.teachingAssignments.some(row => row.subjectId === subjectId && row.isActive))
                block(key, at, label, "此科已有任课，请先从任课入口处理。", ruleText(before), ruleText(after));
        }
    });

    const effectiveGroups = new Map(workspaces.filter(row => row.type === "COURSE_GROUP" &&
        row.gradeId === grade?.id).map(row => [row.code, {subjectCode: subjectCodesById.get(row.subjectId),
        sourceCodes: new Set(row.sourceClasses.map(source => source.administrativeClass.code)), active: row.isActive}]));
    const effectiveRule = (classCode, subjectCode) => classPlans.has(classCode) ?
        classPlans.get(classCode).rules.get(subjectCode) : currentRules(workspacesByCode.get(classCode)).get(subjectCode);
    draft.courseGroups.forEach((item, index) => {
        const key = "group:" + item.code, path = "courseGroups[" + index + "]";
        const current = workspacesByCode.get(item.code);
        const selectable = item.isStudentSelectable ?? current?.isStudentSelectable ?? true;
        const currentSubject = current ? subjectCodesById.get(current.subjectId) : null;
        const beforeSources = new Set((current?.sourceClasses ?? []).map(source => source.administrativeClass.code));
        const sourceCodes = new Set(item.replaceSources ? item.sourceClassCodes : [...beforeSources, ...item.sourceClassCodes]);
        const label = item.name + "（" + item.code + "）";
        groupPlans.set(item.code, {item, sourceCodes, current, selectable, beforeSources});
        if (!checkWorkspace(item, current, "COURSE_GROUP", key, path)) return;
        if (!knownSubject(item.subjectCode))
            block(key, path + ".subjectCode", label, draft.archivedCorrection ? "本校无此学科。请先到学科目录补设。" :
                "本校未找到该学科，请在学科表填写名称或选择现有代码。");
        if (currentSubject) referencedSubjects.add(currentSubject);
        if (!sourceCodes.size) block(key, path + ".sourceClassCodes", label, "走班教学班至少需要一个来源行政班。");
        diff(key, path, "教学班 " + item.code,
            current ? workspaceText(current) + " · " + currentSubject : null,
            workspaceText({...item, isStudentSelectable: selectable}) + " · " + item.subjectCode,
            current && currentSubject !== item.subjectCode ?
                "保留原 ID；同一教学空间已有成员 " + current._count.members + " 人、邀请 " + current._count.pendingInvitations + " 项。" : null);
        for (const classCode of sorted(new Set([...sourceCodes, ...beforeSources]))) {
            const room = workspacesByCode.get(classCode), planned = classPlans.get(classCode);
            const sourceName = planned?.item.name ?? room?.name ?? classCode;
            if (draft.archivedCorrection && current?.sourceClasses.some(({administrativeClass: original}) => original.code === classCode &&
                (original.termId !== term.id || original.gradeId !== grade?.id || original.type !== "ADMIN_CLASS"))) {
                block(key, path + ".sourceClassCodes", label + " · " + sourceName, "原来源关系的学期或年级不一致，请从教学班维护核对。");
                continue;
            }
            const beforeLinked = beforeSources.has(classCode), afterLinked = sourceCodes.has(classCode);
            const duties = draft.archivedCorrection && beforeLinked !== afterLinked && room ?
                sourceDuties.filter(row => row.administrativeClassId === room.id) : [];
            if (draft.archivedCorrection && beforeLinked !== afterLinked) {
                const scope = groupDutyEvidence.get(item.code) ?? [];
                scope.push([classCode, duties]);
                groupDutyEvidence.set(item.code, scope);
            }
            diff(key, path + ".sourceClassCodes", label + " · 来源 " + sourceName,
                beforeLinked ? "已关联" : null, afterLinked ? "已关联" : null,
                duties.length ? `${afterLinked ? "增加" : "移除"}由该来源班派生的班主任只读访问：${duties.map(row =>
                    (row.account.name ?? row.account.localUsername ?? row.account.id) + (row.position === "CO_HEAD_TEACHER" ? "（协同）" : "")).join("、")}。其他独立成员和职责不在此操作中修改。` : null);
            if (!sourceCodes.has(classCode)) continue;
            if ((room && (!room.isActive || room.type !== "ADMIN_CLASS" || room.gradeId !== grade?.id)) || (!room && !planned)) {
                block(key, path + ".sourceClassCodes", label + " · " + classCode, "来源必须是所选年级内的启用行政班。");
            } else if (current?.sourceClasses.some(source => source.administrativeClass.code === classCode &&
                source.administrativeClass.id !== room?.id)) {
                block(key, path + ".sourceClassCodes", label + " · " + sourceName,
                    "教学班有一条同码但编号不同的旧来源。请先在教学班维护中核对原来源关系。");
            } else if (effectiveRule(classCode, item.subjectCode)?.deliveryMode !== "COURSE_GROUP") {
                block(key, path + ".sourceClassCodes", label + " · " + sourceName,
                    "该班该科未设为走班。请改正授课方式或删除此来源。");
            }
        }
        effectiveGroups.set(item.code, {subjectCode: item.subjectCode, sourceCodes, active: true});
    });

    for (const [classCode, row] of classPlans) {
        for (const [subjectCode, before] of row.beforeRules) {
            if (before.deliveryMode !== "COURSE_GROUP" || row.rules.get(subjectCode)?.deliveryMode === "COURSE_GROUP") continue;
            const stillSources = [...effectiveGroups].filter(([, group]) =>
                (group.active || draft.archivedCorrection) && group.subjectCode === subjectCode && group.sourceCodes.has(classCode)).map(([code]) => code);
            if (stillSources.length) {
                const ruleIndex = row.item.subjectRules.findIndex(rule => rule.subjectCode === subjectCode);
                block("class:" + classCode, ruleIndex < 0 ? row.path + ".replaceSubjectRules" :
                    row.path + ".subjectRules[" + ruleIndex + "].deliveryMode", row.item.name + " · " + subjectCode,
                "仍是教学班 " + stillSources.join("、") + " 的来源。请明确处理这些来源关系。");
            }
        }
    }
    for (const subjectCode of sorted(referencedSubjects)) {
        const row = subjectsByCode.get(subjectCode);
        observe("subject:" + subjectCode, row ? [row.id, row.name, row.category, row.sortOrder] : null);
    }
    const relevantClasses = new Set(classPlans.keys());
    for (const row of groupPlans.values())
        for (const classCode of new Set([...row.sourceCodes, ...row.beforeSources])) relevantClasses.add(classCode);
    const relevantGroups = new Set(groupPlans.keys());
    for (const [code, group] of effectiveGroups)
        if ((group.active || draft.archivedCorrection) && [...group.sourceCodes].some(classCode => classPlans.has(classCode))) relevantGroups.add(code);

    for (const [prefix, codes] of [["class:", relevantClasses], ["group:", relevantGroups]]) {
        for (const code of sorted(codes)) {
            const row = workspacesByCode.get(code);
            const room = row ? {id: row.id, name: row.name, type: row.type, gradeId: row.gradeId, subjectId: row.subjectId,
                active: row.isActive, selectable: row.isStudentSelectable, rules: row.subjectRules,
                sources: row.sourceClasses.map(source => [source.administrativeClass.id, source.administrativeClass.code]),
                assignments: row.teachingAssignments, history: historicalTargets.has(row.id) || row._count.publicationTargets > 0,
                access: changedSubjectAccess.get(row.id) ?? null} : null;
            observe(prefix + code, draft.archivedCorrection && prefix === "group:" ?
                [room, groupDutyEvidence.get(code) ?? []] : room);
        }
    }
    return finish();
}
