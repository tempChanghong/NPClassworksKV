ALTER TABLE "ClassroomScreenBinding"
    ADD COLUMN "webLoginCredentialVersion" INTEGER,
    ADD COLUMN "firstWebLoginAt" TIMESTAMP(3),
    ADD COLUMN "heartbeatBindingRevision" DOUBLE PRECISION,
    ADD COLUMN "heartbeatCredentialVersion" INTEGER;

UPDATE "ClassroomScreenBinding" SET "firstWebLoginAt" = "activatedAt" WHERE "activatedAt" IS NOT NULL;

ALTER TABLE "ClassroomScreenCommand"
    ADD COLUMN "bindingRevision" DOUBLE PRECISION,
    ADD COLUMN "credentialVersion" INTEGER;

UPDATE "ClassroomScreenCommand" SET status = 'SOURCE_CHANGED'
WHERE status IN ('PENDING', 'DELIVERED');

CREATE TABLE "ClassroomScreenManagementReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "result" JSONB NOT NULL,
    CONSTRAINT "ClassroomScreenManagementReceipt_pkey" PRIMARY KEY ("schoolId", "requestId")
);
