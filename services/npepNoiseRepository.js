import {fail} from '../domain/npep/wire.js';

const MAX_STUDY_REPORTS = 4096;

// The aggregate keeps the existing bounded device history for older servers.
// Accepted study evidence is also retained separately under the same device row lock.
export const noiseRepository = {
  async read(tx, id) {
    const rows = await tx.$queryRaw`SELECT data FROM "NpepNoiseDevice" WHERE "deviceId"=${id}::uuid`;
    return rows[0]?.data ?? {status: null, commands: [], reports: []};
  },
  async save(tx, id, data) {
    await tx.$executeRaw`INSERT INTO "NpepNoiseDevice" ("deviceId",data) VALUES (${id}::uuid,${JSON.stringify(data)}::jsonb)
      ON CONFLICT ("deviceId") DO UPDATE SET data=EXCLUDED.data`;
  },
  async studyReports(tx, id, sessionIds) {
    if (!sessionIds.length) return [];
    const rows = await tx.$queryRaw`SELECT data FROM "NpepStudyReport"
      WHERE "deviceId"=${id}::uuid AND "sessionId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(sessionIds)}::jsonb)::uuid)`;
    return rows.map(row => row.data);
  },
  async recentStudyReports(tx, id, schoolId, classId) {
    const rows = await tx.$queryRaw`SELECT data FROM "NpepStudyReport" WHERE "deviceId"=${id}::uuid
      AND "schoolId"=${schoolId} AND "classId"=${classId} AND "receivedAt">transaction_timestamp()-interval '30 days'
      ORDER BY "receivedAt" DESC,"sessionId" DESC LIMIT 20`;
    return rows.map(row => row.data);
  },
  async saveStudyReports(tx, id, reports, {legacy = false} = {}) {
    if (!reports.length) return;
    if (!legacy) {
      // The caller holds the device lock and has already excluded archived IDs
      // and IDs seen in the current request or compatibility history.
      const [{count}] = await tx.$queryRaw`SELECT count(*)::int AS count FROM "NpepStudyReport" WHERE "deviceId"=${id}::uuid
        AND "receivedAt">transaction_timestamp()-interval '30 days'`;
      if (count + reports.length > MAX_STUDY_REPORTS) fail(503, 'STUDY_REPORT_CAPACITY_EXCEEDED');
    }
    await tx.$executeRaw`INSERT INTO "NpepStudyReport" ("deviceId","sessionId","schoolId","termId","classId","receivedAt",data)
      SELECT ${id}::uuid,(r->>'sessionId')::uuid,r #>> '{ownership,schoolId}',r #>> '{ownership,termId}',
        r #>> '{ownership,classId}',npep_study_report_received_at(r->>'receivedAt'),r
      FROM jsonb_array_elements(${JSON.stringify(reports)}::jsonb) r
      WHERE npep_study_report_received_at(r->>'receivedAt') > transaction_timestamp()-interval '30 days'
      ON CONFLICT ("deviceId","sessionId") DO NOTHING`;
  },
};
