CREATE TABLE "AdministrativeClassBatchCreation" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "termId" VARCHAR(191) NOT NULL,
    "gradeId" VARCHAR(191) NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "classes" JSONB NOT NULL,
    CONSTRAINT "AdministrativeClassBatchCreation_pkey" PRIMARY KEY ("schoolId", "requestId")
);
