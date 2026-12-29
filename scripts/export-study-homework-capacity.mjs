// Synthetic wire fixtures for the optional Tools capacity run. No database or device required.
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {hash} from '../domain/npep/wire.js';
import {validateStudyDevice} from '../domain/npep/studyDevice.js';
import {homeworkChunk, studyHomeworkPayload} from '../services/npepStudyHomework.js';

const directory = process.argv[2];
if (!directory) throw new Error('Provide an empty output directory for synthetic homework chunks');
await mkdir(directory, {recursive: true});
for (const kib of [16, 256, 2048]) {
  const item = {id: 'one', revision: 1, subject: '语文', title: '课后练习', content: '',
    sources: [{id: 'source', name: '一班'}]};
  const serialize = () => studyHomeworkPayload('a'.repeat(64), '2026-10-12', [item]);
  const length = kib * 1024 - serialize().length;
  item.content = '读'.repeat(Math.floor(length / 3)) + 'x'.repeat(length % 3);
  const bytes = serialize();
  assert.equal(bytes.length, kib * 1024);
  const snapshot = {snapshotId: hash(bytes), bytes};
  const chunks = Array.from({length: kib / 16}, (_, index) => {
    const part = homeworkChunk(snapshot, index, index ? snapshot.snapshotId : null);
    assert.ok(validateStudyDevice('homeworkChunk', part));
    return part;
  });
  await writeFile(join(directory, kib + '.json'), JSON.stringify(chunks), {flag: 'wx'});
}
