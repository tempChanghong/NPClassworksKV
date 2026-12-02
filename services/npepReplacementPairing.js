import {randomUUID} from 'node:crypto';
import {digest, fail, NpepError} from '../domain/npep/wire.js';
import {schoolManagementRepository} from './npepSchoolManagementService.js';

const source = 'REPLACEMENT';
const openStates = ['PENDING', 'APPROVED'];
const maxOpenRequests = 32;

async function occupant(tx, config, binding, expectedId) {
  const device = await tx.npepDevice.findFirst({where: {
    screenBindingId: binding.id, schoolId: binding.schoolId, administrativeClassId: binding.administrativeClassId,
    bindingRevision: binding.npepBindingRevision, state: 'ACTIVE', credentialExpiresAt: {gt: new Date()},
    serverInstanceId: config.serverInstanceId, deploymentEpoch: config.deploymentEpoch,
    ...(expectedId ? {id: expectedId} : {}),
  }, select: {id: true, deviceName: true}});
  if (!device) fail(409, 'BINDING_CHANGED');
  return device;
}

function openRequests(config, bindingId) {
  return {...config, screenBindingId: bindingId, approvalSource: source, state: {in: openStates}, expiresAt: {gt: new Date()}};
}

export async function replacementTarget(tx, config, binding) {
  const old = await occupant(tx, config, binding);
  if (await tx.npepPairing.count({where: openRequests(config, binding.id)}) >= maxOpenRequests)
    throw new NpepError(429, 'RATE_LIMITED', 60);
  return {expectedDeviceId: old.id, currentDeviceName: old.deviceName};
}

async function checkReplacement(tx, config, binding, pair) {
  const snapshot = pair.approvalSnapshot;
  if (!snapshot?.expectedDeviceId || snapshot.bindingRevision !== binding.npepBindingRevision ||
      snapshot.administrativeClassId !== binding.administrativeClassId) fail(409, 'BINDING_CHANGED');
  if (!binding.npepPairingEnabled || pair.preauthorizationRevision !== binding.npepPairingRevision ||
      pair.screenCredentialVersion !== binding.credentialVersion) fail(409, 'PREAUTHORIZATION_CHANGED');
  const credential = await schoolManagementRepository.credential(tx, binding.schoolId, binding.administrativeClassId);
  if (!credential || snapshot.managementRevision !== credential.revision) fail(409, 'PREAUTHORIZATION_CHANGED');
  return occupant(tx, config, binding, snapshot.expectedDeviceId);
}

// Called inside the activation transaction while holding school, binding and candidate locks.
export async function releaseReplacedDevice(tx, config, binding, pair, audit) {
  const old = await checkReplacement(tx, config, binding, pair);
  const now = new Date();
  const revoked = await tx.npepDevice.updateMany({where: {id: old.id, ...config, screenBindingId: binding.id,
    bindingRevision: binding.npepBindingRevision, state: 'ACTIVE', credentialExpiresAt: {gt: now}},
    data: {state: 'REVOKED', revokedAt: now, sessionId: null}});
  if (revoked.count !== 1) fail(409, 'BINDING_CHANGED');
  // Requests identifying this same incumbent cannot be used against its successor.
  await tx.npepPairing.updateMany({where: {...openRequests(config, binding.id), schoolId: binding.schoolId,
    id: {not: pair.id}, approvalSnapshot: {path: ['expectedDeviceId'], equals: old.id}},
    data: {state: 'CANCELLED'}});
  await audit(tx, 'DEVICE_REVOKED', old.id, binding.schoolId, pair.approverId);
  await audit(tx, 'REPLACEMENT_ACTIVATED', pair.id, binding.schoolId, pair.approverId);
}

function reviewItem(pair) {
  const {expectedDeviceId, currentDeviceName, bindingRevision} = pair.approvalSnapshot;
  return {pairingId: pair.id, deviceName: pair.deviceName, appVersion: pair.appVersion, expiresAt: pair.expiresAt.toISOString(),
    expectedDeviceId, currentDeviceName, expectedBindingRevision: bindingRevision, state: pair.state};
}

function detail(pair) {
  const firstReportedAt = pair.approvalSnapshot.firstReportedAt ?? null;
  let progress;
  if (pair.state === 'ACTIVATED') progress = firstReportedAt ? 'REPORTED' : 'AWAITING_REPORT';
  else if (pair.state === 'CANCELLED') progress = 'CANCELLED';
  else if (pair.expiresAt <= new Date()) progress = 'EXPIRED';
  else progress = pair.state === 'APPROVED' ? 'AWAITING_CONFIRMATION' : 'AWAITING_REVIEW';
  return {...reviewItem(pair), progress, deviceId: pair.deviceId, firstReportedAt};
}

// The first accepted report is distinct from activation. Opening a new Host session resets device.lastSeenAt.
export async function recordReplacementReport(tx, device, receivedAt, audit) {
  const pair = await tx.npepPairing.findFirst({where: {screenBindingId: device.screenBindingId, schoolId: device.schoolId,
    approvalSource: source, state: 'ACTIVATED', deviceId: device.id}, select: {id: true, approvalSnapshot: true}});
  if (!pair || pair.approvalSnapshot.firstReportedAt) return;
  const updated = await tx.npepPairing.updateMany({where: {id: pair.id}, data: {
    approvalSnapshot: {...pair.approvalSnapshot, firstReportedAt: receivedAt.toISOString()},
  }});
  if (updated.count) await audit(tx, 'REPLACEMENT_FIRST_REPORT', pair.id, device.schoolId);
}

export function createReplacementReview({transaction, schoolLock, administrator, binding, audit, pairValid}) {
  return {
    replacements: (claims, schoolId, bindingId) => transaction(async (tx, config) => {
      await schoolLock(tx, schoolId);
      await administrator(tx, claims, schoolId);
      const current = await binding(tx, bindingId, schoolId);
      const rows = await tx.npepPairing.findMany({where: {...openRequests(config, bindingId), schoolId},
        orderBy: [{createdAt: 'asc'}, {id: 'asc'}], take: maxOpenRequests});
      const latest = await tx.npepPairing.findFirst({where: {...config, schoolId, screenBindingId: bindingId,
        approvalSource: source, state: 'ACTIVATED', approvalSnapshot: {path: ['bindingRevision'], equals: current.npepBindingRevision}},
        orderBy: [{createdAt: 'desc'}, {id: 'desc'}]});
      return {items: rows.map(reviewItem), latestHandover: latest ? detail(latest) : null};
    }),
    replacementDetail: (claims, schoolId, bindingId, id) => transaction(async (tx, config) => {
      await schoolLock(tx, schoolId);
      await administrator(tx, claims, schoolId);
      await binding(tx, bindingId, schoolId);
      const pair = await tx.npepPairing.findFirst({where: {id, schoolId, screenBindingId: bindingId, approvalSource: source, ...config}});
      if (!pair) fail(404, 'NOT_FOUND');
      return detail(pair);
    }),
    replacementReceipt: (claims, schoolId, bindingId, id, requestId) => transaction(async (tx, config) => {
      await schoolLock(tx, schoolId);
      await administrator(tx, claims, schoolId);
      const [screen, pair] = await Promise.all([
        tx.classroomScreenBinding.findUnique({where: {id: bindingId}, select: {schoolId: true}}),
        tx.npepPairing.findFirst({where: {id, schoolId, screenBindingId: bindingId, approvalSource: source, ...config}}),
      ]);
      if (screen?.schoolId !== schoolId || !pair?.approvalSnapshot) fail(404, 'REPLACEMENT_REVIEW_RECEIPT_NOT_FOUND');
      const {expectedDeviceId, bindingRevision: expectedBindingRevision} = pair.approvalSnapshot;
      const review = {requestId, expectedDeviceId, expectedBindingRevision};
      const scope = {schoolId, bindingId, pairingId: id, ...review};
      // The pairing may have been activated or cancelled since the review. Only the recorded digest proves the original decision.
      if (pair.approvalRequestId === requestId && pair.approverId === claims.accountId) {
        const decision = ['APPROVED', 'CANCELLED'].find(decision => pair.approvalDigest === digest({...review, decision}));
        if (decision) return {...scope, state: 'ACCEPTED', decision};
      }
      if (pair.state !== 'PENDING' || pair.expiresAt <= new Date() ||
          pair.approvalRequestId != null || pair.approvalDigest != null || pair.approverId != null)
        fail(404, 'REPLACEMENT_REVIEW_RECEIPT_NOT_FOUND');
      try {
        const current = await binding(tx, bindingId, schoolId);
        await checkReplacement(tx, config, current, pair);
        pairValid(pair, config);
      } catch (error) {
        if (!(error instanceof NpepError)) throw error;
        fail(404, 'REPLACEMENT_REVIEW_RECEIPT_NOT_FOUND');
      }
      return {...scope, state: 'MISSING', decision: null};
    }),
    reviewReplacement: (claims, schoolId, bindingId, id, body, approve) => transaction(async (tx, config) => {
      await schoolLock(tx, schoolId);
      await administrator(tx, claims, schoolId);
      const currentBinding = await binding(tx, bindingId, schoolId);
      await tx.$queryRaw`SELECT id FROM "NpepPairing" WHERE id = ${id}::uuid FOR UPDATE`;
      const pair = await tx.npepPairing.findUnique({where: {id}});
      if (!pair || pair.approvalSource !== source || pair.schoolId !== schoolId || pair.screenBindingId !== bindingId)
        fail(404, 'NOT_FOUND');
      pairValid(pair, config);
      const decision = approve ? 'APPROVED' : 'CANCELLED';
      const fingerprint = digest({...body, decision});
      if (pair.approvalRequestId === body.requestId) {
        if (pair.approverId !== claims.accountId || pair.approvalDigest !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT');
        return reviewItem(pair);
      }
      if (pair.state !== 'PENDING') fail(409, 'PAIRING_STATE_CONFLICT');
      if (body.expectedDeviceId !== pair.approvalSnapshot.expectedDeviceId ||
          body.expectedBindingRevision !== pair.approvalSnapshot.bindingRevision) fail(409, 'BINDING_CHANGED');
      if (approve) await checkReplacement(tx, config, currentBinding, pair);
      pairValid(pair, config);
      const result = await tx.npepPairing.update({where: {id}, data: {state: decision, approvalId: approve ? randomUUID() : null,
        approvalRequestId: body.requestId, approvalDigest: fingerprint, approverId: claims.accountId,
        approverSessionId: claims.sessionId, approverTokenVersion: claims.tokenVersion}});
      await audit(tx, approve ? 'REPLACEMENT_APPROVED' : 'REPLACEMENT_REJECTED', id, schoolId, claims.accountId);
      return reviewItem(result);
    }),
  };
}
