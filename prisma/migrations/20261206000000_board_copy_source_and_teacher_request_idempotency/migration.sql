-- Additive columns and indexes for strict board-copy provenance (#1) and teacher publication idempotency (#3).
ALTER TABLE "Publication"
  ADD COLUMN "creationAccountId" VARCHAR(191),
  ADD COLUMN "copiedFromPublicationId" VARCHAR(191);

CREATE UNIQUE INDEX "Publication_creationAccountId_creationRequestId_key"
  ON "Publication"("creationAccountId", "creationRequestId");

CREATE INDEX "Publication_copiedFromPublicationId_idx"
  ON "Publication"("copiedFromPublicationId");
