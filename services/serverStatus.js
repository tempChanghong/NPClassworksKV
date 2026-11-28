import {Pool} from 'pg';
import packageJson from '../package.json' with {type: 'json'};
import {readUpdateCatalog} from '../domain/npep/softwareUpdate.js';
import {readBackupStatus} from './backupStatus.js';

async function checkDatabase() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) return 'UNAVAILABLE';
    // Bound the diagnostic connection and query independently of normal school traffic.
    const pool = new Pool({connectionString, max: 1, connectionTimeoutMillis: 2500, query_timeout: 2500});
    // pg can emit a pool-level error if PostgreSQL disappears just as the probe releases its connection.
    let available = true;
    pool.on('error', () => { available = false; });
    try {
        await pool.query('SELECT 1');
    } catch {
        available = false;
    } finally {
        await pool.end();
    }
    return available ? 'AVAILABLE' : 'UNAVAILABLE';
}

async function readSnapshot() {
    const [database, catalog, backup] = await Promise.all([checkDatabase(), readUpdateCatalog(), readBackupStatus()]);
    return {
        version: packageJson.version,
        checkedAt: new Date().toISOString(),
        database,
        backup,
        updateCatalog: {
            status: catalog.status,
            releaseCount: catalog.status === 'AVAILABLE' ? catalog.releases.length : null,
        },
    };
}

let pendingSnapshot;
export function readServerStatus() {
    // Overlapping refreshes share one probe. Later requests always get a fresh check.
    return pendingSnapshot ??= readSnapshot().finally(() => { pendingSnapshot = undefined; });
}
