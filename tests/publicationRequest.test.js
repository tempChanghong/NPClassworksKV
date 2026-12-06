import test from "node:test";
import assert from "node:assert/strict";
import {screenPublicationEditRequest, screenPublicationRequest, teacherPublicationRequest} from "../domain/publicationRequest.js";

test("screen creation keys are validated while legacy clients remain supported", () => {
    assert.equal(screenPublicationRequest({content: "legacy"}), null);
    for (const id of [null, 42, "", "a".repeat(101), "bad key"]) {
        assert.throws(() => screenPublicationRequest({clientRequestId: id}), {code: "INVALID_PUBLICATION_REQUEST_ID"});
    }
});

test("teacher creation keys validate IDs, ignore target order and allowDuplicate, and detect content changes", () => {
    assert.equal(teacherPublicationRequest({type: "NOTICE", content: "legacy"}), null);
    for (const id of [null, 42, "", "a".repeat(101), "bad key"]) {
        assert.throws(() => teacherPublicationRequest({clientRequestId: id}), {code: "INVALID_PUBLICATION_REQUEST_ID"});
    }
    const base = teacherPublicationRequest({
        clientRequestId: "tpub-1",
        type: "NOTICE",
        title: "通知",
        content: "明天集合",
        targetWorkspaceIds: ["ws-b", "ws-a"],
    });
    const retry = teacherPublicationRequest({
        allowDuplicate: true,
        targetWorkspaceIds: ["ws-a", "ws-b", "ws-a"],
        content: "明天集合",
        title: "通知",
        type: "NOTICE",
        clientRequestId: "tpub-1",
    });
    assert.deepEqual(retry, base);
    assert.notEqual(
        teacherPublicationRequest({clientRequestId: "tpub-1", type: "NOTICE", title: "通知", content: "改期通知", targetWorkspaceIds: ["ws-a", "ws-b"]}).hash,
        base.hash,
    );
});

test("request hashing ignores object key order and duplicate confirmation but detects content changes", () => {
    const first = screenPublicationRequest({clientRequestId: "request-1", content: "作业", contentJson: {a: 1, b: 2}});
    const retry = screenPublicationRequest({allowDuplicate: true, contentJson: {b: 2, a: 1}, content: "作业", clientRequestId: "request-1"});
    assert.deepEqual(retry, first);
    assert.notEqual(screenPublicationRequest({clientRequestId: "request-1", content: "修改"}).hash, first.hash);
});

test("screen edit request fingerprints freeze the source, version, target and content", () => {
    const draft = {clientRequestId: "edit-1", boardDate: "2026-12-03", targetWorkspaceIds: ["room"],
        contentJson: {optionalContent: "第九题", preparation: {date: "2026-12-04", text: "直尺"}}, content: "读第八页"};
    const accepted = screenPublicationEditRequest("source", 4, draft);
    const retry = {...draft, contentJson: {preparation: {text: "直尺", date: "2026-12-04"}, optionalContent: "第九题"}};
    assert.deepEqual(screenPublicationEditRequest("source", 4, retry), accepted);
    assert.equal(screenPublicationEditRequest("source", 4, {content: "旧客户端"}), null);
    assert.throws(() => screenPublicationEditRequest("source", 4, {...draft, clientRequestId: null}),
        {code: "INVALID_PUBLICATION_REQUEST_ID"});
    for (const request of [screenPublicationEditRequest("different", 4, draft), screenPublicationEditRequest("source", 5, draft),
        screenPublicationEditRequest("source", 4, {...draft, content: "读第九页"}),
        screenPublicationEditRequest("source", 4, {...draft, targetWorkspaceIds: ["other"]}),
        screenPublicationEditRequest("source", 4, {...draft, allowDuplicate: true})]) {
        assert.notEqual(request.hash, accepted.hash);
    }
});
