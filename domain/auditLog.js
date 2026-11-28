const SENSITIVE_KEYS = /(?:password|passphrase|pin|token|secret|authorization|cookie|hash|setupKey)/i;

function redactValue(value, depth, limitSize) {
    if (limitSize && depth > 5) return "[TRUNCATED]";
    const redactChild = item => redactValue(item, depth + 1, limitSize);
    if (Array.isArray(value)) return (limitSize ? value.slice(0, 50) : value).map(redactChild);
    if (!value || typeof value !== "object") {
        return limitSize && typeof value === "string" && value.length > 500 ? `${value.slice(0, 500)}…` : value;
    }
    const fields = Object.entries(value);
    return Object.fromEntries((limitSize ? fields.slice(0, 80) : fields).map(([key, item]) => [
        key,
        SENSITIVE_KEYS.test(key) ? "[REDACTED]" : redactChild(item),
    ]));
}

export function sanitizeAuditValue(value) {
    return redactValue(value, 0, true);
}

export function auditRequestPath(url) {
    if (typeof url !== "string") return null;
    const path = url.split(/[?#]/, 1)[0];
    if (path.startsWith("/")) return path.startsWith("//") ? null : path;
    if (!/^https?:\/\//i.test(path)) return null;
    try {
        return new URL(path).pathname;
    } catch {
        return null;
    }
}

export function auditRecordForReader(row) {
    // Imported and historical rows may predate redaction. Keep complete roster change records.
    return {...row, requestPath: auditRequestPath(row.requestPath), metadata: redactValue(row.metadata, 0, false)};
}
