CREATE TABLE "BanjianNoticeDelivery" (
    "publicationId" VARCHAR(191) NOT NULL,
    "screenBindingId" VARCHAR(191) NOT NULL,
    "revision" INTEGER NOT NULL,
    "receivedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "displayedAt" TIMESTAMPTZ(6),
    CONSTRAINT "BanjianNoticeDelivery_pkey" PRIMARY KEY ("publicationId", "screenBindingId")
);

CREATE INDEX "BanjianNoticeDelivery_screenBindingId_idx" ON "BanjianNoticeDelivery"("screenBindingId");
