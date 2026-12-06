import {createHash} from "node:crypto";
import {parseBoardDate, PUBLICATION_TYPES} from "./publication.js";

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
    }
    return value;
}

export function requireScreenPublicationRequestId(id) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) {
        throw Object.assign(new Error("无效的作业提交标识"), {code: "INVALID_PUBLICATION_REQUEST_ID", statusCode: 422});
    }
    return id;
}

export function requireTeacherPublicationRequestId(id) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) {
        throw Object.assign(new Error("无效的发布提交标识"), {code: "INVALID_PUBLICATION_REQUEST_ID", statusCode: 422});
    }
    return id;
}

export function teacherPublicationRequest(input) {
    const id = input?.clientRequestId;
    if (id === undefined) return null; // Existing clients remain supported.
    requireTeacherPublicationRequestId(id);
    const {clientRequestId, allowDuplicate, ...payload} = input;
    void clientRequestId;
    void allowDuplicate;
    if (Array.isArray(payload.targetWorkspaceIds) && payload.targetWorkspaceIds.every((item) => typeof item === "string")) {
        payload.targetWorkspaceIds = [...new Set(payload.targetWorkspaceIds)].sort();
    }
    return {id, hash: createHash("sha256").update(JSON.stringify(canonical(payload))).digest("hex")};
}

export function screenPublicationRequest(input) {
    const id = input?.clientRequestId;
    if (id === undefined) return null; // Existing clients remain supported.
    requireScreenPublicationRequestId(id);
    // allowDuplicate only confirms an earlier rejected attempt; it does not change content.
    const {clientRequestId, allowDuplicate, ...payload} = input;
    void clientRequestId;
    void allowDuplicate;
    return {id, hash: createHash("sha256").update(JSON.stringify(canonical(payload))).digest("hex")};
}

export function screenPublicationEditRequest(publicationId, expectedRevision, input) {
    if (input?.clientRequestId === undefined) return null;
    const {clientRequestId, ...payload} = input;
    return {id: requireScreenPublicationRequestId(clientRequestId),
        hash: createHash("sha256").update(JSON.stringify(canonical({publicationId, expectedRevision, payload}))).digest("hex")};
}

export function readScreenPublicationReceiptSnapshot(snapshot) {
    if (snapshot?.type !== PUBLICATION_TYPES.ASSIGNMENT || !Array.isArray(snapshot.targetWorkspaceIds) ||
        snapshot.targetWorkspaceIds.length !== 1) return null;

    const {schoolId, termId, administrativeClassId} = snapshot.creationScreenScope ?? {};
    const {subjectId} = snapshot;
    const [targetWorkspaceId] = snapshot.targetWorkspaceIds;
    const boardDate = parseBoardDate(snapshot.boardDate);
    if (!boardDate || ![schoolId, termId, administrativeClassId, subjectId, targetWorkspaceId]
        .every(id => typeof id === "string" && id.trim().length > 0)) return null;
    return {schoolId, termId, administrativeClassId, boardDate: boardDate.toISOString().slice(0, 10), subjectId, targetWorkspaceId};
}
