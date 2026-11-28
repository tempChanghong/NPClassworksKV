CREATE TABLE "SchoolManagementAuthority" (
    "schoolId" VARCHAR(191) NOT NULL,
    "accountId" VARCHAR(191) NOT NULL,
    "adminEpoch" UUID,
    "ownerEpoch" UUID,
    PRIMARY KEY ("schoolId", "accountId"),
    FOREIGN KEY ("schoolId", "accountId") REFERENCES "SchoolMember" ("schoolId", "accountId") ON DELETE CASCADE
);

CREATE TABLE "SchoolManagementLogin" (
    "sessionId" VARCHAR(191) PRIMARY KEY REFERENCES "AccountSession" ("id") ON DELETE CASCADE,
    "accountId" VARCHAR(191) NOT NULL REFERENCES "Account" ("id") ON DELETE CASCADE,
    "schoolId" VARCHAR(191) REFERENCES "School" ("id") ON DELETE CASCADE,
    "method" VARCHAR(16) NOT NULL CHECK ("method" IN ('LOCAL_PIN', 'OAUTH')),
    "tokenVersion" INTEGER NOT NULL,
    "verifiedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "grants" JSONB NOT NULL
);
CREATE INDEX "SchoolManagementLogin_accountId_verifiedAt_idx" ON "SchoolManagementLogin" ("accountId", "verifiedAt" DESC);
CREATE INDEX "SchoolManagementLogin_schoolId_idx" ON "SchoolManagementLogin" ("schoolId");

CREATE TABLE "SchoolManagementAccountReceipt" (
    "schoolId" VARCHAR(191) NOT NULL REFERENCES "School" ("id") ON DELETE CASCADE,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL REFERENCES "Account" ("id") ON DELETE CASCADE,
    "digest" VARCHAR(64) NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY ("schoolId", "requestId")
);
CREATE INDEX "SchoolManagementAccountReceipt_actorId_idx" ON "SchoolManagementAccountReceipt" ("actorId");
