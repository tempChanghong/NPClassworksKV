export async function findTermActivationReceipt(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", "termId", result, digest FROM "TermActivationReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

export function listTermScreenPlacements(tx, schoolId, activationRequestId) {
    return tx.$queryRaw`SELECT "bindingId", "targetClassId", "targetClass",
        to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt" FROM "TermScreenPlacement"
        WHERE "schoolId" = ${schoolId} AND "activationRequestId" = ${activationRequestId}::uuid`;
}

export async function latestTermActivation(tx, schoolId, {accountId}) {
    const [row] = await tx.$queryRaw`SELECT "requestId" FROM "TermActivationReceipt" WHERE "schoolId" = ${schoolId}
            AND "actorId" = ${accountId} AND coalesce(result->>'operation', 'ACTIVATE') = 'ACTIVATE'
            ORDER BY "createdAt" DESC, "requestId" DESC LIMIT 1`;
    return row ?? null;
}

export async function currentTermActivation(tx, schoolId, termId) {
    if (!termId) return null;
    const [row] = await tx.$queryRaw`SELECT a."requestId", r.result FROM "SchoolTermActivation" a
        JOIN "TermActivationReceipt" r ON r."schoolId"=a."schoolId" AND r."requestId"=a."requestId" AND r."termId"=a."termId"
        JOIN "AcademicTerm" t ON t.id=a."termId" AND t."schoolId"=a."schoolId" AND t.status='ACTIVE'
        WHERE a."schoolId"=${schoolId} AND a."termId"=${termId} AND coalesce(r.result->>'operation', 'ACTIVATE')='ACTIVATE'`;
    return row ?? null;
}

export async function recordedTermActivation(tx, schoolId, termId, bindingId, requestId = null) {
    const rows = await tx.$queryRaw`SELECT r."requestId", r.result FROM "TermActivationReceipt" r
        WHERE r."schoolId"=${schoolId} AND r."termId"=${termId}
          AND (${requestId}::uuid IS NULL OR r."requestId"=${requestId}::uuid)
          AND coalesce(r.result->>'operation', 'ACTIVATE')='ACTIVATE'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'screens')='array'
                  THEN r.result->'screens' ELSE '[]'::jsonb END) s
              WHERE s->>'bindingId'=${bindingId} AND s->>'rebound'='false' AND s->>'targetClass' IS NULL
                AND coalesce(s->>'placementNeeded','true')='true' AND coalesce(s->>'intentionallyRetained','false')='false')
        LIMIT 2`;
    return rows.length === 1 ? rows[0] : null;
}

export async function saveTermOperationReceipt(tx, {schoolId, requestId, accountId, termId, receipt, digest, activated = false}) {
    await tx.$executeRaw`INSERT INTO "TermActivationReceipt" ("schoolId", "requestId", "actorId", "termId", result, digest)
        VALUES (${schoolId}, ${requestId}::uuid, ${accountId}, ${termId}, ${JSON.stringify(receipt)}::jsonb, ${digest})`;
    if (activated) {
        await tx.$executeRaw`INSERT INTO "SchoolTermActivation" ("schoolId", "termId", "requestId")
            VALUES (${schoolId}, ${termId}, ${requestId}::uuid)
            ON CONFLICT ("schoolId") DO UPDATE SET "termId"=EXCLUDED."termId", "requestId"=EXCLUDED."requestId"`;
    }
}

export const isUnmatchedActivationScreen = row => !row.rebound && !row.intentionallyRetained && row.fromClass && !row.targetClass &&
    row.placementNeeded !== false;

export async function retainedTermScreens(tx, schoolId, termId, current) {
    const record = current === undefined ? await currentTermActivation(tx, schoolId, termId) : current;
    const retained = record?.result.screens.filter(isUnmatchedActivationScreen) ?? [];
    if (!retained.length) return [];
    const [bindings, placed] = await Promise.all([
        tx.classroomScreenBinding.findMany({where: {schoolId, isActive: true, id: {in: retained.map(row => row.bindingId)}},
            select: {id: true, name: true, administrativeClassId: true}}),
        listTermScreenPlacements(tx, schoolId, record.requestId),
    ]);
    const placedIds = new Set(placed.map(row => row.bindingId));
    const byId = new Map(bindings.map(row => [row.id, row]));
    return retained.filter(row => !placedIds.has(row.bindingId) && byId.get(row.bindingId)?.administrativeClassId === row.fromClass.id)
        .map(row => ({...row, name: byId.get(row.bindingId).name}));
}
