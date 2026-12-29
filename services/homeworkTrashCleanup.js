import {prisma} from "../utils/prisma.js";

// Leave creation scope and request IDs intact for clients reconciling a lost
// response. A shared publication still belongs to its remaining destinations.
export async function purgeTrash() {
    const now = new Date();
    let purged = 0;
    for (;;) {
        const count = await prisma.$transaction(async tx => {
            const due = await tx.$queryRaw`
                SELECT t.id, t."publicationId", t."workspaceId", t."lastTarget", t."deletedRevision"
                FROM "HomeworkTrash" t
                WHERE t."restoredAt" IS NULL AND t."purgedAt" IS NULL AND t."expiresAt" <= ${now}
                ORDER BY t."expiresAt", t.id LIMIT 50 FOR UPDATE SKIP LOCKED`;
            for (const row of due) {
                // Never erase the shared history of another active target.
                // The trash row lock excludes restore, even on another worker.
                await tx.$executeRaw`
                        UPDATE "PublicationRevision" SET "purgedAt" = ${now},
                            snapshot = json_build_object('purged', true, 'type', 'ASSIGNMENT',
                                'status', snapshot->'status', 'subjectId', snapshot->'subjectId',
                                'targetWorkspaceIds', snapshot->'targetWorkspaceIds',
                                'boardDate', snapshot->'boardDate', 'creationScreenScope', snapshot->'creationScreenScope')
                        WHERE "publicationId" = ${row.publicationId} AND "purgedAt" IS NULL
                          AND revision <= ${row.deletedRevision}
                          AND ((${row.lastTarget} AND EXISTS (
                              SELECT 1 FROM "Publication" p WHERE p.id = ${row.publicationId}
                                AND p.status = 'WITHDRAWN' AND p.revision = ${row.deletedRevision}
                                AND NOT EXISTS (SELECT 1 FROM "PublicationTarget" pt WHERE pt."publicationId" = p.id)
                          )) OR (NOT ${row.lastTarget} AND snapshot->'targetWorkspaceIds' IS NOT NULL
                              AND (snapshot->'targetWorkspaceIds')::jsonb = jsonb_build_array(${row.workspaceId}::text)))`;
                await tx.$executeRaw`UPDATE "HomeworkTrash" SET snapshot = NULL, "purgedAt" = ${now} WHERE id = ${row.id}`;
            }
            return due.length;
        });
        purged += count;
        if (count < 50) return purged;
    }
}

export function startTrashCleanup() {
    // Disabling new operations must not extend the retention of old entries.
    let running = false;
    async function run() {
        if (running) return;
        running = true;
        try { await purgeTrash(); }
        catch (err) { console.error("homework trash cleanup failed", err.code); }
        finally { running = false; }
    }
    void run();
    const timer = setInterval(run, 60_000);
    timer.unref();
    return () => clearInterval(timer);
}
