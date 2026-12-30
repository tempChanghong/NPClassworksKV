import {createHash} from "node:crypto";

// An evidence record is only valid for the exact credential, class and pairing generation.
export function bindingSnapshot(row) {
    return createHash("sha256").update(JSON.stringify([
        row.schoolId, row.id, row.administrativeClassId, row.deviceFingerprint, row.tokenHash,
        row.credentialVersion, row.npepBindingRevision, row.npepPairingRevision, row.isActive,
    ])).digest("hex");
}

// Only for operator labels. A missing or stale event is never authority to release a device.
export const latestNativeLogin = {
    where: {action: "SCREEN_NATIVE_LOGIN", entityType: "ClassroomScreenBinding", success: true},
    select: {entityId: true, schoolId: true, metadata: true, createdAt: true},
    orderBy: [{createdAt: "desc"}, {id: "desc"}], take: 1,
};

export function currentNativeLogin(row) {
    const event = row.auditLogs?.[0];
    return event && event.schoolId === row.schoolId && event.entityId === row.id &&
        event.metadata?.snapshot === bindingSnapshot(row) ? event.createdAt : null;
}

// Login evidence only. Neither the device binding nor this event is a live heartbeat.
export function banjianObservation(row, now) {
    const login = currentNativeLogin(row);
    if (login && login <= now) return {state: "LOGIN_RECORDED", lastReportedAt: login};
    if (row.deviceFingerprint) return {state: "BOUND", lastReportedAt: null};
    return {state: row.loginCode && row.pinHash ? "CONFIGURED" : "NOT_CONFIGURED", lastReportedAt: null};
}

// Transport compatibility filter for deployed browsers. This is not device attestation.
// Native clients still have to pass the existing PIN, fingerprint and token checks.
export function browserScreenRequest(headers = {}) {
    return Object.hasOwn(headers, "origin")
        || Object.hasOwn(headers, "sec-fetch-site") || Object.hasOwn(headers, "sec-fetch-dest")
        || /^Mozilla\//i.test(headers["user-agent"] || "");
}

export function browserScreenClosed(req, res, next) {
    if (browserScreenRequest(req.headers) ||
        (req.method === "POST" && /^\/login\/?$/i.test(req.path)
            && /^device-/i.test(String(req.body?.deviceFingerprint || "").trim()))) {
        return res.status(410).json({
            success: false, code: "BROWSER_SCREEN_RETIRED", message: "网页大屏已停用，请在班笺中登录。",
        });
    }
    return next();
}

export function recordScreenSource(tx, row, action) {
    return tx.auditLog.create({data: {
        schoolId: row.schoolId, entityId: row.id, entityType: "ClassroomScreenBinding",
        actorType: "CLASSROOM_SCREEN", actorScreenBindingId: row.id, action,
        metadata: {snapshot: bindingSnapshot(row), credentialVersion: row.credentialVersion},
    }});
}
