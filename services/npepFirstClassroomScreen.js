import {randomBytes} from "node:crypto";
import {digest, fail, OPAQUE_ID, UUID} from "../domain/npep/wire.js";
import {writeAuditLog} from "./auditLogService.js";

export async function prepareFirstClassroomScreen(tx, repository, actorId, schoolId, classId, body) {
    if (!body || !UUID.test(body.requestId) || typeof body.termId !== "string" || !OPAQUE_ID.test(body.termId) ||
        Object.keys(body).some(key => !["requestId", "termId"].includes(key))) fail(400, "INVALID_REQUEST");
    const {termId, requestId} = body;
    const [term] = await tx.$queryRaw`SELECT status::text FROM "AcademicTerm"
        WHERE id = ${termId} AND "schoolId" = ${schoolId} FOR SHARE`;
    if (term?.status !== "ACTIVE") fail(409, "TERM_NOT_ACTIVE");
    const [room] = await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${classId}
        AND "termId" = ${termId} AND type = 'ADMIN_CLASS' AND "isActive" FOR UPDATE`;
    if (!room) fail(409, "BINDING_CHANGED");

    const fingerprint = digest(["first-screen", actorId, schoolId, termId, classId]);
    const prior = await repository.request(tx, schoolId, requestId);
    if (prior) {
        if (prior.digest !== fingerprint) fail(409, "IDEMPOTENCY_CONFLICT");
        // A moved or retired binding cannot become the target of a later admission setup.
        const current = await tx.classroomScreenBinding.findFirst({
            where: {id: prior.result.screenBindingId, administrativeClassId: classId, schoolId,
                isActive: true, npepBindingRevision: prior.bindingRevision},
            select: {id: true},
        });
        if (!current) fail(409, "BINDING_CHANGED");
        return {created: false, data: prior.result};
    }
    // Include retired bindings. The first-screen action must never revive or replace one.
    if (await tx.classroomScreenBinding.findFirst({where: {administrativeClassId: classId}, select: {id: true}}))
        fail(409, "FIRST_SCREEN_EXISTS");
    const screen = await tx.classroomScreenBinding.create({
        data: {schoolId, administrativeClassId: classId, createdByAccountId: actorId, name: "教室大屏",
            tokenHash: randomBytes(32).toString("hex"), npepPairingEnabled: false},
        select: {id: true, npepBindingRevision: true},
    });
    const result = {schoolId, termId, classId, screenBindingId: screen.id};
    await repository.saveRequest(tx, schoolId, requestId, {digest: fingerprint, target: classId,
        bindingRevision: screen.npepBindingRevision, result});
    await writeAuditLog({schoolId, actorAccountId: actorId, actorType: "ACCOUNT", action: "FIRST_CLASSROOM_SCREEN_PREPARED",
        entityType: "SCREEN", entityId: screen.id, summary: "登记本班首台教室大屏", metadata: {termId, classId},
        requestPath: `/api/v2/npep/schools/${schoolId}/classes/${classId}/first-screen`, requestMethod: "POST", statusCode: 201}, tx);
    return {created: true, data: result};
}
