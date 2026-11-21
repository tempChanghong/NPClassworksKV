CREATE TABLE "AdministrativeClassCreation" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "classId" VARCHAR(191) NOT NULL,
    CONSTRAINT "AdministrativeClassCreation_pkey" PRIMARY KEY ("schoolId", "requestId")
);
