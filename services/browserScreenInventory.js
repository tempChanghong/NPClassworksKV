import {bindingSnapshot} from "./browserScreenRetirement.js";
import {Prisma} from "../generated/prisma/client.ts";
import {rotateClassroomScreenCredential} from "./classroomScreenService.js";

async function describe(db, row) {
    const snapshot = bindingSnapshot(row);
    const base = {id: row.id, credentialVersion: row.credentialVersion, snapshot, locked: row.lockedUntil > new Date()};
    if (!row.deviceFingerprint) return {...base, status: "unbound"};
    const events = await db.auditLog.findMany({where: {
        schoolId: row.schoolId, entityType: "ClassroomScreenBinding", entityId: row.id,
        action: {in: ["SCREEN_NATIVE_LOGIN", "SCREEN_LOCAL_RECOVERY"]},
        metadata: {path: ["snapshot"], equals: snapshot}, success: true,
    }, distinct: ["action"], select: {action: true}});
    const nativeShape = /^[a-f0-9]{32}$/i.test(row.deviceFingerprint);
    const hint = nativeShape ? "native-format" : row.deviceFingerprint.startsWith("device-")
        ? "web-format" : "unknown-format";
    // A web heartbeat and a prefix alone do not prove that the current credential is web-owned.
    const heartbeat = Boolean(row.lastHeartbeatAt && row.heartbeatCredentialVersion === row.credentialVersion
        && row.heartbeatBindingRevision === row.npepBindingRevision);
    const status = events.some(e => e.action === "SCREEN_NATIVE_LOGIN") ? "protected"
        : events.some(e => e.action === "SCREEN_LOCAL_RECOVERY") && !nativeShape ? "browser" : "review";
    return {...base, hint, heartbeat, status};
}

export async function previewBrowserScreens(db, schoolId) {
    if (!schoolId?.trim()) throw new Error("Missing school");
    const bindings = await db.classroomScreenBinding.findMany({where: {schoolId}, orderBy: {id: "asc"}});
    const rows = [];
    for (const row of bindings) rows.push(await describe(db, row));
    return {schoolId, counts: counts(rows), rows};
}

function counts(rows) {
    const result = {};
    for (const {status} of rows) result[status] = (result[status] || 0) + 1;
    return result;
}

export async function releaseBrowserScreens(db, schoolId, plan) {
    if (!schoolId?.trim() || plan.schoolId !== schoolId || !Array.isArray(plan.rows)
        || !plan.rows.every(row => typeof row?.id === "string" && row.id)
        || new Set(plan.rows.map(row => row.id)).size !== plan.rows.length) throw new Error("Invalid school or plan");
    const rows = [];
    for (const item of plan.rows) {
        const {id} = item;
        if (item.confirmedBrowser !== true || item.workReviewed !== true || item.status !== "browser") {
            rows.push({id, status: "not-approved"});
            continue;
        }
        try {
            const status = await db.$transaction(async tx => {
                await tx.$queryRaw`SELECT "id" FROM "ClassroomScreenBinding" WHERE "id" = ${id} AND "schoolId" = ${schoolId} FOR UPDATE`;
                const row = await tx.classroomScreenBinding.findFirst({where: {schoolId, id}});
                if (!row || !row.deviceFingerprint) return "missing-or-released";
                const current = await describe(tx, row);
                if (current.status !== "browser" || current.snapshot !== item.snapshot
                    || current.credentialVersion !== item.credentialVersion) return "changed";
                const {count} = await tx.classroomScreenBinding.updateMany({
                    where: {schoolId, id, credentialVersion: row.credentialVersion,
                        tokenHash: row.tokenHash, deviceFingerprint: row.deviceFingerprint},
                    data: {...rotateClassroomScreenCredential(), deviceFingerprint: null, activatedAt: null,
                        lastUsedAt: null, lastHeartbeatAt: null, heartbeatCredentialVersion: null,
                        heartbeatBindingRevision: null, webLoginCredentialVersion: null, runtimeStatus: Prisma.DbNull},
                });
                if (!count) return "changed";
                await tx.auditLog.create({data: {schoolId, entityId: id, entityType: "ClassroomScreenBinding",
                    actorType: "SYSTEM", action: "SCREEN_BROWSER_RELEASE",
                    metadata: {snapshot: current.snapshot, credentialVersion: current.credentialVersion}}});
                return "released";
            });
            rows.push({id, status});
        } catch {
            rows.push({id, status: "transaction-failed"});
        }
    }
    return {schoolId, counts: counts(rows), rows};
}
