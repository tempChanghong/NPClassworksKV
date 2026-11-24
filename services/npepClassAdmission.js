import {randomUUID, randomInt} from 'node:crypto';
import {fail, secretHash, displayText, capabilities} from '../domain/npep/wire.js';
import {schoolManagementRepository} from './npepSchoolManagementService.js';
import {managementRequestDigest, verifyManagementSecret} from '../domain/npep/schoolManagement.js';
import {readClassCatalogue, validClassLookup} from './npepClassCatalogue.js';
import {replacementTarget} from './npepReplacementPairing.js';

export function createClassAdmission({transaction,schoolLock,binding,available,audit,pairValid,management=schoolManagementRepository}) {
  const response = p => ({created:false,data:{pairingId:p.id,userCode:p.userCode,state:'PENDING',expiresAt:p.expiresAt.toISOString(),pollAfterSeconds:5}});
  function create(body, source) {
    return transaction(async (tx, config) => {
      const replacement = source === 'REPLACEMENT';
      const direct = source === 'CLASS_PASSWORD';
      const password = direct || replacement;
      if (body.serverInstanceId !== config.serverInstanceId || body.deploymentEpoch !== config.deploymentEpoch) fail(409, 'INSTANCE_MISMATCH');
      const initial = await tx.classroomScreenBinding.findUnique({where: {id: body.screenBindingId}});
      if (!initial) fail(404, 'NOT_FOUND');
      await schoolLock(tx, initial.schoolId);
      const b = await binding(tx, initial.id, initial.schoolId);
      const credential = await management.credential(tx, b.schoolId, b.administrativeClassId);
      if (password && (!b.npepPairingEnabled || !verifyManagementSecret(body.secret, credential?.verifier)))
        fail(403, 'MANAGEMENT_SECRET_INVALID');
      const fingerprint = managementRequestDigest({...body, secret: password ? body.secret : null, ...(replacement ? {source} : {})});
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(781001)::text`;
      const previous = await tx.npepPairing.findUnique({
        where: {installationId_requestId: {installationId: body.installationId, requestId: body.requestId}},
      });
      if (previous) {
        pairValid(previous, config);
        if (previous.createDigest !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT');
        return response(previous);
      }
      const target = replacement ? await replacementTarget(tx, config, b) : null;
      if (!replacement) await available(tx, b.id);
      if (await tx.npepPairing.count({where: {expiresAt: {gt: new Date()}, state: {in: ['PENDING', 'APPROVED']}}}) >= 10000)
        fail(429, 'RATE_LIMITED');
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let userCode;
      do {
        userCode = Array.from({length: 8}, () => alphabet[randomInt(alphabet.length)]).join('');
      } while (await tx.npepPairing.findUnique({where: {userCode}}));
      const snapshot = {schoolId: b.schoolId, schoolName: displayText(b.school.name), administrativeClassId: b.administrativeClassId,
        administrativeClassName: displayText(b.administrativeClass.name), screenBindingId: b.id,
        screenBindingName: displayText(b.name), bindingRevision: b.npepBindingRevision, capabilities};
      const pair = await tx.npepPairing.create({data: {
        id: randomUUID(), installationId: body.installationId, requestId: body.requestId, createDigest: fingerprint,
        secretHash: secretHash(body.pairingSecret), userCode, deviceName: displayText(body.deviceName,64),
        appVersion: displayText(body.appVersion,64), ...config, schoolId: b.schoolId, screenBindingId: b.id,
        expiresAt: new Date(Date.now() + (replacement ? 24 * 60 : 10) * 60000),
        state: direct ? 'APPROVED' : 'PENDING', approvalSource: source,
        approvalId: direct ? randomUUID() : null, preauthorizationRevision: password ? b.npepPairingRevision : null,
        screenCredentialVersion: password ? b.credentialVersion : null,
        approvalSnapshot: password ? {...snapshot, managementRevision:credential.revision, ...target} : {
          requestedBindingId: b.id, requestedClassId: b.administrativeClassId, requestedBindingRevision: b.npepBindingRevision,
        },
      }});
      const action = replacement ? 'REPLACEMENT_REQUESTED' : direct ? 'CLASS_PASSWORD_PAIRING' : 'CLASS_PAIRING_REQUESTED';
      await audit(tx, action, pair.id, b.schoolId);
      return {...response(pair), created:true};
    });
  }
  return {
    classCatalogue: () => transaction((tx, config) => readClassCatalogue(tx, config)),
    findClassScreens: body => {
      if (!validClassLookup(body)) fail(400, 'INVALID_REQUEST');
      return transaction((tx, config) => readClassCatalogue(tx, config, body));
    },
    createClassPairing: (body, password) => create(body, password ? 'CLASS_PASSWORD' : 'CLASS_APPLY'),
    createReplacementPairing: body => create(body, 'REPLACEMENT'),
  };
}
