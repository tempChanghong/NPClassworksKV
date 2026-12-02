import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createNpepRouter} from '../../routes/v2/npep.js';
import {defaultStudySettings} from '../../domain/npep/studySettings.js';
import {validateStudyDevice} from '../../domain/npep/studyDevice.js';
import {studyHomeworkDate} from '../../services/npepStudyHomework.js';
import {hash} from '../../domain/npep/wire.js';

export async function verifyStudyHomeworkSnapshotDatabase(t, {fixture, request, prisma, req, activate, open, deployment}) {
  await t.test('0.12 large homework reuses a shared snapshot and fences revisions, expiry and restarted sessions', async t => {
    const f = await fixture(), device = await activate(f);
    const settings = defaultStudySettings();
    settings.schedule.effectiveFrom = studyHomeworkDate();
    settings.schedule.rules[0].days = [1];
    await prisma.npepStudySetting.create({data: {
      schoolId: f.school.id, termId: f.term.id, targetType: 'CLASS', targetId: f.workspace.id,
      revision: 1, policy: {mode: 'Override', settings}, updatedBy: f.account.id, updatedAt: new Date(),
    }});
    const date = studyHomeworkDate();
    const draft = '🙂第 82–83 页'.repeat(91000);
    const subject = await prisma.subject.create({data: {schoolId: f.school.id, code: 'WORK', name: '物理'}});
    const assignment = await prisma.publication.create({data: {
      type: 'ASSIGNMENT', status: 'PUBLISHED', title: '讲义', content: draft, subjectId: subject.id,
      boardDate: new Date(`${date}T00:00:00Z`), publishAt: new Date(Date.now() - 1000),
      targets: {create: {workspaceId: f.workspace.id}},
    }});

    const count = {full: 0, light: 0};
    async function replica() {
      const client = prisma.$extends({query: {publication: {findMany({args, query}) {
        if (args.select?.content) count.full++;
        else count.light++;
        return query(args);
      }}}});
      const app = express();
      app.use('/api/v2/npep', createNpepRouter({client, deployment, rateLimits: false}));
      const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      });
      t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      });
      return `http://127.0.0.1:${server.address().port}/api/v2/npep/device/study-settings/homework`;
    }
    const firstReplica = await replica(), nextReplica = await replica();

    const configuration = await request('/device/study-settings', {auth: device.auth, headers: {'X-NPEP-Version': '0.10'}});
    assert.equal(configuration.status, 200);
    const version = configuration.data.version;
    const contextFor = session => ({identity: configuration.data.identity, runId: session.body.runId,
      sessionId: session.sessionId, statusEpoch: session.statusEpoch});
    async function applied(context, sequence, active = false) {
      const phase = active ? {phase: 'Active', reason: 'WINDOW_ACTIVE', clockReady: true,
        schoolNow: `${date}T19:30:00.000`, window: {start: `${date}T19:15:00.000`, end: `${date}T21:30:00.000`}}
        : {phase: 'Blocked', reason: 'SCHOOL_CLOCK_UNAVAILABLE', clockReady: false, schoolNow: null, window: null};
      const body = req({context, sequence, status: {version, policyState: 'APPLIED', presentationState: 'NOT_INTEGRATED',
        captureState: 'NOT_INTEGRATED', ...phase}});
      const response = await request('/device/study-settings/receipt', {auth: device.auth, body, headers: {'X-NPEP-Version': '0.10'}});
      assert.equal(response.status, 200, response.error?.code);
    }
    const firstSession = await open(device), context = contextFor(firstSession);
    await applied(context, 1);
    async function read(origin, index = 0, snapshotId = null, scope = context, manual = true) {
      const body = req({context: scope, version, date, ...(manual ? {purpose: 'Manual'} : {}), index, snapshotId});
      const response = await fetch(origin, {method: 'POST', signal: AbortSignal.timeout(5000), body: JSON.stringify(body),
        headers: {Authorization: `Bearer ${device.auth}`, 'Content-Type': 'application/json',
          'X-NPEP-Version': '0.12', 'X-Request-Id': body.requestId}});
      const reply = await response.json();
      assert.equal(reply.protocolVersion, '0.12');
      assert.equal(reply.requestId, body.requestId);
      if (response.ok) assert.ok(validateStudyDevice('homeworkChunk', reply.data));
      return {status: response.status, ...reply};
    }
    const first = await read(firstReplica);
    assert.equal(first.status, 200, first.error?.code);
    assert.ok(first.data.count > 100);
    const chunks = [Buffer.from(first.data.data, 'base64')];
    for (let index = 1; index < first.data.count; index++) {
      if (index % 20 === 0) await applied(context, index + 1);
      const next = await read(nextReplica, index, first.data.snapshotId);
      assert.equal(next.status, 200, next.error?.code);
      assert.equal(next.data.snapshotId, first.data.snapshotId);
      chunks.push(Buffer.from(next.data.data, 'base64'));
    }
    const bytes = Buffer.concat(chunks);
    assert.equal(hash(bytes), first.data.snapshotId);
    assert.ok(bytes.length > 1700000);
    assert.equal(JSON.parse(bytes).items[0].content, draft);
    assert.equal(count.full, 1);
    assert.equal((await read(nextReplica)).data.snapshotId, first.data.snapshotId);
    assert.equal(count.full, 1, 'unchanged first-page refresh has no full projection');

    await applied(context, 200, true);
    const scheduled = await read(nextReplica, 0, null, context, false);
    assert.equal(scheduled.status, 200, scheduled.error?.code);
    assert.equal(scheduled.data.snapshotId, first.data.snapshotId);
    assert.equal((await read(firstReplica, 1, first.data.snapshotId)).status, 200);
    assert.equal((await read(firstReplica, 1, scheduled.data.snapshotId, context, false)).status, 200);
    assert.equal(count.full, 2, 'each purpose has its own bounded snapshot');

    await prisma.subject.update({where: {id: subject.id}, data: {name: '新科目名'}});
    assert.equal((await read(nextReplica, 1, first.data.snapshotId)).error.code, 'HOMEWORK_CHANGED');
    assert.equal(count.full, 2, 'stale continuation must not rebuild');
    const renamed = await read(nextReplica);
    assert.notEqual(renamed.data.snapshotId, first.data.snapshotId);
    await prisma.publication.update({where: {id: assignment.id}, data: {status: 'WITHDRAWN', revision: {increment: 1}}});
    assert.equal((await read(firstReplica, 1, renamed.data.snapshotId)).error.code, 'HOMEWORK_CHANGED');
    const empty = await read(firstReplica);
    assert.deepEqual(JSON.parse(Buffer.from(empty.data.data, 'base64')).items, []);

    await prisma.publication.update({where: {id: assignment.id}, data: {
      status: 'PUBLISHED', expiresAt: new Date(Date.now() - 1000), revision: {increment: 1},
    }});
    assert.equal((await read(nextReplica)).data.snapshotId, empty.data.snapshotId);
    await prisma.publication.update({where: {id: assignment.id}, data: {
      expiresAt: new Date(Date.now() + 60000), revision: {increment: 1},
    }});
    const restored = await read(firstReplica);
    assert.equal(restored.status, 200);
    assert.notEqual(restored.data.snapshotId, empty.data.snapshotId);
    await prisma.$executeRaw`UPDATE "NpepStudyHomeworkSnapshot" SET "expiresAt"=clock_timestamp() - interval '1 second'
      WHERE "deviceId"=${device.deviceId}::uuid`;
    assert.equal((await read(nextReplica, 1, restored.data.snapshotId)).error.code, 'HOMEWORK_CHANGED');

    const laterSession = await open(device, firstSession.statusEpoch), laterContext = contextFor(laterSession);
    await applied(laterContext, 1);
    const later = await read(nextReplica, 0, null, laterContext);
    assert.equal(later.data.snapshotId, restored.data.snapshotId, 'unchanged bytes still have the same verified digest');
    assert.equal((await read(nextReplica, 1, restored.data.snapshotId)).error.code, 'SESSION_SUPERSEDED');
    assert.equal((await read(nextReplica, 1, later.data.snapshotId, laterContext)).status, 200);
    await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {npepBindingRevision: {increment: 1}}});
    assert.equal((await read(nextReplica, 1, later.data.snapshotId, laterContext)).status, 401);
    await prisma.$executeRaw`DELETE FROM "NpepStudyHomeworkSnapshot" WHERE "deviceId"=${device.deviceId}::uuid`;
    await prisma.publication.delete({where: {id: assignment.id}});
  });
}
