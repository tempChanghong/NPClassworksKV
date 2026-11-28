import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readClassCatalogue, validClassLookup} from '../services/npepClassCatalogue.js';

const identity = {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()};
const query = {...identity, requestId: randomUUID(), schoolQuery: ' 演示学校 ', classQuery: 'g2-3'};

test('lookup accepts only the two bounded terms, current identity and an optional cursor', () => {
  assert.equal(validClassLookup(query), true);
  assert.equal(validClassLookup({...query, after: 'screen:22'}), true);
  assert.equal(validClassLookup({...query, classQuery: '𠮷'.repeat(191)}), true);
  for (const change of [{schoolQuery: ''}, {classQuery: '  '}, {schoolQuery: '学\u200b校'},
    {classQuery: '班\n'}, {classQuery: 'x'.repeat(192)}, {after: ['abc']}, {after: 'x/y'},
    {requestId: [query.requestId]}, {deploymentEpoch: 'bad'}, {secret: 'x'}])
    assert.equal(validClassLookup({...query, ...change}), false);
});

test('long Unicode display names split a scoped page before the local pipe size limit', async () => {
  const long = '𠮷'.repeat(191);
  const rows = Array.from({length: 24}, (_, i) => ({
    id: String(i).padStart(3, '0'), schoolId: 'school', name: long, tokenHash: 'private', npepPairingEnabled: false,
    school: {name: long, code: 'SCH'}, administrativeClass: {id: 'room', code: 'G2-3', name: long,
      grade: {name: long}, term: {schoolId: 'school'}},
  }));
  const tx = {classroomScreenBinding: {findMany: async ({where, take}) =>
    rows.filter(row => !where.id || row.id > where.id.gt).slice(0, take)}};
  const seen = [];
  let after = null;
  do {
    const page = await readClassCatalogue(tx, identity, {...query, schoolQuery: 'SCH', after});
    assert.ok(page.items.length > 0 && page.items.length < 24);
    assert.equal(page.after, after);
    if (page.truncated) assert.equal(page.nextCursor, page.items.at(-1).screenBindingId);
    assert.ok(!JSON.stringify(page).includes('private'));
    seen.push(...page.items.map(r => r.screenBindingId));
    after = page.nextCursor;
  } while (after);
  assert.deepEqual(seen, rows.map(r => r.id));
  await assert.rejects(readClassCatalogue(tx, identity, {...query, deploymentEpoch: randomUUID()}), {code: 'INSTANCE_MISMATCH'});
});
