CREATE TABLE "SchoolSubjectCreation" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "subjectId" VARCHAR(191) NOT NULL,
    "digest" CHAR(64) NOT NULL,
    CONSTRAINT "SchoolSubjectCreation_pkey" PRIMARY KEY ("schoolId", "requestId")
);
