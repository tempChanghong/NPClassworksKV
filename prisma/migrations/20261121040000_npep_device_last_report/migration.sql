ALTER TABLE "NpepDevice"
  ADD COLUMN "lastReportedAt" TIMESTAMPTZ(3),
  ADD COLUMN "reportHistoryComplete" BOOLEAN NOT NULL DEFAULT TRUE;

-- Preserve observations still backed by the current Host session. Older observations
-- already cleared by a session restart cannot be reconstructed.
UPDATE "NpepDevice" SET "lastReportedAt" = "lastSeenAt"
WHERE "lastSeenAt" IS NOT NULL AND "lastSequence" > 0 AND jsonb_typeof("status"::jsonb) = 'object';

UPDATE "NpepDevice" SET "reportHistoryComplete" = FALSE
WHERE "statusEpoch" > 1 AND "lastReportedAt" IS NULL;

ALTER TABLE "ClassroomScreenBinding" ADD COLUMN "npepPrepared" BOOLEAN NOT NULL DEFAULT FALSE;

-- Existing first-screen registrations explicitly intended for NPEduTools.
UPDATE "ClassroomScreenBinding" AS screen SET "npepPrepared" = TRUE
FROM "AuditLog" AS audit
WHERE audit.action = 'FIRST_CLASSROOM_SCREEN_PREPARED' AND audit."entityType" = 'SCREEN'
  AND audit.success AND audit."schoolId" = screen."schoolId" AND audit."entityId" = screen.id;
