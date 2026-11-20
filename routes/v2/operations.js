import express from 'express';
import {Pool} from 'pg';
import packageJson from '../../package.json' with {type: 'json'};
import {readUpdateCatalog} from '../../domain/npep/softwareUpdate.js';
import {metricsAuth} from '../../middleware/metricsAuth.js';
import {readBackupStatus} from '../../services/backupStatus.js';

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
const router = express.Router();
router.get('/status', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.vary('Authorization');
    // /metrics can be open in a local development setup. Console diagnostics always require a credential.
    if (!process.env.METRICS_TOKEN?.trim()) return res.status(503).json({code: 'MONITORING_NOT_CONFIGURED'});
    return metricsAuth(req, res, next);
}, async (_req, res) => {
    // Overlapping refreshes share one probe. A refresh after completion always reads the current state.
    pendingSnapshot ??= readSnapshot().finally(() => { pendingSnapshot = undefined; });
    res.json(await pendingSnapshot);
});

export default router;
