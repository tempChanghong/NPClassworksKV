import {randomUUID} from 'node:crypto';
import {Prisma} from '../generated/prisma/client.ts';
import {digest, displayText, fail} from '../domain/npep/wire.js';
import {nativeNoticeLimitViolations, NOTICE_CONTENT_LIMIT, NOTICE_TITLE_LIMIT} from '../domain/npep/notificationLimits.js';
import {resolveClassroomScreenWorkspaces} from './classroomScreenService.js';

const PAGE = 20, MAX_ITEMS = 500, MAX_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_ITEMS = 2 * MAX_ITEMS;
const ADMISSION_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_RECENT_EXPOSURES = 10000, MAX_RECENT_RECEIPTS = 100000;
const nonSupplementaryCodePoints = '[^\u{10000}-\u{10FFFF}]';
export const notificationCursor = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:\d{1,3}$/;
export function notificationProjection(row) {
  const item = {publicationId: row.id, revision: row.revision, title: row.title || '', content: row.content,
    priority: row.priority, publishAt: row.publishAt.toISOString(), expiresAt: row.expiresAt?.toISOString() || null,
    source: displayText(row.author?.name || '学校通知', 120).slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''),
    popupEnabled: row.priority !== 'MINOR' || row.contentJson?.popupEnabled === true};
  // Match .NET string.Length / IPC limits, including surrogate pairs.
  const overLimit = nativeNoticeLimitViolations(item.title, item.content);
  if (overLimit.title || overLimit.content) fail(503, 'SNAPSHOT_LIMIT_EXCEEDED');
  return item;
}

export function createNpepNotificationService(identity) {
  async function visible(tx, device, now) {
    const binding = await tx.classroomScreenBinding.findUnique({where: {id: device.screenBindingId},
      include: {administrativeClass: {include: {subjectRules: true}}}});
    const scopes = await resolveClassroomScreenWorkspaces(binding, tx);
    const where = {
      type: 'NOTICE', status: 'PUBLISHED', publishAt: {lte: now},
      OR: [{expiresAt: null}, {expiresAt: {gt: now}}],
      targets: {some: {workspaceId: {in: scopes.map(scope => scope.id)}}},
    };
    const candidates = await tx.publication.findMany({where, orderBy: {id: 'asc'}, take: MAX_SCAN_ITEMS + 1,
      select: {id: true}});
    if (candidates.length > MAX_SCAN_ITEMS) fail(503, 'SNAPSHOT_LIMIT_EXCEEDED');
    if (!candidates.length) return {items: [], legacyOmitted: false};

    const ids = candidates.map(row => row.id);
    await tx.$queryRaw`SELECT id FROM "Publication" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`;
    // Recheck visibility after a publication-write lock wait. Read only IDs until overlength rows have been excluded.
    const current = await tx.publication.findMany({where: {...where, id: {in: ids}}, select: {id: true}});
    if (!current.length) return {items: [], legacyOmitted: false};
    const currentIds = current.map(row => row.id);
    // A supplementary code point takes one extra UTF-16 unit. Keep arbitrarily large legacy text in PostgreSQL.
    const legacy = await tx.$queryRaw`SELECT id FROM "Publication" WHERE id IN (${Prisma.join(currentIds)}) AND (
      CASE WHEN char_length(title) > ${NOTICE_TITLE_LIMIT} THEN TRUE
        ELSE char_length(title) + char_length(regexp_replace(title COLLATE "C", ${nonSupplementaryCodePoints}, '', 'g'))
          > ${NOTICE_TITLE_LIMIT} END
      OR CASE WHEN char_length(content) > ${NOTICE_CONTENT_LIMIT} THEN TRUE
        ELSE char_length(content) + char_length(regexp_replace(content COLLATE "C", ${nonSupplementaryCodePoints}, '', 'g'))
          > ${NOTICE_CONTENT_LIMIT} END)`;
    const legacyIds = new Set(legacy.map(row => row.id));
    const eligibleIds = currentIds.filter(id => !legacyIds.has(id));
    if (eligibleIds.length > MAX_ITEMS) fail(503, 'SNAPSHOT_LIMIT_EXCEEDED');
    const rows = eligibleIds.length ? await tx.publication.findMany({where: {id: {in: eligibleIds}}, orderBy: {id: 'asc'},
      include: {author: {select: {name: true}}}}) : [];
    const items = rows.map(notificationProjection);
    if (Buffer.byteLength(JSON.stringify(items)) > MAX_BYTES) fail(503, 'SNAPSHOT_LIMIT_EXCEEDED');
    return {items, legacyOmitted: legacyIds.size > 0};
  }
  return {
    snapshot: (auth, cursor, onLegacyOmission) => identity.withDevice(auth, async (tx, device) => {
      const now = new Date();
      const {items, legacyOmitted} = await visible(tx, device, now), fingerprint = digest(items);
      const key = {deviceId: device.id};
      let snapshot = await tx.npepNotificationSnapshot.findUnique({where: key,
        select: {snapshotId: true, fingerprint: true, expiresAt: true, items: Boolean(cursor)}});
      let offset = 0;
      if (cursor) {
        const [id, index] = cursor.split(':'); offset = Number(index);
        if (!snapshot || snapshot.snapshotId !== id || snapshot.expiresAt <= now) fail(410, 'SNAPSHOT_EXPIRED');
        if (offset % PAGE || offset <= 0 || offset >= snapshot.items.length) fail(400, 'INVALID_REQUEST');
        if (snapshot.fingerprint !== fingerprint) fail(409, 'SNAPSHOT_INVALIDATED');
      } else if (!snapshot || snapshot.expiresAt <= now || snapshot.fingerprint !== fingerprint) {
        const next = {snapshotId: randomUUID(), fingerprint, items, expiresAt: new Date(now.getTime() + 120000)};
        snapshot = await tx.npepNotificationSnapshot.upsert({where: key, create: {...key, ...next}, update: next,
          select: {snapshotId: true}});
      }
      // An unchanged first-page retry keeps the existing cursor and original expiry.
      const currentItems = cursor ? snapshot.items : items;
      const page = currentItems.slice(offset, offset + PAGE);
      // Evidence of authorized delivery, not a fabricated RECEIVED/displayed receipt.
      if (page.length) {
        const keys = page.map(({publicationId, revision}) => ({publicationId, revision}));
        const existing = await tx.npepNotificationExposure.count({where: {deviceId: device.id, OR: keys}});
        const newExposures = page.length - existing;
        if (newExposures > 0) {
          const since = new Date(now.getTime() - ADMISSION_WINDOW_MS);
          const recent = await tx.npepNotificationExposure.count({
            where: {deviceId: device.id, exposedAt: {gte: since}}, take: MAX_RECENT_EXPOSURES,
          });
          if (recent + newExposures > MAX_RECENT_EXPOSURES) fail(503, 'RECEIPT_CAPACITY_EXCEEDED');
          await tx.npepNotificationExposure.createMany({
            data: keys.map(key => ({deviceId: device.id, ...key, exposedAt: now})), skipDuplicates: true,
          });
        }
      }
      if (legacyOmitted && !cursor) onLegacyOmission?.();
      return {serverTime: now.toISOString(), pollAfterSeconds: 10, snapshotId: snapshot.snapshotId, items: page,
        nextCursor: offset + PAGE < currentItems.length ? `${snapshot.snapshotId}:${offset + PAGE}` : null};
    }),
    receipts: (auth, events) => identity.withDevice(auth, async (tx, device) => {
      const results = [];
      const now = new Date(), since = new Date(now.getTime() - ADMISSION_WINDOW_MS);
      let remaining;
      for (const event of events) {
        const key = {deviceId: device.id, eventId: event.eventId};
        const previous = await tx.npepNotificationReceipt.findUnique({where: {deviceId_eventId: key}});
        const eventDigest = digest(event);
        if (previous) {
          results.push({eventId: event.eventId, status: previous.digest === eventDigest ? 'DUPLICATE' : 'REJECTED',
            code: previous.digest === eventDigest ? null : 'IDEMPOTENCY_CONFLICT'}); continue;
        }
        const exposure = await tx.npepNotificationExposure.findUnique({where: {deviceId_publicationId_revision: {
          deviceId: device.id, publicationId: event.publicationId, revision: event.revision}}});
        if (!exposure) {
          results.push({eventId: event.eventId, status: 'REJECTED', code: 'NOTICE_NOT_AVAILABLE'}); continue;
        }
        remaining ??= MAX_RECENT_RECEIPTS - await tx.npepNotificationReceipt.count({
          where: {deviceId: device.id, receivedAt: {gte: since}}, take: MAX_RECENT_RECEIPTS,
        });
        if (remaining === 0) fail(503, 'RECEIPT_CAPACITY_EXCEEDED');
        await tx.npepNotificationReceipt.create({data: {...key, publicationId: event.publicationId,
          revision: event.revision, stage: event.stage, occurredAt: new Date(event.occurredAt), receivedAt: now, digest: eventDigest}});
        remaining--;
        results.push({eventId: event.eventId, status: 'ACCEPTED', code: null});
      }
      return {results};
    }),
  };
}
