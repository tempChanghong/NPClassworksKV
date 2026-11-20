import express from 'express';
import {metricsAuth} from '../../middleware/metricsAuth.js';
import {readServerStatus} from '../../services/serverStatus.js';

const router = express.Router();
router.get('/status', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.vary('Authorization');
    // /metrics can be open in a local development setup. Console diagnostics always require a credential.
    if (!process.env.METRICS_TOKEN?.trim()) return res.status(503).json({code: 'MONITORING_NOT_CONFIGURED'});
    return metricsAuth(req, res, next);
}, async (_req, res) => {
    res.json(await readServerStatus());
});

export default router;
