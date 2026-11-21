CREATE TABLE "GradeTeachingPlanReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    result JSONB NOT NULL,
    digest CHAR(64) NOT NULL,
    CONSTRAINT "GradeTeachingPlanReceipt_pkey" PRIMARY KEY ("schoolId", "requestId")
);

-- Published history can retain a target in a prior version after it has been
-- removed from the live publication. Keep identity checks indexed in that case.
CREATE INDEX "PublicationRevision_historical_target_idx" ON "PublicationRevision"
    USING GIN (("snapshot"::jsonb -> 'targetWorkspaceIds'));
