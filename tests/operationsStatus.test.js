import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import express from 'express';
import router from '../routes/v2/operations.js';
import packageJson from '../package.json' with {type: 'json'};

test('server diagnostics require monitoring access and report independent, fresh checks', async t => {
    const app = express();
    app.use('/api/v2/ops', router);
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });
    const directory = await mkdtemp(join(tmpdir(), 'kv-ops-test-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const saved = Object.fromEntries(['METRICS_TOKEN', 'DATABASE_URL', 'NPEP_UPDATE_CATALOG_FILE', 'KV_BACKUP_STATUS_DIR'].map(key => [key, process.env[key]]));
    t.after(() => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const token = randomUUID();
    function get(credential, suffix = '') {
        return fetch(origin + '/api/v2/ops/status' + suffix, {
            headers: credential ? {Authorization: 'Bearer ' + credential} : {},
            signal: AbortSignal.timeout(10000),
        });
    }
    delete process.env.METRICS_TOKEN;
    let response = await get();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {code: 'MONITORING_NOT_CONFIGURED'});
    process.env.METRICS_TOKEN = token;
    for (const [credential, suffix] of [[undefined, ''], ['wrong', ''], [token, '?token=unused']]) {
        response = await get(credential, suffix);
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('cache-control'), 'no-store');
    }

    async function checkCatalog(status, releaseCount) {
        const response = await get(token);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const snapshot = await response.json();
        assert.equal(new Date(snapshot.checkedAt).toISOString(), snapshot.checkedAt);
        assert.deepEqual(snapshot, {
            version: packageJson.version, checkedAt: snapshot.checkedAt, database: 'UNAVAILABLE',
            updateCatalog: {status, releaseCount},
            backup: {status: 'NOT_CONFIGURED', lastSuccessAt: null, lastAttempt: null, timeliness: 'UNKNOWN', maxAgeHours: 26},
        });
    }
    delete process.env.DATABASE_URL;
    delete process.env.KV_BACKUP_STATUS_DIR;
    delete process.env.NPEP_UPDATE_CATALOG_FILE;
    await checkCatalog('NOT_CONFIGURED', null);
    const catalog = join(directory, 'catalog.json');
    process.env.NPEP_UPDATE_CATALOG_FILE = catalog;
    await checkCatalog('UNAVAILABLE', null);
    await writeFile(catalog, '{"releases":[]}');
    await checkCatalog('AVAILABLE', 0);
    await writeFile(catalog, JSON.stringify({releases: [{
        version: '1.2.0.0', url: 'https://example.invalid/package.zip', sha256: '0'.repeat(64), sizeBytes: 1,
    }]}));
    await checkCatalog('AVAILABLE', 1);
    await writeFile(catalog, '{}');
    await checkCatalog('UNAVAILABLE', null);

    // A reachable socket that never finishes PostgreSQL startup must leave the status view usable.
    let connections = 0;
    const stalledDb = createServer(socket => {
        connections++;
        socket.resume();
    });
    await new Promise(resolve => stalledDb.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => stalledDb.close(resolve)));
    process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1:' + stalledDb.address().port + '/fixture';
    await Promise.all([checkCatalog('UNAVAILABLE', null), checkCatalog('UNAVAILABLE', null)]);
    assert.equal(connections, 1);
});
