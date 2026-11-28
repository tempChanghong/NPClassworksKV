import {createHash} from "node:crypto";

export async function readClassDeactivationImpact(tx, {managerAccountId, schoolId, workspace}) {
    const {id, termId, updatedAt} = workspace;
    // One statement gives all categories the same database snapshot. Include identities as
    // well as counts, so replacing one related record with another also invalidates a preview.
    const [{links}] = await tx.$queryRaw`
        SELECT to_jsonb(related) AS links FROM (SELECT
          ARRAY(SELECT jsonb_build_array("accountId", role) FROM "WorkspaceMember"
                WHERE "workspaceId" = ${id} ORDER BY "accountId" COLLATE "C") AS "workspaceMembers",
          ARRAY(SELECT jsonb_build_array(id, position) FROM "TeachingAssignment"
                WHERE "workspaceId" = ${id} AND "isActive" ORDER BY id COLLATE "C") AS "teachingAssignments",
          ARRAY(SELECT id FROM "WorkspaceMemberInvite"
                WHERE "workspaceId" = ${id} AND "claimedAt" IS NULL ORDER BY id COLLATE "C") AS "pendingInvitations",
          ARRAY(SELECT "publicationId" FROM "PublicationTarget"
                WHERE "workspaceId" = ${id} ORDER BY "publicationId" COLLATE "C") AS "publicationHistory",
          ARRAY(SELECT jsonb_build_array(p.id, p.revision) FROM "PublicationTarget" target
                JOIN "Publication" p ON p.id = target."publicationId"
                WHERE target."workspaceId" = ${id} AND p.status = 'PUBLISHED'
                  AND p."publishAt" <= statement_timestamp()
                  AND (p."expiresAt" IS NULL OR p."expiresAt" > statement_timestamp())
                ORDER BY p.id COLLATE "C") AS "activePublications",
          ARRAY(SELECT jsonb_build_array(b.id, b."npepBindingRevision", ARRAY(
                    SELECT d.id FROM "NpepDevice" d WHERE d."screenBindingId" = b.id AND d."schoolId" = b."schoolId"
                      AND d."administrativeClassId" = b."administrativeClassId" AND d.state = 'ACTIVE'
                      AND d."bindingRevision" = b."npepBindingRevision" ORDER BY d.id))
                FROM "ClassroomScreenBinding" b
                WHERE b."administrativeClassId" = ${id} AND b."schoolId" = ${schoolId} AND b."isActive"
                ORDER BY b.id COLLATE "C") AS "screenBindings",
          ARRAY(SELECT id FROM "AdministrativeClassStudent"
                WHERE "administrativeClassId" = ${id} AND "isActive" ORDER BY id COLLATE "C") AS students,
          ARRAY(SELECT jsonb_build_array(id, position) FROM "AdministrativeClassLeadership"
                WHERE "administrativeClassId" = ${id} AND "isActive" ORDER BY id COLLATE "C") AS leaderships,
          ARRAY(SELECT "workspaceId" FROM "WorkspaceSourceClass"
                WHERE "administrativeClassId" = ${id} ORDER BY "workspaceId" COLLATE "C") AS "sourceLinks") related`;
    const counts = Object.fromEntries(Object.entries(links).map(([kind, rows]) => [kind, rows.length]));
    const impactToken = createHash("sha256")
        .update(JSON.stringify(["class-deactivation-v1", managerAccountId, schoolId, termId, id, updatedAt.toISOString(), links]))
        .digest("hex");
    return {counts, impactToken};
}
