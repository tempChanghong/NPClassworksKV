CREATE TABLE "SchoolTermActivation" (
    "schoolId" VARCHAR(191) PRIMARY KEY,
    "termId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    FOREIGN KEY ("schoolId", "requestId") REFERENCES "TermActivationReceipt" ("schoolId", "requestId") ON DELETE CASCADE
);

ALTER TABLE "TermScreenPlacement" ADD COLUMN "activationRequestId" UUID,
    DROP CONSTRAINT "TermScreenPlacement_schoolId_termId_bindingId_key",
    ADD FOREIGN KEY ("schoolId", "activationRequestId") REFERENCES "TermActivationReceipt" ("schoolId", "requestId") ON DELETE RESTRICT;
CREATE UNIQUE INDEX "TermScreenPlacement_schoolId_activationRequestId_bindingId_key"
    ON "TermScreenPlacement" ("schoolId", "activationRequestId", "bindingId");

-- An old placement has a provable round only if exactly one recorded activation
-- contains its original class and matching outstanding screen for that term.
WITH candidates AS (
    SELECT p."schoolId", p."requestId", r."requestId" AS activation,
           count(*) OVER (PARTITION BY p."schoolId", p."requestId") AS matches
    FROM "TermScreenPlacement" p
    JOIN "TermActivationReceipt" r ON r."schoolId"=p."schoolId" AND r."termId"=p."termId"
    WHERE coalesce(r.result->>'operation', 'ACTIVATE')='ACTIVATE'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'screens')='array'
            THEN r.result->'screens' ELSE '[]'::jsonb END) s
        WHERE s->>'bindingId'=p."bindingId" AND s->'fromClass'->>'id'=p."fromClassId"
          AND s->>'rebound'='false' AND s->>'targetClass' IS NULL
      )
)
UPDATE "TermScreenPlacement" p SET "activationRequestId"=c.activation
FROM candidates c WHERE p."schoolId"=c."schoolId" AND p."requestId"=c."requestId" AND c.matches=1;

-- The old desktop wrote the term and its receipt in the same transaction.
-- A transaction match plus a unique, nearby write is corroboration. A restored
-- database or an old web update without that evidence keeps the round unknown.
WITH candidates AS (
    SELECT t."schoolId", t.id AS "termId", r."requestId",
           count(*) OVER (PARTITION BY t."schoolId") AS matches
    FROM "AcademicTerm" t
    JOIN "TermActivationReceipt" r ON r."schoolId"=t."schoolId" AND r."termId"=t.id AND r.xmin=t.xmin
    WHERE t.status='ACTIVE' AND t.xmin NOT IN ('0'::xid, '1'::xid, '2'::xid)
      AND coalesce(r.result->>'operation', 'ACTIVATE')='ACTIVATE'
      AND jsonb_typeof(r.result->'screens')='array'
      AND r."createdAt" BETWEEN t."updatedAt"-interval '30 seconds' AND t."updatedAt"+interval '1 second'
)
INSERT INTO "SchoolTermActivation" ("schoolId", "termId", "requestId")
SELECT "schoolId", "termId", "requestId" FROM candidates WHERE matches=1;

CREATE FUNCTION clear_school_term_activation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP='DELETE' OR (OLD.status='ACTIVE' AND (NEW.status <> 'ACTIVE' OR NEW."schoolId" <> OLD."schoolId")) THEN
        DELETE FROM "SchoolTermActivation" WHERE "schoolId"=OLD."schoolId" AND "termId"=OLD.id;
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER clear_school_term_activation AFTER UPDATE OR DELETE ON "AcademicTerm"
    FOR EACH ROW EXECUTE FUNCTION clear_school_term_activation();
