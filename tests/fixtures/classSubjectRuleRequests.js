import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";

export function classRuleDraft(snapshot, changes, editArchived = false) {
    return {termId: snapshot.term.id, baselineVersion: snapshot.version, editArchived,
        rows: snapshot.rows.map(({subjectId, mode, compulsory}) => ({
            subjectId, mode, compulsory, ...changes.find(row => row.subjectId === subjectId),
        }))};
}

export function confirmedClassRules(draft, preview, requestId = randomUUID()) {
    return {...draft, previewVersion: preview.version, requestId, confirmClear: preview.clearsClass,
        confirmedSourceIds: preview.removals.map(row => row.groupId)};
}

export async function saveFullClassRules({request, path, termId, changes}) {
    const current = await request("GET", path + "?termId=" + termId);
    const draft = classRuleDraft(current, changes);
    const preview = await request("POST", path + "/preview", draft);
    assert.equal(preview.canApply, true, JSON.stringify(preview.issues));
    const result = await request("PUT", path, confirmedClassRules(draft, preview));
    assert.equal(result.state, "APPLIED");
    return result;
}
