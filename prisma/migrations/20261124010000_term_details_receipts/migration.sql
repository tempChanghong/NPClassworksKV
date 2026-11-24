CREATE TABLE "TermDetailsReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "result" JSONB NOT NULL,
    CONSTRAINT "TermDetailsReceipt_pkey" PRIMARY KEY ("schoolId", "requestId")
);
