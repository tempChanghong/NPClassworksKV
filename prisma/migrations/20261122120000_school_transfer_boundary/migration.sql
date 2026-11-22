CREATE TABLE "InstanceSchoolTransfer" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "singleton" boolean NOT NULL DEFAULT true UNIQUE CHECK ("singleton"),
    "migrationId" uuid UNIQUE,
    "packageDigest" char(64),
    "result" jsonb,
    CONSTRAINT "InstanceSchoolTransfer_receipt_complete" CHECK (
        ("migrationId" IS NULL AND "packageDigest" IS NULL AND "result" IS NULL)
        OR ("migrationId" IS NOT NULL AND "packageDigest" IS NOT NULL AND "result" IS NOT NULL)
    )
);
INSERT INTO "InstanceSchoolTransfer" DEFAULT VALUES;
