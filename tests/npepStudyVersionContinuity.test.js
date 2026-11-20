import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {defaultStudySettings, validateStudyWrite} from '../domain/npep/studySettings.js';
import {validateStudyDevice} from '../domain/npep/studyDevice.js';
import {createNpepStudySettingsService} from '../services/npepStudySettingsService.js';
import {createNpepStudyDeviceService} from '../services/npepStudyDeviceService.js';

// Exercise the real admin preview/save and device configuration services. Only
// persistence and authenticated binding lookup are in-memory; no Prisma/server.
function fixture({classOverride = true} = {}) {
  const settings = defaultStudySettings();
  settings.schedule.effectiveFrom = '2026-10-12';
  settings.schedule.rules[0].days = [1, 2, 3, 4, 5];
  const policies = [
    {targetType: 'GRADE', targetId: 'grade', revision: 1, policy: {mode: 'Override', settings: structuredClone(settings)}},
    {targetType: 'CLASS', targetId: 'one', revision: 1, policy: classOverride
      ? {mode: 'Override', settings: structuredClone(settings)} : {mode: 'Inherit', settings: null}},
  ];
  const scope = {schoolId: 'school', termId: 'term', classId: 'one', gradeId: 'grade'};
  const device = {id: randomUUID(), serverInstanceId: randomUUID(), deploymentEpoch: randomUUID(), bindingRevision: 1};
  const claims = {accountId: 'synthetic-admin'};
  const requests = new Map(), audits = [];
  const tx = {npepAudit: {create: async ({data}) => audits.push(data)}};
  const base = {
    withScheduleAdmin: async (actor, schoolId, work) => {
      assert.equal(actor.accountId, claims.accountId); assert.equal(schoolId, 'school');
      return work(tx, {serverInstanceId: device.serverInstanceId, deploymentEpoch: device.deploymentEpoch});
    },
    withRuntimeDevice: async (auth, work) => {
      assert.equal(auth.id, device.id); return work(tx, device);
    },
  };
  const repo = {
    catalog: async () => ({termId: 'term', grades: [{id: 'grade'}], classes: [
      {id: 'one', name: '一班', gradeId: 'grade', pairedDevices: 1},
      {id: 'two', name: '二班', gradeId: 'other-grade', pairedDevices: 0},
    ]}),
    settings: async () => structuredClone(policies),
    legacyNoisePolicies: async () => [],
    homeworkSources: async (_tx, _schoolId, _termId, ids) => ids.map(id => ({id, name: id, sourceClassIds: [id]})),
    request: async (_tx, _schoolId, id) => requests.get(id),
    save: async (_tx, _schoolId, actorId, body, result, fingerprint) => {
      const row = policies.find(value => value.targetType === body.targetType && value.targetId === body.targetId);
      assert.ok(row, 'fixture writes must target an existing policy');
      Object.assign(row, {revision: result.revision, policy: structuredClone(body.policy)});
      requests.set(body.requestId, {actorId, digest: fingerprint, result: structuredClone(result)});
    },
  };
  const admin = createNpepStudySettingsService(base, repo);
  const runtime = createNpepStudyDeviceService(base, {settings: repo.settings, scope: async () => structuredClone(scope)});
  const row = type => policies.find(value => value.targetType === type);
  const read = async () => {
    const result = await runtime.read({id: device.id});
    assert.equal(validateStudyDevice('configuration', result), true);
    return result;
  };
  const prepare = async (type = 'CLASS', policy = row(type).policy) => {
    const target = row(type);
    const body = {requestId: randomUUID(), termId: 'term', targetType: type, targetId: target.targetId,
      expectedRevision: target.revision, policy: structuredClone(policy)};
    const preview = await admin.preview(claims, 'school', body);
    body.expectedPreviewFingerprint = preview.previewFingerprint;
    assert.equal(validateStudyWrite(body), true);
    return {body, preview};
  };
  return {policies, scope, device, audits, claims, row, read, prepare,
    save: body => admin.save(claims, 'school', body)};
}

for (const classOverride of [false, true]) {
  test(`unchanged ${classOverride ? 'class override' : 'inherited'} saves advance edit revisions without changing the device version`, async () => {
    const f = fixture({classOverride});
    const first = await f.read();
    for (let index = 0; index < 3; index++) {
      const revision = f.row('CLASS').revision;
      const {body, preview} = await f.prepare();
      assert.equal(preview.changedClasses, 0);
      const saved = await f.save(body);
      assert.equal(saved.changedClasses, 0); assert.equal(saved.revision, revision + 1);
      const current = await f.read();
      assert.deepEqual(current.effective, first.effective);
      assert.equal(current.version, first.version);
      assert.equal(current.revisions.classroom, revision + 1);
      assert.equal(current.executionState, 'NOT_VERIFIED');
      assert.deepEqual(await f.save(body), saved, 'same request replay remains idempotent');
      assert.equal(f.row('CLASS').revision, revision + 1);
    }
    assert.equal(f.audits.length, 3, 'each explicit save is still audited once');
  });
}

test('a real grade edit cannot disturb the version of a class that fully overrides it', async () => {
  const f = fixture(), before = await f.read();
  const grade = structuredClone(f.row('GRADE').policy);
  grade.settings.homework.rotationSeconds = 120;
  const {body, preview} = await f.prepare('GRADE', grade);
  assert.equal(preview.changedClasses, 0);
  const saved = await f.save(body), after = await f.read();
  assert.equal(saved.changedClasses, 0); assert.equal(saved.revision, 2);
  assert.deepEqual(after.revisions, {grade: 2, classroom: 1});
  assert.deepEqual(after.effective, before.effective); assert.equal(after.version, before.version);
});

for (const [name, edit] of [
  ['schedule', policy => { policy.settings.schedule.rules[0].start = '19:00'; }],
  ['homework source', policy => { policy.settings.homework = {...policy.settings.homework,
    enabled: true, sourceMode: 'SelectedClasses', sourceClassIds: ['two']}; }],
  ['estimated threshold', policy => { policy.settings.noise.estimated.highDbA = 70; }],
  ['presentation', policy => { policy.settings.presentation.noiseDisplay = 'Status'; }],
]) {
  test(`an effective ${name} change must produce a new device version`, async () => {
    const f = fixture(), before = await f.read();
    const changed = structuredClone(f.row('CLASS').policy); edit(changed);
    const {body, preview} = await f.prepare('CLASS', changed);
    assert.equal(preview.changedClasses, 1);
    assert.equal((await f.save(body)).changedClasses, 1);
    const after = await f.read();
    assert.notDeepEqual(after.effective, before.effective); assert.notEqual(after.version, before.version);
  });
}

test('an effective inherited grade edit changes the device version', async () => {
  const f = fixture({classOverride: false}), before = await f.read();
  const grade = structuredClone(f.row('GRADE').policy); grade.settings.homework.rotationSeconds = 120;
  const {body, preview} = await f.prepare('GRADE', grade);
  assert.equal(preview.changedClasses, 1); await f.save(body);
  const after = await f.read();
  assert.notDeepEqual(after.effective, before.effective); assert.notEqual(after.version, before.version);
});

for (const key of ['schoolId', 'termId', 'classId', 'gradeId']) {
  test(`validated ${key} scope changes cannot reuse the old device version even with identical settings`, async () => {
    const f = fixture(), before = await f.read();
    f.scope[key] += '-replacement';
    // Keep policy resolution equal to isolate the validated scope boundary.
    if (key === 'classId') f.row('CLASS').targetId = f.scope.classId;
    if (key === 'gradeId') f.row('GRADE').targetId = f.scope.gradeId;
    const after = await f.read();
    assert.deepEqual(after.effective, before.effective); assert.notDeepEqual(after.scope, before.scope);
    assert.notEqual(after.version, before.version);
  });
}

for (const key of ['serverInstanceId', 'deploymentEpoch', 'id', 'bindingRevision']) {
  test(`a changed ${key} binding identity invalidates the old device version`, async () => {
    const f = fixture(), before = await f.read();
    f.device[key] = key === 'bindingRevision' ? f.device[key] + 1 : randomUUID();
    const after = await f.read();
    assert.deepEqual(after.effective, before.effective); assert.deepEqual(after.scope, before.scope);
    assert.notDeepEqual(after.identity, before.identity); assert.notEqual(after.version, before.version);
  });
}

test('stable device versions do not weaken optimistic edit revisions', async () => {
  const f = fixture(), before = await f.read();
  const stale = await f.prepare(), concurrent = await f.prepare();
  await f.save(concurrent.body);
  assert.equal((await f.read()).version, before.version);
  await assert.rejects(f.save(stale.body), {code: 'STUDY_SETTING_VERSION_CONFLICT'});
  assert.equal(f.row('CLASS').revision, 2); assert.equal(f.audits.length, 1);
});

test('a changed grade revision still invalidates an old preview even when the class device version stays stable', async () => {
  const f = fixture(), before = await f.read();
  const staleClass = await f.prepare();
  const grade = structuredClone(f.row('GRADE').policy); grade.settings.homework.rotationSeconds = 120;
  const concurrentGrade = await f.prepare('GRADE', grade);
  await f.save(concurrentGrade.body);
  assert.equal((await f.read()).version, before.version);
  await assert.rejects(f.save(staleClass.body), {code: 'STUDY_PREVIEW_CHANGED'});
  assert.equal(f.row('CLASS').revision, 1); assert.equal(f.audits.length, 1);
});
