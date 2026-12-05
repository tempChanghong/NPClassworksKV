import {randomUUID} from 'node:crypto';
import {digest, fail, OPAQUE_ID, UUID} from '../domain/npep/wire.js';
import {credentialProgressSnapshot} from './npepCredentialProgress.js';
import {schoolManagementRepository} from './npepSchoolManagementService.js';

const HEX = /^[0-9a-f]{64}$/;
const LEGACY_ACTIONS = ['stopScheduledMonitoring', 'exitBackground'];
const MODE_SWITCH = 'switchClassroomMode';
const MANUAL_STUDY = 'startManualStudy';
const MANUAL_RECORDING = 'startManualRecording';
const UNINSTALL = 'uninstallTools';
const STUDY_BANJIAN = 'openStudyBanjian';
const V3_ACTIONS = [...LEGACY_ACTIONS, MODE_SWITCH];
const V4_ACTIONS = [...V3_ACTIONS, MANUAL_STUDY];
const V5_ACTIONS = [...V4_ACTIONS, MANUAL_RECORDING];
const V6_ACTIONS = [...V5_ACTIONS, UNINSTALL];
const V7_DEVICE_ACTIONS = [...V5_ACTIONS, STUDY_BANJIAN];
const ACTIONS = [...V6_ACTIONS, STUDY_BANJIAN];
const COMPAT_DENY = {mode: 'DENY', factor: null};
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

function ruleForActionValid(action, rule) {
  return ruleValid(rule) && (action !== UNINSTALL || rule.mode !== 'ALLOW') &&
    (action !== STUDY_BANJIAN || rule.mode !== 'VERIFY' || rule.factor === 'CLASS_PASSWORD');
}

function keyProofValid(proof) {
  return typeof proof === 'object' && proof !== null && match(UUID, proof.keyId) && match(HEX, proof.mediaHash) && match(HEX, proof.secretHash);
}

function changeValid(change) {
  const overrides = change?.classActionOverrides;
  if (!exact(change, ['termId', 'scopeKind', 'scopeId', 'operation', 'actions', 'usbKey', 'keyId',
    ...(overrides !== undefined ? ['classActionOverrides'] : [])]) ||
      !match(OPAQUE_ID, change.termId) || !match(OPAQUE_ID, change.scopeId) || !['GRADE', 'CLASS'].includes(change.scopeKind)) return false;
  const {operation, actions, usbKey, keyId} = change;
  if (overrides !== undefined) return operation === 'SET_POLICY' && change.scopeKind === 'CLASS' && actions === null &&
    usbKey === null && keyId === null && [V3_ACTIONS, V4_ACTIONS, V5_ACTIONS, V6_ACTIONS, ACTIONS].some(keys => exact(overrides, keys)) &&
    Object.entries(overrides).every(([action, value]) => value === null || exact(value, ['rule']) &&
      (ruleForActionValid(action, value.rule) || !LEGACY_ACTIONS.includes(action) && value.rule === null));
  if (operation === 'SET_POLICY') return usbKey === null && keyId === null &&
    (actions === null || (exact(actions, LEGACY_ACTIONS) || exact(actions, V3_ACTIONS) ||
      change.scopeKind === 'GRADE' && [V4_ACTIONS, V5_ACTIONS, V6_ACTIONS, ACTIONS].some(keys => exact(actions, keys))) &&
      (LEGACY_ACTIONS.every(action => ruleValid(actions[action])) || change.scopeKind === 'GRADE' && exact(actions, ACTIONS) &&
        Object.values(actions).some(rule => rule !== null) && LEGACY_ACTIONS.every(action => actions[action] === null || ruleValid(actions[action]))) &&
      [MODE_SWITCH, MANUAL_STUDY, MANUAL_RECORDING, UNINSTALL, STUDY_BANJIAN].every(action => actions[action] == null ||
        ruleForActionValid(action, actions[action])));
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
const ruleAt = (state, scope) => state.rules.find(row => isScope(row, scope));
const needsUsb = (actions, supported) => supported.some(action => ['USB', 'ANY', 'ALL'].includes(actions?.[action]?.factor));
const actionsForSchema = schema => schema >= 7 ? ACTIONS : schema === 6 ? V6_ACTIONS :
  schema === 5 ? V5_ACTIONS : schema === 4 ? V4_ACTIONS : V3_ACTIONS;

function resolvePolicy(state, room) {
  const own = ruleAt(state, classScope(room));
  const inherited = ruleAt(state, gradeScope(room))?.actions;
  const sourceV3 = own?.actions || V3_ACTIONS.some(action => own?.classActionOverrides?.[action]) ? 'CLASS' :
    V3_ACTIONS.some(action => inherited?.[action] != null) ? 'GRADE' : 'LEGACY';
  const actions = {}, actionOrigins = {};
  for (const action of ACTIONS) {
    const override = own?.classActionOverrides?.[action];
    if ((own?.actions && V3_ACTIONS.includes(action)) || override) {
      actions[action] = (own?.actions ? own.actions[action] : override.rule) ?? null;
      actionOrigins[action] = 'CLASS';
    } else {
      actions[action] = inherited?.[action] ?? null;
      actionOrigins[action] = actions[action] ? 'GRADE' : 'LEGACY';
    }
  }
  const withActionSource = (source, action) => actionOrigins[action] === 'CLASS' || source === 'LEGACY' && actionOrigins[action] === 'GRADE'
    ? actionOrigins[action] : source;
  const sourceV4 = actions[MANUAL_STUDY] === null ? sourceV3 : withActionSource(sourceV3, MANUAL_STUDY);
  const sourceV5 = actions[MANUAL_RECORDING] === null ? sourceV4 : withActionSource(sourceV4, MANUAL_RECORDING);
  const sourceV7 = withActionSource(sourceV5, STUDY_BANJIAN);
  const usbKeys = needsUsb(actions, ACTIONS) ? state.keys.filter(key => !key.revoked && roomScopes(room).some(scope => isScope(key, scope)))
    .map(({keyId, mediaHash, secretHash}) => ({keyId, mediaHash, secretHash})).sort((a, b) => a.keyId.localeCompare(b.keyId)) : [];
  return {sources: {3: sourceV3, 4: sourceV4, 5: sourceV5, 7: sourceV7}, actions, actionOrigins, usbKeys};
}

function uninstallRuleMaterial({actions, usbKeys}) {
  const rule = actions[UNINSTALL];
  return {rule, usbKeys: needsUsb(actions, [UNINSTALL]) ? usbKeys : []};
}

function minimumReceiptSchema({sources, actions, actionOrigins}, schemaVersion = 5) {
  if (schemaVersion >= 7 && actionOrigins[STUDY_BANJIAN] !== 'LEGACY') return 7;
  if (schemaVersion >= 5 && actions[MANUAL_RECORDING]) return 5;
  if (schemaVersion >= 4 && actions[MANUAL_STUDY]) return 4;
  if (sources[3] !== 'LEGACY' && LEGACY_ACTIONS.some(action => actions[action] === null)) return 3;
  return actions[MODE_SWITCH] ? 2 : 1;
}

function digestActions(source, actions, schemaVersion) {
  if (source === 'LEGACY') return null;
  // Older Hosts need concrete stop/exit rules. Hold those actions at DENY
  // where the original Host behavior is only expressible in v3.
  const projected = Object.fromEntries(LEGACY_ACTIONS.map(action =>
    [action, schemaVersion < 3 ? actions[action] ?? COMPAT_DENY : actions[action]]));
  if (schemaVersion >= 2 && actions[MODE_SWITCH]) projected[MODE_SWITCH] = actions[MODE_SWITCH];
  if (schemaVersion >= 4 && actions[MANUAL_STUDY]) projected[MANUAL_STUDY] = actions[MANUAL_STUDY];
  if (schemaVersion >= 5 && actions[MANUAL_RECORDING]) projected[MANUAL_RECORDING] = actions[MANUAL_RECORDING];
  return projected;
}

function policyProjection(room, resolved, schemaVersion) {
  const {actions, sources, actionOrigins, usbKeys} = resolved;
  const source = sources[schemaVersion === 7 ? 7 : Math.max(3, schemaVersion)];
  const visibleSource = schemaVersion < 3 && source === 'GRADE' && LEGACY_ACTIONS.every(action => actions[action] === null) &&
    (schemaVersion === 1 || actions[MODE_SWITCH] === null) ? 'LEGACY' : source;
  // Online uninstall is Console-only and is excluded from every device policy hash.
  const visibleActions = schemaVersion === 7 ? V7_DEVICE_ACTIONS : actionsForSchema(schemaVersion);
  const keys = needsUsb(actions, visibleActions) ? usbKeys : [];
  const projected = digestActions(visibleSource, actions, schemaVersion);
  if (schemaVersion === 7 && projected !== null && actionOrigins[STUDY_BANJIAN] !== 'LEGACY')
    projected[STUDY_BANJIAN] = actions[STUDY_BANJIAN];
  const policyId = digest({termId: room.termId, classId: room.id, source: visibleSource, actions: projected, usbKeys: keys});
  const wireActions = schemaVersion < 3 ? projected : Object.fromEntries(visibleActions.map(action => [action, actions[action]]));
  return {source: visibleSource, actions: wireActions, policyId, usbKeys: keys};
}

const policyId = (room, resolved) => policyProjection(room, resolved, 5).policyId;

async function tableAvailable(tx) {
  const rows = await tx.$queryRaw`SELECT to_regclass('"NpepClassroomActionState"') IS NOT NULL AS available`;
  return rows[0]?.available === true;
}

async function readState(tx, schoolId) {
  const [row] = await tx.$queryRaw`SELECT revision::float8 AS revision, data FROM "NpepClassroomActionState" WHERE "schoolId"=${schoolId}`;
  const {rules = [], keys = [], effectiveRevisions = {}, uninstallRevisions = {}, studyBanjianRevisions = {}} = row?.data ?? {};
  return {revision: row?.revision ?? 0, rules, keys, effectiveRevisions, uninstallRevisions, studyBanjianRevisions};
}

async function saveState(tx, schoolId, {revision, rules, keys, effectiveRevisions, uninstallRevisions, studyBanjianRevisions}) {
  await tx.$executeRaw`INSERT INTO "NpepClassroomActionState" ("schoolId", revision, data)
    VALUES (${schoolId}, ${revision}::bigint, ${JSON.stringify({rules, keys, effectiveRevisions, uninstallRevisions, studyBanjianRevisions})}::jsonb)
    ON CONFLICT ("schoolId") DO UPDATE SET revision=EXCLUDED.revision, data=EXCLUDED.data`;
}

function changeState(state, change, schemaVersion, inheritedModeSwitch) {
  const {termId, scopeKind, scopeId, operation, actions, usbKey, keyId, classActionOverrides} = change;
  const scope = {termId, scopeKind, scopeId};
  const next = {...state};
  if (operation === 'SET_POLICY') {
    const saved = ruleAt(state, scope);
    if (!actions && saved?.actions && (saved.actions[MODE_SWITCH] || inheritedModeSwitch) && schemaVersion < 2)
      fail(409, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
    // A two-action client may edit the rules it knows without erasing a rule
    // it could not preview. The new editor sends null to choose legacy behavior.
    const modeSwitch = actions && (Object.hasOwn(actions, MODE_SWITCH) ? actions[MODE_SWITCH] :
      saved ? saved.actions?.[MODE_SWITCH] : inheritedModeSwitch);
    const newerRules = actions && Object.fromEntries([MANUAL_STUDY, MANUAL_RECORDING, UNINSTALL, STUDY_BANJIAN].flatMap(action => {
      const rule = Object.hasOwn(actions, action) ? actions[action] : saved?.actions?.[action];
      return rule ? [[action, rule]] : [];
    }));
    const overrides = classActionOverrides && Object.fromEntries(Object.entries(classActionOverrides)
      .filter(([action, override]) => V3_ACTIONS.includes(action) || override !== null));
    const updated = overrides && Object.values(overrides).some(Boolean) ? {...scope, classActionOverrides: overrides} :
      actions && {...scope, actions: {...Object.fromEntries(LEGACY_ACTIONS.map(action => [action, actions[action]])),
        ...(modeSwitch ? {[MODE_SWITCH]: modeSwitch} : {}), ...newerRules}};
    const comparable = classActionOverrides && saved?.actions ? {...scope, classActionOverrides:
      Object.fromEntries(V3_ACTIONS.map(action => [action, {rule: saved.actions[action] ?? null}]))} : saved ?? null;
    if (digest(comparable) === digest(updated)) fail(409, 'ACTION_POLICY_NO_CHANGE');
    next.rules = state.rules.filter(row => !isScope(row, scope));
    if (updated) next.rules.push(updated);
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

function publicPolicy(state, room, schemaVersion) {
  const resolved = resolvePolicy(state, room);
  const {actionOrigins, usbKeys} = resolved;
  const visibleActions = actionsForSchema(schemaVersion);
  const projection = policyProjection(room, resolved, schemaVersion >= 7 ? 7 : Math.max(2, Math.min(5, schemaVersion)));
  const actions = schemaVersion < 3 ? projection.actions :
    Object.fromEntries(visibleActions.map(action => [action, resolved.actions[action]]));
  const source = projection.source === 'LEGACY' && actions?.[UNINSTALL] ? actionOrigins[UNINSTALL] : projection.source;
  const requiredRevision = Math.max(state.effectiveRevisions[room.id] ?? 0,
    schemaVersion >= 7 ? state.studyBanjianRevisions[room.id] ?? 0 : 0);
  // Uninstall is authorized online. Its setting never changes a background
  // policy receipt or makes a v5 Host claim to have enabled uninstall.
  return {source, actions: source === 'LEGACY' ? null : actions,
    policyId: schemaVersion >= 5 ? projection.policyId : policyId(room, resolved),
    usbCount: needsUsb(resolved.actions, schemaVersion < 3 ? Object.keys(actions ?? {}) : visibleActions) ? usbKeys.length : 0,
    requiredRevision,
    ...(schemaVersion >= 3 ? {
      actionOrigins: Object.fromEntries(actionsForSchema(schemaVersion).map(action => [action, actionOrigins[action]])),
      minimumReceiptSchema: minimumReceiptSchema(resolved, schemaVersion)
    } : {})};
}

async function screenEvidence(tx, config, schoolId, rooms, schemaVersion, state) {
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
  // Schema 6 is an admin projection only. Its Console accepts device receipts through schema 5.
  const deviceSchema = schemaVersion === 6 ? 5 : schemaVersion;
  const legacyPolicies = new Map();
  if (deviceSchema < 7) {
    for (const room of rooms) {
      const resolved = resolvePolicy(state, room);
      const required = minimumReceiptSchema(resolved, 7);
      legacyPolicies.set(room.id, {policyId: policyId(room, resolved), unsupported: required >= 4 && required > deviceSchema});
    }
  }
  const receiptForClient = (receipt, roomId) => {
    if (!receipt) return null;
    if (receipt.schemaVersion <= deviceSchema) return receipt;
    const legacy = legacyPolicies.get(roomId);
    // A v7 receipt may refer to a Banjian rule that has since been removed.
    if (!legacy || legacy.unsupported || receipt.schemaVersion >= 7 && receipt.policyId !== legacy.policyId) return null;
    return {...receipt, schemaVersion: deviceSchema};
  };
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
    const lastApplied = receiptForClient(last?.receipt, binding.administrativeClassId);
    const age = now.valueOf() - Date.parse(observation?.receivedAt);
    screenRows.push({classId: binding.administrativeClassId, bindingId: binding.id, bindingName: binding.name,
      bindingRevision: binding.npepBindingRevision, deviceId: current?.id ?? null, deviceName: current?.deviceName ?? null,
      observedAt: same ? observation.receivedAt : null, observationCurrent: same && observation.context.sessionId === current.sessionId &&
        observation.context.statusEpoch === current.statusEpoch && age >= 0 && age < 90000,
      observed: receiptForClient(observed, binding.administrativeClassId),
      lastApplied, lastAppliedAt: lastApplied ? last.receivedAt : null});
  }
  return screenRows;
}

async function scopeDetails(tx, config, schoolId, state, scope, {target, rooms}, after, schemaVersion) {
  const classIds = rooms.map(room => room.id);
  const credentials = classIds.length ? await tx.$queryRaw`SELECT "classId" FROM "NpepClassManagement" WHERE "schoolId"=${schoolId} AND "classId"=ANY(${classIds}::varchar[])` : [];
  const configured = new Set(credentials.map(row => row.classId));
  const rows = rooms.map(room => ({id: room.id, name: room.name, code: room.code, passwordConfigured: configured.has(room.id),
    before: publicPolicy(state, room, schemaVersion), after: publicPolicy(after, room, schemaVersion)}));
  const saved = ruleAt(state, scope);
  let savedActions = saved?.actions ?? (schemaVersion < 3 && rooms.length &&
    V3_ACTIONS.some(action => saved?.classActionOverrides?.[action]) ?
    rows[0].before.actions : null);
  const classRoom = scope.scopeKind === 'CLASS' ? rooms[0] : null;
  let inheritedGradeActions = classRoom ? ruleAt(state, gradeScope(classRoom))?.actions ?? null : null;
  let savedClassActionOverrides = saved?.classActionOverrides ?? null;
  if (schemaVersion < 7) {
    const visible = actionsForSchema(schemaVersion);
    const prior = row => row && Object.fromEntries(Object.entries(row).filter(([action]) => visible.includes(action)));
    savedActions = prior(savedActions);
    inheritedGradeActions = prior(inheritedGradeActions);
    savedClassActionOverrides = prior(savedClassActionOverrides);
    // Earlier Console editors require both legacy actions when any visible grade rule is set.
    const sparseGrade = row => row && LEGACY_ACTIONS.some(action => row[action] == null) && Object.values(row).some(Boolean);
    if ((scope.scopeKind === 'GRADE' && sparseGrade(savedActions)) || sparseGrade(inheritedGradeActions))
      fail(409, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
    if (savedActions && !Object.values(savedActions).some(Boolean)) savedActions = null;
    if (inheritedGradeActions && !Object.values(inheritedGradeActions).some(Boolean)) inheritedGradeActions = null;
    if (savedClassActionOverrides && !Object.values(savedClassActionOverrides).some(Boolean)) savedClassActionOverrides = null;
  }
  return {schoolId, termId: scope.termId, scopeKind: scope.scopeKind, scopeId: scope.scopeId, scopeName: target.name,
    savedActions, ...(schemaVersion >= 3 ? {savedClassActionOverrides, inheritedGradeActions} : {}),
    rooms: rows, screens: await screenEvidence(tx, config, schoolId, rooms, schemaVersion, state),
    usbKeys: state.keys.filter(key => !key.revoked && isScope(key, scope)).map(({keyId, label}) => ({keyId, label}))};
}

function effectiveChanged(room) {
  return room.before.policyId !== room.after.policyId ||
    digest(room.before.actions?.[UNINSTALL] ?? null) !== digest(room.after.actions?.[UNINSTALL] ?? null) ||
    (room.before.actions?.[UNINSTALL]?.factor && room.before.usbCount !== room.after.usbCount);
}

function issuesFor(result) {
  return result.rooms.flatMap(room => {
    if (!effectiveChanged(room)) return [];
    return ACTIONS.filter(action => {
      const factor = room.after.actions?.[action]?.factor;
      if (factor === 'CLASS_PASSWORD') return !room.passwordConfigured;
      if (factor === 'USB') return room.after.usbCount === 0;
      if (factor === 'ANY') return !room.passwordConfigured && room.after.usbCount === 0;
      return factor === 'ALL' && (!room.passwordConfigured || room.after.usbCount === 0);
    }).map(action => ({classId: room.id, action, passwordConfigured: room.passwordConfigured, usbCount: room.after.usbCount}));
  });
}

async function prepare(tx, config, schoolId, change, schemaVersion) {
  const current = await activeTerm(tx, schoolId);
  const isCurrentTerm = current?.id === change.termId;
  if (!isCurrentTerm && change.operation !== 'REVOKE_USB') fail(409, 'ACTION_POLICY_TERM_CHANGED');
  const currentDirectory = isCurrentTerm ? await termCatalog(tx, current) : null;
  const historical = !isCurrentTerm || change.operation === 'REVOKE_USB' && !targetAt(currentDirectory, change);
  const state = await readState(tx, schoolId);
  // For a historical revocation, validate the exact still-registered key
  // before using the original scope. No other historical mutation is allowed.
  const historicalAfter = historical ? changeState(state, change, schemaVersion) : null;
  const original = isCurrentTerm ? {...current, status: 'ACTIVE'} :
    await tx.academicTerm.findFirst({where: {id: change.termId, schoolId}, select: {id: true, name: true, status: true}});
  const history = historical ? historicalTerm(change.termId, original) : null;
  const directory = historical ? await termCatalog(tx, original, true) : currentDirectory;
  const historicalScopeState = historical ? originalScopeState(targetAt(directory, change)) : null;
  const selection = range(directory, change, historical);
  if (schemaVersion < 3 && (change.classActionOverrides || ruleAt(state, change)?.classActionOverrides ||
      selection.rooms.some(room => ruleAt(state, classScope(room))?.classActionOverrides)))
    fail(409, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
  if (schemaVersion < 7 && change.operation === 'SET_POLICY') {
    const visible = actionsForSchema(schemaVersion);
    const scopes = [change, ...selection.rooms.flatMap(roomScopes)].map(scope => ruleAt(state, scope));
    const unsupported = ACTIONS.filter(action => !visible.includes(action));
    if (unsupported.some(action => Object.hasOwn(change.actions ?? {}, action) ||
        Object.hasOwn(change.classActionOverrides ?? {}, action) ||
        scopes.some(row => row?.actions?.[action] || row?.classActionOverrides?.[action])))
      fail(409, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
  }
  // A draft assembled with the old catalog cannot explicitly restore the Banjian override.
  if (schemaVersion >= 7 && change.operation === 'SET_POLICY' && change.scopeKind === 'CLASS' &&
      ruleAt(state, change)?.classActionOverrides?.[STUDY_BANJIAN] &&
      !Object.hasOwn(change.classActionOverrides ?? {}, STUDY_BANJIAN))
    fail(409, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
  const classroom = change.scopeKind === 'CLASS' ? selection.rooms[0] : null;
  const inheritedModeSwitch = classroom ? ruleAt(state, gradeScope(classroom))?.actions?.[MODE_SWITCH] : null;
  const after = historicalAfter ?? changeState(state, change, schemaVersion, inheritedModeSwitch);
  // Restoring an earlier set of rules can reproduce its digest. Require a
  // receipt from this publication when there were intervening effective rules.
  after.effectiveRevisions = {...state.effectiveRevisions};
  after.uninstallRevisions = {...state.uninstallRevisions};
  after.studyBanjianRevisions = {...state.studyBanjianRevisions};
  for (const room of selection.rooms) {
    const previous = resolvePolicy(state, room), next = resolvePolicy(after, room);
    if (policyId(room, previous) !== policyId(room, next)) after.effectiveRevisions[room.id] = after.revision;
    if (policyProjection(room, previous, 7).policyId !== policyProjection(room, next, 7).policyId)
      after.studyBanjianRevisions[room.id] = after.revision;
    // A real uninstall change invalidates grants even if a later publication restores the same rule.
    if (digest(uninstallRuleMaterial(previous)) !== digest(uninstallRuleMaterial(next)))
      after.uninstallRevisions[room.id] = after.revision;
  }
  const scope = await scopeDetails(tx, config, schoolId, state, change, selection, after, schemaVersion);
  const issues = issuesFor(scope);
  const canApply = issues.length === 0 || change.operation !== 'SET_POLICY' ||
    change.actions === null && !Object.values(change.classActionOverrides ?? {}).some(Boolean);
  const version = digest({change, currentTermId: current?.id ?? null, history, historicalScopeState, scopeName: scope.scopeName, revision: state.revision, rooms: scope.rooms,
    screens: scope.screens.map(({classId, bindingId, bindingName, bindingRevision, deviceId, deviceName}) =>
      ({classId, bindingId, bindingName, bindingRevision, deviceId, deviceName}))});
  return {after, rooms: selection.rooms, result: {...scope, historicalTerm: history, historicalScopeState, version, issues, canApply}};
}

export function createClassroomActionPolicyService(base) {
  const admin = (claims, schoolId, execute) => base.withScheduleAdmin(claims, schoolId, async (tx, config) => {
    if (!await tableAvailable(tx)) fail(503, 'ACTION_POLICY_UPGRADE_REQUIRED');
    return execute(tx, config);
  });
  return {
    async uninstallPolicy(tx, device) {
      if (!await tableAvailable(tx)) fail(503, 'ACTION_POLICY_UPGRADE_REQUIRED');
      const room = await tx.workspace.findUnique({where: {id: device.administrativeClassId},
        select: {id: true, termId: true, gradeId: true, name: true, grade: {select: {termId: true}}}});
      if (!room) fail(409, 'BINDING_CHANGED');
      if (room.grade?.termId !== room.termId) room.gradeId = null;
      const state = await readState(tx, device.schoolId);
      const {rule, usbKeys} = uninstallRuleMaterial(resolvePolicy(state, room));
      const factor = rule?.mode === 'VERIFY' ? rule.factor : null;
      const credential = ['CLASS_PASSWORD', 'ANY', 'ALL'].includes(factor) ?
        await schoolManagementRepository.credential(tx, device.schoolId, room.id) : null;
      const binding = await tx.classroomScreenBinding.findUnique({where: {id: device.screenBindingId},
        select: {name: true, school: {select: {name: true}}}});
      const identity = {deviceId: device.id, bindingId: device.screenBindingId, bindingRevision: device.bindingRevision,
        schoolId: device.schoolId, classId: room.id, serverInstanceId: device.serverInstanceId, deploymentEpoch: device.deploymentEpoch};
      const version = digest({identity, termId: room.termId, uninstallRevision: state.uninstallRevisions[room.id] ?? 0, rule, usbKeys,
        credentialRevision: credential?.revision ?? null});
      return {identity: {...identity, installationId: device.installationId}, version, rule, usbKeys, credential,
        target: [binding?.school.name, room.name, binding?.name].filter(Boolean).join(' · ')};
    },
    async devicePolicy(tx, device, schemaVersion) {
      if (!await tableAvailable(tx)) return undefined;
      const room = await tx.workspace.findUnique({where: {id: device.administrativeClassId}, select: {id: true, termId: true,
        gradeId: true, grade: {select: {termId: true}}}});
      if (!room) fail(409, 'BINDING_CHANGED');
      if (room.grade?.termId !== room.termId) room.gradeId = null;
      const state = await readState(tx, device.schoolId);
      const resolved = resolvePolicy(state, room);
      return {schemaVersion, revision: state.revision, ...policyProjection(room, resolved, schemaVersion)};
    },
    catalog: (claims, schoolId) => admin(claims, schoolId, async tx => {
      const [storage] = await tx.$queryRaw`SELECT to_regclass('"NpepManagedUninstallGrant"') IS NOT NULL AS available`;
      return {schoolId, ...await termCatalog(tx, await activeTerm(tx, schoolId)),
        supportsClassroomModeSwitch: true, supportsClassroomActionInheritance: true, supportsManualStudyPolicy: true,
        supportsManualRecordingPolicy: true, supportsManagedUninstallPolicy: storage?.available === true,
        supportsManagedBackgroundPolicy: true, supportsStudyBanjianPolicy: true};
    }),
    history: (claims, schoolId) => admin(claims, schoolId, async tx => ({schoolId,
      keys: await historicalKeys(tx, schoolId, await activeTerm(tx, schoolId), await readState(tx, schoolId))})),
    scope: (claims, schoolId, scope, schemaVersion) => admin(claims, schoolId, async (tx, config) => {
      if (!exact(scope, ['termId', 'scopeKind', 'scopeId']) || !match(OPAQUE_ID, scope.termId) || !match(OPAQUE_ID, scope.scopeId) ||
          !['GRADE', 'CLASS'].includes(scope.scopeKind)) fail(400, 'INVALID_REQUEST');
      const directory = await termCatalog(tx, await activeTerm(tx, schoolId));
      const state = await readState(tx, schoolId);
      return scopeDetails(tx, config, schoolId, state, scope, range(directory, scope), state, schemaVersion);
    }),
    preview: (claims, schoolId, body, schemaVersion) => admin(claims, schoolId, async (tx, config) => {
      if (!exact(body, ['requestId', 'change']) || !match(UUID, body.requestId) || !changeValid(body.change)) fail(400, 'INVALID_REQUEST');
      return (await prepare(tx, config, schoolId, body.change, schemaVersion)).result;
    }),
    apply: (claims, schoolId, body, schemaVersion) => admin(claims, schoolId, async (tx, config) => {
      if (!exact(body, ['requestId', 'change', 'expectedVersion']) || !match(UUID, body.requestId) ||
          !match(HEX, body.expectedVersion) || !changeValid(body.change)) fail(400, 'INVALID_REQUEST');
      const previous = await schoolManagementRepository.request(tx, schoolId, body.requestId);
      const signature = digest(body);
      if (previous) {
        if (previous.kind !== KIND || previous.actorId !== claims.accountId || previous.digest !== signature) fail(409, 'IDEMPOTENCY_CONFLICT');
        return previous.result;
      }
      const {after, rooms, result} = await prepare(tx, config, schoolId, body.change, schemaVersion);
      if (result.version !== body.expectedVersion || !result.canApply) fail(409, 'ACTION_POLICY_STALE');
      await saveState(tx, schoolId, after);
      const {termId, scopeId, scopeKind, operation, usbKey, keyId} = body.change;
      const receipt = {requestId: body.requestId, schoolId, termId, scopeId, scopeKind, operation, revision: after.revision,
        keyId: usbKey?.keyId ?? keyId, changedClasses: result.rooms.filter(effectiveChanged).length};
      let progress;
      if (operation === 'REVOKE_USB') {
        const affected = new Map();
        for (const room of rooms) {
          // A disconnected screen may still use a prior rule that required this key.
          const effective = resolvePolicy(after, room);
          const policyIds = {};
          for (let schema = minimumReceiptSchema(effective); schema <= 5; schema++)
            policyIds[schema] = policyProjection(room, effective, schema).policyId;
          policyIds[7] = policyProjection(room, effective, 7).policyId;
          affected.set(room.id, {className: room.name, policyIds});
        }
        const targets = result.screens.filter(screen => affected.has(screen.classId))
          .map(({classId, bindingId, bindingName, bindingRevision, deviceId}) =>
            ({classId, bindingId, bindingName, bindingRevision, deviceId, ...affected.get(classId)}));
        progress = {...credentialProgressSnapshot(config, targets), scopeName: result.scopeName};
      }
      await schoolManagementRepository.saveRequest(tx, schoolId, body.requestId,
        {kind: KIND, actorId: claims.accountId, digest: signature, result: receipt, progress});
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
