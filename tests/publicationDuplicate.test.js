import test from "node:test";
import assert from "node:assert/strict";
import {
    assignmentCopyKey,
    assignmentDuplicateReason,
    findDuplicateAssignmentCandidates,
} from "../domain/publicationDuplicate.js";

test("duplicate assignments ignore punctuation, whitespace and full-width differences", () => {
    assert.equal(assignmentDuplicateReason(
        {content: "完成练习册，第 10～12 页"},
        {content: "完成练习册 第10~12页"},
    ), "CONTENT_MATCH");
});

test("same title with different homework content is not treated as a duplicate", () => {
    assert.equal(assignmentDuplicateReason(
        {title: "今日作业", content: "练习册第10页"},
        {title: "今日作业", content: "练习册第11页"},
    ), null);
});

test("title-only assignments can still be detected", () => {
    assert.equal(assignmentDuplicateReason(
        {title: "背诵第一段", content: ""},
        {title: "背诵第一段", content: ""},
    ), "TITLE_MATCH");
});

test("candidate matching returns only suspected duplicates", () => {
    const duplicates = findDuplicateAssignmentCandidates(
        {content: "完成卷子"},
        [{id: "same", content: "完成卷子"}, {id: "different", content: "预习课文"}],
    );
    assert.deepEqual(duplicates.map((item) => item.candidate.id), ["same"]);
});

test("board copy key preserves operators, range symbols, titles, and copied metadata while normalizing whitespace and case", () => {
    assert.notDeepEqual(
        assignmentCopyKey({title: "数学", content: "计算 2+3"}),
        assignmentCopyKey({title: "数学", content: "计算 2−3"}),
    );
    assert.notDeepEqual(
        assignmentCopyKey({title: "数学", content: "计算 x²"}),
        assignmentCopyKey({title: "数学", content: "计算 x2"}),
    );
    assert.notDeepEqual(
        assignmentCopyKey({title: "数学", content: "完成练习 1-3"}),
        assignmentCopyKey({title: "数学", content: "完成练习 13"}),
    );
    assert.notDeepEqual(
        assignmentCopyKey({title: "第一课时", content: "完成练习"}),
        assignmentCopyKey({title: "第二课时", content: "完成练习"}),
    );
    assert.notDeepEqual(
        assignmentCopyKey({title: "数学", content: "完成基础题", contentJson: {optionalContent: "选做第1题"}}),
        assignmentCopyKey({title: "数学", content: "完成基础题", contentJson: {optionalContent: "选做第2题"}}),
    );
    assert.deepEqual(
        assignmentCopyKey({
            title: " 02  竞赛 ",
            content: "完成 竞赛作业。Ａ",
            contentJson: {preparation: {date: "2026-04-01", text: "直尺"}, optionalContent: "附加 1"},
        }),
        assignmentCopyKey({
            title: "02 竞赛",
            content: "完成  竞赛作业。a",
            contentJson: {optionalContent: "附加 1"},
        }),
    );
});
