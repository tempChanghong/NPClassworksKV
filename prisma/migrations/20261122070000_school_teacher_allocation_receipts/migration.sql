CREATE TABLE "SchoolTeacherAllocationReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    result JSONB NOT NULL,
    digest CHAR(64) NOT NULL,
    CONSTRAINT "SchoolTeacherAllocationReceipt_pkey" PRIMARY KEY ("schoolId", "requestId")
);
