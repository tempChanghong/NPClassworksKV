CREATE TABLE "SchoolTeacherAccountReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "accountId" VARCHAR(191) NOT NULL,
    "action" VARCHAR(16) NOT NULL,
    "digest" CHAR(64) NOT NULL,
    CONSTRAINT "SchoolTeacherAccountReceipt_pkey" PRIMARY KEY ("schoolId", "requestId")
);
