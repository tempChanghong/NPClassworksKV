CREATE TABLE "CurrentCourseGroupReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "termId" VARCHAR(191) NOT NULL,
    "groupId" VARCHAR(191) NOT NULL,
    "digest" CHAR(64) NOT NULL,
    CONSTRAINT "CurrentCourseGroupReceipt_pkey" PRIMARY KEY ("schoolId", "requestId")
);
