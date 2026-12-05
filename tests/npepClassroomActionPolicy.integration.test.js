import assert from 'node:assert/strict';
import test from 'node:test';
import {randomBytes, randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import express from 'express';
import {createNpepRouter} from '../routes/v2/npep.js';
import {generateAccessToken} from '../utils/tokenManager.js';
import {secretHash} from '../domain/npep/wire.js';

const HOUR = 3600000;
const choice = (mode, factor = null) => ({mode, factor});
const rules = (stopScheduledMonitoring, exitBackground) => ({stopScheduledMonitoring, exitBackground});
const hex = () => randomBytes(32).toString('hex');
const schoolPolicy = 'classroom-action-policy';

test('classroom policies through HTTP and PostgreSQL keep original scope, keys and screen receipts independent',
  {skip: process.env.RUN_DATABASE_TESTS !== 'true', timeout: 120000}, async t => {
    const url = new URL(process.env.DATABASE_URL);
    assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
    assert.match(url.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
    const {prisma} = await import('../utils/prisma.js');
    const deployment = await prisma.npepDeployment.upsert({where: {id: 'current'}, update: {},
      create: {id: 'current', serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()}});
    const identity = {serverInstanceId: deployment.serverInstanceId, deploymentEpoch: deployment.deploymentEpoch};
    const app = express();
    app.use('/api/v2/npep', createNpepRouter({client: prisma, deployment: () => identity, rateLimits: false, diagnosticLog: () => {}}));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); });
    async function request(path, auth, body, version = '0.16', actionSchema = 1, website = false) {
      const requestId = body?.requestId ?? randomUUID();
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v2/npep${path}`, {
        method: body ? 'POST' : 'GET', headers: {'Content-Type': 'application/json', 'X-NPEP-Version': version,
          'X-Request-Id': requestId, Authorization: `Bearer ${auth}`,
          ...(actionSchema > 1 ? {'X-NPEP-Classroom-Action-Policy': '2'} : {}),
          ...(actionSchema >= 3 ? {'X-NPEP-Classroom-Action-Inheritance': '1'} : {}),
          ...(actionSchema >= 4 ? {'X-NPEP-Manual-Study-Policy': '1'} : {}),
          ...(actionSchema >= 5 ? {'X-NPEP-Manual-Recording-Policy': '1'} : {}),
          ...(actionSchema >= 6 ? {'X-NPEP-Managed-Uninstall-Policy': '1'} : {}),
          ...(actionSchema >= 7 ? {'X-NPEP-Study-Banjian-Policy': '1'} : {}),
          ...(website ? {'X-NPEP-Website-Policy': '1'} : {}),
          ...(website >= 2 ? {'X-NPEP-Website-Policy-Automation': '1'} : {}),
          ...(website === 3 ? {'X-NPEP-Website-Policy-Timing': '1'} : {})},
        ...(body ? {body: JSON.stringify(body)} : {}), signal: AbortSignal.timeout(10000),
      });
      const envelope = await response.json();
      assert.equal(envelope.requestId, requestId);
      assert.equal(envelope.protocolVersion, version);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return {status: response.status, ...envelope};
    }
    const makeSchool = name => prisma.school.create({data: {name, code: randomUUID()}});
    async function session(schoolId, role) {
      const account = await prisma.account.create({data: {provider: 'fixture', providerId: randomUUID()}});
      await prisma.schoolMember.create({data: {schoolId, accountId: account.id, role}});
      const row = await prisma.accountSession.create({data: {id: randomUUID(), accountId: account.id,
        refreshTokenHash: hex(), expiresAt: new Date(Date.now() + HOUR)}});
      return {account, id: row.id, token: generateAccessToken(account, row.id)};
    }
    const school = await makeSchool('真实隔离学校'), other = await makeSchool('同名的其他学校');
    const owner = await session(school.id, 'OWNER'), admin = await session(school.id, 'ADMIN'), teacher = await session(school.id, 'VIEWER');
    const otherAdmin = await session(other.id, 'ADMIN');
    const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '当前学期', academicYear: 2099, semester: 1, status: 'ACTIVE'}});
    const grade = await prisma.grade.create({data: {termId: term.id, name: '高二', code: 'G2'}});
    const room = async (name, code) => prisma.workspace.create({data: {termId: term.id, gradeId: grade.id, type: 'ADMIN_CLASS', name, code}});
    const seven = await room('七班', '07'), eight = await room('八班', '08');
    async function device(room, title, scope = {school, owner}) {
      const binding = await prisma.classroomScreenBinding.create({data: {schoolId: scope.school.id, administrativeClassId: room.id,
        name: title, tokenHash: hex(), createdByAccountId: scope.owner.account.id}});
      const secret = randomBytes(32).toString('base64url');
      const row = await prisma.npepDevice.create({data: {...identity, id: randomUUID(), installationId: randomUUID(), credentialId: randomUUID(),
        schoolId: scope.school.id, administrativeClassId: room.id, screenBindingId: binding.id, bindingRevision: binding.npepBindingRevision,
        deviceName: `${title} NPEduTools`, secretHash: secretHash(secret), credentialExpiresAt: new Date(Date.now() + HOUR)}});
      const bearer = `npep1.${row.credentialId}.${secret}`;
      const runId = randomUUID();
      const opened = await request('/device/sessions', bearer, {requestId: randomUUID(), ...identity, runId, expectedStatusEpoch: 0}, '0.1');
      assert.equal(opened.status, 201, JSON.stringify(opened.error));
      return {row, binding, bearer, context: {identity: {...identity, deviceId: row.id, bindingRevision: row.bindingRevision, credentialGeneration: 1},
        runId, sessionId: opened.data.sessionId, statusEpoch: opened.data.statusEpoch}};
    }
    const front = await device(seven, '七班前屏'), rear = await device(seven, '七班后屏'), neighbor = await device(eight, '八班前屏');
    const path = `/schools/${school.id}/${schoolPolicy}`;
    const scopeUrl = (kind, id) => `${path}/scope/${term.id}/${kind}/${id}`;
    const change = (scopeKind, scopeId, operation, {actions = null, usbKey = null, keyId = null} = {}) =>
      ({termId: term.id, scopeKind, scopeId, operation, actions, usbKey, keyId});
    const key = (label, mediaHash = hex()) => ({keyId: randomUUID(), label, mediaHash, secretHash: hex()});
    const preview = (draft, who = owner) => request(`${path}/preview`, who.token, {requestId: randomUUID(), change: draft});
    const apply = (draft, expectedVersion, who = owner, requestId = randomUUID()) => request(path, who.token, {requestId, change: draft, expectedVersion});
    const getPolicy = async (d, actionSchema = 1) => {
      const result = await request('/device/school-management', d.bearer, undefined, '0.16', actionSchema);
      assert.equal(result.status, 200, JSON.stringify(result.error));
      assert.equal(result.data.identity.deviceId, d.row.id);
      return result.data.actionPolicy;
    };
    const done = async (draft, who = owner) => {
      const shown = await preview(draft, who);
      assert.equal(shown.status, 200, JSON.stringify(shown.error));
      assert.equal(shown.data.canApply, true);
      const saved = await apply(draft, shown.data.version, who);
      assert.equal(saved.status, 200, JSON.stringify(saved.error));
      return {preview: shown.data, receipt: saved.data};
    };
    const observe = (device, sequence, actionPolicyReceipt) => request('/device/school-management/receipt', device.bearer,
      {requestId: randomUUID(), context: device.context, sequence, microphones: [], cameras: [], unlocked: false,
        appliedRevision: 0, credentialRevision: 0, selectedMicrophoneId: null, selectedCameraId: null, error: null,
        ...(actionPolicyReceipt === undefined ? {} : {actionPolicyReceipt})});
    await t.test('study Banjian rules apply independently, with scoped v7 receipts and legacy readers unchanged', async () => {
      const school = await makeSchool('自习班笺专项学校');
      const owner = await session(school.id, 'OWNER');
      const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '专项学期',
        academicYear: 2099, semester: 1, status: 'ACTIVE'}});
      const grade = await prisma.grade.create({data: {termId: term.id, name: '专项年级', code: 'BANJIAN'}});
      const room = (name, code) => prisma.workspace.create({data: {termId: term.id, gradeId: grade.id,
        type: 'ADMIN_CLASS', name, code}});
      const first = await room('专项一班', '01'), second = await room('专项二班', '02');
      const front = await device(first, '专项前屏', {school, owner});
      const neighbor = await device(second, '隔壁前屏', {school, owner});
      const schoolPath = `/schools/${school.id}`;
      const policyPath = `${schoolPath}/${schoolPolicy}`;
      const roomPath = `${policyPath}/scope/${term.id}/CLASS/${first.id}`;
      const devicePath = '/device/school-management';
      const adminCall = (route, body, schema = 7) => request(route, owner.token, body, '0.16', schema);
      const unset = {stopScheduledMonitoring: null, exitBackground: null, switchClassroomMode: null,
        startManualStudy: null, startManualRecording: null, uninstallTools: null};
      const draft = (scopeKind, scopeId) => ({termId: term.id, scopeKind, scopeId, operation: 'SET_POLICY',
        actions: null, usbKey: null, keyId: null});
      const gradeDraft = rule => ({...draft('GRADE', grade.id), actions: rule && {...unset, openStudyBanjian: rule}});
      const classDraft = override => ({...draft('CLASS', first.id), classActionOverrides: {...unset, openStudyBanjian: override}});
      const preview = (change, schema) => adminCall(`${policyPath}/preview`, {requestId: randomUUID(), change}, schema);
      async function publish(change, expectedClasses) {
        const previewed = await preview(change);
        assert.equal(previewed.status, 200, JSON.stringify(previewed.error));
        assert.equal(previewed.data.canApply, true, JSON.stringify(previewed.data.issues));
        const command = {requestId: randomUUID(), change, expectedVersion: previewed.data.version};
        const saved = await adminCall(policyPath, command);
        assert.equal(saved.status, 200, JSON.stringify(saved.error));
        assert.equal(saved.data.changedClasses, expectedClasses);
        assert.deepEqual((await adminCall(policyPath, command)).data, saved.data);
        return saved.data;
      }
      const ack = ({schemaVersion, revision, policyId}) => ({schemaVersion, revision, policyId, error: null});
      const readFrame = async (target = front, schema = 7) => {
        const reply = await request(devicePath, target.bearer, undefined, '0.16', schema);
        assert.equal(reply.status, 200, JSON.stringify(reply.error));
        return reply.data;
      };
      const readDevice = async (target = front, schema = 7) => (await readFrame(target, schema)).actionPolicy;

      assert.equal((await adminCall(policyPath)).data.supportsStudyBanjianPolicy, true);
      const passwordDraft = classDraft({rule: choice('VERIFY', 'CLASS_PASSWORD')});
      const invalid = await preview(passwordDraft);
      assert.equal(invalid.data.canApply, false);
      assert.deepEqual(invalid.data.issues.map(issue => issue.action), ['openStudyBanjian']);
      const management = `${schoolPath}/class-management/${front.binding.id}`;
      const credential = (await adminCall(management)).data;
      const fixturePassword = randomBytes(24).toString('base64url');
      assert.equal((await adminCall(management, {requestId: randomUUID(), expectedRevision: credential.revision,
        enabled: false, secret: fixturePassword})).status, 200);
      const legacy = await readDevice(front, 5), defaultFrame = await readFrame();
      const defaultPolicy = defaultFrame.actionPolicy;
      assert.equal(defaultPolicy.schemaVersion, 7);
      assert.equal(defaultPolicy.actions.openStudyBanjian, null);
      assert.equal(Object.hasOwn(defaultPolicy.actions, 'uninstallTools'), false);
      assert.equal(defaultPolicy.policyId, legacy.policyId);
      assert.deepEqual(defaultPolicy.usbKeys, []);
      assert.equal((await observe(front, 1, ack(defaultPolicy))).status, 200);
      assert.deepEqual((await adminCall(roomPath, undefined, 6)).data.screens[0].observed, ack(legacy));
      assert.equal((await preview(gradeDraft(choice('VERIFY', 'USB')))).error.code, 'INVALID_REQUEST');

      await publish(gradeDraft(choice('ALLOW')), 2);
      const allowFrame = await readFrame();
      const explicit = allowFrame.actionPolicy;
      assert.deepEqual(explicit.actions.openStudyBanjian, choice('ALLOW'));
      assert.equal(explicit.source, 'GRADE');
      assert.notEqual(explicit.policyId, defaultPolicy.policyId);
      assert.equal((await adminCall(roomPath)).data.rooms[0].before.minimumReceiptSchema, 7);
      const gradeReset = gradeDraft(null);
      assert.equal((await preview(gradeReset, 6)).error.code, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
      const old = (await adminCall(roomPath, undefined, 6)).data;
      assert.equal(old.inheritedGradeActions, null);
      assert.equal(old.rooms[0].before.requiredRevision, 0);
      assert.equal((await readDevice(front, 5)).policyId, legacy.policyId);
      assert.equal((await readDevice(front, 5)).source, 'LEGACY');

      const verified = await publish(passwordDraft, 1);
      const passwordFrame = await readFrame();
      const password = passwordFrame.actionPolicy;
      assert.deepEqual(password.actions.openStudyBanjian, choice('VERIFY', 'CLASS_PASSWORD'));
      assert.deepEqual((await readDevice(neighbor)).actions.openStudyBanjian, choice('ALLOW'));
      assert.equal((await observe(front, 2, ack(await readDevice(front, 5)))).status, 200);
      let view = (await adminCall(roomPath)).data;
      assert.equal(view.rooms[0].before.requiredRevision, verified.revision);
      assert.equal(view.rooms[0].before.actionOrigins.openStudyBanjian, 'CLASS');
      assert.notEqual(view.screens[0].observed.policyId, password.policyId);
      assert.equal((await observe(front, 3, ack(password))).status, 200);
      view = (await adminCall(roomPath)).data;
      assert.deepEqual(view.screens[0].observed, ack(password));
      assert.equal((await adminCall(roomPath, undefined, 6)).data.screens[0].observed, null);

      // A Console can retain an older draft across a server upgrade.
      const olderClassEdit = {...draft('CLASS', first.id), classActionOverrides: {
        ...unset, exitBackground: {rule: choice('DENY')},
      }};
      const olderClassReset = draft('CLASS', first.id);
      for (const change of [olderClassEdit, olderClassReset]) {
        const result = await preview(change, 7);
        assert.equal(result.status, 409, 'an omitted Banjian override cannot clear the class rule');
        assert.equal(result.error.code, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
      }
      assert.deepEqual((await readDevice()).actions.openStudyBanjian, choice('VERIFY', 'CLASS_PASSWORD'));

      await publish(classDraft(null), 1);
      assert.deepEqual((await readDevice()).actions.openStudyBanjian, choice('ALLOW'));
      await publish(gradeDraft(choice('DENY')), 2);
      const denyFrame = await readFrame();
      assert.deepEqual(denyFrame.actionPolicy.actions.openStudyBanjian, choice('DENY'));
      await publish(classDraft({rule: null}), 1);
      const reset = await readDevice();
      assert.equal(reset.source, 'CLASS');
      assert.equal(reset.actions.openStudyBanjian, null);
      assert.equal((await adminCall(roomPath)).data.rooms[0].before.minimumReceiptSchema, 7);
      assert.deepEqual((await readDevice(neighbor)).actions.openStudyBanjian, choice('DENY'));
      await publish(classDraft(null), 1);
      await publish(gradeReset, 2);
      const restored = await readDevice();
      assert.equal(restored.policyId, defaultPolicy.policyId);
      const latest = (await adminCall(roomPath)).data;
      assert.deepEqual(latest.screens[0].observed, ack(password));
      assert.ok(latest.rooms[0].before.requiredRevision > password.revision);
      for (const schema of [5, 6]) {
        const older = (await adminCall(roomPath, undefined, schema)).data.screens[0];
        assert.equal(older.observed, null, 'an outdated Banjian-only digest is not a legacy receipt');
        assert.equal(older.lastApplied, null);
        assert.equal(older.lastAppliedAt, null);
      }
      assert.equal((await observe(front, 4, ack(restored))).status, 200);
      for (const schema of [5, 6]) {
        const older = (await adminCall(roomPath, undefined, schema)).data.screens[0];
        assert.deepEqual(older.observed, {...ack(restored), schemaVersion: 5});
      }

      const partial = gradeDraft(choice('DENY'));
      partial.actions.exitBackground = choice('DENY');
      await publish(partial, 2);
      const oldPartial = await readDevice(front, 5);
      assert.equal(oldPartial.actions.stopScheduledMonitoring, null);
      assert.deepEqual(oldPartial.actions.exitBackground, choice('DENY'));
      assert.equal(Object.hasOwn(oldPartial.actions, 'openStudyBanjian'), false);
      assert.deepEqual((await readDevice()).actions.openStudyBanjian, choice('DENY'));
      await publish({...partial, actions: {...partial.actions, openStudyBanjian: null}}, 2);
      const legacyGradePath = `${policyPath}/scope/${term.id}/GRADE/${grade.id}`;
      for (const scope of [legacyGradePath, roomPath]) {
        const legacyScope = await adminCall(scope, undefined, 6);
        assert.equal(legacyScope.status, 409);
        assert.equal(legacyScope.error.code, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
        assert.equal((await adminCall(scope)).status, 200);
      }
      assert.equal((await preview(gradeReset, 6)).error.code, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
      await publish(gradeReset, 2);
      // The Win10 acceptance runner replays actual responses, scoped to this synthetic device.
      const fixtureFile = process.env.NPEP_STUDY_BANJIAN_FIXTURE;
      if (fixtureFile) await writeFile(fixtureFile, JSON.stringify({isolated: true, password: fixturePassword,
        scope: {schoolId: school.id, termId: term.id, classId: first.id, gradeId: grade.id},
        policies: {default: defaultFrame, allow: allowFrame, password: passwordFrame, deny: denyFrame}}, null, 2), {mode: 0o600});
    });

    await t.test('managed background evidence remains specific to the current screen and session', async () => {
      const school = await makeSchool('受管回执专项学校');
      const owner = await session(school.id, 'OWNER');
      const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '专项学期',
        academicYear: 2099, semester: 1, status: 'ACTIVE'}});
      const dedicatedRoom = await prisma.workspace.create({data: {termId: term.id, type: 'ADMIN_CLASS',
        name: '受管回执专项班', code: '90'}});
      const front = await device(dedicatedRoom, '专项前屏', {school, owner});
      const rear = await device(dedicatedRoom, '专项后屏', {school, owner});
      const scope = `/schools/${school.id}/${schoolPolicy}/scope/${term.id}/CLASS/${dedicatedRoom.id}`;
      const current = await request('/device/school-management', front.bearer, undefined);
      assert.equal(current.data.supportsManagedBackgroundReceipt, true);
      const {schemaVersion, policyId, revision} = current.data.actionPolicy;
      const receipt = {schemaVersion, policyId, revision, error: null};
      const evidence = {startup: 'REGISTERED', exitMode: 'password', policyPending: false};
      assert.equal((await observe(front, 1, {...receipt, managedBackground: {...evidence, exitMode: 'allow'}})).status, 400);
      assert.equal((await observe(front, 1, {...receipt, managedBackground: evidence})).status, 200);
      assert.equal((await observe(rear, 1, receipt)).status, 200);
      const {data} = await request(scope, owner.token);
      const currentFront = data.screens.find(row => row.bindingId === front.binding.id);
      assert.equal(currentFront.observationCurrent, true);
      assert.deepEqual(currentFront.observed.managedBackground, evidence);
      assert.equal(data.screens.find(row => row.bindingId === rear.binding.id).observed.managedBackground, undefined);
      const nextRun = randomUUID();
      const reopened = await request('/device/sessions', front.bearer,
        {requestId: randomUUID(), ...identity, runId: nextRun, expectedStatusEpoch: front.context.statusEpoch}, '0.1');
      assert.equal(reopened.status, 201);
      front.context = {...front.context, runId: nextRun, sessionId: reopened.data.sessionId, statusEpoch: reopened.data.statusEpoch};
      const after = await request(scope, owner.token);
      assert.equal(after.data.screens.find(row => row.bindingId === front.binding.id).observationCurrent, false);
      const revoke = expectedBindingRevision => ({requestId: randomUUID(), expectedBindingRevision});
      const release = (screen, revision = screen.row.bindingRevision) =>
        request('/device/managed-background-release', screen.bearer, revoke(revision), '0.1');
      assert.equal((await release(front)).status, 409);
      assert.equal((await request('/device/revoke', rear.bearer, revoke(rear.row.bindingRevision), '0.1')).status, 200);
      assert.equal((await release(rear)).status, 409);
      assert.equal((await request('/schools/' + school.id + '/devices/' + front.row.id + '/revoke',
        owner.token, revoke(front.row.bindingRevision), '0.1')).status, 200);
      assert.equal((await release(front, front.row.bindingRevision + 1)).status, 401);
      assert.deepEqual((await release(front)).data, {deviceId: front.row.id, state: 'REVOKED'});
    });
    const gradeKey = key('老师值班 U 盘');
    const gradeRules = rules(choice('VERIFY', 'USB'), choice('VERIFY', 'ANY'));

    await t.test('credential progress separates expired credentials, offline screens and actual replacement', async () => {
      const school = await makeSchool('凭据核对专项学校');
      const owner = await session(school.id, 'OWNER');
      const sameSchoolAdmin = await session(school.id, 'ADMIN');
      const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '凭据核对专项学期',
        academicYear: 2099, semester: 1, status: 'ACTIVE'}});
      const grade = await prisma.grade.create({data: {termId: term.id, name: '高二', code: 'CHECK'}});
      const room = await prisma.workspace.create({data: {termId: term.id, gradeId: grade.id, type: 'ADMIN_CLASS',
        name: '凭据核对专项班', code: '41'}});
      const front = await device(room, '原前屏', {school, owner});
      const rear = await device(room, '原后屏', {school, owner});
      const root = `/schools/${school.id}`;
      const rotationId = randomUUID();
      const rotate = await request(`${root}/class-management/${front.binding.id}`, owner.token,
        {requestId: rotationId, expectedRevision: 0, enabled: true, secret: randomBytes(16).toString('hex')});
      assert.equal(rotate.status, 200, JSON.stringify(rotate.error));
      const path = `${root}/${schoolPolicy}`;
      const usbKey = key('凭据核对专项 U 盘');
      async function publish(operation, fields) {
        const change = {termId: term.id, scopeKind: 'GRADE', scopeId: grade.id, operation,
          actions: null, usbKey: null, keyId: null, ...fields};
        const shown = await request(`${path}/preview`, owner.token, {requestId: randomUUID(), change});
        assert.equal(shown.status, 200, JSON.stringify(shown.error));
        const saved = await request(path, owner.token, {requestId: randomUUID(), change, expectedVersion: shown.data.version});
        assert.equal(saved.status, 200, JSON.stringify(saved.error));
        return saved.data;
      }
      await publish('REGISTER_USB', {usbKey});
      await publish('SET_POLICY', {actions: gradeRules});
      const usb = await publish('REVOKE_USB', {keyId: usbKey.keyId});
      const getProgress = (requestId, auth = owner.token) => request(`${root}/classroom-credential-progress/${requestId}`, auth);
      async function row(requestId, screen) {
        const response = await getProgress(requestId);
        assert.equal(response.status, 200, JSON.stringify(response.error));
        return response.data.screens.find(row => row.bindingName === screen.binding.name);
      }

      const effective = await getPolicy(front);
      const observed = await request('/device/school-management/receipt', front.bearer,
        {requestId: randomUUID(), context: front.context, sequence: 1, microphones: [], cameras: [], unlocked: false,
          appliedRevision: 0, credentialRevision: rotate.data.revision, selectedMicrophoneId: null, selectedCameraId: null, error: null,
          actionPolicyReceipt: {schemaVersion: effective.schemaVersion, revision: effective.revision, policyId: effective.policyId, error: null},
          credentialReceipt: {targetRevision: rotate.data.revision, appliedRevision: rotate.data.revision, error: null}});
      assert.equal(observed.status, 200, JSON.stringify(observed.error));
      assert.deepEqual(await row(rotationId, rear), {className: room.name, bindingName: rear.binding.name,
        status: 'WAITING', observedAt: null});
      await prisma.npepDevice.update({where: {id: rear.row.id}, data: {lastSeenAt: new Date(Date.now() - 120000)}});
      const requests = [rotationId, usb.requestId];
      const previousAcks = new Map();
      for (const requestId of requests) {
        const applied = await row(requestId, front);
        assert.equal(applied.status, 'APPLIED');
        assert.ok(applied.observedAt);
        previousAcks.set(requestId, applied.observedAt);
      }
      await prisma.npepDevice.update({where: {id: front.row.id}, data: {credentialExpiresAt: new Date()}});
      for (const requestId of requests) {
        assert.deepEqual(await row(requestId, front), {className: room.name, bindingName: front.binding.name,
          status: 'WAITING', observedAt: previousAcks.get(requestId), reason: 'CREDENTIAL_EXPIRED'});
        assert.deepEqual(await row(requestId, rear), {className: room.name, bindingName: rear.binding.name,
          status: 'WAITING', observedAt: null, reason: 'DEVICE_OFFLINE'});
        assert.equal((await getProgress(requestId, sameSchoolAdmin.token)).status, 404);
        assert.equal((await getProgress(requestId, otherAdmin.token)).status, 403);
      }
      const laterRotation = await request(`${root}/class-management/${front.binding.id}`, owner.token,
        {requestId: randomUUID(), expectedRevision: rotate.data.revision, enabled: true, secret: randomBytes(16).toString('hex')});
      assert.equal(laterRotation.status, 200, JSON.stringify(laterRotation.error));
      assert.equal((await row(rotationId, front)).observedAt, previousAcks.get(rotationId),
        'a later password revision does not remove the original expired device acknowledgment');

      // A stored EXPIRED state is equivalent to an ACTIVE row past its deadline.
      await prisma.npepDevice.update({where: {id: front.row.id}, data: {state: 'EXPIRED', sessionId: null}});
      assert.equal((await row(rotationId, front)).reason, 'CREDENTIAL_EXPIRED');
      assert.equal((await row(rotationId, front)).observedAt, previousAcks.get(rotationId));
      await prisma.npepDevice.update({where: {id: front.row.id}, data: {statusEpoch: {increment: 1}}});
      assert.equal((await row(rotationId, front)).observedAt, null);
      await prisma.npepDevice.create({data: {id: randomUUID(), installationId: randomUUID(), credentialId: randomUUID(),
        secretHash: hex(), deviceName: '替换前屏 NPEduTools', ...identity, schoolId: school.id, administrativeClassId: room.id,
        screenBindingId: front.binding.id, bindingRevision: front.binding.npepBindingRevision,
        credentialExpiresAt: new Date(Date.now() + HOUR)}});
      assert.equal((await row(rotationId, front)).status, 'REBOUND');
      assert.equal((await row(usb.requestId, front)).status, 'REBOUND');
      await prisma.classroomScreenBinding.update({where: {id: rear.binding.id}, data: {npepBindingRevision: {increment: 1}}});
      assert.equal((await row(rotationId, rear)).status, 'REBOUND');
    });

    await t.test('an old grade revocation stops counting a classroom that has since left that grade', async () => {
      const isolatedSchool = await makeSchool('Grade transfer receipt fixture');
      const actor = await session(isolatedSchool.id, 'OWNER');
      const period = await prisma.academicTerm.create({data: {schoolId: isolatedSchool.id, name: 'Original term',
        academicYear: 2099, semester: 1, status: 'ACTIVE'}});
      const former = await prisma.grade.create({data: {termId: period.id, name: 'Original grade', code: 'ORIGINAL'}});
      const next = await prisma.grade.create({data: {termId: period.id, name: 'New grade', code: 'NEW'}});
      const classroom = await prisma.workspace.create({data: {termId: period.id, gradeId: former.id,
        type: 'ADMIN_CLASS', name: 'Moving classroom', code: 'MOVE'}});
      const screen = await device(classroom, 'Original screen', {school: isolatedSchool, owner: actor});
      const root = '/schools/' + isolatedSchool.id;
      const service = root + '/classroom-action-policy';
      const originalKey = key('Original grade USB');
      async function publish(operation, fields) {
        const change = {termId: period.id, scopeKind: 'GRADE', scopeId: former.id, operation,
          actions: null, usbKey: null, keyId: null, ...fields};
        const preview = await request(service + '/preview', actor.token, {requestId: randomUUID(), change});
        assert.equal(preview.status, 200);
        const saved = await request(service, actor.token, {requestId: randomUUID(), change, expectedVersion: preview.data.version});
        assert.equal(saved.status, 200, JSON.stringify(saved.error));
        return saved.data;
      }
      await publish('REGISTER_USB', {usbKey: originalKey});
      await publish('SET_POLICY', {actions: gradeRules});
      const receipt = await publish('REVOKE_USB', {keyId: originalKey.keyId});
      const effective = await getPolicy(screen);
      assert.equal((await observe(screen, 1, {schemaVersion: 1, revision: effective.revision,
        policyId: effective.policyId, error: null})).status, 200);
      const url = root + '/classroom-credential-progress/' + receipt.requestId;
      assert.equal((await request(url, actor.token)).data.screens[0].status, 'APPLIED');
      await prisma.workspace.update({where: {id: classroom.id}, data: {gradeId: next.id}});
      // Grade reassignment leaves the class ID, screen binding version and
      // old device observation unchanged.
      const old = await request(url, actor.token);
      assert.equal(old.status, 200);
      assert.equal(old.data.scopeId, former.id);
      assert.equal(old.data.screens[0].status, 'REBOUND');
      assert.equal(old.data.screens[0].observedAt, null);
    });

    await t.test('managed uninstall uses the original binding and atomically redeems a fresh policy once', async () => {
      const school = await makeSchool('卸载专项学校');
      const owner = await session(school.id, 'OWNER');
      const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '测试学期', academicYear: 2099, semester: 1, status: 'ACTIVE'}});
      const grade = await prisma.grade.create({data: {termId: term.id, name: '高二', code: 'G2'}});
      const room = async (name, code) => prisma.workspace.create({data: {termId: term.id, gradeId: grade.id, type: 'ADMIN_CLASS', name, code}});
      const seven = await room('七班', '07'), eight = await room('八班', '08');
      const front = await device(seven, '七班前屏', {school, owner}), rear = await device(seven, '七班后屏', {school, owner});
      const neighbor = await device(eight, '八班前屏', {school, owner});
      const path = `/schools/${school.id}/${schoolPolicy}`;
      const change = (scopeKind, scopeId, operation, {actions = null, usbKey = null, keyId = null} = {}) =>
        ({termId: term.id, scopeKind, scopeId, operation, actions, usbKey, keyId});
      const readScope = (kind, id) => request(`${path}/scope/${term.id}/${kind}/${id}`, owner.token, undefined, '0.16', 6);
      const previewManaged = draft => request(path + '/preview', owner.token, {requestId: randomUUID(), change: draft}, '0.16', 6);
      const check = device => request('/device/managed-uninstall', device.bearer, undefined, '0.20');
      const issue = (device, installId, policyVersion) => request('/device/managed-uninstall/issue', device.bearer,
        {requestId: randomUUID(), installId, policyVersion}, '0.20');
      const redeem = (installId, token) => request('/device/managed-uninstall/redeem', '', {requestId: randomUUID(), installId, token}, '0.20');
      const publish = async draft => {
        const shown = await previewManaged(draft);
        assert.equal(shown.status, 200, JSON.stringify(shown.error));
        assert.equal(shown.data.canApply, true);
        const saved = await request(path, owner.token, {requestId: randomUUID(), change: draft, expectedVersion: shown.data.version}, '0.16', 6);
        assert.equal(saved.status, 200, JSON.stringify(saved.error));
        return saved.data;
      };
      const edit = mode => change('GRADE', grade.id, 'SET_POLICY', {actions: {
        ...rules(choice('ALLOW'), choice('ALLOW')), switchClassroomMode: null, startManualStudy: null,
        startManualRecording: null, uninstallTools: choice(mode, mode === 'VERIFY' ? 'USB' : null)
      }});
      const before = await check(front);
      assert.equal(before.status, 200, JSON.stringify(before.error));
      assert.equal(before.data.rule, null);
      const initial = await readScope('GRADE', grade.id);
      assert.equal(initial.status, 200, JSON.stringify(initial.error));
      assert.equal(initial.data.rooms.length, 2);
      const runtimeBefore = await getPolicy(front, 5);
      for (const room of initial.data.rooms) {
        assert.equal(room.before.source, 'LEGACY', 'Console schema 6 needs an explicit policy source');
        assert.equal(room.before.actions, null);
        assert.equal(room.before.usbCount, 0);
        assert.equal(room.before.minimumReceiptSchema, 1);
        assert.deepEqual(room.after, room.before);
      }
      const install = randomUUID();
      assert.equal((await issue(front, install, before.data.version)).status, 409);
      await publish(change('GRADE', grade.id, 'REGISTER_USB', {usbKey: key('卸载验证用测试钥匙')}));
      const uninstallOnly = {...change('CLASS', seven.id, 'SET_POLICY'), classActionOverrides: {
        stopScheduledMonitoring: null, exitBackground: null, switchClassroomMode: null,
        startManualStudy: null, startManualRecording: null, uninstallTools: {rule: choice('VERIFY', 'USB')}
      }};
      const classDeny = {...uninstallOnly, classActionOverrides: {...uninstallOnly.classActionOverrides, uninstallTools: {rule: choice('DENY')}}};
      const denial = await previewManaged(classDeny);
      assert.equal(denial.status, 200, JSON.stringify(denial.error));
      const denied = denial.data.rooms[0].after;
      assert.equal(denied.source, 'CLASS');
      assert.deepEqual(denied.actions.uninstallTools, choice('DENY'));
      assert.equal(denied.usbCount, 0);
      assert.equal(denied.policyId, runtimeBefore.policyId);
      const standalone = await previewManaged(uninstallOnly);
      assert.equal(standalone.status, 200, JSON.stringify(standalone.error));
      assert.equal(standalone.data.canApply, true);
      const previewed = standalone.data.rooms[0].after;
      assert.equal(previewed.source, 'CLASS');
      assert.equal(previewed.actionOrigins.stopScheduledMonitoring, 'LEGACY');
      assert.equal(previewed.actionOrigins.uninstallTools, 'CLASS');
      assert.equal(previewed.actions.exitBackground, null);
      assert.deepEqual(previewed.actions.uninstallTools, choice('VERIFY', 'USB'));
      assert.equal(previewed.usbCount, 1);
      assert.equal(previewed.minimumReceiptSchema, 1);
      assert.equal(previewed.policyId, runtimeBefore.policyId);
      await publish(uninstallOnly);
      const classScope = await readScope('CLASS', seven.id);
      assert.equal(classScope.status, 200, JSON.stringify(classScope.error));
      assert.deepEqual(classScope.data.rooms[0].before, previewed);
      const runtimeAfter = await getPolicy(front, 5);
      assert.equal(runtimeAfter.source, 'LEGACY');
      assert.equal(runtimeAfter.actions.exitBackground, null);
      assert.equal('uninstallTools' in runtimeAfter.actions, false);
      assert.deepEqual(runtimeAfter.usbKeys, []);
      assert.equal(runtimeAfter.policyId, runtimeBefore.policyId);
      await publish(change('CLASS', seven.id, 'SET_POLICY'));
      assert.equal((await publish(edit('VERIFY'))).changedClasses, 2);
      const published = await readScope('GRADE', grade.id);
      assert.equal(published.status, 200, JSON.stringify(published.error));
      for (const room of published.data.rooms) {
        assert.equal(room.before.source, 'GRADE');
        assert.equal(room.before.actionOrigins.uninstallTools, 'GRADE');
        assert.deepEqual(room.before.actions.uninstallTools, choice('VERIFY', 'USB'));
        assert.equal(room.before.usbCount, 1);
      }
      const latest = await check(front);
      assert.equal(latest.data.identity.bindingId, front.binding.id);
      assert.equal(latest.data.identity.installationId, front.row.installationId);
      assert.notEqual(latest.data.identity.installationId, rear.row.installationId);
      assert.equal(latest.data.rule.factor, 'USB');
      assert.equal(latest.data.usbKeys.length, 1);
      const neighborBefore = await check(neighbor);
      const issued = await issue(neighbor, install, neighborBefore.data.version);
      assert.equal(issued.status, 200, JSON.stringify(issued.error));
      await publish(classDeny);
      const inherited = (await readScope('CLASS', seven.id)).data.rooms[0].before;
      assert.equal(inherited.source, 'GRADE');
      assert.equal(inherited.actionOrigins.uninstallTools, 'CLASS');
      assert.deepEqual(inherited.actions.uninstallTools, choice('DENY'));
      assert.equal(inherited.usbCount, 0);
      assert.equal((await check(rear)).data.rule.mode, 'DENY');
      assert.equal((await check(neighbor)).data.version, neighborBefore.data.version, 'another class is unrelated');
      assert.equal((await issue(front, install, latest.data.version)).status, 409);
      const changeStop = edit('VERIFY');
      changeStop.actions.stopScheduledMonitoring = choice('DENY');
      await publish(changeStop);
      assert.equal((await check(neighbor)).data.version, neighborBefore.data.version, 'changing another action is unrelated');
      const originalV5 = await getPolicy(neighbor, 5);
      assert.equal('uninstallTools' in originalV5.actions, false);
      assert.equal((await redeem(randomUUID(), issued.data.token)).status, 403);
      const redemptions = await Promise.all([redeem(install, issued.data.token), redeem(install, issued.data.token)]);
      assert.deepEqual(redemptions.map(r => r.status).sort(), [200, 403]);
      assert.equal(redemptions.find(r => r.status === 200).data.deviceId, neighbor.row.id);
      const next = await issue(neighbor, install, (await check(neighbor)).data.version);
      await publish({...changeStop, actions: {...changeStop.actions, uninstallTools: choice('DENY')}});
      assert.equal((await redeem(install, next.data.token)).status, 409);
      await publish(changeStop);
      assert.equal((await redeem(install, next.data.token)).status, 409, 'restoring VERIFY does not revive an old grant');
      assert.equal((await getPolicy(neighbor, 5)).policyId, originalV5.policyId,
        'uninstall remains separate from previously applied background policy');
    });

    await t.test('website policy uses original term and binding, reports receipt without claiming Edge application', async () => {
      const website = `/schools/${school.id}/website-policy`;
      const scope = (scopeKind, scopeId) => ({termId: term.id, scopeKind, scopeId});
      const classView = `${website}/scope/${term.id}/CLASS/${seven.id}`;
      const gradeTarget = scope('GRADE', grade.id), classTarget = scope('CLASS', seven.id);
      const preview = (target, blockedHosts, who = owner) => request(`${website}/preview`, who.token,
        {requestId: randomUUID(), scope: target, blockedHosts});
      const put = (target, blockedHosts, expectedVersion, requestId = randomUUID(), who = owner) => request(website, who.token,
        {requestId, scope: target, blockedHosts, expectedVersion});
      const get = async (screen, capable = true) => (await request('/device/school-management', screen.bearer,
        undefined, '0.16', 1, capable)).data.websitePolicy;
      const receive = (device, sequence, policyId, status = 'RECEIVED_NOT_APPLIED', schemaVersion = 1) => request('/device/school-management/receipt', device.bearer, {
        requestId: randomUUID(), context: device.context, sequence, microphones: [], cameras: [], unlocked: false,
        appliedRevision: 0, credentialRevision: 0, selectedMicrophoneId: null, selectedCameraId: null, error: null,
        websitePolicyReceipt: {schemaVersion, policyId, status}
      });
      const liveScreen = async (id, automation) => (await request(classView, owner.token, undefined, '0.16', 1, automation ? 2 : false))
        .data.screens.find(screen => screen.bindingId === id);
      assert.equal((await request(website, teacher.token)).status, 403);
      assert.equal((await request(website, otherAdmin.token)).status, 403);
      assert.equal((await request(website, owner.token)).data.term.id, term.id);
      for (const invalid of ['*.douyin.com', 'https://douyin.com', 'douyin.com/abc', '127.0.0.1', 'localhost', 'http:']) {
        assert.equal((await preview(gradeTarget, [invalid])).error.code, 'WEBSITE_POLICY_INVALID_HOSTS');
      }
      const proposal = await preview(gradeTarget, ['Douyin.com', 'douyin.com', '例子.测试']);
      assert.equal(proposal.status, 200, JSON.stringify(proposal.error));
      assert.deepEqual(proposal.data.afterHosts, ['douyin.com', 'xn--fsqu00a.xn--0zwm56d']);
      const saved = await put(gradeTarget, proposal.data.afterHosts, proposal.data.version);
      assert.equal(saved.status, 200, JSON.stringify(saved.error));
      assert.equal(saved.data.changedClasses, 2);
      assert.equal((await request(`${website}/receipts/${saved.data.requestId}`, admin.token)).status, 404);
      assert.deepEqual((await request(`${website}/receipts/${saved.data.requestId}`, owner.token)).data, saved.data);
      assert.equal(await get(front, false), undefined);
      const before = await get(front);
      assert.equal(before.termId, term.id);
      assert.equal(before.classId, seven.id);
      assert.equal(before.source, 'GRADE');
      assert.equal(before.schemaVersion, 1);
      assert.deepEqual(await get(front, 2), {...before, schemaVersion: 2});
      assert.deepEqual(before.blockedHosts, proposal.data.afterHosts);
      assert.equal((await receive(front, 1, before.policyId, 'APPLIED')).status, 400);
      assert.equal((await receive(front, 1, before.policyId)).status, 200);
      let state = (await request(classView, owner.token)).data;
      assert.equal(state.screens.find(screen => screen.bindingId === front.binding.id).status, 'RECEIVED_NOT_APPLIED');
      assert.equal(state.screens.find(screen => screen.bindingId === rear.binding.id).status, 'AWAITING_DEVICE');
      assert.equal((await receive(front, 2, before.policyId, 'WRITTEN_PENDING', 2)).status, 200);
      assert.equal((await liveScreen(front.binding.id, true)).status, 'WRITTEN_PENDING');
      assert.equal((await receive(front, 3, before.policyId, 'EDGE_CONFIRMED', 2)).status, 200);
      assert.equal((await liveScreen(front.binding.id, true)).status, 'EDGE_CONFIRMED');
      assert.equal((await liveScreen(front.binding.id, false)).status, 'RECEIVED_NOT_APPLIED');
      assert.equal((await liveScreen(rear.binding.id, true)).status, 'AWAITING_DEVICE');
      const old = await preview(gradeTarget, ['another.example']);
      const disable = await preview(classTarget, []);
      assert.equal((await put(classTarget, [], disable.data.version)).status, 200);
      assert.equal((await put(gradeTarget, ['another.example'], old.data.version)).error.code, 'WEBSITE_POLICY_STALE');
      assert.deepEqual((await get(front)).blockedHosts, []);
      const cleared = await get(front, 2);
      assert.equal((await liveScreen(front.binding.id, true)).status, 'AWAITING_DEVICE');
      assert.equal((await receive(front, 4, cleared.policyId, 'EDGE_CONFIRMED', 2)).status, 200);
      assert.equal((await liveScreen(front.binding.id, true)).status, 'AWAITING_DEVICE');
      assert.equal((await receive(front, 5, cleared.policyId, 'CLEARED_PENDING', 2)).status, 200);
      assert.equal((await liveScreen(front.binding.id, true)).status, 'CLEARED_PENDING');
      assert.deepEqual((await get(neighbor)).blockedHosts, before.blockedHosts);
      const restore = await preview(classTarget, null);
      assert.equal((await put(classTarget, null, restore.data.version)).status, 200);
      const restored = await get(front);
      assert.notEqual(restored.policyId, before.policyId, 'a previous receive cannot confirm the new publication');
      assert.deepEqual(restored.blockedHosts, before.blockedHosts);
      state = (await request(classView, owner.token)).data;
      assert.equal(state.screens.every(screen => screen.status === 'AWAITING_DEVICE'), true);
      await prisma.npepDevice.update({where: {id: front.row.id}, data: {bindingRevision: front.row.bindingRevision + 1}});
      state = (await request(classView, owner.token)).data;
      assert.equal(state.screens.find(screen => screen.bindingId === front.binding.id).status, 'NOT_PAIRED');
      assert.equal(state.screens.find(screen => screen.bindingId === rear.binding.id).status, 'AWAITING_DEVICE');
      await prisma.npepDevice.update({where: {id: front.row.id}, data: {bindingRevision: front.row.bindingRevision}});
      const timedDraft = {rules: [{host: 'Douyin.com', period: 'AFTER_SCHOOL|LESSON'}], unavailableBehavior: 'ALLOW'};
      const timing = (url, body, who = owner) => request(url, who.token, body, '0.16', 1, 3);
      const v3Preview = draft => timing(`${website}/preview`, {requestId: randomUUID(), scope: classTarget, draft});
      assert.equal((await v3Preview({rules: [{host: 'douyin.com', period: 'ALWAYS|BREAK'}], unavailableBehavior: 'BLOCK'})).status, 400);
      assert.equal((await v3Preview({rules: [{host: 'douyin.com', period: 'LESSON|LESSON'}], unavailableBehavior: 'BLOCK'})).status, 400);
      const plan = (await v3Preview(timedDraft)).data;
      assert.equal(plan.timingSupported, true);
      assert.deepEqual(plan.afterDraft, {rules: [{host: 'douyin.com', period: 'LESSON|AFTER_SCHOOL'}], unavailableBehavior: 'ALLOW'});
      const write = {requestId: randomUUID(), scope: classTarget, draft: timedDraft, expectedVersion: plan.version};
      const timedReceipt = await timing(website, write);
      assert.equal(timedReceipt.status, 200, JSON.stringify(timedReceipt.error));
      assert.equal(timedReceipt.data.changedClasses, 1);
      assert.deepEqual((await timing(website, write)).data, timedReceipt.data);
      assert.equal((await request(classView, owner.token)).error.code, 'WEBSITE_POLICY_TIMING_UPGRADE_REQUIRED');
      assert.equal((await put(classTarget, [], plan.version)).error.code, 'WEBSITE_POLICY_TIMING_UPGRADE_REQUIRED');
      const schedule = await get(front, 3);
      assert.equal(schedule.schemaVersion, 3);
      assert.equal(schedule.revision, timedReceipt.data.revision);
      assert.deepEqual(schedule.rules, plan.afterDraft.rules);
      assert.deepEqual((await get(front, 2)).blockedHosts, []);
      assert.deepEqual((await get(neighbor, 3)).blockedHosts, before.blockedHosts);
      assert.equal((await receive(front, 6, schedule.policyId, 'CLEARED_PENDING', 2)).status, 200);
      const timedScreen = async () => (await timing(classView)).data.screens.find(row => row.bindingId === front.binding.id);
      assert.equal((await timedScreen()).status, 'TIMING_UPDATE_REQUIRED');
      const observeTimed = (sequence, status, schedulePhase, phaseHeld = false) => request('/device/school-management/receipt', front.bearer, {
        requestId: randomUUID(), context: front.context, sequence, microphones: [], cameras: [], unlocked: false,
        appliedRevision: 0, credentialRevision: 0, selectedMicrophoneId: null, selectedCameraId: null, error: null,
        websitePolicyReceipt: {schemaVersion: 3, policyId: schedule.policyId, status, schedulePhase, ...(phaseHeld ? {phaseHeld} : {})}
      });
      assert.equal((await observeTimed(7, 'EDGE_CONFIRMED', 'BREAK')).status, 200);
      assert.equal((await timedScreen()).status, 'AWAITING_DEVICE');
      assert.equal((await observeTimed(8, 'EDGE_CONFIRMED', 'LESSON')).status, 200);
      assert.equal((await timedScreen()).status, 'EDGE_CONFIRMED');
      assert.equal((await observeTimed(9, 'EDGE_CONFIRMED', 'LESSON', true)).status, 200);
      assert.equal((await timedScreen()).phaseHeld, true);
      assert.equal((await observeTimed(10, 'CLEARED_PENDING', 'UNAVAILABLE', true)).status, 400);
      assert.equal((await observeTimed(10, 'CLEARED_PENDING', 'BREAK')).status, 200);
      assert.equal((await observeTimed(9, 'EDGE_CONFIRMED', 'LESSON', true)).error.code, 'SEQUENCE_CONFLICT');
      assert.equal((await timedScreen()).schedulePhase, 'BREAK');
      assert.equal((await timedScreen()).phaseHeld, undefined);
      assert.equal((await observeTimed(11, 'CLEARED_PENDING', 'NO_ACTIVE_PERIOD')).status, 200);
      assert.equal((await timedScreen()).schedulePhase, 'NO_ACTIVE_PERIOD');
      const inherit = (await v3Preview(null)).data;
      assert.equal((await timing(website, {requestId: randomUUID(), scope: classTarget, draft: null, expectedVersion: inherit.version})).status, 200);
      assert.deepEqual((await get(front, 3)).blockedHosts, before.blockedHosts);
      await prisma.$executeRaw`DELETE FROM "NpepEquipmentInventory" WHERE "deviceId"=${front.row.id}::uuid`;
    });

    for (const override of [false, true]) await t.test(`a timed website preview binds the entire grade draft (${override ? 'class overrides' : 'empty grade'})`, async () => {
      const targetGrade = await prisma.grade.create({data: {termId: term.id,
        name: override ? '全班独立规则年级' : '待编班', code: override ? 'OVERRIDE' : 'PENDING'}});
      const scope = {termId: term.id, scopeKind: 'GRADE', scopeId: targetGrade.id};
      const website = `/schools/${school.id}/website-policy`;
      const timing = (path, body) => request(path, owner.token, body, '0.16', 1, 3);
      if (override) {
        const room = await prisma.workspace.create({data: {termId: term.id, gradeId: targetGrade.id, type: 'ADMIN_CLASS',
          name: '独立规则班', code: 'OVERRIDE-01'}});
        const classScope = {termId: term.id, scopeKind: 'CLASS', scopeId: room.id};
        const classDraft = {rules: [{host: 'example.net', period: 'ALWAYS'}], unavailableBehavior: 'BLOCK'};
        const classPreview = await timing(`${website}/preview`, {requestId: randomUUID(), scope: classScope, draft: classDraft});
        assert.equal(classPreview.status, 200, JSON.stringify(classPreview.error));
        const classSaved = await timing(website, {requestId: randomUUID(), scope: classScope, draft: classDraft,
          expectedVersion: classPreview.data.version});
        assert.equal(classSaved.status, 200, JSON.stringify(classSaved.error));
      }
      const draft = {rules: [{host: 'example.org', period: 'LESSON'}], unavailableBehavior: 'BLOCK'};
      const preview = await timing(`${website}/preview`, {requestId: randomUUID(), scope, draft});
      assert.equal(preview.status, 200, JSON.stringify(preview.error));
      assert.equal(preview.data.canApply, true);
      assert.deepEqual(preview.data.rows.map(row => row.after.source), override ? ['CLASS'] : []);

      const apply = (draft, requestId = randomUUID()) => timing(website, {requestId, scope, draft, expectedVersion: preview.data.version});
      for (const changed of [
        {...draft, rules: [{host: 'example.org', period: 'BREAK'}]},
        {...draft, unavailableBehavior: 'ALLOW'},
      ]) {
        const rejected = await apply(changed);
        assert.equal(rejected.error?.code, 'WEBSITE_POLICY_STALE', 'the preview must identify more than its host list');
        assert.equal(rejected.status, 409);
      }

      const requestId = randomUUID();
      const equivalent = {...draft, rules: [{host: 'EXAMPLE.ORG', period: 'LESSON'}]};
      const saved = await apply(equivalent, requestId);
      assert.equal(saved.status, 200, JSON.stringify(saved.error));
      assert.equal(saved.data.changedClasses, 0);
      assert.deepEqual((await apply(equivalent, requestId)).data, saved.data);
      assert.deepEqual((await timing(`${website}/receipts/${requestId}`)).data, saved.data);
      const current = await timing(`${website}/scope/${term.id}/GRADE/${targetGrade.id}`);
      assert.equal(current.status, 200, JSON.stringify(current.error));
      assert.deepEqual(current.data.beforeDraft, draft);
    });

    await t.test('OWNER and ADMIN only, original school and active term paths', async () => {
      assert.equal((await request(path, owner.token)).data.term.id, term.id);
      assert.equal((await request(path, admin.token)).status, 200);
      assert.equal((await request(path, teacher.token)).status, 403);
      assert.equal((await request(path, otherAdmin.token)).status, 403);
      assert.equal((await request(`/schools/${other.id}/${schoolPolicy}`, otherAdmin.token)).data.term, null);
      assert.equal((await request(path, front.bearer)).status, 401);
      assert.equal((await request(`${path}/scope/other/GRADE/${grade.id}`, owner.token)).error.code, 'ACTION_POLICY_TERM_CHANGED');
      assert.equal((await getPolicy(front)).source, 'LEGACY');
      assert.equal((await getPolicy(front)).actions, null);
    });

    await t.test('register by school scope, no write without factors, then inherit the grade rule on both classes', async () => {
      const set = change('GRADE', grade.id, 'SET_POLICY', {actions: gradeRules});
      const blockedResponse = await preview(set);
      assert.equal(blockedResponse.status, 200, JSON.stringify(blockedResponse.error));
      const blocked = blockedResponse.data;
      assert.equal(blocked.canApply, false);
      assert.equal(blocked.issues.length, 4);
      assert.equal((await apply(set, blocked.version)).error.code, 'ACTION_POLICY_STALE');
      assert.equal((await prisma.$queryRaw`SELECT 1 FROM "NpepClassroomActionState" WHERE "schoolId"=${school.id}`).length, 0);
      const registered = await done(change('GRADE', grade.id, 'REGISTER_USB', {usbKey: gradeKey}), admin);
      assert.equal(registered.receipt.keyId, gradeKey.keyId);
      assert.ok(!JSON.stringify(registered).includes(gradeKey.secretHash));
      const saved = await done(set);
      assert.equal(saved.receipt.changedClasses, 2);
      for (const d of [front, rear, neighbor]) {
        const policy = await getPolicy(d);
        assert.equal(policy.source, 'GRADE');
        assert.deepEqual(policy.actions, gradeRules);
        assert.deepEqual(policy.usbKeys, [{keyId: gradeKey.keyId, mediaHash: gradeKey.mediaHash, secretHash: gradeKey.secretHash}]);
      }
    });

    await t.test('same request/actor only and a later class change invalidates the old grade preview', async () => {
      const nextGrade = change('GRADE', grade.id, 'SET_POLICY', {actions: rules(choice('DENY'), choice('ALLOW'))});
      const stale = (await preview(nextGrade)).data;
      const override = change('CLASS', eight.id, 'SET_POLICY', {actions: rules(choice('ALLOW'), choice('DENY'))});
      const seen = (await preview(override, admin)).data;
      const original = randomUUID();
      const saved = await apply(override, seen.version, admin, original);
      assert.equal(saved.status, 200, JSON.stringify(saved.error));
      assert.equal((await request(`${path}/receipts/${original}`, owner.token)).status, 404);
      assert.deepEqual((await request(`${path}/receipts/${original}`, admin.token)).data, saved.data);
      assert.deepEqual((await apply(override, seen.version, admin, original)).data, saved.data);
      assert.equal((await apply(override, seen.version, owner, original)).error.code, 'IDEMPOTENCY_CONFLICT');
      const oldVersionWrite = randomUUID();
      assert.equal((await apply(nextGrade, stale.version, owner, oldVersionWrite)).error.code, 'ACTION_POLICY_STALE');
      assert.equal((await request(`${path}/receipts/${oldVersionWrite}`, owner.token)).status, 404);
      assert.equal((await getPolicy(front)).source, 'GRADE');
      assert.equal((await getPolicy(neighbor)).source, 'CLASS');
      assert.equal((await done(change('CLASS', eight.id, 'SET_POLICY'))).receipt.changedClasses, 1);
      assert.equal((await getPolicy(neighbor)).source, 'GRADE');
    });

    await t.test('front and rear receipts are independent, superseded observations remain historical', async () => {
      const applied = await getPolicy(front);
      const actual = {schemaVersion: 1, revision: applied.revision, policyId: applied.policyId, error: null};
      assert.equal((await observe(front, 1, actual)).status, 200);
      assert.equal((await observe(rear, 1, undefined)).status, 200);
      assert.equal((await observe(rear, 2, {...actual, unexpected: 'secret'})).status, 400);
      let scope = (await request(scopeUrl('CLASS', seven.id), admin.token)).data;
      assert.equal(scope.screens.find(screen => screen.bindingId === front.binding.id).observed.policyId, applied.policyId);
      assert.equal(scope.screens.find(screen => screen.bindingId === rear.binding.id).observed, null);
      await done(change('CLASS', seven.id, 'SET_POLICY', {actions: rules(choice('DENY'), choice('ALLOW'))}));
      const restored = await done(change('CLASS', seven.id, 'SET_POLICY'));
      scope = (await request(scopeUrl('CLASS', seven.id), admin.token)).data;
      assert.equal(scope.rooms[0].before.policyId, applied.policyId, 'restored content has the original digest');
      assert.equal(scope.rooms[0].before.requiredRevision, restored.receipt.revision);
      assert.ok(scope.screens.find(screen => screen.bindingId === front.binding.id).observed.revision < scope.rooms[0].before.requiredRevision);
      assert.equal((await observe(front, 2, undefined)).status, 200);
      scope = (await request(scopeUrl('CLASS', seven.id), admin.token)).data;
      const oldHost = scope.screens.find(screen => screen.bindingId === front.binding.id);
      assert.equal(oldHost.observed, null);
      assert.equal(oldHost.lastApplied.policyId, applied.policyId);
      await prisma.npepDevice.update({where: {id: front.row.id}, data: {state: 'REVOKED', sessionId: null, revokedAt: new Date()}});
      assert.equal((await request('/device/school-management', front.bearer)).status, 401);
      assert.equal((await observe(front, 3, actual)).status, 401);
      assert.equal((await request(scopeUrl('CLASS', seven.id), admin.token)).data.screens.find(screen => screen.bindingId === front.binding.id).lastApplied, null);
      assert.equal((await getPolicy(neighbor)).source, 'GRADE');
    });

    await t.test('mode policy inherits by scope and only a v2 device receipt identifies the new rule', async () => {
      const oldPolicy = await getPolicy(rear);
      assert.deepEqual(await getPolicy(rear, 2), {...oldPolicy, schemaVersion: 2});
      const newLegacy = await getPolicy(rear, 3);
      assert.equal(newLegacy.policyId, oldPolicy.policyId);
      assert.deepEqual(newLegacy.actions, {...gradeRules, switchClassroomMode: null});
      const graded = actions => change('GRADE', grade.id, 'SET_POLICY', {actions});
      const override = actions => change('CLASS', seven.id, 'SET_POLICY', {actions});
      const missing = (await preview(graded({...gradeRules, switchClassroomMode: choice('VERIFY', 'ALL')}))).data;
      assert.equal(missing.canApply, false);
      assert.deepEqual(missing.issues.map(issue => issue.action), ['switchClassroomMode', 'switchClassroomMode']);
      const legacy = await done(override(gradeRules));
      const rulesWithMode = {...gradeRules, switchClassroomMode: choice('DENY')};
      const published = await done(graded(rulesWithMode));
      assert.equal(published.receipt.changedClasses, 1);
      assert.deepEqual((await getPolicy(rear, 2)).actions, gradeRules, 'an existing class override keeps original mode behavior');
      assert.deepEqual((await getPolicy(neighbor, 2)).actions, rulesWithMode);
      assert.equal((await request(scopeUrl('CLASS', seven.id), admin.token, undefined, '0.16', 3))
        .data.rooms[0].before.actionOrigins.switchClassroomMode, 'CLASS', 'old blank mode remains fixed to Host behavior');
      const sameLegacyClass = {...override(null), classActionOverrides: {
        stopScheduledMonitoring: {rule: gradeRules.stopScheduledMonitoring}, exitBackground: {rule: gradeRules.exitBackground},
        switchClassroomMode: {rule: null}
      }};
      assert.equal((await request(path + '/preview', owner.token, {requestId: randomUUID(), change: sameLegacyClass}, '0.16', 3))
        .error.code, 'ACTION_POLICY_NO_CHANGE');
      assert.equal((await preview(override(null))).error.code, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
      const restoreId = randomUUID();
      const restoredPreview = await request(path + '/preview', owner.token, {requestId: randomUUID(), change: override(null)}, '0.16', 2);
      const restored = await request(path, owner.token, {requestId: restoreId, change: override(null),
        expectedVersion: restoredPreview.data.version}, '0.16', 2);
      assert.equal(restored.data.changedClasses, 1);
      const oldHost = await getPolicy(rear), newHost = await getPolicy(rear, 2);
      assert.deepEqual(oldHost.actions, gradeRules);
      assert.deepEqual(newHost.actions, rulesWithMode);
      assert.equal(newHost.revision, oldHost.revision);
      assert.deepEqual(newHost.usbKeys, oldHost.usbKeys);
      assert.notEqual(newHost.policyId, oldHost.policyId);
      const ack = policy => ({schemaVersion: policy.schemaVersion, revision: policy.revision, policyId: policy.policyId, error: null});
      assert.equal((await observe(rear, 2, ack(oldHost))).status, 200);
      assert.equal((await getPolicy(rear, 3)).policyId, newHost.policyId, 'representable v2 policies keep their ID');
      const read = () => request(scopeUrl('CLASS', seven.id), admin.token, undefined, '0.16', 2);
      let scope = (await read()).data;
      assert.equal(scope.rooms[0].before.requiredRevision, restored.data.revision);
      const rearReceipt = scope => scope.screens.find(screen => screen.bindingId === rear.binding.id).observed;
      assert.notEqual(rearReceipt(scope).policyId, scope.rooms[0].before.policyId);
      assert.equal((await observe(rear, 3, ack(newHost))).status, 200);
      scope = (await read()).data;
      assert.deepEqual(rearReceipt(scope), ack(newHost));
      assert.equal(scope.rooms[0].before.policyId, rearReceipt(scope).policyId);
      assert.deepEqual((await request(`${path}/receipts/${legacy.receipt.requestId}`, owner.token)).data, legacy.receipt);
      // An old editor changing a known field leaves the existing mode rule in force.
      await done(graded({...gradeRules, exitBackground: choice('DENY')}));
      assert.deepEqual((await getPolicy(rear, 2)).actions.switchClassroomMode, choice('DENY'));
      await done(graded({...gradeRules, switchClassroomMode: null}));
      assert.equal((await getPolicy(rear, 2)).policyId, oldPolicy.policyId);
    });

    await t.test('mixed class rules follow a later grade policy while old clients remain read-only', async () => {
      const v3 = (route, body) => request(route, owner.token, body, '0.16', 3);
      const gradeChange = actions => change('GRADE', grade.id, 'SET_POLICY', {actions});
      const follow = {stopScheduledMonitoring: null, exitBackground: null, switchClassroomMode: null};
      const classChange = rule => ({...change('CLASS', seven.id, 'SET_POLICY'),
        classActionOverrides: {...follow, switchClassroomMode: {rule}}});
      const split = classChange(choice('VERIFY', 'USB'));
      async function publish(draft) {
        const shown = await v3(path + '/preview', {requestId: randomUUID(), change: draft});
        assert.equal(shown.status, 200);
        assert.equal(shown.data.canApply, true);
        const saved = await v3(path, {requestId: randomUUID(), expectedVersion: shown.data.version, change: draft});
        assert.equal(saved.status, 200);
        return saved.data;
      }
      await publish(gradeChange(null));
      await publish(split);
      const mixed = await getPolicy(rear, 3), fallback = await getPolicy(rear, 2);
      assert.deepEqual(mixed.actions, {...follow, switchClassroomMode: choice('VERIFY', 'USB')});
      assert.deepEqual(fallback.actions, {...rules(choice('DENY'), choice('DENY')), switchClassroomMode: choice('VERIFY', 'USB')});
      assert.notEqual(mixed.policyId, fallback.policyId);
      const scope = (await v3(scopeUrl('CLASS', seven.id))).data;
      assert.equal(scope.rooms[0].before.minimumReceiptSchema, 3);
      assert.deepEqual(scope.savedClassActionOverrides, split.classActionOverrides);
      assert.equal((await request(scopeUrl('CLASS', seven.id), admin.token, undefined, '0.16', 2)).status, 200);
      assert.equal((await preview(change('CLASS', seven.id, 'SET_POLICY', {actions: gradeRules}))).error.code,
        'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
      assert.equal((await preview(gradeChange(gradeRules))).error.code, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
      const gradeWithExit = {...gradeRules, exitBackground: choice('DENY'), switchClassroomMode: choice('DENY')};
      await publish(gradeChange(gradeWithExit));
      assert.deepEqual((await getPolicy(rear, 3)).actions, {...gradeWithExit, switchClassroomMode: choice('VERIFY', 'USB')});
      assert.deepEqual((await getPolicy(neighbor, 3)).actions, gradeWithExit);
      await publish(classChange(null));
      assert.equal((await getPolicy(rear, 3)).actions.switchClassroomMode, null);
      const restore = {...split, classActionOverrides: follow};
      await publish(restore);
      assert.deepEqual((await getPolicy(rear, 3)).actions, gradeWithExit);
      await publish(gradeChange({...gradeRules, switchClassroomMode: null}));
    });

    await t.test('manual study projects only to current Hosts and preserves old rule identities and USB pools', async () => {
      const v4 = (route, body) => request(route, owner.token, body, '0.16', 4);
      const gradeChange = actions => change('GRADE', grade.id, 'SET_POLICY', {actions});
      const scope = () => v4(scopeUrl('CLASS', seven.id));
      const follow = {stopScheduledMonitoring: null, exitBackground: null, switchClassroomMode: null, startManualStudy: null};
      const classChange = overrides => ({...change('CLASS', seven.id, 'SET_POLICY'), classActionOverrides: overrides});
      async function publish(draft) {
        const shown = await v4(path + '/preview', {requestId: randomUUID(), change: draft});
        assert.equal(shown.data?.canApply, true, JSON.stringify(shown.error ?? shown.data?.issues));
        const result = await v4(path, {requestId: randomUUID(), expectedVersion: shown.data.version, change: draft});
        assert.equal(result.status, 200, JSON.stringify(result.error));
      }
      await publish(gradeChange(null));
      const before = await getPolicy(rear, 3);
      assert.equal((await getPolicy(rear, 4)).policyId, before.policyId);
      await publish(classChange({...follow, startManualStudy: {rule: choice('VERIFY', 'USB')}}));
      const legacy = await getPolicy(rear, 3), active = await getPolicy(rear, 4);
      assert.equal(legacy.policyId, before.policyId);
      assert.equal(legacy.source, 'LEGACY');
      assert.deepEqual(legacy.usbKeys, []);
      assert.deepEqual(active.actions, {...follow, startManualStudy: choice('VERIFY', 'USB')});
      assert.equal(active.source, 'CLASS');
      assert.equal(active.usbKeys[0].keyId, gradeKey.keyId);
      assert.notEqual(active.policyId, legacy.policyId);
      const ack = ({schemaVersion, revision, policyId}) => ({schemaVersion, revision, policyId, error: null});
      assert.equal((await observe(rear, 4, ack(legacy))).status, 200);
      const receiptOf = summary => summary.screens.find(screen => screen.bindingId === rear.binding.id).observed;
      let read = (await scope()).data;
      assert.equal(read.rooms[0].before.minimumReceiptSchema, 4);
      assert.notEqual(read.rooms[0].before.policyId, receiptOf(read).policyId);
      assert.equal((await observe(rear, 5, ack(active))).status, 200);
      read = (await scope()).data;
      assert.deepEqual(receiptOf(read), ack(active));
      const oldRead = (await request(scopeUrl('CLASS', seven.id), admin.token, undefined, '0.16', 3)).data;
      assert.equal(receiptOf(oldRead), null);
      const oldScreen = oldRead.screens.find(screen => screen.bindingId === rear.binding.id);
      assert.equal(oldScreen.lastApplied, null);
      assert.equal(oldScreen.lastAppliedAt, null);
      assert.equal((await request(path + '/preview', admin.token, {requestId: randomUUID(),
        change: change('CLASS', seven.id, 'SET_POLICY')}, '0.16', 3)).error.code, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');

      const oldClassRules = rules(choice('ALLOW'), choice('DENY'));
      await done(change('CLASS', eight.id, 'SET_POLICY', {actions: oldClassRules}));
      await publish(gradeChange({...oldClassRules, switchClassroomMode: null, startManualStudy: choice('DENY')}));
      assert.deepEqual((await getPolicy(neighbor, 4)).actions, {...oldClassRules, switchClassroomMode: null, startManualStudy: choice('DENY')},
        'the existing whole class keeps its old rows and follows the new grade action');
      await publish(classChange({...follow, startManualStudy: {rule: null}}));
      const ownLegacy = await getPolicy(rear, 4);
      assert.equal(ownLegacy.actions.startManualStudy, null);
      assert.equal(ownLegacy.policyId, (await getPolicy(rear, 3)).policyId);
      assert.equal((await scope()).data.rooms[0].before.actionOrigins.startManualStudy, 'CLASS');
      await publish(classChange(follow));
      assert.deepEqual((await getPolicy(rear, 4)).actions.startManualStudy, choice('DENY'));
      await publish(change('CLASS', eight.id, 'SET_POLICY'));
      await publish(gradeChange({...gradeRules, switchClassroomMode: null, startManualStudy: null}));
    });

    await t.test('grade permits manual recording, one class requires its existing password, and older receipts cannot confirm it', async () => {
      const v5 = (route, body) => request(route, owner.token, body, '0.16', 5);
      const recording = choice('ALLOW');
      const oldPolicy = await getPolicy(rear, 4);
      assert.equal((await getPolicy(rear, 5)).policyId, oldPolicy.policyId);
      const gradeChange = rule => change('GRADE', grade.id, 'SET_POLICY',
        {actions: {...gradeRules, switchClassroomMode: null, startManualStudy: null, startManualRecording: rule}});
      const follow = {stopScheduledMonitoring: null, exitBackground: null, switchClassroomMode: null, startManualStudy: null, startManualRecording: null};
      const classChange = overrides => ({...change('CLASS', seven.id, 'SET_POLICY'), classActionOverrides: overrides});
      const verify = classChange({...follow, startManualRecording: {rule: choice('VERIFY', 'CLASS_PASSWORD')}});
      const previewV5 = draft => v5(path + '/preview', {requestId: randomUUID(), change: draft});
      async function publish(draft) {
        const shown = await previewV5(draft);
        assert.equal(shown.data?.canApply, true, JSON.stringify(shown.error ?? shown.data?.issues));
        const applied = await v5(path, {requestId: randomUUID(), expectedVersion: shown.data.version, change: draft});
        assert.equal(applied.status, 200, JSON.stringify(applied.error));
      }
      await publish(gradeChange(recording));
      const blocked = (await previewV5(verify)).data;
      assert.equal(blocked.canApply, false);
      assert.deepEqual(blocked.issues.map(issue => issue.action), ['startManualRecording']);
      const management = `/schools/${school.id}/class-management/${rear.binding.id}`;
      const credential = (await request(management, owner.token)).data;
      assert.equal((await request(management, owner.token, {requestId: randomUUID(), expectedRevision: credential.revision,
        enabled: false, secret: randomBytes(24).toString('base64url')})).status, 200);
      await publish(verify);
      const oldHost = await getPolicy(rear, 4), newHost = await getPolicy(rear, 5), second = await getPolicy(neighbor, 5);
      assert.equal(oldHost.policyId, oldPolicy.policyId);
      assert.deepEqual(oldHost.usbKeys, oldPolicy.usbKeys);
      assert.equal(Object.hasOwn(oldHost.actions, 'startManualRecording'), false);
      assert.equal(newHost.source, 'CLASS');
      assert.deepEqual(newHost.actions.startManualRecording, choice('VERIFY', 'CLASS_PASSWORD'));
      assert.deepEqual(second.actions.startManualRecording, recording);
      assert.equal(second.source, 'GRADE');
      const ack = ({schemaVersion, revision, policyId}) => ({schemaVersion, revision, policyId, error: null});
      assert.equal((await observe(rear, 6, ack(oldHost))).status, 200);
      const roomPath = scopeUrl('CLASS', seven.id);
      const screen = scope => scope.screens.find(candidate => candidate.bindingId === rear.binding.id);
      const view = (await v5(roomPath)).data;
      assert.equal(view.rooms[0].before.minimumReceiptSchema, 5);
      assert.equal(view.rooms[0].before.policyId, newHost.policyId);
      assert.notEqual(screen(view).observed.policyId, newHost.policyId);
      assert.equal((await observe(rear, 7, ack(newHost))).status, 200);
      assert.deepEqual(screen((await v5(roomPath)).data).observed, ack(newHost));
      const old = (await request(roomPath, owner.token, undefined, '0.16', 4)).data;
      assert.equal(screen(old).observed, null);
      assert.equal((await request(path + '/preview', owner.token, {requestId: randomUUID(),
        change: change('CLASS', seven.id, 'SET_POLICY')}, '0.16', 4)).error.code, 'ACTION_POLICY_CLIENT_UPGRADE_REQUIRED');
      await publish(classChange(follow));
      await publish(gradeChange(null));
      await prisma.npepClassManagement.delete({where: {schoolId_classId: {schoolId: school.id, classId: seven.id}}});
    });

    await t.test('revoke the last key with an explicit warning and only reissue confirmed same-school revoked media', async () => {
      const fresh = {...key('找回后重新登记', gradeKey.mediaHash), replaces: {keyId: gradeKey.keyId, mediaHash: gradeKey.mediaHash, secretHash: gradeKey.secretHash}};
      const issue = usbKey => change('GRADE', grade.id, 'REGISTER_USB', {usbKey});
      const remove = change('GRADE', grade.id, 'REVOKE_USB', {keyId: gradeKey.keyId});
      assert.equal((await preview(issue(fresh))).error.code, 'ACTION_POLICY_USB_REGISTERED');
      const {preview: revoked} = await done(remove);
      assert.equal(revoked.issues.length, 4);
      assert.deepEqual((await getPolicy(rear)).usbKeys, []);
      assert.equal((await preview(issue(gradeKey))).error.code, 'ACTION_POLICY_USB_REGISTERED');
      assert.equal((await preview(issue({...fresh, replaces: {...fresh.replaces, secretHash: hex()}}))).error.code, 'ACTION_POLICY_USB_REISSUE_UNAVAILABLE');
      await done(issue(fresh), admin);
      const material = (await getPolicy(rear)).usbKeys;
      assert.equal(material.length, 1);
      assert.equal(material[0].keyId, fresh.keyId);
      assert.equal(material[0].secretHash, fresh.secretHash);
      assert.notEqual(material[0].secretHash, gradeKey.secretHash);
      assert.ok(!JSON.stringify(await request(scopeUrl('GRADE', grade.id), owner.token)).includes(fresh.secretHash));
      const stale = (await preview(change('GRADE', grade.id, 'SET_POLICY'))).data;
      await prisma.accountSession.update({where: {id: owner.id}, data: {revokedAt: new Date()}});
      assert.equal((await apply(change('GRADE', grade.id, 'SET_POLICY'), stale.version)).status, 401);
      assert.equal((await getPolicy(rear)).source, 'GRADE');
    });

    await t.test('revoke original registrations for an archived term, stopped class or missing scope without reactivation', async () => {
      const oldKey = key('上学期教室钥匙');
      const registerOld = change('GRADE', grade.id, 'REGISTER_USB', {usbKey: oldKey});
      await done(registerOld, admin);
      const history = `${path}/history-usb`;
      assert.deepEqual((await request(history, admin.token)).data.keys, []);
      await prisma.academicTerm.update({where: {id: term.id}, data: {status: 'ARCHIVED'}});
      const next = await prisma.academicTerm.create({data: {schoolId: school.id, name: '新学期', academicYear: 2099, semester: 2, status: 'ACTIVE'}});
      const nextGrade = await prisma.grade.create({data: {termId: next.id, name: grade.name, code: grade.code}});
      const nextRoom = (name, code) => prisma.workspace.create({data: {termId: next.id, gradeId: nextGrade.id, type: 'ADMIN_CLASS', name, code}});
      const stopped = await nextRoom('原班后来停用', '07');
      const missing = await nextRoom('原班后来删除', '08');
      const inNewTerm = (kind, id, operation, data) => ({...change(kind, id, operation, data), termId: next.id});
      const stoppedKey = key('已停用班级的钥匙'), missingKey = key('已删除班级的钥匙');
      await done(inNewTerm('CLASS', stopped.id, 'REGISTER_USB', {usbKey: stoppedKey}), admin);
      await done(inNewTerm('CLASS', missing.id, 'REGISTER_USB', {usbKey: missingKey}), admin);
      await prisma.workspace.update({where: {id: stopped.id}, data: {isActive: false}});
      await prisma.workspace.delete({where: {id: missing.id}});
      const listing = (await request(history, admin.token)).data;
      const find = key => listing.keys.find(row => row.keyId === key.keyId);
      assert.deepEqual(find(oldKey), {keyId: oldKey.keyId, label: oldKey.label,
        term: {id: term.id, name: term.name, status: 'ARCHIVED'}, scopeKind: 'GRADE', scopeId: grade.id, scopeState: 'PRESENT', scopeName: grade.name});
      assert.equal(find(stoppedKey).term.status, 'ACTIVE');
      assert.equal(find(stoppedKey).scopeState, 'INACTIVE');
      assert.equal(find(missingKey).scopeState, 'MISSING');
      assert.equal((await request(history, otherAdmin.token)).status, 403);
      assert.equal((await request(history, teacher.token)).status, 403);
      assert.equal((await preview(registerOld, admin)).error.code, 'ACTION_POLICY_TERM_CHANGED');
      assert.equal((await preview(change('GRADE', grade.id, 'SET_POLICY'), admin)).error.code, 'ACTION_POLICY_TERM_CHANGED');
      assert.equal((await preview(inNewTerm('CLASS', stopped.id, 'SET_POLICY', {actions: rules(choice('DENY'), choice('DENY'))}), admin)).error.code,
        'ACTION_POLICY_SCOPE_NOT_FOUND');
      assert.equal((await preview(inNewTerm('GRADE', nextGrade.id, 'REVOKE_USB', {keyId: oldKey.keyId}), admin)).error.code, 'ACTION_POLICY_USB_CHANGED');
      const sameMedia = key('旧盘的新钥匙', oldKey.mediaHash);
      const newRegistration = inNewTerm('GRADE', nextGrade.id, 'REGISTER_USB', {usbKey: {...sameMedia,
        replaces: {keyId: oldKey.keyId, mediaHash: oldKey.mediaHash, secretHash: oldKey.secretHash}}});
      assert.equal((await preview(newRegistration, admin)).error.code, 'ACTION_POLICY_USB_REGISTERED');

      const forgetStopped = inNewTerm('CLASS', stopped.id, 'REVOKE_USB', {keyId: stoppedKey.keyId});
      const obsolete = (await preview(forgetStopped, admin)).data;
      assert.equal(obsolete.historicalTerm.status, 'ACTIVE');
      assert.equal(obsolete.historicalScopeState, 'INACTIVE');
      await prisma.workspace.update({where: {id: stopped.id}, data: {isActive: true}});
      assert.equal((await apply(forgetStopped, obsolete.version, admin)).error.code, 'ACTION_POLICY_STALE');
      await prisma.workspace.update({where: {id: stopped.id}, data: {isActive: false}});
      assert.equal((await done(forgetStopped, admin)).receipt.keyId, stoppedKey.keyId);
      assert.equal((await prisma.workspace.findUnique({where: {id: stopped.id}})).isActive, false);
      const gone = await done(inNewTerm('CLASS', missing.id, 'REVOKE_USB', {keyId: missingKey.keyId}), admin);
      assert.deepEqual(gone.preview.rooms, []);
      assert.equal(gone.receipt.scopeId, missing.id);

      const forgetOld = change('GRADE', grade.id, 'REVOKE_USB', {keyId: oldKey.keyId});
      const originalPreview = (await preview(forgetOld, admin)).data;
      assert.ok(originalPreview.screens.some(screen => screen.bindingId === rear.binding.id));
      const [{data: before}] = await prisma.$queryRaw`SELECT data FROM "NpepClassroomActionState" WHERE "schoolId"=${school.id}`;
      await prisma.academicTerm.update({where: {id: next.id}, data: {status: 'DRAFT'}});
      assert.equal((await request(path, admin.token)).data.term, null);
      assert.equal((await apply(forgetOld, originalPreview.version, admin)).error.code, 'ACTION_POLICY_STALE');
      const saved = await done(forgetOld, admin);
      assert.equal(saved.receipt.termId, term.id);
      assert.deepEqual((await request(`${path}/receipts/${saved.receipt.requestId}`, admin.token)).data, saved.receipt);
      assert.equal((await request(history, admin.token)).data.keys.some(row => row.keyId === oldKey.keyId), false);
      const [{data: after}] = await prisma.$queryRaw`SELECT data FROM "NpepClassroomActionState" WHERE "schoolId"=${school.id}`;
      assert.deepEqual(after.rules, before.rules);
      assert.equal((await prisma.academicTerm.findUnique({where: {id: term.id}})).status, 'ARCHIVED');
      assert.equal((await prisma.academicTerm.findUnique({where: {id: next.id}})).status, 'DRAFT');

      await prisma.academicTerm.update({where: {id: next.id}, data: {status: 'ACTIVE'}});
      assert.equal((await preview(inNewTerm('GRADE', nextGrade.id, 'REGISTER_USB', {usbKey: oldKey}), admin)).error.code, 'ACTION_POLICY_USB_REGISTERED');
      assert.equal((await done(newRegistration, admin)).receipt.keyId, sameMedia.keyId);
      assert.equal((await request(`${path}/scope/${next.id}/GRADE/${nextGrade.id}`, admin.token)).data.usbKeys[0].keyId, sameMedia.keyId);
    });
  });
