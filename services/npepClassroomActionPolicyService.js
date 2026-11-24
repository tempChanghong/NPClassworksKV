import {randomUUID} from 'node:crypto';
import {digest, fail, OPAQUE_ID, UUID} from '../domain/npep/wire.js';
import {schoolManagementRepository} from './npepSchoolManagementService.js';

const HEX = /^[0-9a-f]{64}$/;
const LEGACY_ACTIONS = ['stopScheduledMonitoring', 'exitBackground'];
const MODE_SWITCH = 'switchClassroomMode';
const ACTIONS = [...LEGACY_ACTIONS, MODE_SWITCH];
const KEY_LIMIT = 32;
const KIND = 'classroom-action-policy';
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const match = (pattern, value) => typeof value === 'string' && pattern.test(value);

function ruleValid(rule) {
  return exact(rule, ['mode', 'factor']) && (rule.mode === 'VERIFY'
    ? ['CLASS_PASSWORD', 'USB', 'ANY', 'ALL'].includes(rule.factor)
    : ['ALLOW', 'DENY'].includes(rule.mode) && rule.factor === null);
}

function keyProofValid(proof) {
  return typeof proof === 'object' && proof !== null && match(UUID, proof.keyId) && match(HEX, proof.mediaHash) && match(HEX, proof.secretHash);
}

function changeValid(change) {
  if (!exact(change, ['termId', 'scopeKind', 'scopeId', 'operation', 'actions', 'usbKey', 'keyId']) ||
      !match(OPAQUE_ID, change.termId) || !match(OPAQUE_ID, change.scopeId) || !['GRADE', 'CLASS'].includes(change.scopeKind)) return false;
  const {operation, actions, usbKey, keyId} = change;
  if (operation === 'SET_POLICY') return usbKey === null && keyId === null &&
    (actions === null || (exact(actions, LEGACY_ACTIONS) || exact(actions, ACTIONS)) &&
      LEGACY_ACTIONS.every(action => ruleValid(actions[action])) && (actions[MODE_SWITCH] == null || ruleValid(actions[MODE_SWITCH])));
  if (operation === 'REGISTER_USB') return actions === null && keyId === null && keyProofValid(usbKey) &&
    exact(usbKey, ['keyId', 'mediaHash', 'secretHash', 'label', ...(Object.hasOwn(usbKey, 'replaces') ? ['replaces'] : [])]) &&
    (usbKey.replaces == null || exact(usbKey.replaces, ['keyId', 'mediaHash', 'secretHash']) && keyProofValid(usbKey.replaces) &&
      usbKey.replaces.mediaHash === usbKey.mediaHash && usbKey.replaces.keyId !== usbKey.keyId && usbKey.replaces.secretHash !== usbKey.secretHash) &&
    typeof usbKey.label === 'string' &&
    usbKey.label === usbKey.label.trim() && usbKey.label.length > 0 && usbKey.label.length <= 64 && !/[\p{Cc}\p{Cf}]/u.test(usbKey.label);
  return operation === 'REVOKE_USB' && actions === null && usbKey === null && match(UUID, keyId);
}

const isScope = (row, {termId, scopeKind, scopeId}) => row.termId === termId && row.scopeKind === scopeKind && row.scopeId === scopeId;
const gradeScope = room => ({termId: room.termId, scopeKind: 'GRADE', scopeId: room.gradeId});
const classScope = room => ({termId: room.termId, scopeKind: 'CLASS', scopeId: room.id});
const roomScopes = room => [classScope(room), gradeScope(room)];
const ruleAt = (state, scope) => state.rules.find(row => isScope(row, scope))?.actions ?? null;
const needsUsb = actions => ACTIONS.some(action => ['USB', 'ANY', 'ALL'].includes(actions?.[action]?.factor));

function effectivePolicy(state, room, schemaVersion = 2) {
  const own = ruleAt(state, classScope(room));
  const inherited = ruleAt(state, gradeScope(room));
  const source = own ? 'CLASS' : inherited ? 'GRADE' : 'LEGACY';
  const rules = own ?? inherited;
  const actions = schemaVersion === 1 && rules ? Object.fromEntries(LEGACY_ACTIONS.map(action => [action, rules[action]])) : rules;
  // Use the same scoped keys for either projection so a Host can upgrade its
  // policy schema at the same revision without changing the original rules.
  const usbKeys = needsUsb(rules) ? state.keys.filter(key => !key.revoked && roomScopes(room).some(scope => isScope(key, scope)))
    .map(({keyId, mediaHash, secretHash}) => ({keyId, mediaHash, secretHash})).sort((a, b) => a.keyId.localeCompare(b.keyId)) : [];
  // Global sequence advances on each publication. The digest tracks the exact
  // effective policy of this room even when an unrelated grade was edited.
  const policyId = digest({termId: room.termId, classId: room.id, source, actions, usbKeys});
  return {schemaVersion, revision: state.revision, policyId, source, actions, usbKeys};
}

async function tableAvailable(tx) {
  const rows = await tx.$queryRaw`SELECT to_regclass('"NpepClassroomActionState"') IS NOT NULL AS available`;
  return rows[0]?.available === true;
}

async function readState(tx, schoolId) {
  const [row] = await tx.$queryRaw`SELECT revision::float8 AS revision, data FROM "NpepClassroomActionState" WHERE "schoolId"=${schoolId}`;
  return row ? {revision: row.revision, rules: row.data.rules, keys: row.data.keys, effectiveRevisions: row.data.effectiveRevisions ?? {}} :
    {revision: 0, rules: [], keys: [], effectiveRevisions: {}};
}

async function saveState(tx, schoolId, {revision, rules, keys, effectiveRevisions}) {
  await tx.$executeRaw`INSERT INTO "NpepClassroomActionState" ("schoolId", revision, data)
    VALUES (${schoolId}, ${revision}::bigint, ${JSON.stringify({rules, keys, effectiveRevisions})}::jsonb)
    ON CONFLICT ("schoolId") DO UPDATE SET revision=EXCLUDED.revision, data=EXCLUDED.data`;
}

function changeState(state, change, supportsModeSwitch, inheritedModeSwitch) {
  const {termId, scopeKind, scopeId, operation, actions, usbKey, keyId} = change;
  const scope = {termId, scopeKind, scopeId};
  const next = {...state};
  if (operation === 'SET_POLICY') {
    const saved = ruleAt(state, scope);
    if (!actions && saved && (saved[MODE_SWITCH] || inheritedModeSwitch) && !supportsModeSwitch)
      fail(409, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
    // A two-action client may edit the rules it knows without erasing a rule
    // it could not preview. The new editor sends null to choose legacy behavior.
    const modeSwitch = actions && (Object.hasOwn(actions, MODE_SWITCH) ? actions[MODE_SWITCH] :
      saved ? saved[MODE_SWITCH] : inheritedModeSwitch);
    const updated = actions && {...Object.fromEntries(LEGACY_ACTIONS.map(action => [action, actions[action]])),
      ...(modeSwitch ? {[MODE_SWITCH]: modeSwitch} : {})};
    if (digest(saved) === digest(updated)) fail(409, 'ACTION_POLICY_NO_CHANGE');
    next.rules = state.rules.filter(row => !isScope(row, scope));
    if (updated) next.rules.push({...scope, actions: updated});
  } else if (operation === 'REGISTER_USB') {
    if (state.keys.some(key => key.keyId === usbKey.keyId || !key.revoked && key.mediaHash === usbKey.mediaHash))
      fail(409, 'ACTION_POLICY_USB_REGISTERED');
    if (usbKey.replaces && !state.keys.some(key => key.revoked && key.keyId === usbKey.replaces.keyId &&
        key.mediaHash === usbKey.replaces.mediaHash && key.secretHash === usbKey.replaces.secretHash)) fail(409, 'ACTION_POLICY_USB_REISSUE_UNAVAILABLE');
    if (state.keys.filter(key => !key.revoked && isScope(key, scope)).length >= KEY_LIMIT) fail(409, 'ACTION_POLICY_USB_LIMIT');
    const {keyId: newId, mediaHash, secretHash, label} = usbKey;
    next.keys = [...state.keys, {...scope, keyId: newId, mediaHash, secretHash, label}];
  } else {
    if (!state.keys.some(key => !key.revoked && isScope(key, scope) && key.keyId === keyId)) fail(409, 'ACTION_POLICY_USB_CHANGED');
    next.keys = state.keys.map(key => key.keyId === keyId ? {...key, revoked: true} : key);
  }
  if (state.revision >= Number.MAX_SAFE_INTEGER) fail(409, 'REVISION_CONFLICT');
  return {...next, revision: state.revision + 1};
}

const nameFields = {id: true, name: true, code: true};
const activeTerm = (tx, schoolId) => tx.academicTerm.findFirst({where: {schoolId, status: 'ACTIVE'}, select: {id: true, name: true}});

async function termCatalog(tx, term, historical = false) {
  if (!term) return {term: null, grades: [], rooms: []};
  const grades = await tx.grade.findMany({where: {termId: term.id}, orderBy: [{sortOrder: 'asc'}, {id: 'asc'}], select: nameFields});
  const rooms = await tx.workspace.findMany({where: {termId: term.id, type: 'ADMIN_CLASS', ...(!historical ? {isActive: true} : {})},
    orderBy: [{code: 'asc'}, {id: 'asc'}],
    select: {...nameFields, termId: true, gradeId: true, isActive: true}});
  const gradeIds = new Set(grades.map(grade => grade.id));
  // A legacy malformed relation cannot inherit a policy from a different term or school.
  return {term, grades, rooms: rooms.map(room => gradeIds.has(room.gradeId) ? room : {...room, gradeId: null})};
}

const targetAt = (directory, scope) => (scope.scopeKind === 'GRADE' ? directory.grades : directory.rooms).find(row => row.id === scope.scopeId);
const originalScopeState = target => !target ? 'MISSING' : target.isActive === false ? 'INACTIVE' : 'PRESENT';

function range(directory, change, historical = false) {
  if (!historical && directory.term?.id !== change.termId) fail(409, 'ACTION_POLICY_TERM_CHANGED');
  const byGrade = change.scopeKind === 'GRADE';
  const target = targetAt(directory, change);
  if (!target) {
    if (!historical) fail(404, 'ACTION_POLICY_SCOPE_NOT_FOUND');
    // The already-validated registry entry still identifies the original scope
    // when the corresponding historical directory record is unavailable.
    return {target: {name: '原登记范围资料已不可用'}, rooms: []};
  }
  return {target, rooms: directory.rooms.filter(room => byGrade ? room.gradeId === target.id : room.id === target.id)};
}

function historicalTerm(id, term) {
  return {id, name: term?.name ?? '原学期资料已不可用', status: term?.status ?? 'MISSING'};
}

async function historicalKeys(tx, schoolId, currentTerm, state) {
  const rows = state.keys.filter(key => !key.revoked);
  if (rows.length === 0) return [];
  const terms = await tx.academicTerm.findMany({where: {schoolId, id: {in: [...new Set(rows.map(key => key.termId))]}},
    select: {id: true, name: true, status: true}});
  const termIds = terms.map(term => term.id);
  const grades = await tx.grade.findMany({where: {termId: {in: termIds}, id: {in: rows.filter(key => key.scopeKind === 'GRADE').map(key => key.scopeId)}},
    select: {...nameFields, termId: true}});
  const classes = await tx.workspace.findMany({where: {termId: {in: termIds}, type: 'ADMIN_CLASS',
    id: {in: rows.filter(key => key.scopeKind === 'CLASS').map(key => key.scopeId)}}, select: {...nameFields, termId: true, isActive: true}});
  const byTerm = new Map(terms.map(term => [term.id, term]));
  const byScope = new Map([...grades.map(grade => [`GRADE:${grade.id}`, grade]), ...classes.map(room => [`CLASS:${room.id}`, room])]);
  return rows.flatMap(({keyId, label, termId, scopeKind, scopeId}) => {
    const candidate = byScope.get(`${scopeKind}:${scopeId}`);
    const scope = candidate?.termId === termId ? candidate : null;
    const scopeState = originalScopeState(scope);
    if (termId === currentTerm?.id && scopeState === 'PRESENT') return [];
    return [{keyId, label, term: historicalTerm(termId, byTerm.get(termId)), scopeKind, scopeId, scopeState,
      scopeName: scope?.name ?? '原登记范围资料已不可用'}];
  }).sort((a, b) => a.term.name.localeCompare(b.term.name) || a.scopeName.localeCompare(b.scopeName) || a.label.localeCompare(b.label));
}

function publicPolicy(state, room) {
  const {source, actions, policyId, usbKeys} = effectivePolicy(state, room);
  const requiredRevision = Object.hasOwn(state.effectiveRevisions, room.id) ? state.effectiveRevisions[room.id] : 0;
  return {source, actions, policyId, usbCount: usbKeys.length, requiredRevision};
}

async function screenEvidence(tx, config, schoolId, rooms, supportsModeSwitch) {
  if (!rooms.length) return [];
  const ids = rooms.map(room => room.id);
  const bindings = await tx.classroomScreenBinding.findMany({where: {schoolId, administrativeClassId: {in: ids}, isActive: true},
    orderBy: [{administrativeClassId: 'asc'}, {name: 'asc'}, {id: 'asc'}],
    select: {id: true, name: true, administrativeClassId: true, npepBindingRevision: true}});
  const now = new Date();
  const devices = await tx.npepDevice.findMany({where: {schoolId, screenBindingId: {in: bindings.map(binding => binding.id)}, state: 'ACTIVE',
    credentialExpiresAt: {gt: now}, serverInstanceId: config.serverInstanceId, deploymentEpoch: config.deploymentEpoch},
    select: {id: true, administrativeClassId: true, screenBindingId: true, bindingRevision: true, deviceName: true, sessionId: true, statusEpoch: true}});
  const byBinding = new Map(devices.map(device => [device.screenBindingId, device]));
  const deviceIds = devices.map(device => device.id);
  const inventory = deviceIds.length ? await tx.$queryRaw`SELECT "deviceId", data FROM "NpepEquipmentInventory" WHERE "deviceId"=ANY(${deviceIds}::uuid[])` : [];
  const byDevice = new Map(inventory.map(row => [row.deviceId, row.data]));
  // The old Console only accepts schema v1. A v2 receipt is still evidence
  // for the original two actions. Upgraded readers see its actual schema.
  const receiptForClient = receipt => receipt && !supportsModeSwitch && receipt.schemaVersion === 2 ?
    {...receipt, schemaVersion: 1} : receipt ?? null;
  const screenRows = [];
  for (const binding of bindings) {
    const device = byBinding.get(binding.id);
    const current = device?.bindingRevision === binding.npepBindingRevision && device.administrativeClassId === binding.administrativeClassId ? device : null;
    const observation = current ? byDevice.get(current.id) : null;
    const fromBinding = observation?.context?.identity;
    const same = !!current && fromBinding?.deviceId === current.id && fromBinding.bindingRevision === binding.npepBindingRevision &&
      fromBinding.serverInstanceId === config.serverInstanceId && fromBinding.deploymentEpoch === config.deploymentEpoch;
    const observed = same ? observation.actionPolicyReceipt ?? null : null;
    const last = same ? observation.lastActionPolicyObservation : null;
    const age = now.valueOf() - Date.parse(observation?.receivedAt);
    screenRows.push({classId: binding.administrativeClassId, bindingId: binding.id, bindingName: binding.name,
      bindingRevision: binding.npepBindingRevision, deviceId: current?.id ?? null, deviceName: current?.deviceName ?? null,
      observedAt: same ? observation.receivedAt : null, observationCurrent: same && observation.context.sessionId === current.sessionId &&
        observation.context.statusEpoch === current.statusEpoch && age >= 0 && age < 90000,
      observed: receiptForClient(observed), lastApplied: receiptForClient(last?.receipt), lastAppliedAt: last?.receivedAt ?? null});
  }
  return screenRows;
}

async function scopeDetails(tx, config, schoolId, state, scope, {target, rooms}, after, supportsModeSwitch) {
  const classIds = rooms.map(room => room.id);
  const credentials = classIds.length ? await tx.$queryRaw`SELECT "classId" FROM "NpepClassManagement" WHERE "schoolId"=${schoolId} AND "classId"=ANY(${classIds}::varchar[])` : [];
  const configured = new Set(credentials.map(row => row.classId));
  const rows = rooms.map(room => ({id: room.id, name: room.name, code: room.code, passwordConfigured: configured.has(room.id),
    before: publicPolicy(state, room), after: publicPolicy(after, room)}));
  return {schoolId, termId: scope.termId, scopeKind: scope.scopeKind, scopeId: scope.scopeId, scopeName: target.name,
    savedActions: ruleAt(state, scope), rooms: rows, screens: await screenEvidence(tx, config, schoolId, rooms, supportsModeSwitch),
    usbKeys: state.keys.filter(key => !key.revoked && isScope(key, scope)).map(({keyId, label}) => ({keyId, label}))};
}

function issuesFor(result) {
  return result.rooms.flatMap(room => {
    if (room.before.policyId === room.after.policyId) return [];
    return ACTIONS.filter(action => {
      const factor = room.after.actions?.[action]?.factor;
      if (factor === 'CLASS_PASSWORD') return !room.passwordConfigured;
      if (factor === 'USB') return room.after.usbCount === 0;
      if (factor === 'ANY') return !room.passwordConfigured && room.after.usbCount === 0;
      return factor === 'ALL' && (!room.passwordConfigured || room.after.usbCount === 0);
    }).map(action => ({classId: room.id, action, passwordConfigured: room.passwordConfigured, usbCount: room.after.usbCount}));
  });
}

async function prepare(tx, config, schoolId, change, supportsModeSwitch) {
  const current = await activeTerm(tx, schoolId);
  const isCurrentTerm = current?.id === change.termId;
  if (!isCurrentTerm && change.operation !== 'REVOKE_USB') fail(409, 'ACTION_POLICY_TERM_CHANGED');
  const currentDirectory = isCurrentTerm ? await termCatalog(tx, current) : null;
  const historical = !isCurrentTerm || change.operation === 'REVOKE_USB' && !targetAt(currentDirectory, change);
  const state = await readState(tx, schoolId);
  // For a historical revocation, validate the exact still-registered key
  // before using the original scope. No other historical mutation is allowed.
  const historicalAfter = historical ? changeState(state, change, supportsModeSwitch) : null;
  const original = isCurrentTerm ? {...current, status: 'ACTIVE'} :
    await tx.academicTerm.findFirst({where: {id: change.termId, schoolId}, select: {id: true, name: true, status: true}});
  const history = historical ? historicalTerm(change.termId, original) : null;
  const directory = historical ? await termCatalog(tx, original, true) : currentDirectory;
  const historicalScopeState = historical ? originalScopeState(targetAt(directory, change)) : null;
  const selection = range(directory, change, historical);
  const classroom = change.scopeKind === 'CLASS' ? selection.rooms[0] : null;
  const inheritedModeSwitch = classroom ? ruleAt(state, gradeScope(classroom))?.[MODE_SWITCH] : null;
  const after = historicalAfter ?? changeState(state, change, supportsModeSwitch, inheritedModeSwitch);
  // Restoring an earlier set of rules can reproduce its digest. Require a
  // receipt from this publication when there were intervening effective rules.
  after.effectiveRevisions = {...state.effectiveRevisions, ...Object.fromEntries(selection.rooms
    .filter(room => effectivePolicy(state, room).policyId !== effectivePolicy(after, room).policyId)
    .map(room => [room.id, after.revision]))};
  const scope = await scopeDetails(tx, config, schoolId, state, change, selection, after, supportsModeSwitch);
  const issues = issuesFor(scope);
  const canApply = issues.length === 0 || change.operation !== 'SET_POLICY' || change.actions === null;
  const version = digest({change, currentTermId: current?.id ?? null, history, historicalScopeState, scopeName: scope.scopeName, revision: state.revision, rooms: scope.rooms,
    screens: scope.screens.map(({classId, bindingId, bindingName, bindingRevision, deviceId, deviceName}) =>
      ({classId, bindingId, bindingName, bindingRevision, deviceId, deviceName}))});
  return {after, result: {...scope, historicalTerm: history, historicalScopeState, version, issues, canApply}};
}

export function createClassroomActionPolicyService(base) {
  const admin = (claims, schoolId, execute) => base.withScheduleAdmin(claims, schoolId, async (tx, config) => {
    if (!await tableAvailable(tx)) fail(503, 'ACTION_POLICY_UPGRADE_REQUIRED');
    return execute(tx, config);
  });
  return {
    async devicePolicy(tx, device, schemaVersion) {
      if (!await tableAvailable(tx)) return undefined;
      const room = await tx.workspace.findUnique({where: {id: device.administrativeClassId}, select: {id: true, termId: true,
        gradeId: true, grade: {select: {termId: true}}}});
      if (!room) fail(409, 'BINDING_CHANGED');
      if (room.grade?.termId !== room.termId) room.gradeId = null;
      return effectivePolicy(await readState(tx, device.schoolId), room, schemaVersion);
    },
    catalog: (claims, schoolId) => admin(claims, schoolId, async tx => ({
      schoolId, ...await termCatalog(tx, await activeTerm(tx, schoolId)), supportsClassroomModeSwitch: true
    })),
    history: (claims, schoolId) => admin(claims, schoolId, async tx => ({schoolId,
      keys: await historicalKeys(tx, schoolId, await activeTerm(tx, schoolId), await readState(tx, schoolId))})),
    scope: (claims, schoolId, scope, supportsModeSwitch) => admin(claims, schoolId, async (tx, config) => {
      if (!exact(scope, ['termId', 'scopeKind', 'scopeId']) || !match(OPAQUE_ID, scope.termId) || !match(OPAQUE_ID, scope.scopeId) ||
          !['GRADE', 'CLASS'].includes(scope.scopeKind)) fail(400, 'INVALID_REQUEST');
      const directory = await termCatalog(tx, await activeTerm(tx, schoolId));
      const state = await readState(tx, schoolId);
      return scopeDetails(tx, config, schoolId, state, scope, range(directory, scope), state, supportsModeSwitch);
    }),
    preview: (claims, schoolId, body, supportsModeSwitch) => admin(claims, schoolId, async (tx, config) => {
      if (!exact(body, ['requestId', 'change']) || !match(UUID, body.requestId) || !changeValid(body.change)) fail(400, 'INVALID_REQUEST');
      return (await prepare(tx, config, schoolId, body.change, supportsModeSwitch)).result;
    }),
    apply: (claims, schoolId, body, supportsModeSwitch) => admin(claims, schoolId, async (tx, config) => {
      if (!exact(body, ['requestId', 'change', 'expectedVersion']) || !match(UUID, body.requestId) ||
          !match(HEX, body.expectedVersion) || !changeValid(body.change)) fail(400, 'INVALID_REQUEST');
      const previous = await schoolManagementRepository.request(tx, schoolId, body.requestId);
      const signature = digest(body);
      if (previous) {
        if (previous.kind !== KIND || previous.actorId !== claims.accountId || previous.digest !== signature) fail(409, 'IDEMPOTENCY_CONFLICT');
        return previous.result;
      }
      const {after, result} = await prepare(tx, config, schoolId, body.change, supportsModeSwitch);
      if (result.version !== body.expectedVersion || !result.canApply) fail(409, 'ACTION_POLICY_STALE');
      await saveState(tx, schoolId, after);
      const {termId, scopeId, scopeKind, operation, usbKey, keyId} = body.change;
      const receipt = {requestId: body.requestId, schoolId, termId, scopeId, scopeKind, operation, revision: after.revision,
        keyId: usbKey?.keyId ?? keyId, changedClasses: result.rooms.filter(room => room.before.policyId !== room.after.policyId).length};
      await schoolManagementRepository.saveRequest(tx, schoolId, body.requestId, {kind: KIND, actorId: claims.accountId, digest: signature, result: receipt});
      const action = {SET_POLICY: 'CLASSROOM_ACTION_POLICY_UPDATED', REGISTER_USB: 'CLASSROOM_USB_KEY_REGISTERED', REVOKE_USB: 'CLASSROOM_USB_KEY_REVOKED'}[operation];
      await tx.npepAudit.create({data: {id: randomUUID(), schoolId, actorId: claims.accountId, action, objectId: receipt.keyId ?? scopeId}});
      return receipt;
    }),
    receipt: (claims, schoolId, requestId) => admin(claims, schoolId, async tx => {
      if (!match(UUID, requestId)) fail(400, 'INVALID_REQUEST');
      const row = await schoolManagementRepository.request(tx, schoolId, requestId);
      if (row?.kind !== KIND || row.actorId !== claims.accountId) fail(404, 'ACTION_POLICY_RECEIPT_NOT_FOUND');
      return row.result;
    }),
  };
}
