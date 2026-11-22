import {createHash} from "node:crypto";
import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";

export async function readScopedTerm(tx, schoolId, termId) {
    const rows = await tx.$queryRaw`SELECT id, "schoolId", name, status::text, xmin::text AS revision
        FROM "AcademicTerm" WHERE "schoolId" = ${schoolId} AND (id = ${termId} OR status = 'ACTIVE')
        ORDER BY id FOR SHARE`;
    const row = rows.find(item => item.id === termId);
    if (!row) throw authorizationError("未找到该校的指定学期", "TERM_NOT_FOUND", 404);
    const {revision, ...term} = row;
    const {revision: activeRevision, ...active} = rows.find(item => item.status === "ACTIVE") ?? {};
    const scopeVersion = createHash("sha256").update(JSON.stringify([schoolId, termId, revision, active.id, activeRevision])).digest("hex");
    return {term, activeTerm: active.id ? active : null, scopeVersion};
}

export async function assertScopedTerm(tx, schoolId, termId, {expectedScope}) {
    const scope = await readScopedTerm(tx, schoolId, termId);
    if (expectedScope !== scope.scopeVersion) {
        throw authorizationError("所选学期已变化，请重新载入并核对后再保存", "TERM_STRUCTURE_SCOPE_CHANGED", 409);
    }
    return scope;
}

export async function getScopedTermStructure({managerAccountId, schoolId, termId}) {
    return prisma.$transaction(async tx => {
        await assertSchoolManager(managerAccountId, schoolId, tx);
        const scope = await readScopedTerm(tx, schoolId, termId);
        const grades = await tx.grade.findMany({where: {termId}, orderBy: [{sortOrder: "asc"}, {code: "asc"}]});
        const gradeNames = new Map(grades.map(grade => [grade.id, grade.name]));
        const rooms = await tx.workspace.findMany({where: {termId, type: "ADMIN_CLASS"},
            orderBy: [{grade: {sortOrder: "asc"}}, {code: "asc"}], select: {
                id: true, termId: true, gradeId: true, code: true,
                name: true, isActive: true, isStudentSelectable: true, updatedAt: true,
            }});
        return {schoolId, ...scope, grades,
            classes: rooms.map(room => ({...room, gradeName: gradeNames.get(room.gradeId) ?? null}))};
    }, {isolationLevel: "RepeatableRead"});
}
