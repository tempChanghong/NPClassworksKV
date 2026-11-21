export async function findTermActivationReceipt(tx, schoolId, requestId) {
    const [row] = await tx.$queryRaw`SELECT "actorId", "termId", result, digest FROM "TermActivationReceipt"
        WHERE "schoolId" = ${schoolId} AND "requestId" = ${requestId}::uuid`;
    return row;
}

export function listTermScreenPlacements(tx, schoolId, termId) {
    return tx.$queryRaw`SELECT "bindingId", "targetClassId", "targetClass",
        to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt" FROM "TermScreenPlacement"
        WHERE "schoolId" = ${schoolId} AND "termId" = ${termId}`;
}

export async function latestTermActivation(tx, schoolId, {accountId = null, termId = null}) {
    const [row] = accountId !== null
        ? await tx.$queryRaw`SELECT "requestId" FROM "TermActivationReceipt" WHERE "schoolId" = ${schoolId}
            AND "actorId" = ${accountId} ORDER BY "createdAt" DESC, "requestId" DESC LIMIT 1`
        : await tx.$queryRaw`SELECT result FROM "TermActivationReceipt" WHERE "schoolId" = ${schoolId}
            AND "termId" = ${termId} ORDER BY "createdAt" DESC, "requestId" DESC LIMIT 1`;
    return row ?? null;
}

export const isUnmatchedActivationScreen = row => !row.rebound && row.fromClass && !row.targetClass;

export async function retainedTermScreens(tx, schoolId, termId) {
    const record = await latestTermActivation(tx, schoolId, {termId});
    const retained = record?.result.screens.filter(isUnmatchedActivationScreen) ?? [];
    if (!retained.length) return [];
    const [bindings, placed] = await Promise.all([
        tx.classroomScreenBinding.findMany({where: {schoolId, isActive: true, id: {in: retained.map(row => row.bindingId)}},
            select: {id: true, name: true, administrativeClassId: true}}),
        listTermScreenPlacements(tx, schoolId, termId),
    ]);
    const placedIds = new Set(placed.map(row => row.bindingId));
    const byId = new Map(bindings.map(row => [row.id, row]));
    return retained.filter(row => !placedIds.has(row.bindingId) && byId.get(row.bindingId)?.administrativeClassId === row.fromClass.id)
        .map(row => ({...row, name: byId.get(row.bindingId).name}));
}
