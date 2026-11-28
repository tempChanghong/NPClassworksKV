ALTER TABLE "School"
    ADD COLUMN "homeworkDeadlinesVersion" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "homeworkInputsVersion" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "SchoolHomeworkSettingsReceipt" (
    "schoolId" VARCHAR(191) NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" VARCHAR(191) NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "result" JSONB NOT NULL,
    CONSTRAINT "SchoolHomeworkSettingsReceipt_pkey" PRIMARY KEY ("schoolId", "requestId"),
    CONSTRAINT "SchoolHomeworkSettingsReceipt_schoolId_fkey" FOREIGN KEY ("schoolId")
        REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
