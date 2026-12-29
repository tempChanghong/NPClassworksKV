import {trashHomework, restoreHomework} from '../../services/homeworkTrash.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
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
    const draft = '🙂第 82–83 页'.repeat(110000);
    const subject = await prisma.subject.create({data: {schoolId: f.school.id, code: 'WORK', name: '物理'}});
    const assignment = await prisma.publication.create({data: {
      type: 'ASSIGNMENT', status: 'PUBLISHED', title: '讲义', content: draft, subjectId: subject.id,
      boardDate: new Date(`${date}T00:00:00Z`), publishAt: new Date(Date.now() - 1000),
      targets: {create: {workspaceId: f.workspace.id}},
    }});

    const count = {full: 0, light: 0};
    async function replica(rateLimits = false, diagnosticLog = () => {}) {
      const client = prisma.$extends({query: {publication: {findMany({args, query}) {
        if (args.select?.content) count.full++;
        else count.light++;
        return query(args);
      }}}});
      const app = express();
      app.use('/api/v2/npep', createNpepRouter({client, deployment, rateLimits, diagnosticLog}));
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
    async function applied(context, sequence, active = false, day = date) {
      const phase = active ? {phase: 'Active', reason: 'WINDOW_ACTIVE', clockReady: true,
        schoolNow: `${day}T19:30:00.000`, window: {start: `${day}T19:15:00.000`, end: `${day}T21:30:00.000`}}
        : {phase: 'Blocked', reason: 'SCHOOL_CLOCK_UNAVAILABLE', clockReady: false, schoolNow: null, window: null};
      const body = req({context, sequence, status: {version, policyState: 'APPLIED', presentationState: 'NOT_INTEGRATED',
        captureState: 'NOT_INTEGRATED', ...phase}});
      const response = await request('/device/study-settings/receipt', {auth: device.auth, body, headers: {'X-NPEP-Version': '0.10'}});
      assert.equal(response.status, 200, response.error?.code);
    }
    const firstSession = await open(device), context = contextFor(firstSession);
    await applied(context, 1);
    async function read(origin, index = 0, snapshotId = null, scope = context, manual = true, auth = device.auth) {
      const body = req({context: scope, version, date, ...(manual ? {purpose: 'Manual'} : {}), index, snapshotId});
      const response = await fetch(origin, {method: 'POST', signal: AbortSignal.timeout(5000), body: JSON.stringify(body),
        headers: {Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json',
          'X-NPEP-Version': '0.12', 'X-Request-Id': body.requestId}});
      const reply = await response.json();
      assert.equal(reply.protocolVersion, '0.12');
      assert.equal(reply.requestId, body.requestId);
      if (response.ok) assert.ok(validateStudyDevice('homeworkChunk', reply.data));
      return {status: response.status, retryAfter: Number(response.headers.get('Retry-After')), ...reply};
    }
    const first = await read(firstReplica);
    assert.equal(first.status, 200, first.error?.code);
    assert.ok(first.data.count > 100);
    const chunks = [Buffer.from(first.data.data, 'base64')];
    for (let start = 1; start < first.data.count; start += 3) {
      if (start % 18 === 1) await applied(context, start + 1);
      const batch = await Promise.all(Array.from({length: Math.min(3, first.data.count - start)}, (_, offset) =>
        read(offset === 1 ? firstReplica : nextReplica, start + offset, first.data.snapshotId)));
      for (const [offset, next] of batch.entries()) {
        assert.equal(next.status, 200, next.error?.code);
        assert.equal(next.data.index, start + offset);
        assert.equal(next.data.snapshotId, first.data.snapshotId);
        chunks.push(Buffer.from(next.data.data, 'base64'));
      }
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

    const nextDay = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
    await applied(context, 201, true, nextDay);
    assert.equal((await read(firstReplica, 1, scheduled.data.snapshotId, context, false)).error.code, 'STUDY_NOT_APPLIED');
    await applied(context, 202, true);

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

    await t.test('a trash and restore between batches each invalidate pending chunks', async () => {
      const previous = process.env.HOMEWORK_TRASH_ENABLED;
      const other = await prisma.subject.create({data: {schoolId: f.school.id, code: 'EXTRA', name: '数学'}});
      await prisma.workspace.update({where: {id: f.workspace.id}, data: {
        subjectRules: {create: {subjectId: other.id, deliveryMode: 'ADMIN_CLASS'}},
      }});
      const scope = {accountId: f.account.id, workspaceId: f.workspace.id};
      try {
        process.env.HOMEWORK_TRASH_ENABLED = 'true';
        const row = await prisma.publication.create({data: {
          type: 'ASSIGNMENT', status: 'PUBLISHED', title: '校对', content: '第八题', subjectId: other.id,
          authorAccountId: f.account.id, boardDate: new Date(date), publishAt: new Date(Date.now() - 1000),
          targets: {create: {workspaceId: f.workspace.id}},
        }});
        await applied(context, 203);
        const before = await read(firstReplica);
        const trash = await trashHomework({...scope, subjectId: other.id, boardDate: date, publicationId: row.id,
          expectedRevision: row.revision, clientRequestId: randomUUID()});
        const stale = async snapshot => {
          const replies = await Promise.all([1, 2, 3].map(index => read(nextReplica, index, snapshot)));
          for (const reply of replies) assert.equal(reply.error?.code, 'HOMEWORK_CHANGED');
        };
        await stale(before.data.snapshotId);
        const removed = await read(firstReplica);
        assert.equal(removed.data.snapshotId, restored.data.snapshotId, 'only the original large assignment remains');
        await restoreHomework({...scope, trashId: trash.trashId, expectedRevision: trash.deletedRevision, clientRequestId: randomUUID()});
        await stale(removed.data.snapshotId);
        const refreshed = await read(nextReplica);
        assert.notEqual(refreshed.data.snapshotId, before.data.snapshotId);
        assert.notEqual(refreshed.data.snapshotId, removed.data.snapshotId);
      } finally {
        if (previous === undefined) delete process.env.HOMEWORK_TRASH_ENABLED;
        else process.env.HOMEWORK_TRASH_ENABLED = previous;
        await prisma.homeworkTrashReceipt.deleteMany({where: {workspaceId: f.workspace.id}});
        await prisma.homeworkTrash.deleteMany({where: {schoolId: f.school.id}});
        await prisma.publication.deleteMany({where: {subjectId: other.id}});
      }
    });

    const laterSession = await open(device, firstSession.statusEpoch), laterContext = contextFor(laterSession);
    await applied(laterContext, 1);
    const later = await read(nextReplica, 0, null, laterContext);
    assert.equal(later.data.snapshotId, restored.data.snapshotId, 'unchanged bytes still have the same verified digest');
    assert.equal((await read(nextReplica, 1, restored.data.snapshotId)).error.code, 'SESSION_SUPERSEDED');
    assert.equal((await read(nextReplica, 1, later.data.snapshotId, laterContext)).status, 200);
    await t.test('0.12 rate lanes fit two full refreshes and a late-edit restart across KV instances', async () => {
      const diagnostics = [];
      const limited = await replica(true, entry => diagnostics.push(entry));
      const other = await replica(true, entry => diagnostics.push(entry));
      const left = 60_000 - Date.now() % 60_000;
      if (left < 25_000) await delay(left + 25);
      const bucket = Math.floor(Date.now() / 60_000);
      let sequence = 2;
      async function cycle(round, start, finish, beforeLast) {
        await applied(laterContext, sequence++);
        const page = await read(start, 0, null, laterContext);
        assert.equal(page.status, 200, `round ${round} first page: ${page.error?.code}`);
        assert.equal(page.data.count, 128);
        const parts = [Buffer.from(page.data.data, 'base64')];
        for (let index = 1; index < page.data.count; index++) {
          if (index % 20 === 0) await applied(laterContext, sequence++);
          if (beforeLast && index === page.data.count - 1) {
            await beforeLast();
            const stale = await read(finish, index, page.data.snapshotId, laterContext);
            assert.equal(stale.status, 409);
            assert.equal(stale.error.code, 'HOMEWORK_CHANGED');
            return page.data.snapshotId;
          }
          const next = await read(finish, index, page.data.snapshotId, laterContext);
          assert.equal(next.status, 200, `round ${round} fragment ${index}: ${next.error?.code}`);
          assert.equal(next.data.snapshotId, page.data.snapshotId);
          parts.push(Buffer.from(next.data.data, 'base64'));
        }
        assert.equal(hash(Buffer.concat(parts)), page.data.snapshotId);
        return page.data.snapshotId;
      }
      await cycle(1, limited, other);
      await cycle(2, other, limited);
      const obsolete = await cycle(3, limited, other, () => prisma.subject.update({where: {id: subject.id}, data: {name: '再次更正科目'}}));
      const current = await cycle(4, other, limited);
      assert.notEqual(current, obsolete);

      await applied(laterContext, sequence++);
      assert.equal((await read(limited, 1, null, laterContext)).status, 400);
      const badAuth = `npep1.${device.body.credentialId}.${'A'.repeat(43)}`;
      assert.equal((await read(other, 1, current, laterContext, true, badAuth)).status, 401);

      function assertLimited(reply) {
        assert.equal(reply.status, 429);
        assert.equal(reply.error.code, 'RATE_LIMITED');
        assert.ok(reply.retryAfter > 0 && reply.retryAfter <= 60);
        assert.equal(reply.retryAfter, reply.error.retryAfterSeconds);
      }
      // Four attempts have consumed 508 continuation slots, including the stale last page.
      for (let index = 1; index <= 4; index++) assert.equal((await read(limited, index, current, laterContext)).status, 200);
      assertLimited(await read(other, 5, current, laterContext));
      // Continuation exhaustion and switching instances leave the eight remaining starts available.
      for (let index = 0; index < 8; index++) assert.equal((await read(other, 0, null, laterContext)).status, 200);
      assertLimited(await read(limited, 0, null, laterContext));
      assert.equal(Math.floor(Date.now() / 60_000), bucket, 'all requests used the same rate window');
      assert.equal(diagnostics.filter(entry => entry.error === 'RATE_LIMITED').length, 2);
      assert.equal(diagnostics.filter(entry => entry.error === 'HOMEWORK_CHANGED').length, 1);
    });
    await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {npepBindingRevision: {increment: 1}}});
    assert.equal((await read(nextReplica, 1, later.data.snapshotId, laterContext)).status, 401);
    await prisma.$executeRaw`DELETE FROM "NpepStudyHomeworkSnapshot" WHERE "deviceId"=${device.deviceId}::uuid`;
    await prisma.publication.delete({where: {id: assignment.id}});
  });
}
