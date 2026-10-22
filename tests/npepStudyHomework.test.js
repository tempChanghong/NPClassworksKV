import test from 'node:test';
import assert from 'node:assert/strict';
import {readStudyHomework, homeworkChunk, HOMEWORK_MAX_BYTES, studyHomeworkDate} from '../services/npepStudyHomework.js';
import {hash} from '../domain/npep/wire.js';
import {validateStudyDevice} from '../domain/npep/studyDevice.js';

test('manual homework date is the school date across UTC midnight independently of server timezone', () => {
  assert.equal(studyHomeworkDate(new Date('2026-10-12T15:59:59.999Z')), '2026-10-12');
  assert.equal(studyHomeworkDate(new Date('2026-10-12T16:00:00.000Z')), '2026-10-13');
});

function fixture() {
  const sources = [{id: 'one', name: '行政一班'}, {id: 'walk1', name: '物理走班 A'}, {id: 'walk2', name: '物理走班 B'}];
  let rows = [{id: 'assignment', revision: 1, title: '练习册', content: '第 12 页\n🙂完成实验题', subject: {name: '物理'},
    targets: [{workspaceId: 'one'}, {workspaceId: 'walk1'}, {workspaceId: 'foreign'}]}];
  const calls = [];
  const repo = {homeworkSources: async (_tx, school, term, ids) => {
    assert.equal(school, 'school'); assert.equal(term, 'term'); calls.push(ids); return sources;
  }};
  const current = {version: 'a'.repeat(64), scope: {schoolId: 'school', termId: 'term', classId: 'one'},
    effective: {settings: {homework: {enabled: true, sourceMode: 'OwnClass', sourceClassIds: []}}}};
  const tx = {publication: {findMany: async query => {
    assert.equal(query.where.type, 'ASSIGNMENT'); assert.equal(query.where.status, 'PUBLISHED');
    assert.ok(query.where.publishAt.lte instanceof Date); assert.equal(query.where.boardDate.toISOString(), '2026-10-12T00:00:00.000Z');
    assert.deepEqual(query.where.targets.some.workspaceId.in, ['one', 'walk1', 'walk2']);
    assert.equal(Object.hasOwn(query.select, 'author'), false);
    // Model Prisma's top-level projection so omitted metadata cannot pass unnoticed.
    return rows.map(row => structuredClone(Object.fromEntries(Object.keys(query.select).map(key => [key, row[key]]))));
  }}, $queryRaw: async () => []};
  return {tx, repo, current, calls, setRows: next => rows = next};
}
test('today uses school calendar and existing source expansion; publication is deduplicated with matching source labels', async () => {
  const f = fixture(), result = await readStudyHomework(f.tx, f.current, '2026-10-12', f.repo);
  assert.equal(hash(result.bytes), result.snapshotId); const value = JSON.parse(result.bytes);
  assert.equal(validateStudyDevice('homeworkSnapshot', value), true); assert.equal(value.items.length, 1);
  assert.deepEqual(value.items[0].sources, [{id:'one',name:'行政一班'},{id:'walk1',name:'物理走班 A'}]);
  assert.equal(value.items[0].content, '第 12 页\n🙂完成实验题'); assert.deepEqual(f.calls, [['one']]);
  f.current.effective.settings.homework.sourceMode = 'SelectedClasses'; f.current.effective.settings.homework.sourceClassIds = ['two', 'three'];
  await readStudyHomework(f.tx, f.current, '2026-10-12', f.repo); assert.deepEqual(f.calls.at(-1), ['two','three']);
});
test('desktop text includes required, optional and submission instructions without leaking authoring metadata', async () => {
  const f = fixture();
  f.setRows([{id:'mixed',revision:3,title:'数学练习',content:'P10–12 第1、2题',
    contentJson:{optionalContent:'  第3题🙂  ',submission:' 明早交课代表 ',correctionReason:'private reason',internal:{token:'private'}},
    subject:{name:'数学'},targets:[{workspaceId:'one'}]}]);
  const snapshot = await readStudyHomework(f.tx,f.current,'2026-10-12',f.repo);
  const item = JSON.parse(snapshot.bytes).items[0];
  assert.equal(item.content,'必做：\nP10–12 第1、2题\n\n选做：\n第3题🙂\n\n提交说明：\n明早交课代表');
  assert.equal(snapshot.bytes.includes('private'),false);
  assert.equal(Object.hasOwn(item,'contentJson'),false);
  assert.equal(validateStudyDevice('homeworkSnapshot',JSON.parse(snapshot.bytes)),true);
});
test('only the exact no-homework marker is omitted; edited legacy markers and title-only homework survive', async () => {
  const f = fixture();
  const marker={id:'none',revision:1,title:'今日无作业',content:'本日该科目无作业。',
    contentJson:{kind:'NO_HOMEWORK',version:1},dueAt:null,subject:{name:'语文'},targets:[{workspaceId:'one'}]};
  f.setRows([marker,{...marker,id:'edited',content:'背诵课文'},
    {...marker,id:'due',dueAt:new Date('2026-10-13')},
    {...marker,id:'unmarked',contentJson:null},
    {...marker,id:'title',title:'完成练习册',content:'',contentJson:null}]);
  assert.deepEqual(JSON.parse((await readStudyHomework(f.tx,f.current,'2026-10-12',f.repo)).bytes).items.map(x=>x.id),
    ['edited','due','unmarked','title']);
});
test('empty, malformed and optional-only instructions keep deterministic display semantics', async () => {
  const f=fixture(); const base={revision:1,title:'题目',content:'',subject:{name:'数学'},targets:[{workspaceId:'one'}]};
  f.setRows([{...base,id:'optional',contentJson:{optionalContent:'选做内容'}},
    {...base,id:'malformed',content:'原正文',contentJson:{optionalContent:{text:'hidden'},submission:42}},
    {...base,id:'empty',content:'原正文',contentJson:{optionalContent:'  ',submission:'\n'}}]);
  const items=JSON.parse((await readStudyHomework(f.tx,f.current,'2026-10-12',f.repo)).bytes).items;
  assert.deepEqual(items.map(x=>x.content),['必做：\n（请参阅标题）\n\n选做：\n选做内容','原正文','原正文']);
});
test('empty subjects and disabled homework are not placeholders with invented work', async () => {
  const f = fixture(); f.setRows([{id:'empty',revision:1,title:' ',content:'\n',subject:{name:'化学'},targets:[]}]);
  assert.deepEqual(JSON.parse((await readStudyHomework(f.tx,f.current,'2026-10-12',f.repo)).bytes).items, []);
  f.current.effective.settings.homework.enabled = false; await readStudyHomework(f.tx,f.current,'2026-10-12',f.repo);
  assert.equal(f.calls.length, 1);
});
test('bounded transport preserves complete multibyte text and rejects mixed revisions instead of truncation', async () => {
  const f = fixture(); const content = '🙂长作业\n'.repeat(10000);
  f.setRows([{id:'long',revision:2,title:'',content,subject:{name:'物理'},targets:[{workspaceId:'walk2'}]}]);
  const snapshot = await readStudyHomework(f.tx,f.current,'2026-10-12',f.repo), first = homeworkChunk(snapshot,0), chunks = [];
  for (let index=0; index<first.count; index++) {
    const chunk = homeworkChunk(snapshot,index,index ? first.snapshotId : null);
    assert.equal(validateStudyDevice('homeworkChunk',chunk),true); assert.ok(Buffer.byteLength(JSON.stringify(chunk))<24000);
    chunks.push(Buffer.from(chunk.data,'base64'));
  }
  assert.equal(JSON.parse(Buffer.concat(chunks)).items[0].content,content);
  assert.throws(()=>homeworkChunk(snapshot,1,'b'.repeat(64)),{code:'HOMEWORK_CHANGED'});
  assert.throws(()=>homeworkChunk(snapshot,first.count),{code:'INVALID_REQUEST'});
  f.setRows([{id:'huge',revision:1,title:'',content:'a'.repeat(HOMEWORK_MAX_BYTES),subject:{name:'物理'},targets:[{workspaceId:'one'}]}]);
  await assert.rejects(readStudyHomework(f.tx,f.current,'2026-10-12',f.repo),{code:'HOMEWORK_LIMIT_EXCEEDED'});
});
