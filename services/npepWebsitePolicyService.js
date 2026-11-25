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
  const policy = {schemaVersion: 1, schoolId, termId: room.termId, classId: room.id,
    source: selected?.scopeKind ?? 'NONE', blockedHosts: selected?.blockedHosts ?? []};
  return {...policy, policyId: digest({policy, revision})};
}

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

async function screenEvidence(tx, config, schoolId, classIds, currentPolicies, includeAutomation) {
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
    const received = current && websitePolicyReceiptValid(receipt) && receipt.policyId === desired?.policyId &&
      (receipt.status !== 'EDGE_CONFIRMED' && receipt.status !== 'WRITTEN_PENDING' || desired.blockedHosts.length > 0) &&
      (receipt.status !== 'CLEARED_PENDING' || desired.blockedHosts.length === 0);
    return {classId: binding.administrativeClassId, bindingId: binding.id, bindingName: binding.name,
      bindingRevision: binding.npepBindingRevision, deviceId: device?.id ?? null, deviceName: device?.deviceName ?? null,
      status: received ? (includeAutomation ? receipt.status : 'RECEIVED_NOT_APPLIED') : device ? 'AWAITING_DEVICE' : 'NOT_PAIRED',
      receivedAt: received ? observed.receivedAt : null};
  });
}

async function snapshot(tx, config, schoolId, scope, state, replacement, includeAutomation = false) {
  const {target, rooms} = projectScope(await directory(tx, schoolId), scope);
  const saved = state.rules.find(rule => inScope(rule, scope));
  const beforeHosts = saved?.blockedHosts ?? null;
  const afterHosts = replacement === undefined ? beforeHosts : replacement;
  const next = state.rules.filter(rule => !inScope(rule, scope));
  if (afterHosts !== null) next.push({...scope, blockedHosts: afterHosts});
  const canApply = replacement !== undefined && digest(beforeHosts) !== digest(afterHosts);
  const rows = rooms.map(room => ({id: room.id, name: room.name, code: room.code,
    before: effectiveWebsitePolicy(schoolId, room, state.rules, state.revision),
    after: effectiveWebsitePolicy(schoolId, room, next, canApply ? state.revision + 1 : state.revision)}));
  const screens = await screenEvidence(tx, config, schoolId, rooms.map(room => room.id),
    new Map(rows.map(room => [room.id, room.before])), includeAutomation);
  const version = digest({schoolId, scope, revision: state.revision, beforeHosts, afterHosts, rows,
    bindings: screens.map(({bindingId, bindingRevision, deviceId}) => ({bindingId, bindingRevision, deviceId}))});
  return {next, result: {schoolId, ...scope, scopeName: target.name, beforeHosts, afterHosts, rows, screens, canApply, version}};
}

function parseChange(body, apply) {
  if (!exact(body, ['requestId', 'scope', 'blockedHosts', ...(apply ? ['expectedVersion'] : [])]) ||
      !match(UUID, body.requestId) || !validateScope(body.scope) || apply && !match(hex, body.expectedVersion)) fail(400, 'INVALID_REQUEST');
  const hosts = body.blockedHosts === null ? null : canonicalWebsiteHosts(body.blockedHosts);
  if (body.blockedHosts !== null && hosts === null) fail(400, 'WEBSITE_POLICY_INVALID_HOSTS');
  return hosts;
}

export function createWebsitePolicyService(base) {
  const admin = (claims, schoolId, run) => base.withScheduleAdmin(claims, schoolId, async (tx, config) => {
    if (!await available(tx)) fail(503, 'WEBSITE_POLICY_UPGRADE_REQUIRED');
    return run(tx, config);
  });
  return {
    catalog: (claims, schoolId) => admin(claims, schoolId, async tx => ({schoolId, ...await directory(tx, schoolId)})),
    scope: (claims, schoolId, scope, includeAutomation) => admin(claims, schoolId, async (tx, config) =>
      (await snapshot(tx, config, schoolId, scope, await readState(tx, schoolId), undefined, includeAutomation)).result),
    preview: (claims, schoolId, body, includeAutomation) => admin(claims, schoolId, async (tx, config) => {
      const hosts = parseChange(body, false);
      return (await snapshot(tx, config, schoolId, body.scope, await readState(tx, schoolId), hosts, includeAutomation)).result;
    }),
    apply: (claims, schoolId, body) => admin(claims, schoolId, async (tx, config) => {
      const hosts = parseChange(body, true);
      const requestHash = digest(body);
      const existing = await records.request(tx, schoolId, body.requestId);
      if (existing) {
        if (existing.kind !== kind || existing.actorId !== claims.accountId || existing.digest !== requestHash)
          fail(409, 'IDEMPOTENCY_CONFLICT');
        return existing.result;
      }
      const state = await readState(tx, schoolId);
      const {next, result} = await snapshot(tx, config, schoolId, body.scope, state, hosts);
      if (!result.canApply || result.version !== body.expectedVersion || state.revision === Number.MAX_SAFE_INTEGER)
        fail(409, 'WEBSITE_POLICY_STALE');
      const revision = state.revision + 1;
      await tx.$executeRaw`INSERT INTO "NpepWebsitePolicyState" ("schoolId", revision, data)
        VALUES (${schoolId}, ${revision}::bigint, ${JSON.stringify(next)}::jsonb)
        ON CONFLICT ("schoolId") DO UPDATE SET revision=EXCLUDED.revision, data=EXCLUDED.data`;
      const receipt = {schoolId, ...body.scope, requestId: body.requestId, revision,
        changedClasses: result.rows.filter(row => row.before.source !== row.after.source ||
          digest(row.before.blockedHosts) !== digest(row.after.blockedHosts)).length};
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
      return {...effectiveWebsitePolicy(device.schoolId, room, state.rules, state.revision), schemaVersion};
    },
  };
}
