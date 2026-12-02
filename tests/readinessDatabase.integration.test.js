import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Client} from 'pg';

test('HTTP readiness requires the running release schema, while process liveness stays independent', {
  skip: process.env.RUN_DATABASE_TESTS !== 'true', timeout: 90000,
}, async t => {
  const source = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(source.hostname));
  assert.match(source.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
  const name = `npclassworks_test_ready_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({connectionString: source.href});
  await admin.connect();
  let created = false, db, prisma, server;
  t.after(async () => {
    try {
      if (server) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      await db?.end();
      await prisma?.$disconnect();
      if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
      process.env.DATABASE_URL = source.href;
    }
  });
  await admin.query(`CREATE DATABASE "${name}"`);
  created = true;
  const isolated = new URL(source);
  isolated.pathname = `/${name}`;
  isolated.searchParams.set('schema', 'public');
  process.env.DATABASE_URL = isolated.href;

  const {default: app} = await import('../app.js');
  ({prisma} = await import('../utils/prisma.js'));
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  db = new Client({connectionString: isolated.href});
  await db.connect();
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function check(path, code, status) {
    const response = await fetch(origin + path, {signal: AbortSignal.timeout(5000)});
    const body = await response.json();
    assert.equal(response.status, code, `${path} returned ${JSON.stringify(body)}`);
    assert.match(response.headers.get('content-type'), /^application\/json\b/);
    if (status) assert.equal(body.status, status);
    return response;
  }

  await check('/check', 200, 'success');
  assert.equal((await check('/ready', 503, 'error')).headers.get('cache-control'), 'no-store');

  const prismaCli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
  const migration = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), env: process.env, windowsHide: true, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(migration.status, 0, migration.error?.message ?? migration.stderr);
  await check('/ready', 200, 'success');
  await check('/api/v2/setup/status', 200);

  const {rows: [applied]} = await db.query(`SELECT id, migration_name, finished_at FROM "_prisma_migrations"
    WHERE finished_at IS NOT NULL ORDER BY migration_name LIMIT 1`);
  await db.query('UPDATE "_prisma_migrations" SET finished_at = NULL WHERE id=$1', [applied.id]);
  await check('/ready', 503, 'error');
  await check('/check', 200, 'success');
  await db.query('UPDATE "_prisma_migrations" SET finished_at=$2, rolled_back_at=now() WHERE id=$1', [applied.id, applied.finished_at]);
  await check('/ready', 503, 'error');
  await db.query('UPDATE "_prisma_migrations" SET rolled_back_at=NULL WHERE id=$1', [applied.id]);
  await check('/ready', 200, 'success');

  await db.query(`INSERT INTO "_prisma_migrations" (id, checksum, migration_name, finished_at, applied_steps_count)
    VALUES ($1, $2, '29990101000000_compatible_future_release', now(), 1)`, [randomUUID(), 'a'.repeat(64)]);
  await db.query(`INSERT INTO "_prisma_migrations" (id, checksum, migration_name, rolled_back_at)
    VALUES ($1, $2, $3, now())`, [randomUUID(), 'a'.repeat(64), applied.migration_name]);
  await check('/ready', 200, 'success');

  await db.query('ALTER TABLE "InstanceSetup" RENAME TO "FixtureMissingSetup"');
  await check('/ready', 503, 'error');
  await db.query('ALTER TABLE "FixtureMissingSetup" RENAME TO "InstanceSetup"');
  await check('/ready', 200, 'success');

  await db.query('BEGIN');
  try {
    await db.query('LOCK TABLE "_prisma_migrations" IN ACCESS EXCLUSIVE MODE');
    await check('/check', 200, 'success');
    await check('/ready', 503, 'error');
  } finally {
    await db.query('ROLLBACK');
  }
  await check('/ready', 200, 'success');
});
