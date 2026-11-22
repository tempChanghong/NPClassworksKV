import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {Client} from "pg";

const url = new URL(process.env.DATABASE_URL || "postgresql://localhost/none");
const isolated = process.env.RUN_DATABASE_TESTS === "true" && url.hostname === "127.0.0.1" &&
    /^\/npclassworks_test(?:_[a-z0-9_]+)?$/.test(url.pathname);

async function apply(client, migration) {
    await client.query(await readFile(new URL(`../prisma/migrations/${migration}/migration.sql`, import.meta.url), "utf8"));
}

test("upgrade preserves uniquely evidenced placement rounds and leaves ambiguous history unassigned", {skip: !isolated}, async () => {
    const db = new Client({connectionString: url.href});
    const schema = `term_round_${randomBytes(8).toString("hex")}`;
    const [round1, ambiguous1, ambiguous2, placement1, ambiguousPlacement] = Array.from({length: 5}, () => randomUUID());
    const snap = bindingId => ({screens: [{bindingId, fromClass: {id: "original"}, rebound: false, targetClass: null}]});
    const addReceipt = (school, term, requestId, binding) => db.query(`INSERT INTO "TermActivationReceipt"
        ("schoolId","requestId","actorId","termId",result,digest) VALUES ($1,$2,'owner',$3,$4,repeat('1',64))`,
    [school, requestId, term, snap(binding)]);
    const addPlacement = (school, term, requestId, binding) => db.query(`INSERT INTO "TermScreenPlacement"
        ("schoolId","requestId","actorId","termId","bindingId","fromClassId","targetClassId","targetClass",digest)
        VALUES ($1,$2,'owner',$3,$4,'original','destination','{}',repeat('0',64))`, [school, requestId, term, binding]);
    await db.connect();
    try {
        await db.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`);
        await db.query(`CREATE TABLE "AcademicTerm" (id varchar(191) PRIMARY KEY, "schoolId" varchar(191) NOT NULL,
            status text NOT NULL, "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp())`);
        await apply(db, "20261122030000_term_activation_receipts");
        await apply(db, "20261122040000_term_screen_placement");
        await db.query("BEGIN");
        await db.query(`INSERT INTO "AcademicTerm" (id,"schoolId",status) VALUES ('term','school','ACTIVE')`);
        await addReceipt("school", "term", round1, "front");
        await db.query("COMMIT");
        await addPlacement("school", "term", placement1, "front");
        await db.query(`INSERT INTO "AcademicTerm" (id,"schoolId",status) VALUES ('ambiguous','other','ACTIVE')`);
        await addReceipt("other", "ambiguous", ambiguous1, "rear");
        await addReceipt("other", "ambiguous", ambiguous2, "rear");
        await addPlacement("other", "ambiguous", ambiguousPlacement, "rear");

        await apply(db, "20261122123000_term_activation_rounds");
        const readPlacements = () => db.query(`SELECT "requestId", "activationRequestId" FROM "TermScreenPlacement" ORDER BY "schoolId" DESC`);
        assert.deepEqual((await readPlacements()).rows, [{requestId: placement1, activationRequestId: round1},
            {requestId: ambiguousPlacement, activationRequestId: null}]);
        const current = () => db.query(`SELECT "schoolId", "requestId" FROM "SchoolTermActivation"`);
        assert.deepEqual((await current()).rows, [{schoolId: "school", requestId: round1}]);
        await db.query(`UPDATE "AcademicTerm" SET status='ARCHIVED' WHERE id='term'`);
        await db.query(`UPDATE "AcademicTerm" SET status='ACTIVE' WHERE id='term'`);
        assert.deepEqual((await current()).rows, []);
        assert.equal((await readPlacements()).rowCount, 2, "the original personal receipts remain accessible");
    } finally {
        await db.query("ROLLBACK");
        await db.query(`DROP SCHEMA "${schema}" CASCADE`);
        await db.end();
    }
});
