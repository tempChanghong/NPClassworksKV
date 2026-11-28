CREATE TABLE "NpepFieldActionReceipt" (
  "schoolId" VARCHAR(191) NOT NULL,
  "actorId" VARCHAR(191) NOT NULL,
  "requestId" UUID NOT NULL,
  "deviceId" UUID NOT NULL,
  "commandId" UUID UNIQUE,
  "digest" VARCHAR(64) NOT NULL,
  "data" JSONB NOT NULL,
  PRIMARY KEY ("schoolId", "actorId", "requestId")
);
