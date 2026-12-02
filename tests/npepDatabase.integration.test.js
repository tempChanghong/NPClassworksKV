import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcrypt';
import {withAccountRequest} from '../utils/accountRequestContext.js';
import {generateTokenPair, verifyAccessToken} from '../utils/tokenManager.js';
import {randomUUID, randomBytes} from 'node:crypto';
import {mkdtemp, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {validate} from '../domain/npep/wire.js';
import {validateRuntime} from '../domain/npep/runtimeControl.js';
import {hash} from '../domain/npep/wire.js';
import {readDeployment} from '../domain/npep/deployment.js';
import {closeBeforeRestore, activateDeployment} from '../scripts/npep-deployment.js';
import {verifyNoiseScheduleDatabase} from './helpers/noiseScheduleDatabase.js';
import {verifyScreenPairingDatabase} from './helpers/screenPairingDatabase.js';
import {verifyReplacementPairingDatabase} from './helpers/replacementPairingDatabase.js';
import {verifyPairingBatchDatabase} from './helpers/pairingBatchDatabase.js';
import {verifyNoiseScheduleRuntimeDatabase} from './helpers/noiseScheduleRuntimeDatabase.js';
import {verifyNoiseManagementDatabase} from './helpers/noiseManagementDatabase.js';
import {verifyNoiseDisplayPresenceDatabase} from './helpers/noiseDisplayPresenceDatabase.js';
import {verifyDeviceOverviewDatabase} from './helpers/deviceOverviewDatabase.js';
import {verifySoftwareUpdateDatabase} from './helpers/softwareUpdateDatabase.js';
import {verifyStudyHomeworkSnapshotDatabase} from './helpers/studyHomeworkSnapshotDatabase.js';
import {verifyNotificationSnapshotRetryDatabase} from './helpers/notificationSnapshotRetryDatabase.js';

test('N1 real HTTP/PostgreSQL pairing, lifecycle fencing and recovery gate', {skip: process.env.RUN_DATABASE_TESTS !== 'true', timeout: 360000}, async t => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.match(url.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
  const [{prisma}, {default: express}, {createNpepRouter}, {generateAccessToken}, {Client}, {createNpepService}] = await Promise.all([
    import('../utils/prisma.js'), import('express'), import('../routes/v2/npep.js'), import('../utils/tokenManager.js'), import('pg'), import('../services/npepService.js'),
  ]);
  const directory = await mkdtemp(join(tmpdir(), 'npep-n1-test-'));
  const gateFile = join(directory, 'deployment.json');
  const identity = {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()};
  await writeFile(gateFile, JSON.stringify({enabled: false, ...identity}));
  await activateDeployment(prisma, gateFile);
  const deployment = () => readDeployment({NPEP_ENABLED: 'true', NPEP_DEPLOYMENT_FILE: gateFile});
  const app = express();
  const diagnostics = [];
  app.use('/api/v2/npep', createNpepRouter({deployment, rateLimits: false, diagnosticLog: entry => diagnostics.push(entry)}));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const origin = `http://127.0.0.1:${server.address().port}/api/v2/npep`;
  const observer = new Client({connectionString: process.env.DATABASE_URL});
  await observer.connect();
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await observer.end(); await prisma.$disconnect(); });
  async function request(path, {body, auth, raw, headers = {}} = {}) {
    const method = body !== undefined || raw !== undefined ? 'POST' : 'GET';
    const response = await fetch(origin + path, {method, signal: AbortSignal.timeout(15000),
      headers: {'Content-Type': 'application/json', 'X-NPEP-Version': '0.1', ...(method === 'GET' ? {'X-Request-Id': randomUUID()} : {}), ...(auth ? {Authorization: `Bearer ${auth}`} : {}), ...headers},
      ...(method === 'POST' ? {body: raw ?? JSON.stringify(body)} : {})});
    const result = await response.json();
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (!response.ok && headers['X-NPEP-Version'] === '0.4') assert.equal(validateRuntime('errorEnvelope', result), true, 'N3 error shape');
    else if (headers['X-NPEP-Version'] === '0.16') {
      assert.equal(result.protocolVersion, '0.16');
      if (!response.ok) {
        assert.match(result.error.code, /^[A-Z][A-Z0-9_]+$/);
        assert.equal(result.error.message, result.error.code);
      }
    } else if (!response.ok && !['0.7', '0.8', '0.9', '0.18'].includes(result.protocolVersion)
      && !['0.2', '0.6'].includes(headers['X-NPEP-Version']))
      assert.equal(validate('error', result), true, 'error must have the agreed public shape');
    if (headers['X-NPEP-Version'] === '0.7') assert.equal(result.protocolVersion, '0.7');
    if (headers['X-NPEP-Version'] === '0.8' && response.status !== 426)
      assert.equal(result.protocolVersion, '0.8');
    if (headers['X-NPEP-Version'] === '0.9' && response.status !== 426)
      assert.equal(result.protocolVersion, '0.9');
    if (headers['X-NPEP-Version'] === '0.2') assert.equal(result.protocolVersion, '0.2');
    return {status: response.status, data: result.data, error: result.error};
  }
  const req = extra => ({requestId: randomUUID(), ...extra});
  const secret = () => randomBytes(32).toString('base64url');
  const schools = [], accounts = [];
  async function fixture() {
    const school = await prisma.school.create({data: {code: `NPEP-${randomUUID()}`, name: '隔离测试学校'}}); schools.push(school.id);
    const account = await prisma.account.create({data: {provider: 'npep-test', providerId: randomUUID()}}); accounts.push(account.id);
    await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: 'ADMIN'}});
    const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: account.id, refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 3600000)}});
    const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '测试学期', academicYear: 2099, semester: 1, status: 'ACTIVE'}});
    const workspace = await prisma.workspace.create({data: {termId: term.id, name: '测试班', code: 'ONE', type: 'ADMIN_CLASS'}});
    const binding = await prisma.classroomScreenBinding.create({data: {schoolId: school.id, administrativeClassId: workspace.id, name: '测试大屏', tokenHash: randomBytes(32).toString('hex'), createdByAccountId: account.id}});
    return {school, account, session, term, workspace, binding, admin: generateAccessToken(account, session.id), legacyAdmin: generateAccessToken(account)};
  }
  async function pending() {
    const body = req({...identity, installationId: randomUUID(), deviceName: 'NPEduTools测试', appVersion: 'test', pairingSecret: secret(), requestedCapabilities: ['device.status']});
    const response = await request('/pairings', {body}); assert.equal(response.status, 201);
    assert.equal(validate('createdPairing', response.data), true);
    return {...response.data, body, auth: `npepp1.${response.data.pairingId}.${body.pairingSecret}`};
  }
  async function approve(f, p) {
    const body = req({screenBindingId: f.binding.id, capabilities: ['device.status']});
    const r = await request(`/schools/${f.school.id}/pairings/${p.pairingId}/approve`, {auth: f.admin, body});
    assert.equal(r.status, 200, r.error?.code);
    assert.equal(validate('approvedPairing', r.data), true);
    return r.data;
  }
  async function activate(f) {
    const p = await pending(), a = await approve(f, p);
    const body = req({...identity, approvalId: a.approvalId, credentialId: randomUUID(), deviceSecret: secret()});
    const response = await request(`/pairings/${p.pairingId}/confirm`, {auth: p.auth, body});
    assert.equal(response.status, 201, response.error?.code);
    assert.equal(validate('registration', response.data), true);
    return {p, a, body, ...response.data, auth: `npep1.${body.credentialId}.${body.deviceSecret}`};
  }
  async function open(d, epoch = 0) {
    const body = req({...identity, runId: randomUUID(), expectedStatusEpoch: epoch});
    const result = await request('/device/sessions', {auth: d.auth, body});
    assert.equal(result.status, 201, result.error?.code);
    return {...result.data, body};
  }
  const sample = (session, sequence = 1) => req({...identity, sessionId: session.sessionId, statusEpoch: session.statusEpoch, sequence, sampleAgeMs: 1,
    status: {appVersion: 'test', mode: 'EXAM', modePhase: 'RUNNING', modeRevision: 1, automaticRecording: 'ENABLED', recording: 'IDLE',
      classIsland: {connection: 'DISCONNECTED', bridgeVersion: null}, examAware: {connection: 'UNKNOWN', bridgeVersion: null}}});

  await verifyDeviceOverviewDatabase(t, {fixture, request, prisma, activate, open, sample});
  await verifySoftwareUpdateDatabase(t, {fixture, request, activate, open, sample, directory, identity});
  await verifyNoiseManagementDatabase(t, {fixture, request, prisma, req, activate, open, identity});
  await verifyNoiseDisplayPresenceDatabase(t, {fixture, request, prisma, req, activate, open, identity});
  await verifyStudyHomeworkSnapshotDatabase(t, {fixture, request, prisma, req, activate, open, deployment});

  const requestN2 = (path, options = {}) => request(path, {...options, headers: {'X-NPEP-Version': '0.2', ...options.headers}});
  await t.test('Noise lost report acknowledgement and replacement Host deduplicate through HTTP/SQL', async () => {
    const f = await fixture(), d = await activate(f), session = await open(d);
    const n6 = (path, options = {}) => request(path, {...options, headers: {'X-NPEP-Version': '0.6', ...options.headers}});
    const context = {identity: {...identity, deviceId: d.deviceId, bindingRevision: d.bindingRevision, credentialGeneration: 1},
      runId: session.body.runId, sessionId: session.sessionId, statusEpoch: session.statusEpoch, controlEpoch: randomUUID()};
    const report = {sessionId: randomUUID(), startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
      deviceName: '模拟统计', algorithm: 'pcm-energy-v1', outcome: 'Stopped',
      summary: {elapsedSeconds: 2, sampledSeconds: 0, coverage: 0, energyMeanDbfs: null, peakDbfs: null, clippedPercent: 0, frames: 0}};
    const status = {instanceId: randomUUID(), revision: 0, sessionId: null, state: 'Idle', deviceName: null, configured: true,
      startedAt: null, currentDbfs: null, quality: 'Waiting', summary: null, algorithm: 'pcm-energy-v1', uploadError: null};
    const body = req({context, sequence: 1, status, receipts: [], reports: [report]});
    // Ignore the first acknowledgement after commit, as when the connection drops on the response.
    assert.equal((await n6('/device/noise-exchange', {auth: d.auth, body})).status, 200);
    assert.deepEqual((await n6('/device/noise-exchange', {auth: d.auth, body})).data.acceptedReports, [report.sessionId]);
    const replacement = await open(d, session.statusEpoch);
    const retried = req({...body, context: {...context, runId: replacement.body.runId,
      sessionId: replacement.sessionId, statusEpoch: replacement.statusEpoch}});
    assert.deepEqual((await n6('/device/noise-exchange', {auth: d.auth, body: retried})).data.acceptedReports, [report.sessionId]);
    assert.equal((await n6('/device/noise-exchange', {auth: d.auth, body})).error.code, 'SESSION_SUPERSEDED');
    const view = await n6(`/schools/${f.school.id}/devices/${d.deviceId}/noise`, {auth: f.admin});
    assert.equal(view.status, 200); assert.equal(view.data.reports.length, 1);
    assert.equal(view.data.reports[0].sessionId, report.sessionId);
  });
  await t.test('Noise screen authentication isolation and actual .NET HTTP/PostgreSQL monitoring', {skip: !process.env.NPEP_N3_ACCEPTANCE_DLL, timeout: 120000}, async () => {
    const f = await fixture(), other = await fixture();
    const screenToken = secret(), otherToken = secret();
    await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {tokenHash: hash(screenToken)}});
    await prisma.classroomScreenBinding.update({where: {id: other.binding.id}, data: {tokenHash: hash(otherToken)}});
    const n6 = (path, options = {}) => request(path, {...options, headers: {'X-NPEP-Version': '0.6', ...options.headers}});
    assert.equal((await n6('/screen/noise', {auth: f.admin})).status, 401, 'account token is not a screen credential');
    assert.equal((await n6('/screen/noise', {headers: {'X-Classworks-Screen-Token': screenToken}})).data.provider, 'browser');
    const file = join(directory, 'noise-fixture.json');
    await writeFile(file, JSON.stringify({kind: 'NOISE_DISPOSABLE_DATABASE', origin: origin.replace('/api/v2/npep', ''),
      adminToken: f.admin, screenToken, schoolId: f.school.id, screenBindingId: f.binding.id}));
    const child = spawn('dotnet', [process.env.NPEP_N3_ACCEPTANCE_DLL, '--noise-http', file, join(directory, 'desktop-noise')], {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    let output = ''; child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(code, 0, output); assert.match(output, /PASS NOISE/);
    const a = (await n6('/screen/noise', {headers: {'X-Classworks-Screen-Token': screenToken}})).data;
    assert.equal(a.reports.length, 1);
    assert.equal((await n6('/screen/noise', {headers: {'X-Classworks-Screen-Token': otherToken}})).data.reports.length, 0);
    await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {tokenHash: hash(secret()), credentialVersion: {increment: 1}}});
    assert.equal((await n6('/screen/noise', {headers: {'X-Classworks-Screen-Token': screenToken}})).status, 401);
  });
  await t.test('N3 real HTTP/SQL policy, atomic create, initiator recheck, grant, partial result and local end', async () => {
    const f = await fixture(), d = await activate(f), session = await open(d), other = await fixture();
    const n3 = (path, options = {}) => request(path, {...options, headers: {'X-NPEP-Version': '0.4', ...options.headers}});
    const context = {identity: {...identity, deviceId: d.deviceId, bindingRevision: d.bindingRevision, credentialGeneration: 1},
      runId: session.body.runId, sessionId: session.sessionId, statusEpoch: session.statusEpoch, controlEpoch: randomUUID()};
    const policy = {consentId: randomUUID(), policyRevision: 1, enabled: true, supported: true, pairedExamControl: true, remoteDailyControl: true};
    const deviceRequest = extra => ({auth: d.auth, body: req({context, ...extra})});
    assert.equal((await n3('/device/runtime-control-policy', deviceRequest({policy}))).status, 200);
    const status = {runtimeMode: 'OTHER', runtimePhase: 'IDLE', runtimeRevision: 0, modeRevision: 0, configurationRevision: 0,
      consentId: policy.consentId, policyRevision: 1, remoteExamPause: false, recording: 'IDLE', desktop: 'INTERACTIVE', noticeOpen: false,
      operationId: null, observedAt: new Date().toISOString()};
    assert.equal((await n3('/device/runtime-status', deviceRequest({sequence: 1, sampleAgeMs: 0, status}))).status, 200);
    const base = `/schools/${f.school.id}/devices/${d.deviceId}/runtime-operations`;
    const create = req({target: 'EXAM', scope: 'EXAM_MODE', expectedRuntimeRevision: 0, expectedModeRevision: 0,
      expectedConfigurationRevision: 0, consentId: policy.consentId, policyRevision: 1, controlEpoch: context.controlEpoch});
    assert.equal((await n3(base, {auth: other.admin, body: create})).status, 403);
    assert.equal((await n3(base, {auth: f.admin, body: {...create, autoStart: true}})).status, 400);
    const both = await Promise.all([n3(base, {auth: f.admin, body: create}), n3(base, {auth: f.admin, body: create})]);
    assert.deepEqual(both.map(r => r.status).sort(), [200, 201]);
    const op = both[0].data; assert.equal(both[1].data.operationId, op.operationId); assert.equal(validateRuntime('operation', op), true);
    const coalescedBody = {...create, requestId: randomUUID()};
    const coalesced = await n3(base, {auth: f.admin, body: coalescedBody});
    assert.equal(coalesced.status, 200); assert.equal(coalesced.data.operationId, op.operationId);
    const startBody = {...create, context}; delete startBody.target; delete startBody.scope; delete startBody.controlEpoch;
    await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.account.id}}, data: {role: 'VIEWER'}});
    assert.equal((await n3(`/device/runtime-operations/${op.operationId}/start`, {auth: d.auth, body: startBody})).error.code, 'INITIATOR_NO_LONGER_AUTHORIZED');
    await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.account.id}}, data: {role: 'ADMIN'}});
    const started = await n3(`/device/runtime-operations/${op.operationId}/start`, {auth: d.auth, body: startBody});
    assert.equal(started.status, 200, started.error?.code); assert.equal(validateRuntime('startResponse', started.data), true);
    assert.equal((await n3(`${base}/${op.operationId}/cancel`, {auth: f.admin, body: req({})})).status, 409);
    const evidence = {examAware: 'READY', classIsland: 'RUNNING', remoteExamPause: true, startup: 'EXAM_MODE_APPLIED', sideEffects: 'POSSIBLE',
      alreadySatisfied: false, observedAt: new Date().toISOString(), configurationRevision: 0};
    const event = {eventId: randomUUID(), operationId: op.operationId, sequence: 1, state: 'PARTIAL', step: 'CLOSE_CLASSISLAND', reasonCode: 'UAC_CANCELLED',
      occurredAt: new Date().toISOString(), evidence, execution: Object.fromEntries(['runId', 'sessionId', 'statusEpoch', 'controlEpoch', 'grantId'].map(k => [k, started.data.grant[k]]))};
    assert.equal((await n3('/device/runtime-operation-events', deviceRequest({events: [event]}))).data.results[0].status, 'ACCEPTED');
    assert.equal((await n3('/device/runtime-operation-events', deviceRequest({events: [event]}))).data.results[0].status, 'DUPLICATE');
    const ended = await n3(`/device/runtime-operations/${op.operationId}/resolve`, deviceRequest({resolutionId: randomUUID(),
      expectedLastEventSequence: 1, kind: 'LOCAL_END', noPendingActions: true, evidence: {...evidence, remoteExamPause: false}, occurredAt: new Date().toISOString()}));
    assert.equal(ended.status, 200, ended.error?.code); assert.equal(ended.data.state, 'PARTIAL'); assert.ok(ended.data.localEndedAt);
    const rows = await observer.query('SELECT "resolvedAt" FROM "NpepRuntimeOperation" WHERE id=$1', [op.operationId]);
    assert.ok(rows.rows[0].resolvedAt);
    const daily = await n3(base, {auth: f.admin, body: {...create, requestId: randomUUID(), target: 'DAILY'}});
    assert.equal(daily.status, 201);
    const dailyGrant = await n3(`/device/runtime-operations/${daily.data.operationId}/start`, {auth: d.auth, body: {...startBody, requestId: randomUUID()}});
    assert.equal(dailyGrant.status, 200);
    const dailyEvent = {...event, eventId: randomUUID(), operationId: daily.data.operationId, state: 'SUCCEEDED', step: 'VERIFY', reasonCode: null,
      evidence: {...evidence, examAware: 'EXITED', classIsland: 'READY', remoteExamPause: false, startup: 'DAILY_MODE_APPLIED', sideEffects: 'APPLIED'},
      execution: Object.fromEntries(['runId', 'sessionId', 'statusEpoch', 'controlEpoch', 'grantId'].map(k => [k, dailyGrant.data.grant[k]]))};
    assert.equal((await n3('/device/runtime-operation-events', deviceRequest({events: [dailyEvent]}))).data.results[0].status, 'ACCEPTED');
    const replay = await n3(base, {auth: f.admin, body: coalescedBody});
    assert.equal(replay.status, 200); assert.equal(replay.data.operationId, op.operationId);
    assert.equal((await n3('/device/runtime-operations', {auth: d.auth})).data.items.length, 0);
    assert.equal((await n3(base, {auth: f.admin, body: {...coalescedBody, target: 'DAILY'}})).error.code, 'IDEMPOTENCY_CONFLICT');
    // Reconstruct the service with no process-local request map; the alias must survive in SQL.
    const {createNpepRuntimeService} = await import('../services/npepRuntimeService.js');
    const restarted = createNpepRuntimeService(createNpepService(prisma, deployment));
    const afterRestart = await restarted.create({accountId: f.account.id, sessionId: f.session.id,
      tokenVersion: f.account.tokenVersion, exp: Math.floor(Date.now() / 1000) + 3600}, f.school.id, d.deviceId, coalescedBody);
    assert.equal(afterRestart.created, false); assert.equal(afterRestart.data.operationId, op.operationId);
  });
  const notification = (f, extra = {}) => prisma.publication.create({data: {type: 'NOTICE', content: '真实通知正文',
    status: 'PUBLISHED', publishAt: new Date(Date.now() - 60000), authorAccountId: f.account.id,
    targets: {create: {workspaceId: f.workspace.id}}, ...extra}});
  await t.test('N3 actual .NET transport through real HTTP/PostgreSQL (simulated OS effects)', {skip: !process.env.NPEP_N3_ACCEPTANCE_DLL, timeout: 180000}, async () => {
    const f = await fixture();
    const file = join(directory, 'n3-http-fixture.json');
    await writeFile(file, JSON.stringify({kind: 'N3_DISPOSABLE_DATABASE', origin: origin.replace('/api/v2/npep', ''),
      schoolId: f.school.id, screenBindingId: f.binding.id, adminToken: f.admin}), {mode: 0o600});
    const child = spawn('dotnet', [process.env.NPEP_N3_ACCEPTANCE_DLL, '--control-http', file, join(directory, 'desktop')],
      {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env});
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 170000);
    try {
      const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
      assert.equal(code, 0, output);
      console.log(output.trim());
    } finally { clearTimeout(timer); }
  });
  await t.test('N4 actual .NET prepare/explicit start over HTTP/PostgreSQL (simulated player)', {skip: !process.env.NPEP_N3_ACCEPTANCE_DLL, timeout: 150000}, async () => {
    const f = await fixture();
    const file = join(directory, 'n4-http-fixture.json');
    await writeFile(file, JSON.stringify({kind: 'N4_DISPOSABLE_DATABASE', origin: origin.replace('/api/v2/npep', ''),
      schoolId: f.school.id, screenBindingId: f.binding.id, adminToken: f.admin}), {mode: 0o600});
    const child = spawn('dotnet', [process.env.NPEP_N3_ACCEPTANCE_DLL, '--plan-http', file, join(directory, 'desktop-plans')],
      {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env});
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 140000);
    try { const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); }); assert.equal(code, 0, output); console.log(output.trim()); }
    finally { clearTimeout(timer); }
  });
  await t.test('N2 old pairing receives bounded pages with all priorities and separate receipts', async () => {
    const {validateNotification} = await import('../domain/npep/notifications.js');
    const f = await fixture(), d = await activate(f), other = await fixture();
    const rows = [];
    for (let i = 0; i < 23; i++) rows.push(await notification(f, {priority: ['MINOR','NORMAL','IMPORTANT','URGENT'][i % 4],
      contentJson: {popupEnabled: false}, title: `通知${i}`}));
    await notification(other, {content: '其他学校秘密'});
    await notification(f, {status: 'DRAFT'});
    await notification(f, {status: 'WITHDRAWN'});
    await notification(f, {publishAt: new Date(Date.now() + 600000)});
    await notification(f, {expiresAt: new Date(Date.now() - 1000)});
    assert.equal((await requestN2('/device/notifications')).status, 401);
    assert.equal((await request('/device/notifications', {auth: d.auth, headers: {'X-NPEP-Version': '0.2'}})).status, 200);
    const first = await requestN2('/device/notifications', {auth: d.auth});
    assert.equal(first.status, 200, first.error?.code);
    assert.equal(validateNotification('snapshot', first.data), true);
    assert.equal(first.data.items.length, 20);
    const second = await requestN2(`/device/notifications?cursor=${first.data.nextCursor}`, {auth: d.auth});
    assert.equal(second.status, 200, second.error?.code);
    assert.equal(second.data.snapshotId, first.data.snapshotId);
    assert.equal(second.data.items.length, 3);
    assert.equal(second.data.nextCursor, null);
    const items = [...first.data.items, ...second.data.items];
    assert.equal(new Set(items.map(item => item.publicationId)).size, 23);
    for (const item of items) assert.equal(item.popupEnabled, item.priority !== 'MINOR');
    const minor = items.find(item => !item.popupEnabled);
    const event = {eventId: randomUUID(), publicationId: minor.publicationId, revision: minor.revision,
      stage: 'DISPLAYED', occurredAt: new Date().toISOString()};
    const send = events => requestN2('/device/notification-receipts', {auth: d.auth, body: req({events})});
    assert.equal((await send([event])).data.results[0].status, 'ACCEPTED', 'manual open of a silent notice is valid');
    assert.equal((await send([event])).data.results[0].status, 'DUPLICATE');
    assert.equal((await send([{...event, stage: 'DISMISSED'}])).data.results[0].code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await send([{...event, eventId: randomUUID(), revision: 999}])).data.results[0].code, 'NOTICE_NOT_AVAILABLE');
    const dismissed = await send([{...event, eventId: randomUUID(), stage: 'DISMISSED'}]);
    assert.equal(validateNotification('receiptResponse', dismissed.data), true);
    assert.equal(dismissed.data.results[0].status, 'ACCEPTED');
    assert.equal(await prisma.notificationScreenDelivery.count({where: {publicationId: minor.publicationId}}), 0);
    assert.equal(await prisma.npepNotificationReceipt.count({where: {deviceId: d.deviceId, stage: 'RECEIVED'}}), 0);
    const {listNotificationScreenDeliveries} = await import('../services/notificationDeliveryService.js');
    const report = await listNotificationScreenDeliveries({accountId: f.account.id, publicationId: minor.publicationId});
    assert.equal(report.npepDevices[0].receivedAt, null);
    assert.ok(report.npepDevices[0].displayedAt);
    assert.ok(report.npepDevices[0].dismissedAt);
    assert.equal((await request('/device/me', {auth: d.auth})).status, 200, 'N1 registration remains unchanged');
    assert.equal((await requestN2('/device/notifications?schoolId=other', {auth: d.auth})).status, 400);
    assert.equal((await send([{...event, stage: 'ACKNOWLEDGED'}])).status, 400);
  });
  await t.test('N2 changed, expired, replaced and foreign snapshot cursors fail explicitly', async () => {
    const f = await fixture(), d = await activate(f), other = await fixture(), otherDevice = await activate(other);
    const rows = [];
    for (let i = 0; i < 21; i++) rows.push(await notification(f));
    const first = await requestN2('/device/notifications', {auth: d.auth});
    assert.equal((await requestN2(`/device/notifications?cursor=${first.data.nextCursor}`, {auth: otherDevice.auth})).status, 410);
    await prisma.publication.update({where: {id: rows[20].id}, data: {content: '已改', revision: {increment: 1}}});
    assert.equal((await requestN2(`/device/notifications?cursor=${first.data.nextCursor}`, {auth: d.auth})).error.code, 'SNAPSHOT_INVALIDATED');
    const fresh = await requestN2('/device/notifications', {auth: d.auth});
    assert.equal((await requestN2(`/device/notifications?cursor=${first.data.nextCursor}`, {auth: d.auth})).error.code, 'SNAPSHOT_EXPIRED');
    await prisma.npepNotificationSnapshot.update({where: {deviceId: d.deviceId}, data: {expiresAt: new Date(0)}});
    assert.equal((await requestN2(`/device/notifications?cursor=${fresh.data.nextCursor}`, {auth: d.auth})).status, 410);
    const after = await requestN2('/device/notifications', {auth: d.auth});
    await prisma.publication.update({where: {id: rows[0].id}, data: {expiresAt: new Date(0)}});
    assert.equal((await requestN2(`/device/notifications?cursor=${after.data.nextCursor}`, {auth: d.auth})).status, 409);
  });
  await verifyNotificationSnapshotRetryDatabase(t, {fixture, activate, notification, prisma, deployment, requestN2, req});
  await t.test('N2 historical receipts never confirm the new version or bypass revocation', async () => {
    const f = await fixture(), d = await activate(f), row = await notification(f);
    await requestN2('/device/notifications', {auth: d.auth});
    await prisma.publication.update({where: {id: row.id}, data: {revision: 2, status: 'WITHDRAWN'}});
    const event = {eventId: randomUUID(), publicationId: row.id, revision: 1, stage: 'DISMISSED', occurredAt: new Date().toISOString()};
    const sent = await requestN2('/device/notification-receipts', {auth: d.auth, body: req({events: [event]})});
    assert.equal(sent.data.results[0].status, 'ACCEPTED');
    assert.equal(await prisma.npepNotificationReceipt.count({where: {publicationId: row.id, revision: 2}}), 0);
    await observer.query('BEGIN');
    await observer.query('SELECT id FROM "ClassroomScreenBinding" WHERE id=$1 FOR UPDATE', [f.binding.id]);
    const waiting = requestN2('/device/notification-receipts', {auth: d.auth,
      body: req({events: [{...event, eventId: randomUUID(), stage: 'RECEIVED'}]})});
    await delay(100);
    await observer.query('UPDATE "ClassroomScreenBinding" SET "isActive"=false WHERE id=$1', [f.binding.id]);
    await observer.query('COMMIT');
    assert.equal((await waiting).status, 401);
    assert.equal((await requestN2('/device/notifications', {auth: d.auth})).status, 401);
    assert.equal(await prisma.npepNotificationReceipt.count({where: {deviceId: d.deviceId}}), 1);
  });
  await t.test('N2 overlength legacy revisions leave valid notifications, exposure and receipts intact', async () => {
    const f = await fixture(), d = await activate(f);
    const title = '😀'.repeat(80), content = '😀'.repeat(4000);
    const valid = [await notification(f), await notification(f, {title, content})];
    const excluded = [await notification(f, {title: title + '私'}),
      await notification(f, {content: '旧稿私密标记' + 'x'.repeat(8001)})];
    const requestId = randomUUID();
    const first = await requestN2('/device/notifications', {auth: d.auth, headers: {'X-Request-Id': requestId}});
    assert.equal(first.status, 200, first.error?.code);
    assert.equal(first.data.nextCursor, null);
    const expected = valid.map(row => [row.id, row.revision]).sort();
    assert.deepEqual(first.data.items.map(item => [item.publicationId, item.revision]), expected);
    const exact = first.data.items.find(item => item.publicationId === valid[1].id);
    assert.equal(exact.title, title);
    assert.equal(exact.content, content);
    assert.deepEqual((await prisma.npepNotificationExposure.findMany({where: {deviceId: d.deviceId}, orderBy: {publicationId: 'asc'}}))
      .map(row => [row.publicationId, row.revision]), expected);
    assert.deepEqual(await prisma.publication.findMany({where: {id: {in: excluded.map(row => row.id)}}, orderBy: {id: 'asc'}}),
      excluded, 'legacy values, revisions and IDs stay in the publication store');

    const warning = diagnostics.find(entry => entry.requestId === requestId);
    assert.equal(warning?.error, 'NOTICE_ITEM_LIMIT_EXCEEDED');
    assert.equal(warning.outcome, 'Degraded');
    assert.equal(warning.httpStatus, 200);
    assert.doesNotMatch(JSON.stringify(warning), /旧稿私密标记|npep1\.|authorization/);
    assert.equal(Object.values(warning).includes(f.school.id), false);
    assert.equal(Object.values(warning).includes(d.deviceId), false);

    const [oldTitle] = excluded;
    const event = {eventId: randomUUID(), publicationId: oldTitle.id, revision: oldTitle.revision,
      stage: 'RECEIVED', occurredAt: new Date().toISOString()};
    const send = receipt => requestN2('/device/notification-receipts', {auth: d.auth, body: req({events: [receipt]})});
    assert.equal((await send(event)).data.results[0].code, 'NOTICE_NOT_AVAILABLE');
    await prisma.publication.update({where: {id: oldTitle.id}, data: {title, revision: {increment: 1}}});
    const recovered = await requestN2('/device/notifications', {auth: d.auth});
    assert.equal(recovered.data.items.some(item => item.publicationId === oldTitle.id && item.revision === oldTitle.revision + 1), true);
    assert.equal((await send(event)).data.results[0].code, 'NOTICE_NOT_AVAILABLE');
    const current = {...event, revision: oldTitle.revision + 1};
    assert.equal((await send(current)).data.results[0].status, 'ACCEPTED');
    assert.equal((await send(current)).data.results[0].status, 'DUPLICATE');
  });

  await t.test('N2 item and byte overflow and receipt capacity retain their distinct diagnostics', async () => {
    const f = await fixture(), d = await activate(f);
    const visibleRows = Array.from({length: 500}, (_, index) => ({id: `notice-${f.workspace.id}-${index.toString().padStart(3, '0')}`,
      type: 'NOTICE', status: 'PUBLISHED', authorAccountId: f.account.id, content: '真实通知正文'}));
    await prisma.publication.createMany({data: visibleRows});
    await prisma.publicationTarget.createMany({data: visibleRows.map(row => ({publicationId: row.id, workspaceId: f.workspace.id}))});
    await notification(f, {id: `000-legacy-${f.workspace.id}`, title: '长'.repeat(161)});
    const first = await requestN2('/device/notifications', {auth: d.auth});
    assert.equal(first.status, 200, first.error?.code);
    assert.equal(first.data.items.length, 20);
    assert.ok(first.data.nextCursor);
    const stored = await prisma.npepNotificationSnapshot.findUnique({where: {deviceId: d.deviceId}});
    assert.deepEqual(stored.items.map(item => item.publicationId), visibleRows.map(row => row.id));

    async function assertSnapshotFailure(code) {
      const id = randomUUID();
      const response = await requestN2('/device/notifications', {auth: d.auth, headers: {'X-Request-Id': id}});
      assert.equal(response.status, 503);
      assert.equal(response.error.code, code);
      const entry = diagnostics.find(item => item.requestId === id);
      assert.equal(entry?.error, code);
      assert.equal(entry?.endpoint, 'Notifications');
      assert.equal(entry?.outcome, 'Rejected');
      assert.equal(await prisma.npepNotificationSnapshot.count({where: {deviceId: d.deviceId}}), 1);
      assert.equal((await prisma.npepNotificationSnapshot.findUnique({where: {deviceId: d.deviceId}})).snapshotId, stored.snapshotId);
    }
    const overflow = await notification(f);
    await assertSnapshotFailure('SNAPSHOT_LIMIT_EXCEEDED');
    await prisma.publication.delete({where: {id: overflow.id}});
    const largeIds = visibleRows.slice(0, 90).map(row => row.id);
    await prisma.publication.updateMany({where: {id: {in: largeIds}}, data: {content: '甲'.repeat(8000)}});
    await assertSnapshotFailure('SNAPSHOT_LIMIT_EXCEEDED');
    await prisma.publication.updateMany({where: {id: {in: largeIds}}, data: {content: '恢复通知'}});

    const overBudget = Array.from({length: 500}, (_, index) => ({id: `more-legacy-${f.workspace.id}-${index}`,
      type: 'NOTICE', status: 'PUBLISHED', content: '旧正文', title: '长'.repeat(162)}));
    await prisma.publication.createMany({data: overBudget});
    await prisma.publicationTarget.createMany({data: overBudget.map(row => ({publicationId: row.id, workspaceId: f.workspace.id}))});
    await assertSnapshotFailure('SNAPSHOT_LIMIT_EXCEEDED');
    await prisma.publication.deleteMany({where: {id: {in: overBudget.map(row => row.id)}}});

    const second = await requestN2(`/device/notifications?cursor=${first.data.nextCursor}`, {auth: d.auth});
    assert.equal(second.status, 409, second.error?.code);
  });

  await t.test('N2 retained history leaves room for new notices and exact late receipts, with a separate recent limit', async () => {
    const f = await fixture(), d = await activate(f);
    const retired = await notification(f), current = await notification(f);
    const first = await requestN2('/device/notifications', {auth: d.auth});
    assert.equal(first.status, 200, first.error?.code);
    assert.equal(first.data.items.length, 2);
    await prisma.publication.update({where: {id: retired.id}, data: {status: 'WITHDRAWN', revision: 2}});
    const newlyPosted = await notification(f);
    const historical = new Date(Date.now() - 10 * 86400000);
    await prisma.npepNotificationExposure.update({
      where: {deviceId_publicationId_revision: {deviceId: d.deviceId, publicationId: retired.id, revision: 1}},
      data: {exposedAt: historical},
    });
    await prisma.$executeRaw`INSERT INTO "NpepNotificationExposure" ("deviceId","publicationId","revision","exposedAt")
      SELECT ${d.deviceId}::uuid,'historical-'||i,1,${historical} FROM generate_series(1,10000) i`;
    await prisma.$executeRaw`INSERT INTO "NpepNotificationReceipt"
      ("deviceId","eventId","publicationId","revision","stage","occurredAt","receivedAt","digest")
      SELECT ${d.deviceId}::uuid,md5(i::text)::uuid,'historical-'||i,1,'RECEIVED',${historical},${historical},repeat('a',64)
      FROM generate_series(1,100000) i`;

    const fetched = await requestN2('/device/notifications', {auth: d.auth});
    assert.equal(fetched.status, 200, fetched.error?.code);
    assert.deepEqual(fetched.data.items.map(item => item.publicationId).sort(), [current.id, newlyPosted.id].sort());
    const send = (...events) => requestN2('/device/notification-receipts', {auth: d.auth, body: req({events})});
    const historicalEvent = {eventId: randomUUID(), publicationId: retired.id, revision: 1,
      occurredAt: historical.toISOString(), stage: 'DISPLAYED'};
    const newEvent = {eventId: randomUUID(), publicationId: newlyPosted.id, revision: 1,
      occurredAt: new Date().toISOString(), stage: 'RECEIVED'};
    const accepted = await send(historicalEvent, newEvent);
    assert.equal(accepted.status, 200, accepted.error?.code);
    assert.deepEqual(accepted.data.results.map(row => row.status), ['ACCEPTED', 'ACCEPTED']);
    const replay = await send(historicalEvent, {...newEvent, stage: 'DISMISSED'});
    assert.deepEqual(replay.data.results.map(row => [row.status, row.code]), [
      ['DUPLICATE', null], ['REJECTED', 'IDEMPOTENCY_CONFLICT'],
    ]);
    assert.equal(await prisma.npepNotificationExposure.count({where: {deviceId: d.deviceId, exposedAt: historical}}), 10001);
    assert.equal(await prisma.npepNotificationReceipt.count({where: {deviceId: d.deviceId, receivedAt: historical}}), 100000);
    assert.equal(await prisma.npepNotificationReceipt.count({where: {deviceId: d.deviceId, publicationId: retired.id, revision: 2}}), 0);

    const recent = new Date(Date.now() - 3600000);
    await prisma.$executeRaw`UPDATE "NpepNotificationExposure" SET "exposedAt"=${recent}
      WHERE "deviceId"=${d.deviceId}::uuid AND "exposedAt"=${historical}`;
    await prisma.$executeRaw`UPDATE "NpepNotificationReceipt" SET "receivedAt"=${recent}
      WHERE "deviceId"=${d.deviceId}::uuid AND "receivedAt"=${historical}`;
    const existingPage = await requestN2('/device/notifications', {auth: d.auth});
    assert.equal(existingPage.status, 200, existingPage.error?.code);
    const overLimit = await notification(f);
    const id = randomUUID();
    const capacity = await requestN2('/device/notifications', {auth: d.auth, headers: {'X-Request-Id': id}});
    assert.equal(capacity.status, 503);
    assert.equal(capacity.error.code, 'RECEIPT_CAPACITY_EXCEEDED');
    assert.equal(diagnostics.find(entry => entry.requestId === id)?.error, 'RECEIPT_CAPACITY_EXCEEDED');
    assert.equal(await prisma.npepNotificationExposure.count({where: {deviceId: d.deviceId, publicationId: overLimit.id}}), 0);
    assert.equal((await send(historicalEvent)).data.results[0].status, 'DUPLICATE');
    const receiptCapacity = await send({...newEvent, eventId: randomUUID(), stage: 'DISPLAYED'});
    assert.equal(receiptCapacity.status, 503);
    assert.equal(receiptCapacity.error.code, 'RECEIPT_CAPACITY_EXCEEDED');
  });

  await t.test('N2 snapshot reevaluates length after waiting for the publication write lock', async () => {
    const f = await fixture(), d = await activate(f), row = await notification(f), ordinary = await notification(f);
    await observer.query('BEGIN');
    try {
      await observer.query('SELECT id FROM "Publication" WHERE id=$1 FOR UPDATE', [row.id]);
      const pendingSnapshot = requestN2('/device/notifications', {auth: d.auth});
      let waiting = false;
      for (let attempt = 0; attempt < 50 && !waiting; attempt++) {
        const [{blocked}] = await prisma.$queryRaw`SELECT EXISTS(
          SELECT 1 FROM pg_stat_activity WHERE query LIKE '%FROM "Publication"%FOR SHARE'
            AND ${observer.processID}::integer = ANY (pg_blocking_pids(pid))
        ) AS blocked`;
        waiting = blocked;
        if (!waiting) await delay(20);
      }
      await observer.query('UPDATE "Publication" SET content=$2, revision=revision+1 WHERE id=$1', [row.id, '长'.repeat(8001)]);
      await observer.query('COMMIT');
      const result = await pendingSnapshot;
      assert.equal(waiting, true, 'the HTTP route reached the publication lock before the edit committed');
      assert.equal(result.status, 200, result.error?.code);
      assert.deepEqual(result.data.items.map(item => item.publicationId), [ordinary.id]);
      assert.equal(await prisma.npepNotificationExposure.count({where: {deviceId: d.deviceId, publicationId: row.id}}), 0);
    } finally {
      await observer.query('ROLLBACK');
    }
  });

  await t.test('strict request boundary and separate auth domains', async () => {
    assert.equal((await request('/info', {headers: {'X-NPEP-Version': 'old'}})).status, 426);
    assert.equal((await request('/pairings', {raw: '{"requestId":"' + randomUUID() + '","requestId":"' + randomUUID() + '"}'})).status, 400);
    assert.equal((await request('/pairings', {raw: ' '.repeat(17000)})).status, 413);
    const f = await fixture(), p = await pending();
    assert.equal((await request(`/schools/${f.school.id}/devices`, {auth: f.legacyAdmin})).status, 401);
    assert.equal((await request('/device/me', {auth: p.auth})).status, 401);
    assert.equal((await request(`/pairings/${p.pairingId}`, {auth: `npepp1.${p.pairingId}.${secret()}`})).status, 401);
    const before = await request(`/pairings/${p.pairingId}/confirm`, {auth: p.auth, body: req({...identity, approvalId: randomUUID(), credentialId: randomUUID(), deviceSecret: secret()})});
    assert.equal(before.error.code, 'PAIRING_STATE_CONFLICT');
    assert.equal((await request('/pairings', {body: {...p.body, requestedCapabilities: ['notification.deliver']}})).status, 403);
    await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.account.id}}, data: {role: 'VIEWER'}});
    assert.equal((await request(`/schools/${f.school.id}/devices`, {auth: f.admin})).status, 403);
  });
  await t.test('idempotent activation recovery does not renew or reset, cross-school objects stay hidden', async () => {
    const f = await fixture(), other = await fixture(), d = await activate(f);
    assert.equal((await request('/pairings', {body: d.p.body})).status, 200);
    assert.equal((await request('/pairings', {body: {...d.p.body, deviceName: 'changed'}})).error.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await request(`/schools/${other.school.id}/devices/${d.deviceId}/revoke`, {auth: other.admin, body: req({expectedBindingRevision: 1})})).status, 404);
    const session = await open(d);
    const first = await request('/device/status', {auth: d.auth, body: sample(session)});
    assert.equal(first.status, 200);
    const replay = await request(`/pairings/${d.p.pairingId}/confirm`, {auth: d.p.auth, body: d.body});
    assert.equal(replay.status, 200);
    assert.equal(replay.data.statusEpoch, 1);
    assert.equal(replay.data.credentialExpiresAt, d.credentialExpiresAt);
    assert.equal((await request(`/pairings/${d.p.pairingId}/confirm`, {auth: d.p.auth, body: {...d.body, deviceSecret: secret()}})).error.code, 'IDEMPOTENCY_CONFLICT');
    await prisma.npepPairing.update({where: {id: d.p.pairingId}, data: {expiresAt: new Date(Date.now() - 1)}});
    assert.equal((await request(`/pairings/${d.p.pairingId}/confirm`, {auth: d.p.auth, body: d.body})).status, 410);
    assert.equal((await request('/device/me', {auth: d.auth})).status, 200);
    const stored = await prisma.npepDevice.findUnique({where: {id: d.deviceId}});
    assert.equal(stored.lastSeenAt.toISOString(), first.data.receivedAt);
    assert.ok(!JSON.stringify(stored).includes(d.body.deviceSecret));
    const listing = await request(`/schools/${f.school.id}/devices`, {auth: f.admin});
    assert.equal(validate('deviceList', listing.data), true);
    assert.ok(!JSON.stringify(listing).includes(d.body.deviceSecret));
    assert.equal(listing.data.items[0].status.recording, 'IDLE');
  });
  await t.test('sequence, duplicate freshness and superseded session fencing', async () => {
    const f = await fixture(), d = await activate(f), s = await open(d), body = sample(s, 3);
    const applied = await request('/device/status', {auth: d.auth, body});
    assert.equal(applied.status, 200);
    await delay(5);
    const duplicate = await request('/device/status', {auth: d.auth, body});
    assert.equal(duplicate.data.disposition, 'DUPLICATE');
    assert.equal(duplicate.data.receivedAt, applied.data.receivedAt);
    assert.equal((await request('/device/status', {auth: d.auth, body: {...body, requestId: randomUUID()}})).error.code, 'SEQUENCE_CONFLICT');
    assert.equal((await request('/device/status', {auth: d.auth, body: sample(s, 1)})).error.code, 'STALE_SEQUENCE');
    const next = await open(d, 1);
    assert.equal((await request('/device/sessions', {auth: d.auth, body: s.body})).error.code, 'SESSION_SUPERSEDED');
    assert.equal((await request('/device/status', {auth: d.auth, body: sample(s, 9)})).error.code, 'SESSION_SUPERSEDED');
    assert.equal((await request('/device/sessions', {auth: d.auth, body: next.body})).status, 200);
    const row = await prisma.npepDevice.findUnique({where: {id: d.deviceId}});
    assert.equal(row.lastSeenAt, null); assert.equal(row.status, null);
    await request('/device/status', {auth: d.auth, body: sample(next)});
    await prisma.npepDevice.update({where: {id: d.deviceId}, data: {lastSeenAt: new Date(Date.now() - 61000)}});
    const listing = await request(`/schools/${f.school.id}/devices`, {auth: f.admin});
    assert.equal(listing.data.items[0].connectivity, 'OFFLINE');
  });
  await t.test('simultaneous confirms serialize one active slot and credential collision never overwrites', async () => {
    const f = await fixture(), p1 = await pending(), p2 = await pending(), a1 = await approve(f, p1), a2 = await approve(f, p2);
    const confirm = (p, a) => request(`/pairings/${p.pairingId}/confirm`, {auth: p.auth, body: req({...identity, approvalId: a.approvalId, credentialId: randomUUID(), deviceSecret: secret()})});
    const result = await Promise.all([confirm(p1, a1), confirm(p2, a2)]);
    assert.deepEqual(result.map(r => r.status).sort(), [201, 409]);
    assert.equal(result.find(r => r.status === 409).error.code, 'BINDING_OCCUPIED');
    const f2 = await fixture(), d = await activate(f2), f3 = await fixture(), p3 = await pending(), a3 = await approve(f3, p3);
    const collision = await request(`/pairings/${p3.pairingId}/confirm`, {auth: p3.auth, body: req({...identity, approvalId: a3.approvalId, credentialId: d.body.credentialId, deviceSecret: secret()})});
    assert.equal(collision.error.code, 'CREDENTIAL_ID_CONFLICT');
    assert.equal((await request('/device/me', {auth: d.auth})).status, 200);
  });
  await t.test('approver logout or demotion before confirmation prevents activation; logout after activation does not', async () => {
    for (const change of ['logout', 'demote', 'disable']) {
      const f = await fixture(), p = await pending(), a = await approve(f, p);
      if (change === 'logout') await prisma.accountSession.update({where: {id: f.session.id}, data: {revokedAt: new Date()}});
      if (change === 'demote') await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.account.id}}, data: {role: 'VIEWER'}});
      if (change === 'disable') await prisma.account.update({where: {id: f.account.id}, data: {localDisabled: true}});
      const result = await request(`/pairings/${p.pairingId}/confirm`, {auth: p.auth, body: req({...identity, approvalId: a.approvalId, credentialId: randomUUID(), deviceSecret: secret()})});
      assert.equal(result.error.code, 'APPROVER_NO_LONGER_AUTHORIZED');
    }
    const f = await fixture(), d = await activate(f);
    await prisma.accountSession.update({where: {id: f.session.id}, data: {revokedAt: new Date()}});
    assert.equal((await request('/device/me', {auth: d.auth})).status, 200);
  });
  await t.test('binding/class/term invalidation is irreversible but browser token reset is independent', async () => {
    for (const kind of ['binding', 'class', 'term', 'rebind', 'delete']) {
      const f = await fixture(), d = await activate(f);
      await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {credentialVersion: {increment: 1}, tokenHash: randomBytes(32).toString('hex')}});
      assert.equal((await request('/device/me', {auth: d.auth})).status, 200);
      if (kind === 'binding') {
        await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {isActive: false}});
        await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {isActive: true}});
      } else if (kind === 'class') {
        await prisma.workspace.update({where: {id: f.workspace.id}, data: {isActive: false}});
        await prisma.workspace.update({where: {id: f.workspace.id}, data: {isActive: true}});
      } else if (kind === 'term') {
        await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: 'ARCHIVED'}});
        await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: 'ACTIVE'}});
      } else if (kind === 'rebind') {
        const other = await prisma.workspace.create({data: {termId: f.term.id, name: '其他班', code: 'OTHER', type: 'ADMIN_CLASS'}});
        await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {administrativeClassId: other.id}});
        await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {administrativeClassId: f.workspace.id}});
      } else await prisma.classroomScreenBinding.delete({where: {id: f.binding.id}});
      assert.equal((await request('/device/me', {auth: d.auth})).status, 401);
      assert.equal((await prisma.npepDevice.findUnique({where: {id: d.deviceId}})).state, 'INVALIDATED');
    }
  });
  await t.test('confirmation rechecks demotion, logout and expiry after real lock waits', async () => {
    for (const scenario of ['demotion', 'logout', 'expiry']) {
      const f = await fixture(), p = await pending(), a = await approve(f, p);
      const body = req({...identity, approvalId: a.approvalId, credentialId: randomUUID(), deviceSecret: secret()});
      if (scenario === 'expiry') await prisma.npepPairing.update({where: {id: p.pairingId}, data: {expiresAt: new Date(Date.now() + 120)}});
      await observer.query('BEGIN');
      if (scenario === 'logout') await observer.query('SELECT id FROM "AccountSession" WHERE id=$1 FOR UPDATE', [f.session.id]);
      else await observer.query('SELECT id FROM "School" WHERE id=$1 FOR UPDATE', [f.school.id]);
      const waiting = request(`/pairings/${p.pairingId}/confirm`, {auth: p.auth, body});
      await delay(scenario === 'expiry' ? 180 : 80);
      if (scenario === 'demotion') await observer.query('UPDATE "SchoolMember" SET role=\'VIEWER\' WHERE "schoolId"=$1 AND "accountId"=$2', [f.school.id, f.account.id]);
      if (scenario === 'logout') await observer.query('UPDATE "AccountSession" SET "revokedAt"=clock_timestamp() WHERE id=$1', [f.session.id]);
      await observer.query('COMMIT');
      const result = await waiting;
      assert.equal(result.error.code, scenario === 'expiry' ? 'PAIRING_EXPIRED' : 'APPROVER_NO_LONGER_AUTHORIZED');
      assert.equal(await prisma.npepDevice.count({where: {screenBindingId: f.binding.id}}), 0);
    }
  });
  await t.test('queued heartbeat behind committed revocation cannot write lastSeen', async () => {
    const f = await fixture(), d = await activate(f), s = await open(d);
    await observer.query('BEGIN');
    await observer.query('SELECT id FROM "ClassroomScreenBinding" WHERE id=$1 FOR UPDATE', [f.binding.id]);
    const waiting = request('/device/status', {auth: d.auth, body: sample(s)});
    await delay(100);
    await observer.query('UPDATE "ClassroomScreenBinding" SET "isActive"=false WHERE id=$1', [f.binding.id]);
    await observer.query('COMMIT');
    assert.equal((await waiting).status, 401);
    assert.equal((await prisma.npepDevice.findUnique({where: {id: d.deviceId}})).lastSeenAt, null);
    const f2 = await fixture(), d2 = await activate(f2), s2 = await open(d2);
    const [heartbeat, revoked] = await Promise.all([request('/device/status', {auth: d2.auth, body: sample(s2)}), request(`/schools/${f2.school.id}/devices/${d2.deviceId}/revoke`, {auth: f2.admin, body: req({expectedBindingRevision: 1})})]);
    assert.ok([200, 401].includes(heartbeat.status)); assert.equal(revoked.status, 200);
    assert.equal((await request('/device/status', {auth: d2.auth, body: sample(s2, 2)})).status, 401);
    assert.equal((await request(`/pairings/${d2.p.pairingId}/confirm`, {auth: d2.p.auth, body: d2.body})).status, 401);
  });
  await t.test('rate quota is shared between independent service instances', async () => {
    const first = createNpepService(prisma, deployment), second = createNpepService(prisma, deployment), identity = randomUUID();
    const responses = await Promise.allSettled(Array.from({length: 10}, (_, i) => (i % 2 ? first : second).rate('test-shared', identity, 5, 3600)));
    assert.equal(responses.filter(r => r.status === 'fulfilled').length, 5);
    assert.equal(responses.filter(r => r.status === 'rejected' && r.reason.code === 'RATE_LIMITED').length, 5);
    await first.pollRate(identity);
    await assert.rejects(second.pollRate(identity), {code: 'RATE_LIMITED'});
  });
  await t.test('rate quota is atomic across two actual Node processes', async () => {
    const key = randomUUID();
    const code = `import {prisma} from './utils/prisma.js'; import {createNpepService} from './services/npepService.js';
      const service=createNpepService(prisma,()=>({}));
      const results=await Promise.allSettled(Array.from({length:5},()=>service.rate('multi-process','${key}',5,3600)));
      console.log(JSON.stringify(results.map(r=>r.status==='fulfilled'?'ok':r.reason.code)));await prisma.$disconnect();`;
    const child = () => new Promise((resolve, reject) => {
      const processHandle = spawn(process.execPath, ['--input-type=module', '-e', code], {cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe']});
      let output = '';
      processHandle.stdout.on('data', chunk => { output += chunk; });
      processHandle.on('error', reject);
      processHandle.on('close', exitCode => { if (exitCode) reject(new Error('rate worker failed')); else resolve(JSON.parse(output.trim())); });
    });
    const values = (await Promise.all([child(), child()])).flat();
    assert.equal(values.filter(v => v === 'ok').length, 5);
    assert.equal(values.filter(v => v === 'RATE_LIMITED').length, 5);
  });
  await t.test('school migration package excludes pairing, device secrets and device authorization', async () => {
    const f = await fixture(), d = await activate(f);
    await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.account.id}}, data: {role: 'OWNER'}});
    const {createSchoolMigrationPackage, decryptMigrationPackage} = await import('../services/schoolMigrationService.js');
    const passphrase = randomBytes(32).toString('base64url');
    await assert.rejects(() => createSchoolMigrationPackage({
      managerAccountId: f.account.id, schoolId: f.school.id, confirmationSchoolCode: f.school.code, passphrase,
    }), {code: 'MANAGEMENT_LOGIN_REQUIRED'});
    const pin = '482615';
    const owner = await prisma.account.create({data: {
      provider: 'school-local', providerId: f.school.code + ':owner',
      localUsername: 'owner', localPasswordHash: await bcrypt.hash(pin, 10),
    }});
    accounts.push(owner.id);
    await prisma.schoolMember.create({data: {schoolId: f.school.id, accountId: owner.id, role: 'OWNER'}});
    const login = await generateTokenPair(owner);
    const exported = await withAccountRequest(verifyAccessToken(login.accessToken), () => createSchoolMigrationPackage({
      managerAccountId: owner.id, schoolId: f.school.id, currentPin: pin, passphrase,
    }));
    const plain = JSON.stringify(await decryptMigrationPackage(exported.buffer, passphrase));
    const device = await prisma.npepDevice.findUnique({where: {id: d.deviceId}});
    const pair = await prisma.npepPairing.findUnique({where: {id: d.p.pairingId}});
    for (const forbidden of [d.deviceId, d.body.credentialId, d.body.deviceSecret, d.p.body.pairingSecret, device.secretHash, pair.secretHash]) {
      assert.equal(plain.includes(forbidden), false);
    }
  });
  await t.test('bounded maintenance deletes expired pairing secrets and receipts but preserves current devices', async () => {
    const {cleanupNpep} = await import('../services/npepMaintenanceService.js');
    const f = await fixture(), d = await activate(f), p = await pending();
    // Maintenance uses the database clock. Docker's clock may differ from the
    // host, so expire this fixture in the same clock domain as the SQL predicate.
    const [expired] = await prisma.$queryRaw`UPDATE "NpepPairing"
      SET "expiresAt"=clock_timestamp()-interval '1 second' WHERE id=${p.pairingId}::uuid
      RETURNING "expiresAt" < clock_timestamp() AS expired`;
    assert.equal(expired.expired, true);
    await cleanupNpep(prisma);
    assert.equal((await prisma.npepPairing.findUnique({where: {id: p.pairingId}})).secretHash, null);
    assert.equal((await request('/device/me', {auth: d.auth})).status, 200);
    assert.equal(await prisma.$executeRaw`UPDATE "NpepPairing"
      SET "expiresAt"=clock_timestamp()-interval '2 days' WHERE id=${p.pairingId}::uuid`, 1);
    await cleanupNpep(prisma);
    assert.equal(await prisma.npepPairing.findUnique({where: {id: p.pairingId}}), null);
  });
  await t.test('notification maintenance preserves a snapshot refreshed while its expired row is locked', async () => {
    const {cleanupNpep} = await import('../services/npepMaintenanceService.js');
    const refreshed = await activate(await fixture()), abandoned = await activate(await fixture());
    for (const registration of [refreshed, abandoned]) {
      await prisma.$executeRaw`INSERT INTO "NpepNotificationSnapshot" ("deviceId","snapshotId",fingerprint,items,"expiresAt")
        VALUES (${registration.deviceId}::uuid,${randomUUID()}::uuid,${hash('test snapshot')},'[]'::jsonb,clock_timestamp()-interval '1 second')`;
    }
    const writer = new Client({connectionString: process.env.DATABASE_URL});
    await writer.connect();
    let finished = false, lockWaitObserved = false, failure, cleaning;
    const snapshotId = randomUUID();
    try {
      await writer.query('BEGIN');
      await writer.query(`UPDATE "NpepNotificationSnapshot" SET "snapshotId"=$2,
        "expiresAt"=clock_timestamp()+interval '2 minutes' WHERE "deviceId"=$1`, [refreshed.deviceId, snapshotId]);
      cleaning = cleanupNpep(prisma).then(() => { finished = true; }, error => { finished = true; failure = error; });
      for (let attempt = 0; attempt < 80 && !finished; attempt++) {
        const {rows: [activity]} = await observer.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'
            AND query LIKE 'DELETE FROM "NpepNotificationSnapshot"%') AS blocked`);
        if (activity.blocked) { lockWaitObserved = true; break; }
        await delay(25);
      }
      await writer.query('COMMIT');
    } finally {
      await writer.end();
      await cleaning;
    }
    if (failure) throw failure;
    assert.equal((await prisma.npepNotificationSnapshot.findUnique({where: {deviceId: refreshed.deviceId}}))?.snapshotId,
      snapshotId, 'maintenance must retain the newly issued cursor');
    assert.equal(await prisma.npepNotificationSnapshot.findUnique({where: {deviceId: abandoned.deviceId}}), null);
    assert.equal(lockWaitObserved, false, 'maintenance must skip a busy snapshot row');
  });
  await verifyNoiseScheduleDatabase(t, {fixture, request, prisma, req, activate});
  await verifyScreenPairingDatabase(t, {fixture, request, prisma, req, identity, activate, directory, origin});
  await verifyReplacementPairingDatabase(t, {fixture, request, prisma, req, identity, activate, open, sample});
  await verifyPairingBatchDatabase(t, {fixture, request, prisma, req, identity, activate});
  await t.test('Desktop approval reads the original author and binding, with separate confirmation and reported states', async () => {
    const f = await fixture();
    const rear = await prisma.classroomScreenBinding.create({data: {schoolId: f.school.id,
      administrativeClassId: f.workspace.id, name: '桌面后屏', tokenHash: hash(secret()), createdByAccountId: f.account.id}});
    const front = await activate(f), frontSession = await open(front);
    assert.equal((await request('/device/status', {auth: front.auth, body: sample(frontSession)})).status, 200);
    const p = await pending(), root = `/schools/${f.school.id}`, desktop = root + '/management-connections';
    const catalog = await request(desktop, {auth: f.admin});
    assert.equal(catalog.status, 200);
    assert.equal(catalog.data.term.id, f.term.id);
    assert.equal(catalog.data.screens.find(row => row.id === rear.id).device, null);
    assert.equal(catalog.data.screens.find(row => row.id === f.binding.id).device.id, front.deviceId);
    const resolved = await request(desktop + '/resolve', {auth: f.admin, body: req({userCode: p.userCode})});
    assert.equal(resolved.data.source, 'ADMIN');
    assert.equal(resolved.data.screenBindingId, null);
    const write = body => request(root + `/pairings/${p.pairingId}/approve`, {auth: f.admin, body});
    const envelope = req({screenBindingId: rear.id, expectedBindingRevision: rear.npepBindingRevision, capabilities: ['device.status']});
    assert.equal((await write({...envelope, expectedBindingRevision: rear.npepBindingRevision + 1})).error.code, 'BINDING_CHANGED');
    const approval = await write(envelope);
    assert.equal(approval.status, 200, approval.error?.code);
    const resultPath = desktop + `/pairings/${p.pairingId}/approvals/${envelope.requestId}`;
    const result = () => request(resultPath, {auth: f.admin});
    const approved = (await result()).data;
    assert.equal(approved.state, 'APPROVED');
    assert.equal(approved.reportedAt, null);
    assert.equal(approved.screenBindingId, rear.id);
    const wrong = await fixture();
    await prisma.schoolMember.create({data: {schoolId: f.school.id, accountId: wrong.account.id, role: 'ADMIN'}});
    assert.equal((await request(resultPath, {auth: wrong.admin})).status, 404);
    assert.equal((await request(resultPath.replace(envelope.requestId, randomUUID()), {auth: f.admin})).status, 404);
    const credentials = req({...identity, approvalId: approval.data.approvalId, credentialId: randomUUID(), deviceSecret: secret()});
    const confirmed = await request(`/pairings/${p.pairingId}/confirm`, {auth: p.auth, body: credentials});
    assert.equal(confirmed.status, 201, confirmed.error?.code);
    const withoutReport = (await result()).data;
    assert.equal(withoutReport.state, 'ACTIVATED');
    assert.equal(withoutReport.deviceId, confirmed.data.deviceId);
    assert.equal(withoutReport.reportedAt, null, 'the front screen reported, but it is not this approval');
    const linked = {auth: `npep1.${credentials.credentialId}.${credentials.deviceSecret}`};
    const rearSession = await open(linked);
    assert.equal((await request('/device/status', {auth: linked.auth, body: sample(rearSession)})).status, 200);
    const received = (await result()).data;
    assert.equal(received.bindingCurrent, true);
    assert.equal(received.deviceCurrent, true);
    assert.ok(received.reportedAt);
    await prisma.accountSession.update({where: {id: f.session.id}, data: {revokedAt: new Date()}});
    assert.equal((await result()).status, 401);
  });
  await t.test('Desktop class approval stops when the exact requested binding revision changes', async () => {
    const f = await fixture();
    const created = await request('/pairings/apply', {body: req({...identity, installationId: randomUUID(),
      deviceName: '班级正常接入', appVersion: 'test', pairingSecret: secret(), requestedCapabilities: ['device.status'],
      screenBindingId: f.binding.id})});
    assert.equal(created.status, 201, created.error?.code);
    const root = `/schools/${f.school.id}`;
    const lookup = path => request(root + path, {auth: f.admin, body: req({userCode: created.data.userCode})});
    const original = await lookup('/management-connections/resolve');
    assert.equal(original.data.source, 'CLASS_APPLY');
    assert.equal(original.data.screenBindingId, f.binding.id);
    await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {npepBindingRevision: {increment: 1}}});
    assert.equal((await lookup('/management-connections/resolve')).error.code, 'BINDING_CHANGED');
    assert.equal((await lookup('/pairings/resolve')).status, 200, 'the legacy lookup contract is unchanged');
    const write = await request(root + `/pairings/${created.data.pairingId}/approve`, {auth: f.admin,
      body: req({screenBindingId: f.binding.id, expectedBindingRevision: f.binding.npepBindingRevision + 1, capabilities: ['device.status']})});
    assert.equal(write.error.code, 'BINDING_CHANGED');
    assert.equal((await prisma.npepPairing.findUniqueOrThrow({where: {id: created.data.pairingId}})).state, 'PENDING');
  });
  await verifyNoiseScheduleRuntimeDatabase(t, {fixture,request,prisma,req,activate,open,identity,directory,origin});
  await t.test('external epoch blocks restored authorization rows and explicit recovery revokes them', async () => {
    const f = await fixture(), d = await activate(f);
    const project = process.env.INTEGRATION_COMPOSE_PROJECT;
    const native = process.env.INTEGRATION_NATIVE_POSTGRES === 'true';
    if (!native) assert.match(project || '', /^npclassworks-(?:integration-\d+|npep-n1)$/);
    const container = `${project}-postgres-1`;
    function pgTool(name, args, input) {
      if (native) {
        assert.ok(process.env.NPEP_TEST_PG_BIN, 'native PostgreSQL bin required');
        return spawnSync(join(process.env.NPEP_TEST_PG_BIN, name + (process.platform === 'win32' ? '.exe' : '')),
          ['-h', url.hostname, '-p', url.port, '-U', decodeURIComponent(url.username), '-d', url.pathname.slice(1), ...args],
          {env: {...process.env, PGPASSWORD: decodeURIComponent(url.password)}, input, windowsHide: true, maxBuffer: 32 * 1024 * 1024});
      }
      return spawnSync('docker', ['exec', ...(input ? ['-i'] : []), container, name, '-U', decodeURIComponent(url.username), '-d', url.pathname.slice(1), ...args],
        {input, maxBuffer: 32 * 1024 * 1024});
    }
    // Include every foreign-key child when replacing the device table in this isolated restore.
    const backup = pgTool('pg_dump', ['-Fc', ...['NpepDevice','NpepDeployment','NpepNotificationSnapshot',
      'NpepNotificationExposure','NpepNotificationReceipt','NpepNoiseDevice','NpepNoiseScheduleDevice',
      'NpepSeatingReceipt','NpepStudyDevice','NpepManagedUninstallGrant'].flatMap(table => ['-t', `public."${table}"`])]);
    assert.equal(backup.status, 0, 'isolated pg_dump must succeed');
    const closed = await closeBeforeRestore(gateFile);
    assert.equal((await request('/device/me', {auth: d.auth})).status, 503);
    await prisma.npepDevice.update({where: {id: d.deviceId}, data: {state: 'REVOKED'}});
    const restored = pgTool('pg_restore', ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error'], backup.stdout);
    assert.equal(restored.status, 0, 'isolated pg_restore must succeed: ' + restored.stderr.toString());
    assert.equal((await prisma.npepDevice.findUnique({where: {id: d.deviceId}})).state, 'ACTIVE', 'the dump really restored the old active credential');
    await writeFile(gateFile, JSON.stringify({...closed, enabled: true}));
    assert.equal((await request('/device/me', {auth: d.auth})).status, 503);
    await writeFile(gateFile, JSON.stringify(closed));
    await activateDeployment(prisma, gateFile);
    assert.equal((await request('/info')).status, 200);
    assert.equal((await request('/device/me', {auth: d.auth})).status, 401);
    assert.equal((await prisma.npepDevice.findUnique({where: {id: d.deviceId}})).state, 'INVALIDATED');
    assert.equal(JSON.parse(await readFile(gateFile, 'utf8')).enabled, true);
  });
});
