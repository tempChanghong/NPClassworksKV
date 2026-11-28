CREATE TABLE "NpepManagedUninstallGrant" (
    "deviceId" UUID PRIMARY KEY REFERENCES "NpepDevice" ("id") ON DELETE CASCADE,
    "tokenHash" TEXT NOT NULL UNIQUE,
    "installId" UUID NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL
);
