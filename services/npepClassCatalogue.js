import {assertInstance} from '../domain/npep/deployment.js';
import {displayText, fail, OPAQUE_ID, UUID} from '../domain/npep/wire.js';
import {normalizeSchoolCode} from '../domain/localAccount.js';
import {normalizeWorkspaceCode} from '../domain/academicStructureManagement.js';

const validQuery = value => typeof value === 'string' && value.length <= 382 && [...value].length <= 191 && value.trim().length > 0 &&
  !/[\p{Cc}\p{Cf}]/u.test(value);

export function validClassLookup(body) {
  return body && ['requestId', 'serverInstanceId', 'deploymentEpoch'].every(k => typeof body[k] === 'string' && UUID.test(body[k])) &&
    validQuery(body.schoolQuery) && validQuery(body.classQuery) &&
    (body.after == null || (typeof body.after === 'string' && OPAQUE_ID.test(body.after))) &&
    Object.keys(body).every(k => ['requestId', 'serverInstanceId', 'deploymentEpoch', 'schoolQuery', 'classQuery', 'after'].includes(k));
}

export async function readClassCatalogue(tx, config, lookup) {
  if (lookup) assertInstance(lookup, config);
  const schoolQuery = lookup?.schoolQuery.trim(), classQuery = lookup?.classQuery.trim();
  const school = lookup ? {OR: [{code: normalizeSchoolCode(schoolQuery)}, {name: schoolQuery}]} : undefined;
  const limit = lookup ? 24 : 200;
  const rows = await tx.classroomScreenBinding.findMany({
    where: {
      isActive: true, school, ...(lookup?.after ? {id: {gt: lookup.after}} : {}),
      administrativeClass: {isActive: true, type: 'ADMIN_CLASS', term: {status: 'ACTIVE', school},
        ...(lookup ? {OR: [{code: normalizeWorkspaceCode(classQuery)}, {name: classQuery}]} : {})},
    },
    select: {id: true, schoolId: true, name: true, npepPairingEnabled: true, school: {select: {name: true, code: true}},
      administrativeClass: {select: {id: true, name: true, code: true, grade: {select: {name: true}}, term: {select: {schoolId: true}}}}},
    orderBy: {id: 'asc'}, take: limit + 1,
  });
  const items = [];
  let size = 0, truncated = false;
  for (const row of rows) {
    const room = row.administrativeClass;
    if (row.schoolId !== room.term.schoolId) fail(503, 'TEMPORARILY_UNAVAILABLE');
    const item = {screenBindingId: row.id, schoolId: row.schoolId, schoolName: displayText(row.school.name),
      classId: room.id, className: displayText(room.name), gradeName: displayText(room.grade?.name ?? ''),
      screenName: displayText(row.name), preauthorized: row.npepPairingEnabled};
    if (lookup) Object.assign(item, {schoolCode: row.school.code, classCode: room.code});
    // The .NET pipe encodes non-ASCII text as JSON escapes. Leave room in its 64 KiB frame for status and identifiers.
    const encodedSize = JSON.stringify(item).replace(/[^\x20-\x7e]|[<>&+'`]|\\["\\]/g, 'xxxxxx').length + 1;
    if (items.length === limit || size + encodedSize > 40 * 1024) { truncated = true; break; }
    size += encodedSize;
    items.push(item);
  }
  const data = {...config, supportsLookup: true, items, truncated};
  if (lookup) Object.assign(data, {schoolQuery, classQuery, after: lookup.after ?? null,
    nextCursor: truncated ? items.at(-1).screenBindingId : null});
  return data;
}
