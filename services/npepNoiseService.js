import {randomUUID} from 'node:crypto';
import {digest, fail, OPAQUE_ID, UUID} from '../domain/npep/wire.js';
import {identityOf, requireSame} from '../domain/npep/runtimeControl.js';
import {noiseRepository} from './npepNoiseRepository.js';
import {scheduledStopProtected} from './npepNoiseManagementService.js';
import {recentObservation} from '../domain/npep/observationFreshness.js';
import {coherentNoiseSummary} from '../domain/npep/noise.js';

const active = s => ['Starting', 'Active', 'Stopping'].includes(s?.state);
const now = () => new Date().toISOString();
const hasStudyOwnership = report => report.study && report.ownership && UUID.test(report.sessionId ?? '') &&
  ['schoolId', 'termId', 'classId'].every(key => typeof report.ownership[key] === 'string' && OPAQUE_ID.test(report.ownership[key]));

export function createNpepNoiseService(base, repo = noiseRepository) {
  const online = (a, d) => !!a.status && a.context?.sessionId === d.sessionId && a.context?.statusEpoch === d.statusEpoch && recentObservation(a.receivedAt);
  async function clean(tx, d, a) {
    for (const c of a.commands) if (!c.receipt && Date.parse(c.command.expiresAt) <= Date.now()) c.receipt = {commandId: c.command.commandId, outcome: 'UNKNOWN', reason: 'COMMAND_EXPIRED'};
    a.commands = a.commands.slice(-64);
    const recent = a.reports.filter(r => Date.now() - Date.parse(r.receivedAt) < 30 * 86400000);
    // A rolling older process may have written a proven study row since the migration.
    // Preserve it before the compatibility aggregate reaches its old history limit.
    await repo.saveStudyReports(tx, d.id, recent.slice(0, -200).filter(hasStudyOwnership), {legacy: true});
    a.reports = recent.slice(-200);
  }
  async function view(tx, d) {
    if (!d) return {provider: 'browser', online: false, status: null, receivedAt: null, commands: [], reports: []};
    const a = await repo.read(tx, d.id); await clean(tx, d, a); await repo.save(tx, d.id, a);
    const visible = a.reports.filter(r => !r.ownership || r.ownership.schoolId === d.schoolId && r.ownership.classId === d.administrativeClassId);
    const archive = await repo.recentStudyReports(tx, d.id, d.schoolId, d.administrativeClassId);
    const bySession = new Map(visible.map(r => [r.sessionId, r]));
    for (const report of archive) bySession.set(report.sessionId, report);
    const reports = [...bySession.values()].reverse().sort((left, right) =>
      Date.parse(right.receivedAt) - Date.parse(left.receivedAt)).slice(0, 20);
    return {provider: a.status ? 'native' : 'browser', online: online(a, d), status: a.status,
      receivedAt: a.receivedAt ?? null, commands: a.commands.slice(-5), reports};
  }
  return {
    screen: token => base.withNoiseScreen(token, view),
    management: (claims, school, id) => base.withRuntimeAdmin(claims, school, id, view),
    create: (token, b, grant = null) => base.withNoiseScreen(token, async (tx, d) => {
      if (!d) fail(409, 'NO_NATIVE_DEVICE');
      const a = await repo.read(tx, d.id); await clean(tx, d, a);
      const protectedStop = b.action === 'STOP' && await scheduledStopProtected(tx, d, b.sessionId);
      const old = a.commands.find(c => c.requestId === b.requestId);
      if (old) {
        requireSame(old.digest, digest(b), 'IDEMPOTENCY_CONFLICT');
        if (protectedStop && !old.managementGrant) fail(403, 'MANAGEMENT_REQUIRED');
        return old;
      }
      if (protectedStop) {
        const binding = await tx.classroomScreenBinding.findUnique({where: {id: d.screenBindingId}});
        if (!grant || grant.bindingId !== d.screenBindingId
          || grant.credentialVersion !== binding?.credentialVersion) fail(403, 'MANAGEMENT_REQUIRED');
      }
      if (!online(a, d)) fail(409, 'DEVICE_OFFLINE');
      requireSame([b.instanceId, b.revision, b.sessionId], [a.status.instanceId, a.status.revision, a.status.sessionId]);
      if (b.action === 'START' && (active(a.status) || !a.status.configured)) fail(409, active(a.status) ? 'NOISE_BUSY' : 'MICROPHONE_NOT_CONFIGURED');
      if (b.action === 'STOP' && (!b.sessionId || !active(a.status))) fail(409, 'STATE_CHANGED');
      if (a.commands.some(c => !c.receipt)) fail(409, 'COMMAND_PENDING');
      const command = {commandId: randomUUID(), action: b.action, instanceId: b.instanceId, revision: b.revision,
        sessionId: b.sessionId, durationSeconds: b.durationSeconds, expiresAt: new Date(Date.now() + 30000).toISOString()};
      const schedule = protectedStop ? await tx.npepNoiseScheduleDevice.findUnique({where: {deviceId: d.id}}) : null;
      const record = {command, requestId: b.requestId, digest: digest(b), receipt: null, context: a.context,
        ...(protectedStop ? {managementGrant: {instanceId: b.instanceId, revision: b.revision,
          sessionId: b.sessionId, window: schedule?.data?.status?.window || null,
          bindingId: d.screenBindingId, credentialVersion: grant.credentialVersion}} : {})};
      a.commands.push(record); await repo.save(tx, d.id, a); return record;
    }),
    exchange: (auth, b) => base.withRuntimeDevice(auth, async (tx, d) => {
      requireSame(b.context.identity, identityOf(d), 'AUTH_INVALID');
      const receipt = await tx.npepSessionReceipt.findUnique({where: {sessionId: b.context.sessionId}});
      if (!receipt || receipt.deviceId !== d.id || receipt.runId !== b.context.runId || receipt.statusEpoch !== b.context.statusEpoch || d.sessionId !== b.context.sessionId || d.statusEpoch !== b.context.statusEpoch) fail(409, 'SESSION_SUPERSEDED');
      const a = await repo.read(tx, d.id); await clean(tx, d, a);
      if (a.context && digest(a.context) === digest(b.context) && b.sequence <= a.sequence) {
        if (b.sequence !== a.sequence || a.digest !== digest(b)) fail(409, 'SEQUENCE_CONFLICT');
        // Duplicate delivery must not refresh a stale sample or an expired command.
        return {...a.reply, command: null, serverTime: now()};
      }
      for (const r of b.receipts) {
        const c = a.commands.find(c => c.command.commandId === r.commandId);
        if (!c) continue;
        requireSame(c.context.identity, b.context.identity, 'AUTH_INVALID');
        // A late actual result may replace the server's timeout, but not a prior actual result.
        if (c.receipt && c.receipt.reason !== 'COMMAND_EXPIRED') requireSame(c.receipt, r, 'IDEMPOTENCY_CONFLICT');
        c.receipt = r;
      }
      const bySession = new Map((await repo.studyReports(tx, d.id, [...new Set(b.reports.map(r => r.sessionId))]))
        .map(report => [report.sessionId, report]));
      const study = [];
      for (const report of b.reports) {
        if (!report.summary || !coherentNoiseSummary(report.summary)) fail(400, 'INVALID_REPORT');
        const previous = bySession.get(report.sessionId) ?? a.reports.find(r => r.sessionId === report.sessionId);
        if (previous) requireSame(previous.digest, digest(report), 'IDEMPOTENCY_CONFLICT');
        else {
          if (Date.parse(report.endedAt) < Date.parse(report.startedAt)) fail(400, 'INVALID_REPORT');
          let ownership;
          if (report.study) {
            const binding = await tx.classroomScreenBinding.findUnique({where:{id:d.screenBindingId}});
            const classroom = binding && await tx.workspace.findUnique({where:{id:binding.administrativeClassId}});
            if (!classroom || binding.schoolId !== d.schoolId) fail(409, 'BINDING_CHANGED');
            ownership = {schoolId:d.schoolId, termId:classroom.termId, classId:classroom.id};
            requireSame(report.study.scope, ownership, 'BINDING_CHANGED');
          }
          const stored = {...report, ...(ownership ? {ownership} : {}), digest: digest(report), receivedAt: now()};
          if (ownership) study.push(stored);
          a.reports.push(stored);
        }
      }
      await repo.saveStudyReports(tx, d.id, study);
      Object.assign(a, {status: b.status, context: b.context, sequence: b.sequence, digest: digest(b), receivedAt: now()});
      // A command belongs to the Host session observed by the screen. Never replay it into a restarted Host.
      for (const c of a.commands) if (!c.receipt && digest(c.context) !== digest(b.context)) c.receipt = {commandId: c.command.commandId, outcome: 'UNKNOWN', reason: 'SESSION_CHANGED'};
      await clean(tx, d, a);
      a.reply = {serverTime: now(), command: a.commands.find(c => !c.receipt)?.command ?? null,
        acceptedReports: b.reports.map(r => r.sessionId), acceptedReceipts: b.receipts.map(r => r.commandId)};
      await repo.save(tx, d.id, a); return a.reply;
    }),
  };
}
