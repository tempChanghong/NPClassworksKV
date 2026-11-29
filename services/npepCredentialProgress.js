import {fail, UUID} from '../domain/npep/wire.js';

export const PASSWORD_ROTATION = 'ROTATE_PASSWORD';

const selectDevice = {id: true, screenBindingId: true, administrativeClassId: true, bindingRevision: true,
  sessionId: true, statusEpoch: true};

async function devicesAt(tx, config, schoolId, bindingIds, now) {
  return tx.npepDevice.findMany({where: {schoolId, screenBindingId: {in: bindingIds}, state: 'ACTIVE',
    credentialExpiresAt: {gt: now}, serverInstanceId: config.serverInstanceId, deploymentEpoch: config.deploymentEpoch},
  select: selectDevice});
}

export async function passwordProgressTargets(tx, config, schoolId, room) {
  const bindings = await tx.classroomScreenBinding.findMany({where: {schoolId, administrativeClassId: room.id, isActive: true},
    orderBy: [{name: 'asc'}, {id: 'asc'}], select: {id: true, name: true, npepBindingRevision: true}});
  const devices = new Map((await devicesAt(tx, config, schoolId, bindings.map(b => b.id), new Date()))
    .map(device => [device.screenBindingId, device]));
  return bindings.map(binding => {
    const device = devices.get(binding.id);
    return {classId: room.id, className: room.name, bindingId: binding.id, bindingName: binding.name,
      bindingRevision: binding.npepBindingRevision,
      deviceId: device?.administrativeClassId === room.id && device.bindingRevision === binding.npepBindingRevision ? device.id : null};
  });
}

function passwordResult(observation, expected, current) {
  const proof = observation.credentialReceipt;
  if (proof?.error && proof.targetRevision === current && current >= expected) return 'ERROR';
  // Legacy Hosts reported a revision alongside a combined error; only use
  // an error-free report when a dedicated credential receipt is unavailable.
  const applied = proof ? proof.error ? null : proof.appliedRevision :
    observation.error == null ? observation.credentialRevision : null;
  if (current == null || applied !== current || applied < expected) return 'WAITING';
  return applied === expected ? 'APPLIED' : 'SUPERSEDED';
}

function usbResult(observation, expected, target) {
  const proof = observation.actionPolicyReceipt;
  if (proof?.error) return 'ERROR';
  const policy = target.policyIds[proof?.schemaVersion];
  if (!policy || proof.revision < expected) return 'WAITING';
  if (proof.policyId === policy) return 'APPLIED';
  // Revoked key IDs cannot be re-registered. A later compatible application
  // can replace the original policy, but cannot revive that old key.
  return proof.revision > expected && proof.policyId ? 'SUPERSEDED' : 'WAITING';
}

export function createCredentialProgress(base, repo) {
  return (claims, schoolId, requestId) => base.withScheduleAdmin(claims, schoolId, async (tx, config) => {
    if (!UUID.test(requestId || '')) fail(400, 'INVALID_REQUEST');
    const request = await repo.request(tx, schoolId, requestId);
    const usb = request?.kind === 'classroom-action-policy' && request.result?.operation === 'REVOKE_USB';
    if (request?.actorId !== claims.accountId || !(usb || request?.kind === PASSWORD_ROTATION))
      fail(404, 'CREDENTIAL_PROGRESS_NOT_FOUND');
    const saved = request.result;
    const kind = usb ? 'REVOKE_USB' : PASSWORD_ROTATION;
    const {termId, scopeKind, scopeId, revision} = usb ? saved : request.progress;
    const original = request.progress?.targets;
    const result = {requestId, schoolId, kind, termId, scopeKind, scopeId, revision,
      scopeName: request.progress?.scopeName ?? null, hasSnapshot: Array.isArray(original), screens: []};
    if (!original?.length) return result;

    const bindingIds = original.map(target => target.bindingId);
    const now = new Date();
    const bindings = new Map((await tx.classroomScreenBinding.findMany({where: {schoolId, id: {in: bindingIds}},
      select: {id: true, npepBindingRevision: true, isActive: true, administrativeClassId: true,
        administrativeClass: {select: {isActive: true, termId: true, gradeId: true, term: {select: {status: true}}}}}}))
      .map(binding => [binding.id, binding]));
    const devices = new Map((await devicesAt(tx, config, schoolId, bindingIds, now)).map(device => [device.screenBindingId, device]));
    const deviceIds = original.flatMap(target => target.deviceId ? [target.deviceId] : []);
    const inventory = deviceIds.length ? await tx.$queryRaw`SELECT "deviceId", data FROM "NpepEquipmentInventory" WHERE "deviceId"=ANY(${deviceIds}::uuid[])` : [];
    const observations = new Map(inventory.map(row => [row.deviceId, row.data]));
    const currentPassword = usb ? null : (await repo.credential(tx, schoolId, scopeId))?.revision ?? null;
    const sameDeployment = request.progress.serverInstanceId === config.serverInstanceId &&
      request.progress.deploymentEpoch === config.deploymentEpoch;
    result.screens = original.map(target => {
      const row = {className: target.className, bindingName: target.bindingName, status: 'WAITING', observedAt: null};
      const binding = bindings.get(target.bindingId);
      const device = devices.get(target.bindingId);
      if (!sameDeployment || !binding?.isActive || !binding.administrativeClass?.isActive ||
          binding.administrativeClass.termId !== termId || binding.administrativeClass.term?.status !== 'ACTIVE' ||
          scopeKind === 'GRADE' && binding.administrativeClass.gradeId !== scopeId ||
          binding.administrativeClassId !== target.classId || binding.npepBindingRevision !== target.bindingRevision ||
          target.deviceId && (device?.id !== target.deviceId || device.bindingRevision !== target.bindingRevision ||
            device.administrativeClassId !== target.classId)) return {...row, status: 'REBOUND'};
      if (!target.deviceId) return {...row, status: 'UNPAIRED'};
      const observed = observations.get(target.deviceId);
      const identity = observed?.context?.identity;
      const observedTime = Date.parse(observed?.receivedAt);
      const age = now.valueOf() - observedTime;
      if (!identity || identity.deviceId !== target.deviceId || identity.bindingRevision !== target.bindingRevision ||
          identity.serverInstanceId !== config.serverInstanceId || identity.deploymentEpoch !== config.deploymentEpoch ||
          observed.context.sessionId !== device.sessionId || observed.context.statusEpoch !== device.statusEpoch ||
          !(age >= 0 && age < 90000) || observedTime < Date.parse(request.progress.issuedAt)) return row;
      const status = usb ? usbResult(observed, revision, target) : passwordResult(observed, revision, currentPassword);
      return {...row, status, observedAt: observed.receivedAt};
    });
    return result;
  });
}

export function credentialProgressSnapshot(config, targets) {
  return {serverInstanceId: config.serverInstanceId, deploymentEpoch: config.deploymentEpoch, issuedAt: new Date().toISOString(), targets};
}
