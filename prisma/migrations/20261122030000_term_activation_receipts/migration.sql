CREATE TABLE "TermActivationReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "termId" VARCHAR(191) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    result JSONB NOT NULL,
    digest CHAR(64) NOT NULL,
    CONSTRAINT "TermActivationReceipt_pkey" PRIMARY KEY ("schoolId", "requestId")
);
CREATE INDEX "TermActivationReceipt_schoolId_actorId_createdAt_idx"
    ON "TermActivationReceipt" ("schoolId", "actorId", "createdAt");
CREATE INDEX "TermActivationReceipt_schoolId_termId_createdAt_idx"
    ON "TermActivationReceipt" ("schoolId", "termId", "createdAt");
