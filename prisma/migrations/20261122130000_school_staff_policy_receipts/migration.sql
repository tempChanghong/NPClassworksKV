CREATE TABLE "SchoolStaffPolicyReceipt" (
    "schoolId" VARCHAR(191) NOT NULL REFERENCES "School"("id") ON DELETE CASCADE,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL REFERENCES "Account"("id") ON DELETE CASCADE,
    "digest" CHAR(64) NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("schoolId", "requestId")
);

CREATE INDEX "SchoolStaffPolicyReceipt_actorId_idx" ON "SchoolStaffPolicyReceipt"("actorId");
