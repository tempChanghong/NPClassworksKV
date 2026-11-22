import {OPAQUE_ID, UUID} from './wire.js';

const scope = ['termId', 'classId', 'bindingId'];
const exact = (value, keys) => value && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validScope = value => scope.every(key => typeof value[key] === 'string' && OPAQUE_ID.test(value[key]));
export const fieldActionQueryValid = query => exact(query, scope) && validScope(query);
export const fieldActionBodyValid = body => exact(body, [...scope, 'requestId', 'action', 'expectedBindingRevision', 'reviewToken']) &&
  validScope(body) && typeof body.requestId === 'string' && UUID.test(body.requestId) &&
  typeof body.reviewToken === 'string' && /^[a-f0-9]{64}$/.test(body.reviewToken) &&
  Number.isSafeInteger(body.expectedBindingRevision) && body.expectedBindingRevision >= 0 &&
  ['RESUME', 'REVOKE'].includes(body.action);

export function sameFieldTarget(target, termId, classId, bindingId, deviceId) {
  return target.termId === termId && target.classId === classId && target.bindingId === bindingId && target.deviceId === deviceId;
}
