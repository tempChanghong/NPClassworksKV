import {constants} from 'node:fs';
import {open, stat} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';

// The daily timer runs at 03:30 local time with up to 15 minutes of jitter.
const maxAgeHours = 26;
const clockToleranceMs = 60_000;
const maxBytes = 80;
const recordPattern = /^1 ([1-9]\d{0,9}) (0|[1-9]\d{0,9}) (0|[1-9]\d{0,9}) (NONE|SUCCEEDED|FAILED)\n$/;
const noEvidence = status => ({
    status, lastSuccessAt: null, lastAttempt: null, timeliness: 'UNKNOWN', maxAgeHours,
});

function summarize(record, now) {
    const match = recordPattern.exec(record);
    if (!match) return noEvidence('UNAVAILABLE');
    const since = Number(match[1]), success = Number(match[2]), finished = Number(match[3]);
    const result = match[4];
    if (Math.max(since, finished) * 1000 > now + clockToleranceMs || success > finished ||
        (success > 0 && success < since) || (finished > 0 && finished < since) ||
        (result === 'NONE') !== (finished === 0) || (result === 'SUCCEEDED' && finished !== success)) {
        return noEvidence('UNAVAILABLE');
    }
    const overdue = now - (success || since) * 1000 >= maxAgeHours * 3600000;
    return {
        status: 'AVAILABLE',
        lastSuccessAt: success ? new Date(success * 1000).toISOString() : null,
        lastAttempt: finished ? {result, finishedAt: new Date(finished * 1000).toISOString()} : null,
        timeliness: overdue ? 'OVERDUE' : success ? 'CURRENT' : 'AWAITING_FIRST_SUCCESS',
        maxAgeHours,
    };
}

export async function readBackupStatus(directory = process.env.KV_BACKUP_STATUS_DIR, now) {
    if (!directory) return noEvidence('NOT_CONFIGURED');
    if (!isAbsolute(directory)) return noEvidence('UNAVAILABLE');
    try {
        const path = join(directory, 'scheduled.state');
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
        const file = await open(path, flags);
        try {
            const info = await file.stat();
            if (!info.isFile() || info.size < 1 || info.size > maxBytes) return noEvidence('UNAVAILABLE');
            const buffer = Buffer.alloc(maxBytes + 1);
            const {bytesRead} = await file.read(buffer, 0, buffer.length, 0);
            if (bytesRead !== info.size) return noEvidence('UNAVAILABLE');
            return summarize(buffer.toString('utf8', 0, bytesRead), now ?? Date.now());
        } finally {
            await file.close();
        }
    } catch (error) {
        if (error.code === 'ENOENT' && await stat(directory).then(info => info.isDirectory(), () => false)) {
            return noEvidence('NO_RECORD');
        }
        return noEvidence('UNAVAILABLE');
    }
}
