CREATE TABLE "NpepClassroomActionState" (
    "schoolId" VARCHAR(191) PRIMARY KEY REFERENCES "School" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "revision" BIGINT NOT NULL CHECK ("revision" > 0 AND "revision" <= 9007199254740991),
    "data" JSONB NOT NULL
);
