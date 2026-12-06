import test from "node:test";
import assert from "node:assert/strict";
import {
    getTeacherTargetPreferences,
    saveTeacherTargetPreferences,
} from "../services/accountPreferenceService.js";

function createFakeDb(initialRecord = null) {
    let record = initialRecord ? structuredClone(initialRecord) : null;
    const db = {
        accountPreference: {
            async findUnique() {
                return record ? structuredClone(record) : null;
            },
            async create({data}) {
                record = {
                    accountId: data.accountId,
                    key: data.key,
                    value: structuredClone(data.value),
                    updatedAt: new Date("2026-12-06T08:00:00Z"),
                };
                return structuredClone(record);
            },
            async update({data}) {
                record = {
                    ...record,
                    value: structuredClone(data.value),
                    updatedAt: new Date("2026-12-06T08:01:00Z"),
                };
                return structuredClone(record);
            },
        },
        async $transaction(fn) {
            return fn(db);
        },
    };
    return {db, readRecord: () => record};
}

const fav = (id, savedAt = "2026-12-06T08:00:00Z") => ({
    type: "NOTICE",
    targetWorkspaceIds: [id],
    savedAt,
});

test("optimistic revision increments on create/update and rejects stale writes with 409", async () => {
    const {db} = createFakeDb();
    const empty = await getTeacherTargetPreferences("acc-1", db);
    assert.equal(empty.revision, 0);

    const created = await saveTeacherTargetPreferences(
        "acc-1",
        {favorites: [fav("ws-1")], recent: []},
        {expectedRevision: 0},
        db,
    );
    assert.equal(created.revision, 1);

    const updated = await saveTeacherTargetPreferences(
        "acc-1",
        {favorites: [fav("ws-1"), fav("ws-2")], recent: []},
        {expectedRevision: 1},
        db,
    );
    assert.equal(updated.revision, 2);

    await assert.rejects(
        saveTeacherTargetPreferences(
            "acc-1",
            {favorites: [fav("ws-3")], recent: []},
            {expectedRevision: 1},
            db,
        ),
        (error) => error.status === 409
            && error.code === "TEACHER_TARGET_PREFERENCES_CONFLICT"
            && error.data?.revision === 2
            && error.data?.preferences?.favorites?.length === 2,
    );
});

test("legacy records without revision default to revision 1 and reject invalid expectedRevision", async () => {
    const {db} = createFakeDb({
        accountId: "acc-1",
        key: "teacher-targets",
        value: {version: 1, favorites: [fav("ws-legacy")], recent: []},
        updatedAt: new Date("2026-12-01T00:00:00Z"),
    });
    const current = await getTeacherTargetPreferences("acc-1", db);
    assert.equal(current.revision, 1);

    await assert.rejects(
        saveTeacherTargetPreferences("acc-1", {favorites: []}, {expectedRevision: "bad"}, db),
        (error) => error.status === 400 && error.code === "INVALID_PREFERENCE_REVISION",
    );

    await assert.rejects(
        saveTeacherTargetPreferences("acc-1", {favorites: []}, {}, db),
        (error) => error.status === 428 && error.code === "TEACHER_TARGET_PREFERENCES_VERSION_REQUIRED",
    );

    const saved = await saveTeacherTargetPreferences("acc-1", {favorites: [fav("ws-legacy")]}, {expectedRevision: 1}, db);
    assert.equal(saved.revision, 2);
});
