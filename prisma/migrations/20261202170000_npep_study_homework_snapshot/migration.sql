CREATE TABLE "NpepStudyHomeworkSnapshot" (
    "deviceId" UUID NOT NULL,
    "purpose" VARCHAR(9) NOT NULL CHECK ("purpose" IN ('Scheduled', 'Manual')),
    "scopeKey" VARCHAR(64) NOT NULL,
    "revisionKey" VARCHAR(64) NOT NULL,
    "snapshotId" VARCHAR(64) NOT NULL,
    "payload" BYTEA NOT NULL CHECK (octet_length("payload") BETWEEN 1 AND 2097152),
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    PRIMARY KEY ("deviceId", "purpose")
);

-- Pages read a bounded byte range; out-of-line uncompressed TOAST allows partial reads.
ALTER TABLE "NpepStudyHomeworkSnapshot" ALTER COLUMN "payload" SET STORAGE EXTERNAL;
CREATE INDEX "NpepStudyHomeworkSnapshot_expiresAt_idx" ON "NpepStudyHomeworkSnapshot" ("expiresAt");
