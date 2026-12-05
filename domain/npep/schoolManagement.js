import {pbkdf2Sync, randomBytes, timingSafeEqual} from 'node:crypto';
import {fail, digest, UUID, OPAQUE_ID} from './wire.js';

export const MANAGEMENT_ITERATIONS = 210000;
export const managementSecretValid = value => typeof value === 'string' && value.length >= 8 && value.length <= 128 && !/[\p{Cc}\p{Cf}]/u.test(value);
export function managementVerifier(secret) {
  if (!managementSecretValid(secret)) fail(400, 'INVALID_MANAGEMENT_SECRET');
  const salt = randomBytes(16);
  return {iterations: MANAGEMENT_ITERATIONS, salt: salt.toString('base64'), hash: pbkdf2Sync(secret, salt, MANAGEMENT_ITERATIONS, 32, 'sha256').toString('base64')};
}
export function verifyManagementSecret(secret, verifier) {
  if (!managementSecretValid(secret) || !verifier || verifier.iterations !== MANAGEMENT_ITERATIONS) return false;
  const salt = Buffer.from(verifier.salt ?? '', 'base64'), hash = Buffer.from(verifier.hash ?? '', 'base64');
  return salt.length === 16 && hash.length === 32 && timingSafeEqual(hash, pbkdf2Sync(secret, salt, MANAGEMENT_ITERATIONS, 32, 'sha256'));
}
export function managementWriteValid(body) {
  if (!body || typeof body !== 'object') return false;
  const scopeKeys = ['expectedClassId', 'expectedBindingRevision', 'expectedPairingRevision'];
  const revisionValid = value => Number.isSafeInteger(value) && value >= 0;
  if (scopeKeys.some(key => Object.hasOwn(body, key)) &&
      !(typeof body.expectedClassId === 'string' && OPAQUE_ID.test(body.expectedClassId) &&
        revisionValid(body.expectedBindingRevision) && revisionValid(body.expectedPairingRevision))) return false;
  if (Object.hasOwn(body, 'requireUnpaired') && (body.requireUnpaired !== true || !Object.hasOwn(body, 'expectedClassId'))) return false;
  return UUID.test(body.requestId ?? '') && revisionValid(body.expectedRevision)
    && typeof body.enabled === 'boolean' && (body.secret === null || managementSecretValid(body.secret))
    && Object.keys(body).every(k => ['requestId', 'expectedRevision', 'enabled', 'secret', 'requireUnpaired', ...scopeKeys].includes(k));
}
export function managementRequestDigest(body) {
  // A request log must not become a cheap password dictionary oracle.
  const secret = body.secret === null ? null : pbkdf2Sync(body.secret, body.requestId, MANAGEMENT_ITERATIONS, 32, 'sha256').toString('base64');
  return digest({...body, secret});
}
export const equipmentEndpointValid = value => value === null || typeof value === 'string' &&
  value.length > 0 && value.length <= 2048 && !/[\p{Cc}\p{Cf}]/u.test(value);

export function equipmentWriteValid(body) {
  return body && UUID.test(body.requestId ?? '') && Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 0
    && typeof body.locked === 'boolean' && [body.microphoneId, body.cameraId].every(equipmentEndpointValid)
    && (!Object.hasOwn(body, 'allowLocalMicrophoneChange') || typeof body.allowLocalMicrophoneChange === 'boolean')
    && Object.keys(body).every(k => ['requestId','expectedRevision','locked','microphoneId','cameraId','allowLocalMicrophoneChange'].includes(k));
}
export const bindingIdValid = id => OPAQUE_ID.test(id ?? '');

export function actionPolicyReceiptValid(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) ||
      !['schemaVersion', 'revision', 'policyId', 'error'].every(key => Object.hasOwn(row, key)) ||
      Object.keys(row).some(key => !['schemaVersion', 'revision', 'policyId', 'error', 'managedBackground'].includes(key)) ||
      ![1, 2, 3, 4, 5, 7].includes(row.schemaVersion)) return false;
  if (Object.hasOwn(row, 'managedBackground')) {
    const managed = row.managedBackground;
    if (!managed || typeof managed !== 'object' || Array.isArray(managed) || Object.keys(managed).length !== 3 ||
        !['REGISTERED', 'UNAVAILABLE'].includes(managed.startup) ||
        !['password', 'usb', 'either', 'both', 'deny'].includes(managed.exitMode) ||
        typeof managed.policyPending !== 'boolean') return false;
  }
  const applied = Number.isSafeInteger(row.revision) && row.revision >= 0 && typeof row.policyId === 'string' && /^[0-9a-f]{64}$/.test(row.policyId);
  return (applied || row.revision === null && row.policyId === null) &&
    (row.error === null || typeof row.error === 'string' && /^[A-Z0-9_]{1,100}$/.test(row.error));
}
export function websitePolicyReceiptValid(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![1, 2, 3].includes(value.schemaVersion) ||
      typeof value.policyId !== 'string' || !/^[a-f0-9]{64}$/.test(value.policyId)) return false;
  const held = value.schemaVersion === 3 && Object.hasOwn(value, 'phaseHeld');
  if (Object.keys(value).length !== (value.schemaVersion === 3 ? 4 + Number(held) : 3) ||
      held && (value.phaseHeld !== true || value.schedulePhase === 'UNAVAILABLE')) return false;
  if (value.schemaVersion === 1) return value.status === 'RECEIVED_NOT_APPLIED';
  return ['RECEIVED_NOT_APPLIED', 'WRITTEN_PENDING', 'CLEARED_PENDING', 'EDGE_CONFIRMED', 'CONFLICT', 'FAILED'].includes(value.status) &&
    (value.schemaVersion !== 3 || ['NO_ACTIVE_PERIOD', 'LESSON', 'BREAK', 'AFTER_SCHOOL', 'UNAVAILABLE'].includes(value.schedulePhase));
}
