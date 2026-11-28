import {Prisma} from '../generated/prisma/client.ts';
import {hash, fail} from '../domain/npep/wire.js';
import {studySettingsRepository} from './npepStudySettingsRepository.js';
import {validateStudyDevice} from '../domain/npep/studyDevice.js';

// Read-only snapshots. Chunks are transport boundaries, never homework display pages.
export const HOMEWORK_CHUNK_BYTES = 16384;
export const HOMEWORK_MAX_BYTES = 2 * 1024 * 1024;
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
export async function projectStudyHomework(tx, scope, homework, date, repository = studySettingsRepository, knownSources) {
  let items = [];
  let sources = [];
  if (homework?.enabled) {
    const ids = homework.sourceMode === 'SelectedClasses' ? homework.sourceClassIds : [scope.classId];
    sources = knownSources ?? await repository.homeworkSources(tx, scope.schoolId, scope.termId, ids);
    const sourceById = new Map(sources.map(source => [source.id, source]));
    const now = new Date();
    const where = {type: 'ASSIGNMENT', status: 'PUBLISHED', publishAt: {lte: now},
      OR: [{expiresAt: null}, {expiresAt: {gt: now}}],
      boardDate: new Date(`${date}T00:00:00Z`), targets: {some: {workspaceId: {in: [...sourceById.keys()]}}}};
    const query = {where, orderBy: {id: 'asc'}, take: 501,
      select: {id: true, revision: true, title: true, content: true, contentJson: true, dueAt: true, subject: {select: {name: true}},
        targets: {select: {workspaceId: true}}}};
    let rows = await tx.publication.findMany(query);
    if (rows.length > 500) fail(503, 'HOMEWORK_LIMIT_EXCEEDED');
    if (rows.length) {
      const ids = rows.map(row => row.id);
      await tx.$queryRaw`SELECT id FROM "Publication" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`;
      rows = await tx.publication.findMany({...query, where: {...where, id: {in: ids}}});
    }
    // A publication targeting several selected spaces appears once, with every matching source.
    items = rows.filter(row => !noHomework(row)).map(row => ({
      id: row.id, revision: row.revision, subject: row.subject?.name || '未命名科目',
      title: row.title || '', content: displayContent(row),
      sources: [...new Set(row.targets.map(target => target.workspaceId))].filter(id => sourceById.has(id))
        .sort().map(id => ({id, name: sourceById.get(id).name})),
    })).filter(row => row.title.trim() || row.content.trim());
  }
  return {sources, items};
}

export function studyHomeworkPayload(version, date, items) {
  const payload = {version, date, items};
  if (!validateStudyDevice('homeworkSnapshot', payload)) fail(503, 'INVALID_HOMEWORK_CONTENT');
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length > HOMEWORK_MAX_BYTES) fail(503, 'HOMEWORK_LIMIT_EXCEEDED');
  return bytes;
}

export async function readStudyHomework(tx, current, date, repository = studySettingsRepository) {
  const {items} = await projectStudyHomework(tx, current.scope, current.effective.settings?.homework, date, repository);
  const bytes = studyHomeworkPayload(current.version, date, items);
  return {snapshotId: hash(bytes), bytes};
}

export function homeworkChunk(snapshot, index, expected = null) {
  if (expected !== null && expected !== snapshot.snapshotId) fail(409, 'HOMEWORK_CHANGED');
  const count = Math.max(1, Math.ceil(snapshot.bytes.length / HOMEWORK_CHUNK_BYTES));
  if (index >= count) fail(400, 'INVALID_REQUEST');
  return {snapshotId: snapshot.snapshotId, index, count,
    data: snapshot.bytes.subarray(index * HOMEWORK_CHUNK_BYTES, (index + 1) * HOMEWORK_CHUNK_BYTES).toString('base64')};
}
