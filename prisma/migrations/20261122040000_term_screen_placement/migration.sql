CREATE TABLE "TermScreenPlacement" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "termId" VARCHAR(191) NOT NULL,
    "bindingId" VARCHAR(191) NOT NULL,
    "fromClassId" VARCHAR(191) NOT NULL,
    "targetClassId" VARCHAR(191) NOT NULL,
    "targetClass" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    digest CHAR(64) NOT NULL,
    CONSTRAINT "TermScreenPlacement_pkey" PRIMARY KEY ("schoolId", "requestId"),
    CONSTRAINT "TermScreenPlacement_schoolId_termId_bindingId_key" UNIQUE ("schoolId", "termId", "bindingId")
);
