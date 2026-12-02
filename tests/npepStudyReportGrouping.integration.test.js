import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {openSync, closeSync, readFileSync} from 'node:fs';
import {mkdtemp, mkdir, writeFile, access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import net from 'node:net';
import {Client} from 'pg';
import {studyReportsRepository} from '../services/npepStudyReportsService.js';

// Explicit opt-in. This test owns a new loopback-only cluster, never DATABASE_URL
// or an existing PostgreSQL service. No application bootstrap or .env is loaded.
const enabled = process.env.RUN_NPEP_REPORT_GROUPING_TESTS === 'true';
test('study report grouping uses actual PostgreSQL without merging unrelated sessions', {skip: !enabled}, async t => {
  const bin = resolve(process.env.NPEP_TEST_PG_BIN || 'C:/Program Files/PostgreSQL/17/bin');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const artifactRoot = resolve(process.env.NPEP_REPORT_GROUPING_ARTIFACT_DIR || tmpdir());
  await mkdir(artifactRoot, {recursive: true});
  const directory = await mkdtemp(join(artifactRoot, 'npep-report-grouping-'));
  const data = join(directory, 'pgdata');
  const passwordFile = join(directory, 'password');
  const password = randomBytes(24).toString('hex');
  await writeFile(passwordFile, password, {mode: 0o600});
  for (const executable of ['initdb', 'pg_ctl']) await access(join(bin, executable + suffix));
  const env = {...process.env};
  for (const name of Object.keys(env)) {
    if (/^PG|^DATABASE_URL$|^DIRECT_URL$|^NODE_OPTIONS$|^DOTENV_CONFIG_/i.test(name)) delete env[name];
  }
  function run(name, args) {
    const log = join(directory, `${name}.log`);
    const fd = openSync(log, 'a');
    let result;
    try {
      result = spawnSync(join(bin, name + suffix), args, {
        env, windowsHide: true, stdio: ['ignore', fd, fd], encoding: 'utf8', timeout: 60000,
      });
    } finally { closeSync(fd); }
    if (result.error || result.status !== 0) throw new Error(`${name} failed (${result.status}): ${readFileSync(log, 'utf8')}`);
  }
  const socket = net.createServer();
  await new Promise((done, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', done); });
  const port = socket.address().port;
  await new Promise(done => socket.close(done));
  let started = false, stopped = false, client;
  function stopOwnedCluster() {
    if (stopped) return;
    const status = spawnSync(join(bin, 'pg_ctl' + suffix), ['-D', data, 'status'], {env, windowsHide: true, stdio: 'ignore'});
    if (started || status.status === 0) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', '-t', '30', 'stop']);
    const after = spawnSync(join(bin, 'pg_ctl' + suffix), ['-D', data, 'status'], {env, windowsHide: true, stdio: 'ignore'});
    assert.notEqual(after.status, 0, 'owned PostgreSQL cluster must be stopped');
    stopped = true;
  }
  const interrupt = () => {
    try { stopOwnedCluster(); } finally { process.exit(130); }
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, interrupt);
  const evidence = {directory, host: '127.0.0.1', port, database: 'npep_grouping_test', cases: []};
  try {
    run('initdb', ['-D', data, '-U', 'npep_grouping_test', '--pwfile', passwordFile,
      '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C']);
    run('pg_ctl', ['-D', data, '-l', join(directory, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', '-t', '30', 'start']);
    started = true;
    const connection = {host: '127.0.0.1', port, user: 'npep_grouping_test', password, connectionTimeoutMillis: 5000};
    const admin = new Client({...connection, database: 'postgres'});
    await admin.connect();
    try { await admin.query('CREATE DATABASE npep_grouping_test'); } finally { await admin.end(); }
    client = new Client({...connection, database: evidence.database});
    await client.connect();
    evidence.server = (await client.query('SELECT version(), current_database(), host(inet_server_addr()) AS host, inet_server_port() AS port')).rows[0];
    assert.equal(evidence.server.current_database, evidence.database);
    assert.equal(evidence.server.host, '127.0.0.1');
    assert.equal(evidence.server.port, port);
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE "NpepNoiseDevice" ("deviceId" uuid PRIMARY KEY, data jsonb NOT NULL) ON COMMIT DROP');
    const statements = [];
    const tx = {$queryRaw: async (strings, ...values) => {
      const sql = strings.reduce((text, part, index) => text + part + (index < values.length ? `$${index + 1}` : ''), '');
      statements.push(sql);
      return (await client.query(sql, values)).rows;
    }};
    const deviceA = '11111111-1111-4111-8111-111111111111';
    const deviceB = '22222222-2222-4222-8222-222222222222';
    const ownership = {schoolId: 'school-a', termId: 'term-a', classId: 'class-a'};
    const window = {start: '2026-10-22T19:15:00.000', end: '2026-10-22T21:30:00.000'};
    const channel = (unit, sampledSeconds, mean) => ({unit, sampledSeconds, energyMean: mean, maximum: mean + 5,
      thresholdSampledSeconds: sampledSeconds, mediumThresholdSampledSeconds: sampledSeconds,
      highSeconds: 3, mediumSeconds: 5, trend: [{seconds: 0, sampledSeconds, mean, maximum: mean + 5}]});
    const report = (sessionId, version, options = {}) => ({sessionId,
      startedAt: options.startedAt || '2026-10-22T11:15:00.000Z', endedAt: '2026-10-22T13:30:00.000Z',
      receivedAt: options.receivedAt || new Date().toISOString(), ownership: options.ownership || ownership,
      study: {policyVersion: version.repeat(64), mode: options.mode || 'Daily',
        clockSource: options.mode === 'Exam' ? 'Windows' : 'ClassIsland', window: options.window || window,
        scope: options.ownership || ownership,
        statistics: {raw: channel('dBFS', options.seconds || 60, -32),
          estimated: options.estimated ? channel('estimated-dB(A)', options.seconds || 60, 54) : null}},
    });
    const original = report('first-fragment', 'a', {seconds: 60});
    const updated = report('second-fragment', 'b', {seconds: 90, estimated: true, startedAt: '2026-10-22T11:16:00.000Z'});
    const exam = report('exam-fragment', 'c', {mode: 'Exam'});
    const anotherWindow = report('next-window-fragment', 'd', {window: {start: '2026-10-23T19:15:00.000', end: '2026-10-23T21:30:00.000'}});
    const shorterWindow = report('shorter-window-fragment', '6', {window: {...window, end: '2026-10-22T20:30:00.000'}});
    const otherClass = report('other-class-fragment', 'e', {ownership: {...ownership, classId: 'class-b'}});
    const otherSchool = report('other-school-fragment', 'f', {ownership: {...ownership, schoolId: 'school-b'}});
    const otherTerm = report('other-term-fragment', '9', {ownership: {...ownership, termId: 'term-b'}});
    const expired = report('expired-fragment', '8', {receivedAt: new Date(Date.now() - 31 * 86400000).toISOString()});
    const secondDevice = report('other-device-fragment', '7');
    // Deliberately store reverse session order; SQL must restore chronological order.
    await client.query('INSERT INTO "NpepNoiseDevice" ("deviceId",data) VALUES ($1,$2::jsonb),($3,$4::jsonb)',
      [deviceA, JSON.stringify({reports: [updated, exam, otherClass, anotherWindow, shorterWindow, original, otherSchool, otherTerm, expired]}),
        deviceB, JSON.stringify({reports: [secondDevice]})]);
    const archiveDevice = randomUUID();
    const archivedScope = {...ownership, classId: 'class:archive.a'};
    const legacyDate = new Date(Date.now() + 3600000).toISOString().replace(/[.][0-9]{3}Z$/, '+01:00');
    const migrated = report(randomUUID(), 'a', {ownership: archivedScope, receivedAt: legacyDate});
    const duplicate = {...migrated, receivedAt: new Date(Date.now() + 1000).toISOString(), deviceName: 'later copy'};
    const unowned = report(randomUUID(), 'b', {ownership: archivedScope});
    delete unowned.ownership;
    const tooOld = {...expired, sessionId: randomUUID(), ownership: archivedScope};
    const damaged = {...migrated, sessionId: randomUUID(), receivedAt: legacyDate.replace('+01:00', '+99:00')};
    await client.query('INSERT INTO "NpepNoiseDevice" ("deviceId",data) VALUES ($1,$2::jsonb)',
      [archiveDevice, JSON.stringify({reports: [migrated, duplicate, unowned, tooOld, damaged]})]);
    const migration = readFileSync(new URL('../prisma/migrations/20261202090000_npep_study_report_retention/migration.sql', import.meta.url), 'utf8');
    await client.query(migration.replace(/^BEGIN;\s*|\s*COMMIT;\s*$/g, ''));
    const all = (scope = ownership, mode = null, date = null, selected = null, before = {start: '9999', key: '~'}, exact = null) =>
      studyReportsRepository.groups(tx, scope.schoolId, scope.termId, scope.classId, mode, date, before, selected, exact);
    await t.test('versions join one window while preserving every fragment and its independent units/statistics', async () => {
      const rows = await all(ownership, 'Daily', '2026-10-22');
      assert.equal(rows.length, 3);
      const joined = rows.find(row => row.deviceId === deviceA && row.fragments[0].study.window.end === window.end);
      assert.equal(joined.fragments.length, 2);
      assert.deepEqual(joined.fragments, [original, updated]);
      assert.equal(joined.fragments[0].study.statistics.estimated, null);
      assert.equal(joined.fragments[1].study.statistics.estimated.unit, 'estimated-dB(A)');
      assert.equal(joined.fragments[0].study.statistics.raw.sampledSeconds, 60);
      assert.equal(joined.fragments[1].study.statistics.raw.sampledSeconds, 90);
      evidence.joined = joined;
      evidence.cases.push('cross-version grouping preserves fragments, order, units and statistics');
    });
    await t.test('another device, mode and full window remain separate groups', async () => {
      const rows = await all();
      assert.equal(rows.length, 5);
      assert.deepEqual(rows.map(row => row.fragments.map(item => item.sessionId).join(',')).sort(),
        ['first-fragment,second-fragment', 'exam-fragment', 'next-window-fragment', 'shorter-window-fragment', 'other-device-fragment'].sort());
      assert.equal(new Set(rows.map(row => row.key)).size, 5);
      const examRows = await all(ownership, 'Exam');
      assert.deepEqual(examRows.flatMap(row => row.fragments.map(item => item.sessionId)), ['exam-fragment']);
      evidence.cases.push('device, mode and window separation with filters');
    });
    await t.test('school, term and class ownership filters exclude all foreign fragments', async () => {
      for (const [scope, session] of [[otherClass.ownership, 'other-class-fragment'],
        [otherSchool.ownership, 'other-school-fragment'], [otherTerm.ownership, 'other-term-fragment']]) {
        const rows = await all(scope);
        assert.equal(rows.length, 1);
        assert.deepEqual(rows[0].fragments.map(item => item.sessionId), [session]);
      }
      evidence.cases.push('school, term and class ownership separation');
    });
    await t.test('detail selection cannot fetch another class despite identical window group keys', async () => {
      const rows = await all(ownership, 'Daily', '2026-10-22');
      const selected = rows.find(row => row.deviceId === deviceA && row.fragments[0].study.window.end === window.end).key;
      const own = await all(ownership, null, null, selected);
      const foreign = await all(otherClass.ownership, null, null, selected);
      assert.equal(own.length, 1); assert.equal(foreign.length, 1);
      assert.deepEqual(own[0].fragments, [original, updated]);
      assert.deepEqual(foreign[0].fragments, [otherClass]);
      evidence.cases.push('selected key remains bounded by independently authorized class filter');
    });
    await t.test('retention and cursor boundaries remain valid after cross-version grouping', async () => {
      const rows = await all();
      assert(!rows.some(row => row.fragments.some(item => item.sessionId === 'expired-fragment')));
      const afterFirst = await all(ownership, null, null, null, {start: rows[0].start, key: rows[0].key});
      assert.deepEqual(afterFirst, rows.slice(1));
      evidence.cases.push('30-day retention and stable keyset pagination');
    });
    await t.test('an exact device and sampling session never include sibling fragments or reassigned scope', async () => {
      const exact = (deviceId, sessionId, scope = ownership) => all(scope, null, null, null, undefined, {deviceId,sessionId});
      const [matched] = await exact(deviceA, updated.sessionId);
      assert.deepEqual(matched.fragments, [updated]);
      assert.deepEqual(await exact(deviceB, updated.sessionId), []);
      assert.deepEqual(await exact(deviceA, updated.sessionId, otherClass.ownership), []);
      assert.deepEqual(await exact(deviceA, expired.sessionId), []);
      evidence.cases.push('exact device/session preserves original class and retention');
    });
    await t.test('upgrade backfills original known scope, leaves rollback source intact and deduplicates mixed storage', async () => {
      const {rows: archived} = await client.query('SELECT "deviceId", "classId", data FROM "NpepStudyReport"');
      assert.deepEqual(archived, [{deviceId: archiveDevice, classId: archivedScope.classId, data: migrated}]);
      const {rows: old} = await client.query('SELECT data FROM "NpepNoiseDevice" WHERE "deviceId"=$1', [archiveDevice]);
      assert.deepEqual(old[0].data.reports, [migrated, duplicate, unowned, tooOld, damaged]);
      const [joined] = await all(archivedScope);
      assert.deepEqual(joined.fragments, [migrated]);
      assert.equal(joined.fragmentCount, 1);
      await client.query('DELETE FROM "NpepNoiseDevice" WHERE "deviceId"=$1', [archiveDevice]);
      const [independent] = await all(archivedScope, null, null, null, undefined, {deviceId: archiveDevice, sessionId: migrated.sessionId});
      assert.deepEqual(independent.fragments, [migrated]);
      evidence.cases.push('original known scope backfill, rollback source, mixed dedupe and independent lookup');
    });
    evidence.query = statements[0];
    evidence.queryCount = statements.length;
    await client.query('ROLLBACK');
  } finally {
    try { if (client) await client.end(); }
    finally {
      stopOwnedCluster();
      for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, interrupt);
      evidence.stopped = stopped;
      await writeFile(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log(`Isolated PostgreSQL evidence: ${directory}; stopped=${stopped}`);
    }
  }
});
