export function normalizeNotificationDeliveryItems(items, limit = 100) {
    const normalized = (Array.isArray(items) ? items : []).map((item) => {
        const acknowledged = item?.acknowledged === true;
        return {
            publicationId: typeof item?.publicationId === "string" ? item.publicationId : "",
            revision: Number(item?.revision),
            displayed: item?.displayed === true || acknowledged,
            acknowledged,
        };
    }).filter((item) => (
        item.publicationId && Number.isInteger(item.revision) && item.revision > 0
    ));
    const merged = new Map();
    for (const item of normalized) {
        const key = JSON.stringify([item.publicationId, item.revision]);
        const previous = merged.get(key);
        if (previous) {
            previous.displayed ||= item.displayed;
            previous.acknowledged ||= item.acknowledged;
        } else if (merged.size < limit) merged.set(key, item);
    }
    return [...merged.values()];
}
