export const fieldActionRepository = {
  async read(tx, schoolId, actorId, requestId) {
    const [row] = await tx.$queryRaw`SELECT digest, data FROM "NpepFieldActionReceipt"
      WHERE "schoolId"=${schoolId} AND "actorId"=${actorId} AND "requestId"=${requestId}::uuid`;
    return row ?? null;
  },
  async insert(tx, actorId, digest, data) {
    const {target, requestId, commandId} = data;
    await tx.$executeRaw`INSERT INTO "NpepFieldActionReceipt" ("schoolId","actorId","requestId","deviceId","commandId",digest,data)
      VALUES (${target.schoolId},${actorId},${requestId}::uuid,${target.deviceId}::uuid,${commandId}::uuid,${digest},${JSON.stringify(data)}::jsonb)`;
  },
  async processed(tx, deviceId, commandId, outcome, deviceProcessedAt) {
    await tx.$executeRaw`UPDATE "NpepFieldActionReceipt" SET data=data || ${JSON.stringify({outcome, deviceProcessedAt})}::jsonb
      WHERE "commandId"=${commandId}::uuid AND "deviceId"=${deviceId}::uuid AND data->>'outcome'='QUEUED'`;
  },
  async firstSample(tx, deviceId, commandId, sampleAt, sampleSessionId) {
    await tx.$executeRaw`UPDATE "NpepFieldActionReceipt" SET data=data || ${JSON.stringify({sampleAt, sampleSessionId})}::jsonb
      WHERE "commandId"=${commandId}::uuid AND "deviceId"=${deviceId}::uuid AND data->>'outcome'='ACCEPTED' AND data->>'sampleAt' IS NULL`;
  },
};
