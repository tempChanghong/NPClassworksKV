function normalizeText(value) {
    return typeof value === "string"
        ? value.normalize("NFKC").toLocaleLowerCase("zh-CN").replace(/[\p{P}\p{S}\s]+/gu, "")
        : "";
}

export function assignmentDuplicateKey(input) {
    const content = normalizeText(input?.content);
    if (content) return {reason: "CONTENT_MATCH", text: content};
    const title = normalizeText(input?.title);
    return title ? {reason: "TITLE_MATCH", text: title} : null;
}

export function assignmentDuplicateReason(input, candidate) {
    const a = assignmentDuplicateKey(input);
    const b = assignmentDuplicateKey(candidate);
    return a && b && a.reason === b.reason && a.text === b.text ? a.reason : null;
}

export function findDuplicateAssignmentCandidates(input, candidates = []) {
    return candidates.map((candidate) => ({
        candidate,
        reason: assignmentDuplicateReason(input, candidate),
    })).filter((item) => item.reason);
}
