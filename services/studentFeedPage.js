// Local completion records never leave the device. The index carries the identity,
// revision and grouping fields needed to apply filters before requesting bodies.
const indexSelect = {
    id: true, type: true, revision: true, status: true, subjectId: true, isCertified: true,
    boardDate: true, dueAt: true, publishAt: true, updatedAt: true, expiresAt: true, priority: true,
    contentJson: true,
    subject: {select: {id: true, name: true}},
    targets: {select: {workspaceId: true, workspace: {select: {id: true, name: true, type: true}}}},
};

export function parseStudentDetails(value) {
    if (typeof value !== "string" || value.length > 24 * 192) return null;
    const ids = value.split(",");
    if (ids.length > 24 || new Set(ids).size !== ids.length || ids.some(id => !id.trim() || id.length > 191)) return null;
    return ids;
}

export async function studentIndexPage(publication, query) {
    const rows = await publication.findMany({...query, select: indexSelect});
    // The original no-homework marker is meaningful only if the canonical text
    // was not edited by an older client. Read that text only for candidate rows.
    const candidates = rows.filter(row => row.contentJson?.kind === "NO_HOMEWORK").map(row => row.id);
    const markers = candidates.length ? await publication.findMany({
        where: {AND: [query.where, {id: {in: candidates}}]},
        select: {id: true, revision: true, title: true, content: true},
    }) : [];
    const byId = new Map(markers.map(marker => [marker.id, marker]));
    return rows.map(({contentJson, ...row}) => {
        const marker = byId.get(row.id);
        return {
            ...row, summaryOnly: true,
            ...(marker?.revision === row.revision ? {title: marker.title, content: marker.content} : {}),
            contentJson: {
                ...(marker ? {kind: contentJson.kind, version: contentJson.version} : {}),
                ...(contentJson?.preparation ? {preparation: contentJson.preparation} : {}),
            },
        };
    });
}
