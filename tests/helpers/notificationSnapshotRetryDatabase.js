import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {validateNotification} from '../../domain/npep/notifications.js';
import {createNpepRouter} from '../../routes/v2/npep.js';

export async function verifyNotificationSnapshotRetryDatabase(t, {fixture, activate, notification, prisma, deployment, requestN2, req}) {
  await t.test('N2 overlapping first pages keep an unchanged cross-server cursor and its fixed expiry', async t => {
    const f = await fixture(), device = await activate(f);
    for (let index = 0; index < 23; index++) {
      await notification(f, {title: `快照重试通知 ${index}`});
    }
    const app = express();
    app.use('/api/v2/npep', createNpepRouter({deployment, rateLimits: false}));
    const server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });

    const endpoint = '/device/notifications';
    const stored = () => prisma.npepNotificationSnapshot.findUnique({where: {deviceId: device.deviceId}});
    const read = (cursor, headers = {}) => requestN2(cursor ? `${endpoint}?cursor=${cursor}` : endpoint, {auth: device.auth, headers});
    async function alternate(requestId = randomUUID()) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v2/npep${endpoint}`, {
        signal: AbortSignal.timeout(5000),
        headers: {Authorization: `Bearer ${device.auth}`, 'X-NPEP-Version': '0.2', 'X-Request-Id': requestId},
      });
      const reply = await response.json();
      assert.equal(response.status, 200, reply.error?.code);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(reply.protocolVersion, '0.2');
      assert.equal(reply.requestId, requestId);
      assert.ok(validateNotification('snapshot', reply.data));
      return reply.data;
    }
    const receipts = (...events) => requestN2('/device/notification-receipts', {auth: device.auth, body: req({events})});
    const delivered = await read(null);
    assert.equal(delivered.status, 200, delivered.error?.code);
    assert.equal(delivered.data.items.length, 20);
    const initial = await stored();
    const lostRequestId = randomUUID();
    await alternate(lostRequestId);
    const retried = await alternate(lostRequestId);
    const parallel = await read(delivered.data.nextCursor);
    assert.equal(parallel.status, 200, parallel.error?.code);
    assert.equal(retried.snapshotId, delivered.data.snapshotId);
    assert.equal(retried.nextCursor, delivered.data.nextCursor);
    assert.deepEqual(retried.items, delivered.data.items);
    assert.equal(parallel.data.snapshotId, delivered.data.snapshotId);
    assert.equal(parallel.data.items.length, 3);
    assert.equal(parallel.data.nextCursor, null);
    assert.equal((await stored()).expiresAt.getTime(), initial.expiresAt.getTime());
    assert.equal(await prisma.npepNotificationExposure.count({where: {deviceId: device.deviceId}}), 23);

    const {publicationId, revision} = parallel.data.items[0];
    await prisma.publication.update({where: {id: publicationId}, data: {content: '新修订', revision: {increment: 1}}});
    assert.equal((await read(delivered.data.nextCursor)).error.code, 'SNAPSHOT_INVALIDATED');
    const edited = await alternate();
    assert.notEqual(edited.snapshotId, delivered.data.snapshotId);
    assert.equal((await read(delivered.data.nextCursor)).error.code, 'SNAPSHOT_EXPIRED');
    const originalEvent = {eventId: randomUUID(), publicationId, revision, stage: 'RECEIVED', occurredAt: new Date().toISOString()};
    const unseen = {...originalEvent, eventId: randomUUID(), revision: revision + 1};
    const evidence = await receipts(originalEvent, unseen);
    assert.equal(evidence.data.results[0].status, 'ACCEPTED');
    assert.equal(evidence.data.results[1].code, 'NOTICE_NOT_AVAILABLE');
    assert.equal((await receipts(originalEvent)).data.results[0].status, 'DUPLICATE');

    await prisma.publication.update({where: {id: publicationId}, data: {status: 'WITHDRAWN'}});
    assert.equal((await read(edited.nextCursor)).error.code, 'SNAPSHOT_INVALIDATED');
    const withdrawn = await alternate();
    const withdrawnTail = await read(withdrawn.nextCursor);
    assert.equal(withdrawnTail.status, 200, withdrawnTail.error?.code);
    assert.ok(![...withdrawn.items, ...withdrawnTail.data.items].some(item => item.publicationId === publicationId));

    const expiring = withdrawnTail.data.items[0].publicationId;
    await prisma.publication.update({where: {id: expiring}, data: {expiresAt: new Date(0)}});
    assert.equal((await read(withdrawn.nextCursor)).error.code, 'SNAPSHOT_INVALIDATED');
    const visible = await alternate();
    await prisma.npepNotificationSnapshot.update({where: {deviceId: device.deviceId}, data: {expiresAt: new Date(0)}});
    assert.equal((await read(visible.nextCursor)).error.code, 'SNAPSHOT_EXPIRED');
    const [restored, concurrent] = await Promise.all([alternate(), read(null)]);
    assert.notEqual(restored.snapshotId, visible.snapshotId, 'the same content must get a new cursor after expiry');
    assert.equal(concurrent.status, 200, concurrent.error?.code);
    assert.equal(concurrent.data.snapshotId, restored.snapshotId, 'parallel leaders must agree on the renewed snapshot');
    assert.deepEqual(restored.items, visible.items);
    assert.equal((await read(restored.nextCursor)).status, 200);

    await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {npepBindingRevision: {increment: 1}}});
    assert.equal((await read(restored.nextCursor)).status, 401);
  });
}
