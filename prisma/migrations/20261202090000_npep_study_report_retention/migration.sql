BEGIN;

-- Receipt expiry and device replacement do not change who owns an accepted report.
CREATE TABLE "NpepStudyReport" (
  "deviceId" UUID NOT NULL,
  "sessionId" UUID NOT NULL,
  "schoolId" VARCHAR(191) NOT NULL,
  "termId" VARCHAR(191) NOT NULL,
  "classId" VARCHAR(191) NOT NULL,
  "receivedAt" TIMESTAMPTZ(3) NOT NULL,
  "data" JSONB NOT NULL,
  PRIMARY KEY ("deviceId", "sessionId")
);
CREATE INDEX "NpepStudyReport_scope" ON "NpepStudyReport" ("schoolId", "termId", "classId", "receivedAt");
CREATE INDEX "NpepStudyReport_device_retention" ON "NpepStudyReport" ("deviceId", "receivedAt");
CREATE INDEX "NpepStudyReport_retention" ON "NpepStudyReport" ("receivedAt");

-- Historic rows can come from earlier imports. Malformed timestamps must not
-- prevent the migration or be replaced with the migration time.
CREATE FUNCTION npep_study_report_received_at(value TEXT) RETURNS TIMESTAMPTZ
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
  IF value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
    RETURN NULL;
  END IF;
  RETURN value::timestamptz;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_time_zone_displacement_value THEN
  RETURN NULL;
END;
$$;

INSERT INTO "NpepStudyReport" ("deviceId", "sessionId", "schoolId", "termId", "classId", "receivedAt", data)
SELECT n."deviceId", (r->>'sessionId')::uuid, r #>> '{ownership,schoolId}', r #>> '{ownership,termId}',
  r #>> '{ownership,classId}', npep_study_report_received_at(r->>'receivedAt'), r
FROM "NpepNoiseDevice" n
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(n.data->'reports')='array' THEN n.data->'reports' ELSE '[]'::jsonb END)
  WITH ORDINALITY AS recent(r, position)
WHERE jsonb_typeof(r->'study')='object'
  AND r->>'sessionId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  AND r #>> '{ownership,schoolId}' ~ '^[A-Za-z0-9_.:-]{1,191}$'
  AND r #>> '{ownership,termId}' ~ '^[A-Za-z0-9_.:-]{1,191}$'
  AND r #>> '{ownership,classId}' ~ '^[A-Za-z0-9_.:-]{1,191}$'
  AND npep_study_report_received_at(r->>'receivedAt') > transaction_timestamp() - interval '30 days'
ORDER BY n."deviceId", npep_study_report_received_at(r->>'receivedAt'), recent.position
ON CONFLICT ("deviceId", "sessionId") DO NOTHING;

COMMIT;
