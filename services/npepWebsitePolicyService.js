import {randomUUID} from 'node:crypto';
import {domainToASCII, domainToUnicode} from 'node:url';
import {digest, fail, OPAQUE_ID, UUID} from '../domain/npep/wire.js';
import {websitePolicyReceiptValid} from '../domain/npep/schoolManagement.js';
import {schoolManagementRepository as records} from './npepSchoolManagementService.js';

const kind = 'website-policy';
const hex = /^[a-f0-9]{64}$/;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const match = (pattern, value) => typeof value === 'string' && pattern.test(value);
const captions = {id: true, name: true, code: true};
const periods = ['LESSON', 'BREAK', 'AFTER_SCHOOL'];

function alwaysDraft(blockedHosts) {
  return {rules: blockedHosts.map(host => ({host, period: 'ALWAYS'})), unavailableBehavior: 'BLOCK'};
}

function timed(draft) { return draft?.rules.some(rule => rule.period !== 'ALWAYS') === true; }

function canonicalDraft(value) {
  if (!exact(value, ['rules', 'unavailableBehavior']) || !['BLOCK', 'ALLOW'].includes(value.unavailableBehavior) ||
      !Array.isArray(value.rules) || value.rules.length > 24) return null;
  const hosts = new Map();
  for (const rule of value.rules) {
    if (!exact(rule, ['host', 'period']) || typeof rule.period !== 'string' || rule.period.length > 32) return null;
    const parts = rule.period.split('|');
    if (rule.period !== 'ALWAYS' && (parts.some(part => !periods.includes(part)) || new Set(parts).size !== parts.length)) return null;
    const [host] = canonicalWebsiteHosts([rule.host]) ?? [];
    if (!host || hosts.has(host)) return null;
    hosts.set(host, rule.period === 'ALWAYS' ? 'ALWAYS' : periods.filter(period => parts.includes(period)).join('|'));
  }
  const rules = [...hosts.keys()].sort().map(host => ({host, period: hosts.get(host)}));
  return {rules, unavailableBehavior: rules.some(rule => rule.period !== 'ALWAYS') ? value.unavailableBehavior : 'BLOCK'};
}

function activeHosts(draft, phase) {
  return draft.rules.filter(rule => rule.period === 'ALWAYS' || rule.period.split('|').includes(phase) ||
    phase === 'UNAVAILABLE' && draft.unavailableBehavior === 'BLOCK').map(rule => rule.host);
}

export function canonicalWebsiteHosts(value) {
  if (!Array.isArray(value) || value.length > 24) return null;
  const hosts = [];
  for (const input of value) {
    if (!match(/^[\p{L}\p{N}\p{M}.-]+$/u, input) || input.length > 253) return null;
    const host = domainToASCII(input).toLowerCase();
    const labels = host.split('.');
    if (!host || host.length > 253 || labels.length < 2 || !labels.every(part => label.test(part)) ||
        !/[a-z]/.test(labels.at(-1)) || !domainToUnicode(host)) return null;
    hosts.push(host);
  }
  return [...new Set(hosts)].sort();
}

async function available(tx) {
  const rows = await tx.$queryRaw`SELECT to_regclass('"NpepWebsitePolicyState"') IS NOT NULL AS available`;
  return rows[0]?.available === true;
}

async function readState(tx, schoolId) {
  const [row] = await tx.$queryRaw`SELECT revision::float8 AS revision, data FROM "NpepWebsitePolicyState" WHERE "schoolId"=${schoolId}`;
  return row ? {revision: row.revision, rules: row.data} : {revision: 0, rules: []};
}

async function directory(tx, schoolId) {
  const term = await tx.academicTerm.findFirst({where: {schoolId, status: 'ACTIVE'}, select: {id: true, name: true}});
  if (!term) return {term: null, grades: [], rooms: []};
  const grades = await tx.grade.findMany({where: {termId: term.id}, orderBy: [{sortOrder: 'asc'}, {id: 'asc'}], select: captions});
  const rooms = await tx.workspace.findMany({where: {termId: term.id, type: 'ADMIN_CLASS', isActive: true},
    orderBy: [{code: 'asc'}, {id: 'asc'}], select: {...captions, termId: true, gradeId: true}});
  const gradeIds = new Set(grades.map(grade => grade.id));
  return {term, grades, rooms: rooms.map(room => gradeIds.has(room.gradeId) ? room : {...room, gradeId: null})};
}

function inScope(rule, scope) {
  return rule.termId === scope.termId && rule.scopeKind === scope.scopeKind && rule.scopeId === scope.scopeId;
}

export function effectiveWebsitePolicy(schoolId, room, rules, revision) {
  const local = rules.find(rule => inScope(rule, {termId: room.termId, scopeKind: 'CLASS', scopeId: room.id}));
  const grade = room.gradeId && rules.find(rule => inScope(rule, {termId: room.termId, scopeKind: 'GRADE', scopeId: room.gradeId}));
  const selected = local || grade;
  const draft = selected?.draft ?? alwaysDraft(selected?.blockedHosts ?? []);
  const policy = {schemaVersion: 1, schoolId, termId: room.termId, classId: room.id,
    source: selected?.scopeKind ?? 'NONE', blockedHosts: draft.rules.map(rule => rule.host)};
  return {...policy, policyId: digest(timed(draft) ? {policy, revision, draft} : {policy, revision}),
    rules: draft.rules, unavailableBehavior: draft.unavailableBehavior};
}

function legacyEffective({rules, unavailableBehavior, ...policy}) { return policy; }

function effectiveDraft(policy) { return {rules: policy.rules, unavailableBehavior: policy.unavailableBehavior}; }

function validateScope(scope) {
  return exact(scope, ['termId', 'scopeKind', 'scopeId']) && match(OPAQUE_ID, scope.termId) &&
    ['GRADE', 'CLASS'].includes(scope.scopeKind) && match(OPAQUE_ID, scope.scopeId);
}

function projectScope(catalog, scope) {
  if (!validateScope(scope)) fail(400, 'INVALID_REQUEST');
  if (scope.termId !== catalog.term?.id) fail(409, 'WEBSITE_POLICY_TERM_CHANGED');
  const grade = scope.scopeKind === 'GRADE';
  const target = (grade ? catalog.grades : catalog.rooms).find(row => row.id === scope.scopeId);
  if (!target) fail(404, 'WEBSITE_POLICY_SCOPE_NOT_FOUND');
  return {target, rooms: catalog.rooms.filter(room => (grade ? room.gradeId : room.id) === target.id)};
}

async function screenEvidence(tx, config, schoolId, classIds, currentPolicies, includeAutomation, includeTiming) {
  if (!classIds.length) return [];
  const bindings = await tx.classroomScreenBinding.findMany({where: {schoolId, administrativeClassId: {in: classIds}, isActive: true},
    orderBy: [{administrativeClassId: 'asc'}, {name: 'asc'}, {id: 'asc'}],
    select: {id: true, name: true, administrativeClassId: true, npepBindingRevision: true}});
  if (!bindings.length) return [];
  const now = Date.now();
  const devices = await tx.npepDevice.findMany({where: {schoolId, screenBindingId: {in: bindings.map(row => row.id)}, state: 'ACTIVE',
    credentialExpiresAt: {gt: new Date(now)}, serverInstanceId: config.serverInstanceId, deploymentEpoch: config.deploymentEpoch},
    select: {id: true, deviceName: true, screenBindingId: true, bindingRevision: true, administrativeClassId: true, sessionId: true, statusEpoch: true}});
  const currentBindings = new Map(bindings.map(binding => [binding.id, binding]));
  const currentDevices = devices.filter(device => {
    const binding = currentBindings.get(device.screenBindingId);
    return binding !== undefined && binding.npepBindingRevision === device.bindingRevision &&
      binding.administrativeClassId === device.administrativeClassId;
  });
  const deviceIds = currentDevices.map(row => row.id);
  const reports = deviceIds.length
    ? await tx.$queryRaw`SELECT "deviceId", data FROM "NpepEquipmentInventory" WHERE "deviceId"=ANY(${deviceIds}::uuid[])`
    : [];
  const byDevice = new Map(reports.map(row => [row.deviceId, row.data]));
  const byBinding = new Map(currentDevices.map(row => [row.screenBindingId, row]));
  return bindings.map(binding => {
    const device = byBinding.get(binding.id);
    const observed = device ? byDevice.get(device.id) : null;
    const identity = observed?.context?.identity;
    const age = now - Date.parse(observed?.receivedAt);
    const current = device && identity?.deviceId === device.id && identity.bindingRevision === device.bindingRevision &&
      identity.serverInstanceId === config.serverInstanceId && identity.deploymentEpoch === config.deploymentEpoch && identity.credentialGeneration === 1 &&
      observed.context.sessionId === device.sessionId && observed.context.statusEpoch === device.statusEpoch && age >= 0 && age < 90000;
    const desired = currentPolicies.get(binding.administrativeClassId);
    const receipt = observed?.websitePolicyReceipt;
    const accepted = current && websitePolicyReceiptValid(receipt) && receipt.policyId === desired?.policyId;
    const supportsTiming = accepted && receipt.schemaVersion === 3;
    const draft = desired ? effectiveDraft(desired) : null;
    const hasSchedule = timed(draft);
    const needsUpdate = accepted && !supportsTiming && hasSchedule;
    const expected = accepted && activeHosts(draft, supportsTiming ? receipt.schedulePhase : 'UNAVAILABLE');
    const received = accepted && (receipt.status !== 'EDGE_CONFIRMED' && receipt.status !== 'WRITTEN_PENDING' || expected.length > 0) &&
      (receipt.status !== 'CLEARED_PENDING' || expected.length === 0);
    const status = needsUpdate && includeTiming ? 'TIMING_UPDATE_REQUIRED' : received ?
      (includeAutomation ? receipt.status : 'RECEIVED_NOT_APPLIED') : device ? 'AWAITING_DEVICE' : 'NOT_PAIRED';
    return {classId: binding.administrativeClassId, bindingId: binding.id, bindingName: binding.name,
      bindingRevision: binding.npepBindingRevision, deviceId: device?.id ?? null, deviceName: device?.deviceName ?? null,
      status, receivedAt: received || needsUpdate && includeTiming ? observed.receivedAt : null,
      ...(includeTiming ? {timingSupported: accepted ? supportsTiming : null,
        schedulePhase: received && supportsTiming && hasSchedule ? receipt.schedulePhase : null,
        ...(received && supportsTiming && hasSchedule && receipt.phaseHeld === true ? {phaseHeld: true} : {})} : {})};
  });
}

async function snapshot(tx, config, schoolId, scope, state, replacement, includeAutomation = false, includeTiming = false) {
  const {target, rooms} = projectScope(await directory(tx, schoolId), scope);
  const saved = state.rules.find(rule => inScope(rule, scope));
  const beforeDraft = saved ? saved.draft ?? alwaysDraft(saved.blockedHosts) : null;
  const afterDraft = replacement === undefined ? beforeDraft : replacement;
  const beforeHosts = beforeDraft?.rules.map(rule => rule.host) ?? null;
  const afterHosts = afterDraft?.rules.map(rule => rule.host) ?? null;
  const next = state.rules.filter(rule => !inScope(rule, scope));
  if (afterDraft !== null) next.push({...scope, blockedHosts: afterHosts, ...(timed(afterDraft) ? {draft: afterDraft} : {})});
  const canApply = replacement !== undefined && digest(beforeDraft) !== digest(afterDraft);
  const richRows = rooms.map(room => ({id: room.id, name: room.name, code: room.code,
    before: effectiveWebsitePolicy(schoolId, room, state.rules, state.revision),
    after: effectiveWebsitePolicy(schoolId, room, next, canApply ? state.revision + 1 : state.revision)}));
  if (!includeTiming && (timed(beforeDraft) || richRows.some(row => timed(effectiveDraft(row.before)) || timed(effectiveDraft(row.after)))))
    fail(409, 'WEBSITE_POLICY_TIMING_UPGRADE_REQUIRED');
  const rows = includeTiming ? richRows : richRows.map(row => ({...row, before: legacyEffective(row.before), after: legacyEffective(row.after)}));
  const screens = await screenEvidence(tx, config, schoolId, rooms.map(room => room.id),
    new Map(richRows.map(room => [room.id, room.before])), includeAutomation, includeTiming);
  // A grade can have no inheriting classes. Bind the timed drafts even when
  // the effective rows do not show the proposed schedule.
  const version = digest({schoolId, scope, revision: state.revision, beforeHosts, afterHosts,
    ...(includeTiming ? {beforeDraft, afterDraft} : {}), rows,
    bindings: screens.map(({bindingId, bindingRevision, deviceId}) => ({bindingId, bindingRevision, deviceId}))});
  return {next, result: {schoolId, ...scope, scopeName: target.name, beforeHosts, afterHosts, rows, screens, canApply, version,
    ...(includeTiming ? {timingSupported: true, beforeDraft, afterDraft} : {})}};
}

function parseChange(body, apply, includeTiming) {
  const field = includeTiming ? 'draft' : 'blockedHosts';
  if (!exact(body, ['requestId', 'scope', field, ...(apply ? ['expectedVersion'] : [])]) ||
      !match(UUID, body.requestId) || !validateScope(body.scope) || apply && !match(hex, body.expectedVersion)) fail(400, 'INVALID_REQUEST');
  if (body[field] === null) return null;
  const hosts = includeTiming ? null : canonicalWebsiteHosts(body[field]);
  const draft = includeTiming ? canonicalDraft(body.draft) : hosts && alwaysDraft(hosts);
  if (!draft) fail(400, includeTiming ? 'WEBSITE_POLICY_INVALID_TIMING' : 'WEBSITE_POLICY_INVALID_HOSTS');
  return draft;
}

export function createWebsitePolicyService(base) {
  const admin = (claims, schoolId, run) => base.withScheduleAdmin(claims, schoolId, async (tx, config) => {
    if (!await available(tx)) fail(503, 'WEBSITE_POLICY_UPGRADE_REQUIRED');
    return run(tx, config);
  });
  return {
    catalog: (claims, schoolId) => admin(claims, schoolId, async tx => ({schoolId, ...await directory(tx, schoolId)})),
    scope: (claims, schoolId, scope, includeAutomation, includeTiming) => admin(claims, schoolId, async (tx, config) =>
      (await snapshot(tx, config, schoolId, scope, await readState(tx, schoolId), undefined, includeAutomation, includeTiming)).result),
    preview: (claims, schoolId, body, includeAutomation, includeTiming) => admin(claims, schoolId, async (tx, config) => {
      const draft = parseChange(body, false, includeTiming);
      return (await snapshot(tx, config, schoolId, body.scope, await readState(tx, schoolId), draft, includeAutomation, includeTiming)).result;
    }),
    apply: (claims, schoolId, body, includeTiming) => admin(claims, schoolId, async (tx, config) => {
      const draft = parseChange(body, true, includeTiming);
      const requestHash = digest(body);
      const existing = await records.request(tx, schoolId, body.requestId);
      if (existing) {
        if (existing.kind !== kind || existing.actorId !== claims.accountId || existing.digest !== requestHash)
          fail(409, 'IDEMPOTENCY_CONFLICT');
        return existing.result;
      }
      const state = await readState(tx, schoolId);
      const {next, result} = await snapshot(tx, config, schoolId, body.scope, state, draft, false, includeTiming);
      if (!result.canApply || result.version !== body.expectedVersion || state.revision === Number.MAX_SAFE_INTEGER)
        fail(409, 'WEBSITE_POLICY_STALE');
      const revision = state.revision + 1;
      await tx.$executeRaw`INSERT INTO "NpepWebsitePolicyState" ("schoolId", revision, data)
        VALUES (${schoolId}, ${revision}::bigint, ${JSON.stringify(next)}::jsonb)
        ON CONFLICT ("schoolId") DO UPDATE SET revision=EXCLUDED.revision, data=EXCLUDED.data`;
      const receipt = {schoolId, ...body.scope, requestId: body.requestId, revision,
        changedClasses: result.rows.filter(row => row.before.source !== row.after.source ||
          digest(row.before.rules ?? row.before.blockedHosts) !== digest(row.after.rules ?? row.after.blockedHosts) ||
          row.before.unavailableBehavior !== row.after.unavailableBehavior).length};
      await records.saveRequest(tx, schoolId, body.requestId, {kind, actorId: claims.accountId, digest: requestHash, result: receipt});
      await tx.npepAudit.create({data: {id: randomUUID(), schoolId, actorId: claims.accountId, action: 'WEBSITE_POLICY_UPDATED', objectId: body.scope.scopeId}});
      return receipt;
    }),
    receipt: (claims, schoolId, requestId) => admin(claims, schoolId, async tx => {
      if (!match(UUID, requestId)) fail(400, 'INVALID_REQUEST');
      const row = await records.request(tx, schoolId, requestId);
      if (row?.kind !== kind || row.actorId !== claims.accountId) fail(404, 'WEBSITE_POLICY_RECEIPT_NOT_FOUND');
      return row.result;
    }),
    async devicePolicy(tx, device, schemaVersion) {
      if (!await available(tx)) return undefined;
      const room = await tx.workspace.findFirst({where: {id: device.administrativeClassId, type: 'ADMIN_CLASS', isActive: true,
        term: {schoolId: device.schoolId, status: 'ACTIVE'}}, select: {id: true, termId: true, gradeId: true, grade: {select: {termId: true}}}});
      if (!room) fail(409, 'BINDING_CHANGED');
      if (room.grade?.termId !== room.termId) room.gradeId = null;
      const state = await readState(tx, device.schoolId);
      const policy = effectiveWebsitePolicy(device.schoolId, room, state.rules, state.revision);
      return schemaVersion === 3 ? {...policy, schemaVersion, revision: state.revision} :
        {...legacyEffective(policy), schemaVersion, blockedHosts: activeHosts(effectiveDraft(policy), 'UNAVAILABLE')};
    },
  };
}
