import {createHash} from "node:crypto";

// An evidence record is only valid for the exact credential, class and pairing generation.
export function bindingSnapshot(row) {
    return createHash("sha256").update(JSON.stringify([
        row.schoolId, row.id, row.administrativeClassId, row.deviceFingerprint, row.tokenHash,
        row.credentialVersion, row.npepBindingRevision, row.npepPairingRevision, row.isActive,
    ])).digest("hex");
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
