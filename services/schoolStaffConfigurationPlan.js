import {localProviderId} from "../domain/localAccount.js";
import {activationHash} from "./academicTermTransitionService.js";

const captions = {
    PRIMARY: "主讲",
    CO_TEACHER: "协同任课",
    TEACHER: "教师",
    ASSISTANT: "助教",
    VIEWER: "只读",
    OWNER: "空间所有者",
};
const levels = ["VIEWER", "ASSISTANT", "TEACHER", "OWNER"];
const key = (...parts) => parts.join("\0");
const byCode = (rows) => new Map(rows.map((row) => [row.code, row]));
const asIssue = (problem, teacherIndex = null, kind = null, targetId = null, subjectId = null) => ({
    ...problem,
    teacherIndex,
    kind,
    targetId,
    subjectId,
});
const pathIssue = (problem) => {
    const match = /^teachers\[(\d+)\]/.exec(problem.path);
    return asIssue(problem, match ? Number(match[1]) : null);
};
export const publicDefinition = (doc) =>
    doc && {...doc, teachers: doc.teachers.map((t) => ({...t, credential: {mode: t.credential.mode}}))};

async function readStaffCatalog(tx, school, term, doc) {
    const roomCodes = new Set(),
        gradeCodes = new Set(),
        subjectCodes = new Set();
    for (const t of doc.teachers) {
        for (const a of t.teachingAssignments) {
            roomCodes.add(a.workspaceCode);
            subjectCodes.add(a.subjectCode);
        }
        for (const d of t.responsibilities.classLeaderships) roomCodes.add(d.classCode);
        for (const d of t.responsibilities.gradeLeaderships) gradeCodes.add(d.gradeCode);
    }
    const [rooms, grades, subjects, accounts] = await Promise.all([
        tx.workspace.findMany({
            where: {termId: term.id, code: {in: [...roomCodes]}},
            select: {
                id: true,
                name: true,
                code: true,
                type: true,
                gradeId: true,
                subjectId: true,
                isActive: true,
                subjectRules: {select: {subjectId: true, deliveryMode: true}},
            },
        }),
        tx.grade.findMany({where: {termId: term.id, code: {in: [...gradeCodes]}}, select: {id: true, code: true, name: true}}),
        tx.subject.findMany({
            where: {schoolId: school.id, code: {in: [...subjectCodes]}},
            select: {id: true, code: true, name: true},
        }),
        tx.account.findMany({
            where: {
                provider: "school-local",
                providerId: {in: doc.teachers.map((t) => localProviderId(school.code, t.username))},
            },
            select: {
                id: true,
                name: true,
                providerId: true,
                localUsername: true,
                localDisabled: true,
                localLockedUntil: true,
                tokenVersion: true,
                schoolMemberships: {select: {schoolId: true, role: true}},
                workspaceMemberships: {where: {workspace: {term: {schoolId: school.id}}}, take: 1, select: {workspaceId: true}},
            },
        }),
    ]);
    const roomsByCode = byCode(rooms),
        gradesByCode = byCode(grades),
        subjectsByCode = byCode(subjects);
    const accountsByLogin = new Map(accounts.map((a) => [a.providerId, a]));
    const roomIds = rooms.map((r) => r.id),
        gradeIds = grades.map((g) => g.id);
    const holder = {select: {id: true, name: true, localUsername: true}};
    const classDutyIds = [
        ...new Set(
            doc.teachers
                .flatMap((t) => t.responsibilities.classLeaderships)
                .map((d) => roomsByCode.get(d.classCode)?.id)
                .filter(Boolean),
        ),
    ];
    const [assignments, members, gradeDuties, classDuties, coveredSpaces] = await Promise.all([
        tx.teachingAssignment.findMany({
            where: {workspaceId: {in: roomIds}, subjectId: {in: subjects.map((s) => s.id)}},
            include: {account: holder},
            orderBy: {id: "asc"},
        }),
        tx.workspaceMember.findMany({
            where: {workspaceId: {in: roomIds}, accountId: {in: accounts.map((a) => a.id)}},
            select: {accountId: true, workspaceId: true, role: true},
        }),
        tx.gradeLeadership.findMany({where: {gradeId: {in: gradeIds}}, include: {account: holder}, orderBy: {id: "asc"}}),
        tx.administrativeClassLeadership.findMany({
            where: {administrativeClassId: {in: roomIds}},
            include: {account: holder},
            orderBy: {id: "asc"},
        }),
        tx.workspace.findMany({
            where: {
                termId: term.id,
                isActive: true,
                OR: [
                    {gradeId: {in: gradeIds}},
                    {type: "COURSE_GROUP", sourceClasses: {some: {administrativeClassId: {in: classDutyIds}}}},
                ],
            },
            select: {
                id: true,
                code: true,
                name: true,
                type: true,
                gradeId: true,
                sourceClasses: {where: {administrativeClassId: {in: classDutyIds}}, select: {administrativeClassId: true}},
            },
            orderBy: {id: "asc"},
        }),
    ]);
    const groupBy = (rows, makeKey) => {
        const map = new Map();
        for (const row of rows) {
            const k = makeKey(row);
            if (!map.has(k)) map.set(k, []);
            map.get(k).push(row);
        }
        return map;
    };
    const lessons = groupBy(assignments, (r) => key(r.workspaceId, r.subjectId));
    const gradeHolders = groupBy(gradeDuties, (r) => r.gradeId),
        classHolders = groupBy(classDuties, (r) => r.administrativeClassId);
    const gradeCoverage = groupBy(coveredSpaces, (r) => r.gradeId);
    const sourceCoverage = new Map();
    for (const room of coveredSpaces.filter((r) => r.type === "COURSE_GROUP")) {
        for (const {administrativeClassId} of room.sourceClasses) {
            if (!sourceCoverage.has(administrativeClassId)) sourceCoverage.set(administrativeClassId, []);
            sourceCoverage.get(administrativeClassId).push(room);
        }
    }
    const memberByKey = new Map(members.map((m) => [key(m.workspaceId, m.accountId), m.role]));
    return {
        roomsByCode,
        gradesByCode,
        subjectsByCode,
        accountsByLogin,
        lessons,
        gradeHolders,
        classHolders,
        gradeCoverage,
        sourceCoverage,
        memberByKey,
    };
}

export async function planStaff(tx, school, term, validation) {
    const doc = validation.normalized;
    const issues = validation.errors.map(pathIssue);
    const warnings = validation.warnings.map(pathIssue);
    const teachers = [];
    const writes = [];
    const evidence = [];
    const finish = () => {
        const version = activationHash([school, term, publicDefinition(doc), teachers, evidence, issues, warnings]);
        return {
            preview: {schoolId: school.id, termId: term.id, teachers, version, canApply: issues.length === 0, issues, warnings},
            writes,
        };
    };
    if (!doc) return finish();
    if (doc.schoolCode !== school.code)
        issues.push(asIssue({path: "schoolCode", code: "SCHOOL_MISMATCH", message: "文件学校代码与当前学校不同。"}));
    if (doc.term.academicYear !== term.academicYear || doc.term.semester !== term.semester)
        issues.push(asIssue({path: "term", code: "TERM_MISMATCH", message: "文件学年或期序与当前启用学期不同。"}));
    if (issues.length) {
        for (const [index, teacher] of doc.teachers.entries())
            teachers.push({index, username: teacher.username, name: teacher.name, accountId: null, changes: []});
        return finish();
    }

    const {
        roomsByCode,
        gradesByCode,
        subjectsByCode,
        accountsByLogin,
        lessons,
        gradeHolders,
        classHolders,
        gradeCoverage,
        sourceCoverage,
        memberByKey,
    } = await readStaffCatalog(tx, school, term, doc);
    const newPrimary = new Map();
    const personLabel = (a) => a.name + "（" + (a.localUsername || a.id) + "）";
    for (const [index, t] of doc.teachers.entries()) {
        const account = accountsByLogin.get(localProviderId(school.code, t.username)),
            accountId = account?.id ?? null;
        const changes = [],
            operations = [],
            access = new Map();
        const base = "teachers[" + index + "]";
        const addIssue = (field, code, message, kind, targetId = null, subjectId = null) =>
            issues.push(asIssue({path: base + field, code, message}, index, kind, targetId, subjectId));
        const change = (kind, targetId, subjectId, label, before, after) =>
            changes.push({kind, targetId, subjectId, label, before, after, changed: before !== after});
        const row = {index, username: t.username, name: t.name, accountId, changes};
        teachers.push(row);
        writes.push({person: t, accountId, operations});
        change(
            "ACCOUNT",
            accountId,
            null,
            t.username,
            account ? personLabel(account) : "未建号",
            account ? personLabel(account) : "新建普通教师",
        );
        if (account) {
            const local = account.schoolMemberships.find((m) => m.schoolId === school.id);
            const privileged = account.schoolMemberships.some((m) => ["OWNER", "ADMIN"].includes(m.role));
            const locked = account.localLockedUntil && account.localLockedUntil > new Date();
            evidence.push([account.id, account.tokenVersion, account.localDisabled, !!locked]);
            if (
                privileged ||
                (local ? local.role !== "VIEWER" : !account.workspaceMemberships.length) ||
                account.localUsername !== t.username
            )
                addIssue(".username", "ACCOUNT_PROTECTED", "该短账号不属于可导入的本校普通教师。", "ACCOUNT", accountId);
            else if (account.localDisabled || locked)
                addIssue(".username", "ACCOUNT_UNAVAILABLE", "账号已停用或锁定，请到教师账号页核对。", "ACCOUNT", accountId);
            else if (account.name !== t.name)
                addIssue(
                    ".name",
                    "ACCOUNT_NAME_MISMATCH",
                    "该短账号已属于" + personLabel(account) + "，请核对文件中的姓名。",
                    "ACCOUNT",
                    accountId,
                );
            if (t.credential.mode === "FIXED_PIN")
                warnings.push(
                    asIssue(
                        {
                            path: base + ".credential",
                            code: "KEEP_EXISTING_PIN",
                            message: "已有账号沿用原凭据，本行的固定 PIN 将忽略。",
                        },
                        index,
                        "ACCOUNT",
                        accountId,
                    ),
                );
        }
        function positionChange({kind, target, subjectId = null, desired, primary, caption, holders, path, label}) {
            const own = accountId && holders.find((r) => r.accountId === accountId);
            const current = own?.isActive ? caption(own.position) : own ? "已失效的" + caption(own.position) : "无";
            change(kind, target.id, subjectId, label, current, caption(desired));
            // Include actual identities (including equal-count replacements) independently of displayed names.
            evidence.push([
                kind,
                target.id,
                subjectId,
                own?.id ?? null,
                holders.filter((r) => r.isActive).map((r) => [r.id, r.accountId, r.position]),
            ]);
            const incumbent = holders.find((r) => r.isActive && r.position === primary && r.accountId !== accountId);
            const location = subjectId ? label : target.name + "（" + target.code + "）";
            if (own?.isActive && own.position !== desired)
                addIssue(path, "ROLE_CHANGED", location + "已有该教师的其他任课或岗位，请先核对原安排。", kind, target.id, subjectId);
            if (desired === primary) {
                const k = key(kind, target.id, subjectId);
                if (incumbent)
                    addIssue(
                        path,
                        "OCCUPIED",
                        location + "的现任" + caption(primary) + "为" + personLabel(incumbent.account) + "，请先处理原安排。",
                        kind,
                        target.id,
                        subjectId,
                    );
                if (newPrimary.has(k))
                    addIssue(
                        path,
                        "TWO_PRIMARY",
                        "文件中" + location + "已有另一位主要负责人：" + newPrimary.get(k),
                        kind,
                        target.id,
                        subjectId,
                    );
                newPrimary.set(k, t.username);
            }
            if (!own?.isActive || own.position !== desired)
                operations.push({kind, targetId: target.id, subjectId, position: desired});
        }
        for (const [j, a] of t.teachingAssignments.entries()) {
            const room = roomsByCode.get(a.workspaceCode),
                subject = subjectsByCode.get(a.subjectCode),
                path = ".teachingAssignments[" + j + "]";
            if (
                !room?.isActive ||
                !subject ||
                !(room.type === "ADMIN_CLASS"
                    ? room.subjectRules.some((r) => r.subjectId === subject.id && r.deliveryMode === "ADMIN_CLASS")
                    : room.type === "COURSE_GROUP" && room.subjectId === subject.id)
            ) {
                addIssue(
                    path,
                    "INVALID_LESSON",
                    "请核对当前学期的教学空间、学科和授课方式：" + a.workspaceCode + " / " + a.subjectCode,
                    "TEACHING",
                    room?.id,
                    subject?.id,
                );
                continue;
            }
            positionChange({
                kind: "TEACHING",
                target: room,
                subjectId: subject.id,
                desired: a.position,
                primary: "PRIMARY",
                caption: (p) => captions[p],
                holders: lessons.get(key(room.id, subject.id)) || [],
                path,
                label: room.name + "（" + room.code + "） · " + subject.name,
            });
            const role = a.position === "PRIMARY" ? "TEACHER" : "ASSISTANT";
            if (!access.has(room.id) || levels.indexOf(role) > levels.indexOf(access.get(room.id).role))
                access.set(room.id, {room, role});
        }
        for (const {room, role} of access.values()) {
            const current = memberByKey.get(key(room.id, accountId)),
                desired = levels.indexOf(current) >= levels.indexOf(role) ? current : role;
            change(
                "ACCESS",
                room.id,
                null,
                room.name + "（" + room.code + "）",
                current ? captions[current] : "无直接访问",
                captions[desired],
            );
            if (current !== desired) operations.push({kind: "ACCESS", targetId: room.id, role: desired});
        }
        for (const isGrade of [true, false]) {
            const scope = isGrade ? "gradeLeaderships" : "classLeaderships",
                kind = isGrade ? "GRADE_DUTY" : "CLASS_DUTY";
            const titles = isGrade
                ? {PRIMARY: "年级组长", DEPUTY: "副组长"}
                : {HEAD_TEACHER: "班主任", CO_HEAD_TEACHER: "协同班主任"};
            for (const [j, d] of t.responsibilities[scope].entries()) {
                const target = isGrade ? gradesByCode.get(d.gradeCode) : roomsByCode.get(d.classCode),
                    path = ".responsibilities." + scope + "[" + j + "]";
                if (!target || (!isGrade && (target.type !== "ADMIN_CLASS" || !target.isActive))) {
                    addIssue(path, "INVALID_DUTY", "当前学期找不到可办理的目标：" + (d.gradeCode || d.classCode), kind);
                    continue;
                }
                const coverage = (isGrade ? gradeCoverage : sourceCoverage).get(target.id) || [];
                evidence.push([kind, target.id, coverage.map((r) => r.id)]);
                const dutyScope = isGrade
                    ? "可办本年级全部 " + coverage.length + " 个启用教学空间"
                    : "可办本班" +
                      (coverage.length ? "，可查看来源走班 " + coverage.map((r) => r.code).join("、") : "，当前无关联走班");
                positionChange({
                    kind,
                    target,
                    desired: d.position,
                    primary: isGrade ? "PRIMARY" : "HEAD_TEACHER",
                    caption: (p) => titles[p],
                    holders: (isGrade ? gradeHolders : classHolders).get(target.id) || [],
                    path,
                    label: target.name + "（" + target.code + "） · " + dutyScope,
                });
            }
        }
    }
    return finish();
}
