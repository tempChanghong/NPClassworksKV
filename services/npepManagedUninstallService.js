import {randomBytes, randomUUID} from 'node:crypto';
import {fail, hash, UUID} from '../domain/npep/wire.js';

const HEX = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const exact = (body, keys) => body && Object.keys(body).length === keys.length &&
  keys.every(key => Object.hasOwn(body, key));

export function createManagedUninstallService(base, classroomPolicy) {
  return {
    check: auth => base.withRuntimeDevice(auth, async (tx, device) => {
      const available = await tx.$queryRaw`SELECT to_regclass('"NpepManagedUninstallGrant"') IS NOT NULL AS available`;
      if (!available[0]?.available) fail(503, 'UNINSTALL_UPGRADE_REQUIRED');
      return classroomPolicy.uninstallPolicy(tx, device);
    }),
    // Password and physical USB verification have already run in the installed
    // Tools Host. The normal device credential authenticates that device here.
    issue: (auth, body) => base.withRuntimeDevice(auth, async (tx, device) => {
      if (!exact(body, ['requestId', 'installId', 'policyVersion']) ||
          !matches(UUID, body.installId) || !matches(HEX, body.policyVersion)) fail(400, 'INVALID_REQUEST');
      const available = await tx.$queryRaw`SELECT to_regclass('"NpepManagedUninstallGrant"') IS NOT NULL AS available`;
      if (!available[0]?.available) fail(503, 'UNINSTALL_UPGRADE_REQUIRED');
      const policy = await classroomPolicy.uninstallPolicy(tx, device);
      if (policy.rule?.mode !== 'VERIFY' || policy.version !== body.policyVersion) fail(409, 'UNINSTALL_POLICY_CHANGED');
      const token = randomBytes(32).toString('base64url'), expiresAt = new Date(Date.now() + 180000);
      await tx.$executeRaw`INSERT INTO "NpepManagedUninstallGrant" ("deviceId","tokenHash","installId","policyVersion","expiresAt")
        VALUES (${device.id}::uuid,${hash(token)},${body.installId}::uuid,${policy.version},${expiresAt})
        ON CONFLICT ("deviceId") DO UPDATE SET "tokenHash"=EXCLUDED."tokenHash","installId"=EXCLUDED."installId",
          "policyVersion"=EXCLUDED."policyVersion","expiresAt"=EXCLUDED."expiresAt"`;
      return {token, expiresAt: expiresAt.toISOString()};
    }),
    redeem: body => {
      if (!exact(body, ['requestId', 'installId', 'token']) ||
          !matches(UUID, body.installId) || !matches(TOKEN, body.token)) fail(400, 'INVALID_REQUEST');
      const tokenHash = hash(body.token);
      return base.withManagedUninstallGrant(tokenHash, async (tx, device) => {
        const [grant] = await tx.$queryRaw`SELECT "installId","policyVersion","expiresAt" FROM "NpepManagedUninstallGrant"
          WHERE "deviceId"=${device.id}::uuid AND "tokenHash"=${tokenHash} FOR UPDATE`;
        if (!grant || grant.installId !== body.installId || grant.expiresAt <= new Date()) fail(403, 'UNINSTALL_GRANT_INVALID');
        const policy = await classroomPolicy.uninstallPolicy(tx, device);
        if (policy.rule?.mode !== 'VERIFY' || policy.version !== grant.policyVersion) fail(409, 'UNINSTALL_POLICY_CHANGED');
        await tx.$executeRaw`DELETE FROM "NpepManagedUninstallGrant" WHERE "deviceId"=${device.id}::uuid`;
        await tx.npepAudit.create({data: {id: randomUUID(), action: 'DEVICE_UNINSTALL_GRANT_REDEEMED',
          schoolId: device.schoolId, objectId: device.id}});
        return {authorized: true, installId: grant.installId, deviceId: device.id, bindingRevision: device.bindingRevision};
      });
    },
  };
}
