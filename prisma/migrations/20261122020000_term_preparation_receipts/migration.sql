CREATE TABLE "TermPreparationReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "termId" VARCHAR(191) NOT NULL,
    "counts" JSONB NOT NULL,
    "digest" CHAR(64) NOT NULL,
    CONSTRAINT "TermPreparationReceipt_pkey" PRIMARY KEY ("schoolId", "requestId")
);
