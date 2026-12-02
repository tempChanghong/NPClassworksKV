import {Prisma} from '../generated/prisma/client.ts';
import {digest, hash, fail} from '../domain/npep/wire.js';
import {studySettingsRepository} from './npepStudySettingsRepository.js';
import {validateStudyDevice} from '../domain/npep/studyDevice.js';

// Read-only snapshots. Chunks are transport boundaries, never homework display pages.
export const HOMEWORK_CHUNK_BYTES = 16384;
export const HOMEWORK_MAX_BYTES = 2 * 1024 * 1024;
const MAX_PUBLICATIONS = 500;
const dateFormat = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
export function studyHomeworkDate(now = new Date()) {
  const parts = Object.fromEntries(dateFormat.formatToParts(now).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function noHomework(row) {
  return row.contentJson?.kind === 'NO_HOMEWORK' && row.contentJson.version === 1 &&
    row.title === '今日无作业' && row.content === '本日该科目无作业。' && !row.dueAt;
}
function displayContent(row) {
  // The desktop wire format remains plain text. Only the public assignment instructions
  // are projected from metadata; correction history and other authoring data stay private.
  const optional = typeof row.contentJson?.optionalContent === 'string' ? row.contentJson.optionalContent.trim() : '';
  const submission = typeof row.contentJson?.submission === 'string' ? row.contentJson.submission.trim() : '';
  const content = row.content || '';
  const parts = optional ? [`必做：\n${content || '（请参阅标题）'}`, `选做：\n${optional}`] : [content];
  if (submission) parts.push(`提交说明：\n${submission}`);
  return parts.filter(Boolean).join('\n\n');
}
async function homeworkSources(tx, scope, homework, repository) {
  if (!homework?.enabled) return [];
  const ids = homework.sourceMode === 'SelectedClasses' ? homework.sourceClassIds : [scope.classId];
  return repository.homeworkSources(tx, scope.schoolId, scope.termId, ids);
}

function publicationQuery(sources, date, now = new Date()) {
  const workspaceId = {in: sources.map(source => source.id)};
  const where = {type: 'ASSIGNMENT', status: 'PUBLISHED', publishAt: {lte: now},
    OR: [{expiresAt: null}, {expiresAt: {gt: now}}],
    boardDate: new Date(`${date}T00:00:00Z`), targets: {some: {workspaceId}}};
  return {where, orderBy: {id: 'asc'}, take: MAX_PUBLICATIONS + 1,
    select: {id: true, revision: true, updatedAt: true, subject: {select: {name: true}},
      targets: {where: {workspaceId}, select: {workspaceId: true}}}};
}

function publicationRevisionKey(sources, rows) {
  const names = Object.fromEntries(sources.map(source => [source.id, source.name]));
  return digest({sources: names, publications: rows.map(row => [row.id, row.revision, row.updatedAt?.toISOString() ?? null,
    row.subject?.name ?? null, row.targets.map(target => target.workspaceId).filter(id => Object.hasOwn(names, id)).sort()])});
}

export async function projectStudyHomework(tx, scope, homework, date, repository = studySettingsRepository, knownSources) {
  const sources = homework?.enabled ? knownSources ?? await homeworkSources(tx, scope, homework, repository) : [];
  const sourceById = new Map(sources.map(source => [source.id, source]));
  let rows = [];
  if (sources.length) {
    const query = publicationQuery(sources, date);
    const candidates = await tx.publication.findMany({...query, select: {id: true}});
    if (candidates.length > MAX_PUBLICATIONS) fail(503, 'HOMEWORK_LIMIT_EXCEEDED');
    if (candidates.length) {
      const ids = candidates.map(row => row.id);
      await tx.$queryRaw`SELECT id FROM "Publication" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`;
      rows = await tx.publication.findMany({...query, where: {...query.where, id: {in: ids}},
        select: {...query.select, title: true, content: true, contentJson: true, dueAt: true}});
    }
  }
  // A publication targeting several selected spaces appears once, with every matching source.
  const items = rows.filter(row => !noHomework(row)).map(row => ({
    id: row.id, revision: row.revision, subject: row.subject?.name || '未命名科目',
    title: row.title || '', content: displayContent(row),
    sources: [...new Set(row.targets.map(target => target.workspaceId))].filter(id => sourceById.has(id))
      .sort().map(id => ({id, name: sourceById.get(id).name})),
  })).filter(row => row.title.trim() || row.content.trim());
  return {sources, items, revisionKey: publicationRevisionKey(sources, rows)};
}

export function studyHomeworkPayload(version, date, items) {
  const payload = {version, date, items};
  if (!validateStudyDevice('homeworkSnapshot', payload)) fail(503, 'INVALID_HOMEWORK_CONTENT');
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length > HOMEWORK_MAX_BYTES) fail(503, 'HOMEWORK_LIMIT_EXCEEDED');
  return bytes;
}

export async function readStudyHomework(tx, current, date, repository = studySettingsRepository, knownSources) {
  const {items, revisionKey} = await projectStudyHomework(tx, current.scope, current.effective.settings?.homework, date, repository, knownSources);
  const bytes = studyHomeworkPayload(current.version, date, items);
  return {snapshotId: hash(bytes), bytes, revisionKey};
}

export function homeworkChunk(snapshot, index, expected = null) {
  if (expected !== null && expected !== snapshot.snapshotId) fail(409, 'HOMEWORK_CHANGED');
  const start = index * HOMEWORK_CHUNK_BYTES;
  return formatChunk(snapshot.snapshotId, index, snapshot.bytes.length, snapshot.bytes.subarray(start, start + HOMEWORK_CHUNK_BYTES));
}

function formatChunk(snapshotId, index, byteCount, bytes) {
  const count = Math.max(1, Math.ceil(byteCount / HOMEWORK_CHUNK_BYTES));
  if (index >= count) fail(400, 'INVALID_REQUEST');
  return {snapshotId, index, count, data: Buffer.from(bytes).toString('base64')};
}

export async function readStudyHomeworkPage(tx, deviceId, current, body, repository = studySettingsRepository) {
  const {context, date, index, snapshotId, purpose = 'Scheduled'} = body;
  const scopeKey = digest({context, scope: current.scope, version: current.version, date});
  const start = index * HOMEWORK_CHUNK_BYTES + 1; // PostgreSQL byte ranges start at 1.
  const [saved] = await tx.$queryRaw`SELECT "snapshotId", "revisionKey", octet_length(payload) AS "byteCount",
    substring(payload FROM ${start}::integer FOR ${HOMEWORK_CHUNK_BYTES}::integer) AS "part"
    FROM "NpepStudyHomeworkSnapshot" WHERE "deviceId"=${deviceId}::uuid AND "purpose"=${purpose}
      AND "scopeKey"=${scopeKey} AND "expiresAt">clock_timestamp()`;
  if (index !== 0 && saved?.snapshotId !== snapshotId) fail(409, 'HOMEWORK_CHANGED');

  const sources = await homeworkSources(tx, current.scope, current.effective.settings?.homework, repository);
  if (saved) {
    const rows = sources.length ? await tx.publication.findMany(publicationQuery(sources, date)) : [];
    if (rows.length > MAX_PUBLICATIONS) fail(503, 'HOMEWORK_LIMIT_EXCEEDED');
    if (saved.revisionKey === publicationRevisionKey(sources, rows))
      return formatChunk(saved.snapshotId, index, saved.byteCount, saved.part);
  }
  if (index !== 0) fail(409, 'HOMEWORK_CHANGED');

  const snapshot = await readStudyHomework(tx, current, date, repository, sources);
  await tx.$executeRaw`INSERT INTO "NpepStudyHomeworkSnapshot" ("deviceId", "purpose", "scopeKey", "revisionKey", "snapshotId", payload, "expiresAt")
    VALUES (${deviceId}::uuid, ${purpose}, ${scopeKey}, ${snapshot.revisionKey}, ${snapshot.snapshotId}, ${snapshot.bytes}::bytea,
      clock_timestamp() + interval '120 seconds')
    ON CONFLICT ("deviceId", "purpose") DO UPDATE SET "scopeKey"=EXCLUDED."scopeKey", "revisionKey"=EXCLUDED."revisionKey",
      "snapshotId"=EXCLUDED."snapshotId", payload=EXCLUDED.payload, "expiresAt"=EXCLUDED."expiresAt"`;
  return homeworkChunk(snapshot, index);
}
