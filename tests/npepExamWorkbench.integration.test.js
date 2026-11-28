import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, randomBytes} from 'node:crypto';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Real NPEP HTTP + PostgreSQL. The workbench reads receipts that the console
// (or the old page) already lost: every read below is a pure read-back of an
// operation that was created through the 0.4 / 0.5 management routes.
//
// Contract under test (all responses use the standard NPEP envelope):
//  0.4 GET /schools/:schoolId/devices/:id/runtime-operations/receipts/:requestId
//  0.5 GET /schools/:schoolId/devices/:id/exam-plans/receipts/:requestId
//  0.5 GET /schools/:schoolId/devices/:id/exam-plans/:operationId/start/receipts/:requestId
//  0.5 GET /schools/:schoolId/devices/:id/exam-plans/:operationId
//
// Receipt reads are bound to the admin session that sent the original request.
// A different session of the same account, another device, another school or an
// unknown request id all read as 404 - a lost response never widens access.
//
// Nothing in this file prints plan bytes, device secrets or account tokens.

test('exam workbench receipts over real HTTP/PostgreSQL', {skip: process.env.RUN_DATABASE_TESTS !== 'true', timeout: 180000}, async t => {
    const url = new URL(process.env.DATABASE_URL);
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
    assert.match(url.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
    const [{prisma}, {default: express}, {createNpepRouter}, {generateAccessToken}, {activateDeployment}, {readDeployment}] = await Promise.all([
        import('../utils/prisma.js'), import('express'), import('../routes/v2/npep.js'), import('../utils/tokenManager.js'),
        import('../scripts/npep-deployment.js'), import('../domain/npep/deployment.js'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'npep-exam-workbench-'));
    const gateFile = join(directory, 'deployment.json');
    const identity = {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()};
    await writeFile(gateFile, JSON.stringify({enabled: false, ...identity}));
    await activateDeployment(prisma, gateFile);
    const deployment = () => readDeployment({NPEP_ENABLED: 'true', NPEP_DEPLOYMENT_FILE: gateFile});
    const app = express();
    app.use('/api/v2/npep', createNpepRouter({deployment, rateLimits: false}));
    const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    const origin = `http://127.0.0.1:${server.address().port}/api/v2/npep`;
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); });

    async function request(path, {body, auth, version = '0.1', method} = {}) {
        const verb = method ?? (body === undefined ? 'GET' : 'POST');
        const response = await fetch(origin + path, {method: verb, signal: AbortSignal.timeout(15000),
            headers: {'Content-Type': 'application/json', 'X-NPEP-Version': version,
                ...(verb === 'GET' ? {'X-Request-Id': randomUUID()} : {}),
                ...(auth ? {Authorization: `Bearer ${auth}`} : {})},
            ...(verb === 'POST' ? {body: JSON.stringify(body)} : {})});
        const result = await response.json();
        assert.equal(response.headers.get('cache-control'), 'no-store');
        return {status: response.status, data: result.data, error: result.error, protocolVersion: result.protocolVersion};
    }
    function ok(response, label) {
        assert.ok(response.status >= 200 && response.status < 300, `${label}: ${response.status} ${JSON.stringify(response.error)}`);
        assert.ok(response.data, `${label}: missing data envelope`);
        return response.data;
    }
    function missing(response, label) {
        assert.equal(response.status, 404, `${label}: ${response.status} ${response.error?.code || ''}`);
        assert.equal(response.error?.code, 'NOT_FOUND', label);
    }
    const exam = (path, options = {}) => request(path, {version: '0.5', ...options});
    const runtime = (path, options = {}) => request(path, {version: '0.4', ...options});
    const secrets = () => randomBytes(32).toString('base64url');
    const planBytes = () => Buffer.from(JSON.stringify({examName: '期中考试'})).toString('base64');

    async function fixture() {
        const school = await prisma.school.create({data: {code: `EXAM-${randomUUID()}`, name: '考试模式隔离学校'}});
        const account = await prisma.account.create({data: {provider: 'npep-test', providerId: randomUUID(), name: '考试管理员'}});
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: 'ADMIN'}});
        const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: account.id,
            refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 3600000)}});
        const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '测试学期', academicYear: 2099, semester: 1, status: 'ACTIVE'}});
        const workspace = await prisma.workspace.create({data: {termId: term.id, name: '测试班', code: `EX${randomUUID().slice(0, 6)}`, type: 'ADMIN_CLASS'}});
        const binding = await prisma.classroomScreenBinding.create({data: {schoolId: school.id, administrativeClassId: workspace.id,
            name: `大屏${randomUUID().slice(0, 4)}`, tokenHash: randomBytes(32).toString('hex'), createdByAccountId: account.id}});
        return {school, account, session, term, workspace, binding, admin: generateAccessToken(account, session.id)};
    }
    async function newAdminSession(f) {
        const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: f.account.id,
            refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 3600000)}});
        return {session, token: generateAccessToken(f.account, session.id)};
    }
    await t.test('receipt reads are bound to the admin session, device and school', async () => {
        const f = await fixture();
        const d = await openDevice(f);
        f.examStatus = await reportExamStatus(f, d, 1);
        const createRequestId = randomUUID();
        const created = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans`, {auth: f.admin,
            body: createPlanBody(f, d, createRequestId)}), 'plan created');
        assert.equal(created.state, 'QUEUED');
        assert.equal(created.dataBase64, null, 'plan bytes never leave the server');

        const receiptPath = `/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/receipts/${createRequestId}`;
        const read = ok(await exam(receiptPath, {auth: f.admin}), 'create receipt');
        assert.equal(read.operationId, created.operationId);
        assert.equal(read.requestId, createRequestId);
        assert.equal(read.dataBase64, null);
        assert.equal(read.sha256, created.sha256);

        const other = await newAdminSession(f);
        missing(await exam(receiptPath, {auth: other.token}), 'same account, other session');
        const wrongVersion = await exam(receiptPath, {auth: f.admin, version: '0.4'});
        assert.equal(wrongVersion.status, 426, 'the workbench routes are 0.5 only');
        assert.equal(wrongVersion.error.code, 'PROTOCOL_UNSUPPORTED');
        missing(await exam(`/schools/${f.school.id}/devices/${randomUUID()}/exam-plans/receipts/${createRequestId}`, {auth: f.admin}), 'unknown device');
        missing(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/receipts/${randomUUID()}`, {auth: f.admin}), 'unknown request id');

        const other2 = await fixture();
        missing(await exam(`/schools/${other2.school.id}/devices/${d.deviceId}/exam-plans/receipts/${createRequestId}`, {auth: other2.admin}), 'cross school');
        assert.equal((await exam(receiptPath, {})).status, 401, 'no bearer token');
    });

    await t.test('a start receipt belongs to the exact start request', async () => {
        const f = await fixture();
        const d = await openDevice(f);
        const prepared = await preparePlan(f, d);
        const startRequestId = randomUUID();
        const started = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start`,
            {auth: f.admin, body: {requestId: startRequestId, preparationId: prepared.summary.preparationId, sha256: prepared.sha256}}), 'start requested');
        assert.equal(started.state, 'START_REQUESTED');

        // Retrying the same start request is idempotent: no second transition.
        const retried = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start`,
            {auth: f.admin, body: {requestId: startRequestId, preparationId: prepared.summary.preparationId, sha256: prepared.sha256}}), 'start retried');
        assert.equal(retried.state, 'START_REQUESTED');

        // Reusing the start request id with a different payload is not a retry.
        const reused = await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start`,
            {auth: f.admin, body: {requestId: startRequestId, preparationId: prepared.summary.preparationId, sha256: 'f'.repeat(64)}});
        assert.equal(reused.status, 409);
        assert.equal(reused.error.code, 'IDEMPOTENCY_CONFLICT');

        const startReceiptPath = `/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start/receipts/${startRequestId}`;
        const waiting = ok(await exam(startReceiptPath, {auth: f.admin}), 'start receipt before grant');
        assert.equal(waiting.state, 'START_REQUESTED');
        assert.equal(waiting.grant, null, 'a start receipt before the grant carries no authority');

        const grantRequestId = randomUUID();
        const grant = ok(await request(`/device/exam-plans/${prepared.operationId}/grant`, {auth: d.auth, version: '0.5',
            body: {requestId: grantRequestId, context: d.context}}), 'grant');
        const grantAgain = ok(await request(`/device/exam-plans/${prepared.operationId}/grant`, {auth: d.auth, version: '0.5',
            body: {requestId: randomUUID(), context: d.context}}), 'grant retried');
        assert.equal(grantAgain.grant.grantId, grant.grant.grantId, 'a repeated grant never mints a second grant id');

        // The device lost the response to its start result and retries it: the
        // server accepts the retry and the admin reads the same terminal state.
        const startedResult = {requestId: randomUUID(), context: d.context, stage: 'start', state: 'STARTED', summary: null,
            sessionId: 'player-1', reasonCode: null, grantId: grant.grant.grantId};
        ok(await request(`/device/exam-plans/${prepared.operationId}/result`, {auth: d.auth, version: '0.5', body: startedResult}), 'start result');
        ok(await request(`/device/exam-plans/${prepared.operationId}/result`, {auth: d.auth, version: '0.5',
            body: {...startedResult, requestId: randomUUID()}}), 'start result retried');

        const done = ok(await exam(startReceiptPath, {auth: f.admin}), 'start receipt after result');
        assert.equal(done.state, 'STARTED');
        assert.equal(done.dataBase64, null);
        assert.equal(done.summary.examName, prepared.summary.examName);

        missing(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start/receipts/${randomUUID()}`, {auth: f.admin}), 'unknown start request');
        const other = await newAdminSession(f);
        missing(await exam(startReceiptPath, {auth: other.token}), 'start receipt from another session');

        const detail = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}`, {auth: f.admin}), 'detail');
        assert.equal(detail.operationId, prepared.operationId);
        assert.deepEqual(detail.summary, prepared.summary, 'detail keeps the confirmed summary');
        assert.equal(detail.state, 'STARTED');
        ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}`, {auth: other.token}), 'another session may read the detail');
        missing(await exam(`/schools/${f.school.id}/devices/${randomUUID()}/exam-plans/${prepared.operationId}`, {auth: f.admin}), 'detail of an unknown device');
        missing(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${randomUUID()}`, {auth: f.admin}), 'unknown operation');
    });

    await t.test('two screens never read each other receipts', async () => {
        const f = await fixture();
        const front = await openDevice(f);
        const back = await openDevice(f);
        await reportExamStatus(f, front, 1);
        await reportExamStatus(f, back, 1);
        const frontRequest = randomUUID();
        const frontPlan = ok(await exam(`/schools/${f.school.id}/devices/${front.deviceId}/exam-plans`, {auth: f.admin,
            body: createPlanBody(f, front, frontRequest)}), 'front plan');
        const backPlan = ok(await exam(`/schools/${f.school.id}/devices/${back.deviceId}/exam-plans`, {auth: f.admin,
            body: createPlanBody(f, back, randomUUID())}), 'back plan');
        assert.notEqual(frontPlan.operationId, backPlan.operationId);

        missing(await exam(`/schools/${f.school.id}/devices/${back.deviceId}/exam-plans/receipts/${frontRequest}`, {auth: f.admin}), 'front receipt on the back path');
        missing(await exam(`/schools/${f.school.id}/devices/${back.deviceId}/exam-plans/${frontPlan.operationId}`, {auth: f.admin}), 'front operation on the back path');
        const own = ok(await exam(`/schools/${f.school.id}/devices/${front.deviceId}/exam-plans/receipts/${frontRequest}`, {auth: f.admin}), 'front receipt');
        assert.equal(own.operationId, frontPlan.operationId);
    });

    await t.test('an old page start leaves a readable detail but no foreign receipt', async () => {
        const f = await fixture();
        const d = await openDevice(f);
        const prepared = await preparePlan(f, d);
        const old = await newAdminSession(f);
        const startRequestId = randomUUID();
        ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start`, {auth: old.token,
            body: {requestId: startRequestId, preparationId: prepared.summary.preparationId, sha256: prepared.sha256}}), 'old page started');
        const grant = ok(await request(`/device/exam-plans/${prepared.operationId}/grant`, {auth: d.auth, version: '0.5',
            body: {requestId: randomUUID(), context: d.context}}), 'grant');
        ok(await request(`/device/exam-plans/${prepared.operationId}/result`, {auth: d.auth, version: '0.5',
            body: {requestId: randomUUID(), context: d.context, stage: 'start', state: 'STARTED', summary: null,
                sessionId: 'player-1', reasonCode: null, grantId: grant.grant.grantId}}), 'started');

        // The new console session did not send the start, so the start receipt is
        // not its to read; the operation detail is, which is what it needs to
        // confirm that the room is already running this plan.
        missing(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start/receipts/${startRequestId}`, {auth: f.admin}), 'foreign start receipt');
        const detail = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}`, {auth: f.admin}), 'detail for the new session');
        assert.equal(detail.state, 'STARTED');
        assert.equal(detail.summary.preparationId, prepared.summary.preparationId);
        const cancel = await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/cancel`, {auth: f.admin,
            body: {requestId: randomUUID()}});
        assert.equal(cancel.status, 409);
        assert.equal(cancel.error.code, 'START_ALREADY_AUTHORIZED');
    });

    await t.test('a new host observation retires an unconfirmed grant without inventing success', async () => {
        const f = await fixture();
        const d = await openDevice(f);
        const prepared = await preparePlan(f, d);
        ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start`, {auth: f.admin,
            body: {requestId: randomUUID(), preparationId: prepared.summary.preparationId, sha256: prepared.sha256}}), 'start');
        ok(await request(`/device/exam-plans/${prepared.operationId}/grant`, {auth: d.auth, version: '0.5',
            body: {requestId: randomUUID(), context: d.context}}), 'grant');

        // The screen reconnects as a new run/epoch before reporting the start
        // result. The old grant is retired as UNKNOWN instead of becoming success.
        const reopened = await reopenDevice(d, d.context.statusEpoch);
        await reportExamStatus(f, reopened, 1);
        const detail = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}`, {auth: f.admin}), 'detail after new host');
        assert.equal(detail.state, 'UNKNOWN');
        assert.equal(detail.reasonCode, 'UNKNOWN_RESULT');
        assert.equal(detail.dataBase64, null);
        assert.equal((await request('/device/exam-plans', {auth: reopened.auth, version: '0.5'})).data.item, null, 'nothing pending on the new run');
    });

    await t.test('an offline observation blocks new plans instead of reusing a stale plan', async () => {
        const f = await fixture();
        const d = await openDevice(f);
        const plan = await reportExamStatus(f, d, 1);
        const row = await prisma.npepExamPlanDevice.findUnique({where: {deviceId: d.deviceId}});
        const stale = {...row.data, receivedAt: new Date(Date.now() - 60000).toISOString()};
        await prisma.$executeRaw`UPDATE "NpepExamPlanDevice" SET data=${JSON.stringify(stale)}::jsonb WHERE "deviceId"=${d.deviceId}::uuid`;
        const attempted = await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans`, {auth: f.admin, body: createPlanBody(f, d, randomUUID(), plan)});
        assert.equal(attempted.status, 409);
        assert.equal(attempted.error.code, 'DEVICE_OFFLINE');
        const management = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans`, {auth: f.admin}), 'management');
        assert.equal(management.online, false);
    });

    await t.test('a future observation is not treated as fresh', async () => {
        const f = await fixture();
        const d = await openDevice(f);
        const plan = await reportExamStatus(f, d, 1);
        // A clock that runs ahead must not buy freshness: the age is negative.
        const row = await prisma.npepExamPlanDevice.findUnique({where: {deviceId: d.deviceId}});
        const ahead = {...row.data, receivedAt: new Date(Date.now() + 60000).toISOString()};
        await prisma.$executeRaw`UPDATE "NpepExamPlanDevice" SET data=${JSON.stringify(ahead)}::jsonb WHERE "deviceId"=${d.deviceId}::uuid`;
        const management = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans`, {auth: f.admin}), 'management');
        assert.equal(management.online, false);
        const attempted = await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans`, {auth: f.admin, body: createPlanBody(f, d, randomUUID(), plan)});
        assert.equal(attempted.status, 409);
        assert.equal(attempted.error.code, 'DEVICE_OFFLINE');
    });

    await t.test('an active player blocks starting the plan', async () => {
        const f = await fixture();
        const d = await openDevice(f);
        const prepared = await preparePlan(f, d);
        const consentId = f.examStatus.consentId;
        const busy = statusOf(f, consentId, prepared.summary.preparationId, f.examStatus.revision);
        busy.player = {known: true, sessions: [{id: randomUUID(), state: 'ready', examName: '期中考试'}], lastSession: null};
        await reportExamStatus(f, d, 3, busy);
        const blocked = await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}/start`, {auth: f.admin,
            body: {requestId: randomUUID(), preparationId: prepared.summary.preparationId, sha256: prepared.sha256}});
        assert.equal(blocked.status, 409);
        assert.equal(blocked.error.code, 'PLAYER_BUSY');
        const detail = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans/${prepared.operationId}`, {auth: f.admin}), 'detail');
        assert.equal(detail.state, 'PREPARED', 'a refused start leaves the plan untouched');
        assert.equal(detail.grant ?? null, null);
    });

    await t.test('a coalesced runtime request reads back through its own receipt', async () => {
        const f = await fixture();
        const d = await openDevice(f);
        await reportRuntimePolicy(f, d);
        await reportRuntimeStatus(f, d, 1);
        const first = randomUUID();
        const created = ok(await runtime(`/schools/${f.school.id}/devices/${d.deviceId}/runtime-operations`, {auth: f.admin,
            body: runtimeCreateBody(f, d, first)}), 'runtime operation created');
        const second = randomUUID();
        const merged = ok(await runtime(`/schools/${f.school.id}/devices/${d.deviceId}/runtime-operations`, {auth: f.admin,
            body: runtimeCreateBody(f, d, second)}), 'runtime operation merged');
        assert.equal(merged.operationId, created.operationId);

        const receiptPath = requestId => `/schools/${f.school.id}/devices/${d.deviceId}/runtime-operations/receipts/${requestId}`;
        const direct = ok(await runtime(receiptPath(first), {auth: f.admin}), 'direct receipt');
        assert.equal(direct.operationId, created.operationId);
        const alias = ok(await runtime(receiptPath(second), {auth: f.admin}), 'alias receipt');
        assert.equal(alias.operationId, created.operationId);
        assert.equal(alias.requestId, first, 'an alias reads back the execution it was merged into');

        const other = await newAdminSession(f);
        missing(await runtime(receiptPath(second), {auth: other.token}), 'alias from another session');
        missing(await runtime(`/schools/${f.school.id}/devices/${randomUUID()}/runtime-operations/receipts/${first}`, {auth: f.admin}), 'alias on another device');
        missing(await runtime(receiptPath(randomUUID()), {auth: f.admin}), 'unknown request id');
        const other2 = await fixture();
        missing(await runtime(`/schools/${other2.school.id}/devices/${d.deviceId}/runtime-operations/receipts/${first}`, {auth: other2.admin}), 'alias across schools');
    });

    // ---- fixtures -------------------------------------------------------

    async function openDevice(f, {credentialId, deviceSecret, bindingId, epoch = 0} = {}) {
        // One ACTIVE device per binding: every fresh screen gets its own binding.
        const binding = bindingId ? {id: bindingId} : await prisma.classroomScreenBinding.create({data: {
            schoolId: f.school.id, administrativeClassId: f.workspace.id, name: `大屏${randomUUID().slice(0, 4)}`,
            tokenHash: randomBytes(32).toString('hex'), createdByAccountId: f.account.id}});
        const pairingSecret = secrets();
        const created = await request('/pairings', {version: '0.1', body: {requestId: randomUUID(), ...identity,
            installationId: randomUUID(), deviceName: 'NPEduTools考试', appVersion: 'test', pairingSecret,
            requestedCapabilities: ['device.status']}});
        const pairingData = ok(created, 'pairing');
        const approval = ok(await request(`/schools/${f.school.id}/pairings/${pairingData.pairingId}/approve`, {version: '0.1', auth: f.admin,
            body: {requestId: randomUUID(), screenBindingId: binding.id, capabilities: ['device.status']}}), 'approval');
        const credential = credentialId ?? randomUUID();
        const secret = deviceSecret ?? secrets();
        const registration = ok(await request(`/pairings/${pairingData.pairingId}/confirm`, {version: '0.1',
            auth: `npepp1.${pairingData.pairingId}.${pairingSecret}`,
            body: {requestId: randomUUID(), ...identity, approvalId: approval.approvalId, credentialId: credential, deviceSecret: secret}}), 'activation');
        const auth = `npep1.${credential}.${secret}`;
        const opened = ok(await request('/device/sessions', {version: '0.1', auth,
            body: {requestId: randomUUID(), ...identity, runId: randomUUID(), expectedStatusEpoch: epoch}}), 'session');
        const context = {identity: {serverInstanceId: identity.serverInstanceId, deploymentEpoch: identity.deploymentEpoch,
            deviceId: registration.deviceId, bindingRevision: registration.bindingRevision, credentialGeneration: 1},
            runId: opened.runId, sessionId: opened.sessionId, statusEpoch: opened.statusEpoch, controlEpoch: randomUUID()};
        return {deviceId: registration.deviceId, bindingRevision: registration.bindingRevision, bindingId: binding.id,
            auth, context, credentialId: credential, deviceSecret: secret, sessionId: opened.sessionId};
    }
    // A new host reuses the screen credential but opens a fresh session, which
    // bumps the status epoch. That is what makes an old grant unreachable.
    async function reopenDevice(d, epoch) {
        const runId = randomUUID();
        const opened = ok(await request('/device/sessions', {version: '0.1', auth: d.auth,
            body: {requestId: randomUUID(), ...identity, runId, expectedStatusEpoch: epoch}}), 'reopened session');
        return {...d, sessionId: opened.sessionId, context: {...d.context, identity: {...d.context.identity, credentialGeneration: 1},
            runId, sessionId: opened.sessionId, statusEpoch: opened.statusEpoch, controlEpoch: randomUUID()}};
    }
    function statusOf(f, consentId, preparedId = null, revision = 1) {
        return {enabled: true, consentId, policyRevision: 1, revision, available: true, blockReason: null,
            player: {known: true, sessions: [], lastSession: null}, preparedId};
    }
    async function reportExamStatus(f, d, sequence, status) {
        const current = status ?? statusOf(f, f.statusConsentId ??= randomUUID(), null, sequence);
        const reported = await request('/device/exam-plan-status', {version: '0.5', auth: d.auth,
            body: {requestId: randomUUID(), context: d.context, sequence, status: current}});
        ok(reported, 'exam status');
        d.examStatus = current;
        f.examStatus = current;
        return current;
    }
    function createPlanBody(f, d, requestId, status) {
        const value = status ?? d.examStatus ?? f.examStatus;
        return {requestId, context: d.context, consentId: value.consentId, policyRevision: value.policyRevision,
            revision: value.revision, fileName: '期中考试.json', dataBase64: planBytes()};
    }
    async function preparePlan(f, d) {
        const status = await reportExamStatus(f, d, 1);
        f.examStatus = status;
        const created = ok(await exam(`/schools/${f.school.id}/devices/${d.deviceId}/exam-plans`, {auth: f.admin,
            body: createPlanBody(f, d, randomUUID(), status)}), 'plan created');
        const summary = {preparationId: randomUUID(), sha256: created.sha256, examName: '期中考试', message: '',
            exams: [{name: '语文', start: '2026-11-23T09:00:00+08:00', end: '2026-11-23T11:00:00+08:00', alertTime: 15}]};
        ok(await request(`/device/exam-plans/${created.operationId}/result`, {version: '0.5', auth: d.auth,
            body: {requestId: randomUUID(), context: d.context, stage: 'prepare', state: 'PREPARED', summary,
                sessionId: null, reasonCode: null, grantId: null}}), 'prepare result');
        // The device keeps the plan revision it created the plan with; the
        // preparation id rides on its own field of the status report.
        const prepared = await reportExamStatus(f, d, 2, statusOf(f, status.consentId, summary.preparationId, status.revision));
        f.examStatus = prepared;
        return {operationId: created.operationId, sha256: created.sha256, summary};
    }
    function runtimeCreateBody(f, d, requestId) {
        return {requestId, target: 'EXAM', scope: 'EXAM_MODE', expectedRuntimeRevision: 0, expectedModeRevision: 0,
            expectedConfigurationRevision: 0, consentId: f.runtimeConsentId, policyRevision: 1, controlEpoch: d.context.controlEpoch};
    }
    async function reportRuntimePolicy(f, d) {
        f.runtimeConsentId = randomUUID();
        ok(await request('/device/runtime-control-policy', {version: '0.4', auth: d.auth,
            body: {requestId: randomUUID(), context: d.context,
                policy: {consentId: f.runtimeConsentId, policyRevision: 1, enabled: true, supported: true,
                    pairedExamControl: true, remoteDailyControl: true}}}), 'runtime policy');
    }
    async function reportRuntimeStatus(f, d, sequence) {
        ok(await request('/device/runtime-status', {version: '0.4', auth: d.auth,
            body: {requestId: randomUUID(), context: d.context, sequence, sampleAgeMs: 0,
                status: {runtimeMode: 'EXAM', runtimePhase: 'IDLE', runtimeRevision: 0, modeRevision: 0,
                    configurationRevision: 0, consentId: f.runtimeConsentId, policyRevision: 1, remoteExamPause: false,
                    recording: 'IDLE', desktop: 'INTERACTIVE', noticeOpen: false, operationId: null,
                    observedAt: new Date().toISOString()}}}), 'runtime status');
    }
});
