import {withoutPreparation} from "./homeworkPreparation.js";
import {withoutCorrection} from "./homeworkInstructions.js";

function normalizeText(value) {
    return typeof value === "string"
        ? value.normalize("NFKC").toLocaleLowerCase("zh-CN").replace(/[\p{P}\p{S}\s]+/gu, "")
        : "";
}

function toHalfWidthAscii(value) {
    return value
        .replace(/\u3000/g, " ")
        .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
}

export function normalizeCopyText(value) {
    return typeof value === "string"
        ? toHalfWidthAscii(value.normalize("NFC")).toLocaleLowerCase("zh-CN").replace(/\s+/g, " ").trim()
        : "";
}

function canonicalCopyMetadata(value) {
    if (value == null) return null;
    if (Array.isArray(value)) return value.map(canonicalCopyMetadata);
    if (typeof value === "object") {
        const entries = Object.keys(value)
            .sort()
            .filter((key) => value[key] !== undefined)
            .map((key) => [key, canonicalCopyMetadata(value[key])]);
        return entries.length ? Object.fromEntries(entries) : null;
    }
    if (typeof value === "string") return normalizeCopyText(value);
    return value;
}

export function assignmentCopyKey(input) {
    const stripped = withoutCorrection(withoutPreparation(input?.contentJson));
    return {
        title: normalizeCopyText(input?.title),
        content: normalizeCopyText(input?.content),
        priority: typeof input?.priority === "string" && input.priority.trim()
            ? input.priority.trim().toUpperCase()
            : "NORMAL",
        contentJson: canonicalCopyMetadata(stripped),
    };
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
