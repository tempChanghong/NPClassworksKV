-- CreateTable
CREATE TABLE "HomeworkTrash" (
    "id" VARCHAR(191) NOT NULL,
    "schoolId" VARCHAR(191) NOT NULL,
    "termId" VARCHAR(191) NOT NULL,
    "workspaceId" VARCHAR(191) NOT NULL,
    "subjectId" VARCHAR(191) NOT NULL,
    "publicationId" VARCHAR(191) NOT NULL,
    "boardDate" DATE NOT NULL,
    "deletedRevision" INTEGER NOT NULL,
    "lastTarget" BOOLEAN NOT NULL,
    "snapshot" JSON,
    "peerHash" VARCHAR(64) NOT NULL,
    "deletedBy" VARCHAR(255) NOT NULL,
    "deletedAt" TIMESTAMPTZ(6) NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "restoredAt" TIMESTAMPTZ(6),
    "purgedAt" TIMESTAMPTZ(6),

    CONSTRAINT "HomeworkTrash_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HomeworkTrashReceipt" (
    "actor" VARCHAR(255) NOT NULL,
    "clientRequestId" VARCHAR(100) NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "workspaceId" VARCHAR(191) NOT NULL,
    "result" JSON NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HomeworkTrashReceipt_pkey" PRIMARY KEY ("actor","clientRequestId")
);

-- CreateIndex
CREATE INDEX "HomeworkTrash_workspaceId_expiresAt_idx" ON "HomeworkTrash"("workspaceId", "expiresAt");

-- CreateIndex
CREATE INDEX "HomeworkTrash_purgedAt_restoredAt_expiresAt_idx" ON "HomeworkTrash"("purgedAt", "restoredAt", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "HomeworkTrash_publicationId_deletedRevision_key" ON "HomeworkTrash"("publicationId", "deletedRevision");
