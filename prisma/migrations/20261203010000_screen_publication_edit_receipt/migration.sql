CREATE TABLE "ClassroomScreenPublicationEditReceipt" (
    "screenBindingId" VARCHAR(191) NOT NULL REFERENCES "ClassroomScreenBinding"("id") ON DELETE CASCADE,
    "clientRequestId" VARCHAR(100) NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "schoolId" VARCHAR(191) NOT NULL,
    "termId" VARCHAR(191) NOT NULL,
    "administrativeClassId" VARCHAR(191) NOT NULL,
    "subjectId" VARCHAR(191) NOT NULL,
    "targetWorkspaceId" VARCHAR(191) NOT NULL,
    "boardDate" DATE NOT NULL,
    "originalPublicationId" VARCHAR(191) NOT NULL,
    "publicationId" VARCHAR(191) NOT NULL,
    "baseRevision" INTEGER NOT NULL CHECK ("baseRevision" > 0),
    "acceptedRevision" INTEGER NOT NULL CHECK ("acceptedRevision" > 0),
    CONSTRAINT "ClassroomScreenPublicationEditReceipt_pkey" PRIMARY KEY ("screenBindingId", "clientRequestId")
);
