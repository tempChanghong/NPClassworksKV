import {digest, fail, NpepError} from '../domain/npep/wire.js';
import {sameFieldTarget} from '../domain/npep/deviceFieldActions.js';
import {fieldActionRepository as records} from './npepFieldActionRepository.js';

const cannotResume = {reason: 'DEVICE_UNAVAILABLE', executionReason: null, version: null, mode: null, window: null,
  observedAt: null, currentSamplingAt: null, reviewToken: null};

export function createNpepFieldActionService(base, study) {
  const admin = (claims, schoolId, work) => base.withScheduleAdmin(claims, schoolId, work);
  const state = async (tx, config, schoolId, id, scope) => {
    const {device, target, currentDevice} = await base.fieldActionTarget(tx, config, schoolId, id, scope);
    return {device, target, currentDevice, active: target.state === 'ACTIVE' && currentDevice?.deviceId === id};
  };
  const revokeToken = ({target, active}) => active ? digest(['REVOKE', target.schoolId, target.termId, target.classId,
    target.bindingId, target.bindingRevision, target.deviceId]) : null;
  const invalidStudy = error => error instanceof NpepError && error.code === 'INVALID_STUDY_POLICY';

  async function result(tx, config, saved) {
    const {requestId, action, target, acceptedAt} = saved;
    if (action === 'REVOKE') return {requestId, action, target, acceptedAt, outcome: 'REVOKED', commandId: null,
      expiresAt: null, deviceProcessedAt: null, sampleAt: null, sampleFresh: false};
    let active = null;
    try {
      const current = await state(tx, config, target.schoolId, target.deviceId, target);
      if (current.active && current.target.bindingRevision === target.bindingRevision) active = current.device;
    } catch (error) {
      if (!(error instanceof NpepError) || !['NOT_FOUND', 'BINDING_CHANGED'].includes(error.code)) throw error;
    }
    try { return {requestId, action, target, ...await study.fieldResult(tx, saved, active)}; }
    catch (error) {
      if (!invalidStudy(error)) throw error;
      return {requestId, action, target, ...await study.fieldResult(tx, saved, null)};
    }
  }

  return {
    read: (claims, schoolId, id, scope) => admin(claims, schoolId, async (tx, config) => {
      const current = await state(tx, config, schoolId, id, scope);
      let resume = cannotResume;
      if (current.active) {
        try { resume = (await study.fieldState(tx, current.device)).resume; }
        catch (error) {
          if (!invalidStudy(error)) throw error;
          resume = {...cannotResume, reason: 'STUDY_POLICY_UNAVAILABLE'};
        }
      }
      return {target: current.target, currentDevice: current.currentDevice, resume, revoke: {reviewToken: revokeToken(current)}};
    }),
    write: (claims, schoolId, id, body) => admin(claims, schoolId, async (tx, config) => {
      const inputDigest = digest({id, body});
      const prior = await records.read(tx, schoolId, claims.accountId, body.requestId);
      if (prior) {
        if (prior.digest !== inputDigest) fail(409, 'IDEMPOTENCY_CONFLICT');
        return result(tx, config, prior.data);
      }
      const current = await state(tx, config, schoolId, id, body);
      if (!current.active || current.target.bindingRevision !== body.expectedBindingRevision) fail(409, 'FIELD_ACTION_CHANGED');
      const {requestId, action} = body;
      if (action === 'RESUME') {
        const observation = await study.fieldState(tx, current.device);
        if (observation.resume.reviewToken !== body.reviewToken) fail(409, 'FIELD_ACTION_CHANGED');
        const accepted = await study.fieldResume(tx, current.device, claims, current.target, observation, requestId, inputDigest);
        return {requestId, action, target: current.target, ...accepted};
      }
      if (revokeToken(current) !== body.reviewToken) fail(409, 'FIELD_ACTION_CHANGED');
      const acceptedAt = (await base.revokeRegistration(tx, current.device, claims.accountId)).toISOString();
      const saved = {requestId, action, target: {...current.target, state: 'REVOKED'}, acceptedAt, commandId: null};
      await records.insert(tx, claims.accountId, inputDigest, saved);
      return result(tx, config, saved);
    }),
    receipt: (claims, schoolId, id, requestId, scope) => admin(claims, schoolId, async (tx, config) => {
      const record = await records.read(tx, schoolId, claims.accountId, requestId);
      if (!record || !sameFieldTarget(record.data.target, scope.termId, scope.classId, scope.bindingId, id)) fail(404, 'FIELD_ACTION_NOT_FOUND');
      return result(tx, config, record.data);
    }),
  };
}
