import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {readBackupStatus} from '../services/backupStatus.js';

test('Linux scheduled backup scripts record the actual job result', {skip: process.platform !== 'linux'}, () => {
    const script = fileURLToPath(new URL('./scheduled-backup.sh', import.meta.url));
    const run = spawnSync('bash', [script], {encoding: 'utf8', timeout: 30000});
    assert.equal(run.status, 0, run.error?.message || run.stdout + run.stderr);
});

test('scheduled backup diagnostics preserve success and independently assess the latest attempt and its age', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'kv-backup-status-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const file = join(directory, 'scheduled.state');
    const since = 1780000000, limit = 26 * 3600, iso = sec => new Date(sec * 1000).toISOString();
    assert.equal((await readBackupStatus('')).status, 'NOT_CONFIGURED');
    assert.equal((await readBackupStatus('relative')).status, 'UNAVAILABLE');
    assert.equal((await readBackupStatus(join(directory, 'unmounted'))).status, 'UNAVAILABLE');
    assert.equal((await readBackupStatus(directory)).status, 'NO_RECORD');
    async function read(seconds) { return readBackupStatus(directory, seconds * 1000); }
    await writeFile(file, `1 ${since} 0 0 NONE\n`);
    assert.deepEqual(await read(since + limit - 1), {
        status: 'AVAILABLE', lastAttempt: null, lastSuccessAt: null, timeliness: 'AWAITING_FIRST_SUCCESS', maxAgeHours: 26,
    });
    assert.equal((await read(since + limit)).timeliness, 'OVERDUE');
    await writeFile(file, `1 ${since} 0 ${since + 100} FAILED\n`);
    assert.equal((await read(since + limit)).timeliness, 'OVERDUE');
    const success = since + 200, failed = success + 400;
    await writeFile(file, `1 ${since} ${success} ${failed} FAILED\n`);
    assert.deepEqual(await read(success + limit - 1), {
        status: 'AVAILABLE', lastSuccessAt: iso(success), lastAttempt: {result: 'FAILED', finishedAt: iso(failed)},
        timeliness: 'CURRENT', maxAgeHours: 26,
    });
    assert.equal((await read(success + limit)).timeliness, 'OVERDUE');
    await writeFile(file, `1 ${since} ${failed} ${failed} SUCCEEDED\n`);
    assert.equal((await read(failed)).lastAttempt.result, 'SUCCEEDED');
    assert.equal((await read(failed - 3)).status, 'AVAILABLE');
    assert.equal((await read(failed - 61)).status, 'UNAVAILABLE');
    for (const record of ['', 'x'.repeat(100), '2 1 0 0 NONE\n', '1 1 1 1 NONE\n',
        '1 1 0 1 SUCCEEDED\n', '1 1 2 1 FAILED\n', '1 2 1 1 FAILED\n', '1 1 0 0 FAILED\n',
        '1 1 0 0 NONE\nextra\n']) {
        await writeFile(file, record);
        assert.deepEqual(await read(failed), {status: 'UNAVAILABLE', lastSuccessAt: null, lastAttempt: null,
            timeliness: 'UNKNOWN', maxAgeHours: 26});
    }
    await rm(file);
    await mkdir(file);
    assert.equal((await read(failed)).status, 'UNAVAILABLE');
});
