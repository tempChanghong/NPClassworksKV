// A publication can keep a workspace in an earlier revision after its current
// targets have been edited. Purged historical bodies still retain these IDs.
export async function historicalPublicationTargets(client, workspaceIds) {
    if (!workspaceIds.length) return [];
    return client.$queryRaw`
        SELECT DISTINCT revision."publicationId", target.id AS "workspaceId"
        FROM "PublicationRevision" revision
        CROSS JOIN LATERAL jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(revision."snapshot"::jsonb -> 'targetWorkspaceIds') = 'array'
                THEN revision."snapshot"::jsonb -> 'targetWorkspaceIds' ELSE '[]'::jsonb END
        ) target(id)
        WHERE (revision."snapshot"::jsonb -> 'targetWorkspaceIds') ?| ${workspaceIds}::text[]
            AND target.id = ANY(${workspaceIds}::text[])`;
}
