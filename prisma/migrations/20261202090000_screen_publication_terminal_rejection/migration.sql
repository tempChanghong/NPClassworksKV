BEGIN;

CREATE TABLE "ClassroomScreenPublicationRejection" (
    "screenBindingId" VARCHAR(191) NOT NULL REFERENCES "ClassroomScreenBinding"("id") ON DELETE CASCADE,
    "clientRequestId" VARCHAR(100) NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "schoolId" VARCHAR(191) NOT NULL,
    "termId" VARCHAR(191) NOT NULL,
    "administrativeClassId" VARCHAR(191) NOT NULL,
    "subjectId" VARCHAR(191) NOT NULL,
    "targetWorkspaceId" VARCHAR(191) NOT NULL,
    "boardDate" DATE NOT NULL,
    CONSTRAINT "ClassroomScreenPublicationRejection_pkey" PRIMARY KEY ("screenBindingId", "clientRequestId")
);

-- A process still running an older KV build does not know how to read terminal receipts.
CREATE FUNCTION reject_terminal_screen_publication() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    -- The publication service uses JSON.stringify([screenBindingId, clientRequestId]).
    PERFORM pg_advisory_xact_lock(hashtextextended(
        '[' || to_json(NEW."creationScreenBindingId")::TEXT || ',' || to_json(NEW."creationRequestId")::TEXT || ']', 0));
    IF EXISTS (SELECT 1 FROM "ClassroomScreenPublicationRejection"
        WHERE "screenBindingId" = NEW."creationScreenBindingId" AND "clientRequestId" = NEW."creationRequestId") THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'Classroom publication request already refused';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER reject_terminal_screen_publication BEFORE INSERT ON "Publication" FOR EACH ROW
    WHEN (NEW."creationScreenBindingId" IS NOT NULL AND NEW."creationRequestId" IS NOT NULL)
    EXECUTE FUNCTION reject_terminal_screen_publication();

COMMIT;
