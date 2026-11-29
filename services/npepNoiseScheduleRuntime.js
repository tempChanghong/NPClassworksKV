import {randomUUID} from 'node:crypto';
import {digest, fail} from '../domain/npep/wire.js';
import {identityOf, requireSame} from '../domain/npep/runtimeControl.js';
import {resolvePolicy, validatePolicy} from '../domain/npep/noiseScheduleRules.js';
import {resolveStudyPolicy, validateStudyPolicy} from '../domain/npep/studySettings.js';
import {studySettingsRepository} from './npepStudySettingsRepository.js';
import {noiseScheduleRepository as policies} from './npepNoiseScheduleRepository.js';
import {recentObservation} from '../domain/npep/observationFreshness.js';

export const noiseScheduleRuntimeRepository = {
  async read(tx,id) {
    const rows=await tx.$queryRaw`SELECT data FROM "NpepNoiseScheduleDevice" WHERE "deviceId"=${id}::uuid`;
    return rows[0]?.data ?? {commands:[],sessions:[],status:null};
  },
  async save(tx,id,data) {
    await tx.$executeRaw`INSERT INTO "NpepNoiseScheduleDevice" ("deviceId",data) VALUES (${id}::uuid,${JSON.stringify(data)}::jsonb)
      ON CONFLICT ("deviceId") DO UPDATE SET data=EXCLUDED.data`;
  },
  async policy(tx,d) {
    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id=${d.administrativeClassId} FOR SHARE`;
    const c=await tx.workspace.findUnique({where:{id:d.administrativeClassId}});
    if (!c?.isActive || c.type!=='ADMIN_CLASS') fail(409,'BINDING_CHANGED');
    const term=await tx.academicTerm.findUnique({where:{id:c.termId}});
    if (term?.schoolId!==d.schoolId || term.status!=='ACTIVE') fail(409,'BINDING_CHANGED');
    if (c.gradeId) {
      await tx.$queryRaw`SELECT id FROM "Grade" WHERE id=${c.gradeId} FOR SHARE`;
      const g=await tx.grade.findUnique({where:{id:c.gradeId}});
      if (g?.termId!==c.termId) fail(409,'BINDING_CHANGED');
    }
    const rows=await policies.policies(tx,d.schoolId,c.termId);
    const grade=rows.find(p=>p.targetType==='GRADE'&&p.targetId===c.gradeId);
    const local=rows.find(p=>p.targetType==='CLASS'&&p.targetId===c.id);
    if (validatePolicy(grade?.policy??null,true) || validatePolicy(local?.policy??null)) fail(503,'INVALID_SCHEDULE_POLICY');
    let effective=resolvePolicy(grade?.policy??null,local?.policy??null);
    const studyRows=await studySettingsRepository.settings(tx,d.schoolId,c.termId);
    const studyGrade=studyRows.find(p=>p.targetType==='GRADE'&&p.targetId===c.gradeId);
    const studyClass=studyRows.find(p=>p.targetType==='CLASS'&&p.targetId===c.id);
    if (studyGrade && validateStudyPolicy(studyGrade.policy,true) || studyClass && validateStudyPolicy(studyClass.policy)) fail(503,'INVALID_STUDY_POLICY');
    const study=resolveStudyPolicy(studyGrade?.policy,studyClass?.policy);
    // Legacy clients cannot execute dates/calendar exceptions. Explicitly stop that
    // scheduler when a study policy owns this class, instead of giving it weekly rules.
    if (study.source!=='None') effective={source:'Disabled',rules:[]};
    const fingerprint={identity:identityOf(d),term:c.termId,classId:c.id,gradeId:c.gradeId,
      gradeRevision:grade?.revision??0,classRevision:local?.revision??0,effective};
    if(study.source!=='None') Object.assign(fingerprint,{studyGradeRevision:studyGrade?.revision??0,studyClassRevision:studyClass?.revision??0,study});
    return {...effective,version:digest(fingerprint)};
  },
};

export function createNpepNoiseScheduleRuntime(base,repo=noiseScheduleRuntimeRepository) {
  async function currentSession(tx,d,context) {
    if (!context || context.sessionId!==d.sessionId || context.statusEpoch!==d.statusEpoch ||
        digest(context.identity)!==digest(identityOf(d))) return false;
    const session=await tx.npepSessionReceipt.findUnique({where:{sessionId:context.sessionId}});
    return !!session && session.deviceId===d.id && session.runId===context.runId &&
      session.statusEpoch===context.statusEpoch && session.expiresAt>new Date();
  }
  const fresh=(tx,a,d)=>!!a.status && recentObservation(a.receivedAt) && currentSession(tx,d,a.context);
  function clean(a) {
    for (const c of a.commands) if (!c.receipt && Date.parse(c.expiresAt)<=Date.now()) c.receipt={commandId:c.command.commandId,outcome:'UNKNOWN'};
    a.commands=a.commands.slice(-32);
    a.sessions=a.sessions.filter(s=>Date.now()-Date.parse(s.receivedAt)<30*86400000).slice(-200);
  }
  const canResume = (status, command) => status.owner==='None' && status.version===command.version &&
    digest(status.window)===digest(command.window) &&
    ['WINDOW_SKIPPED','WINDOW_FAILED','SCHOOL_CLOCK_UNAVAILABLE'].includes(status.reason);
  function retireChangedCommands(a, policy, context, status) {
    for (const c of a.commands) {
      if (!c.receipt && (digest(c.context)!==digest(context) || c.command.version!==policy.version ||
        status.window && digest(c.command.window)!==digest(status.window)))
        c.receipt={commandId:c.command.commandId,outcome:'UNKNOWN'};
    }
  }
  async function view(tx,d) {
    if (!d) return {supported:false,online:false,applied:false,policy:null,status:null,receivedAt:null,commands:[],sessions:[]};
    const a=await repo.read(tx,d.id), policy=await repo.policy(tx,d); clean(a);
    await repo.save(tx,d.id,a);
    const online=await fresh(tx,a,d), applied=online&&a.status.version===policy.version;
    return {supported:!!a.status,online,applied,policy,status:a.status,receivedAt:a.receivedAt??null,commands:a.commands.slice(-5),sessions:a.sessions};
  }
  return {
    screen:token=>base.withNoiseScreen(token,view),
    management:(claims,school,id)=>base.withRuntimeAdmin(claims,school,id,view),
    resume:(token,b)=>base.withNoiseScreen(token,async(tx,d)=>{
      if (!d) fail(409,'NO_NATIVE_DEVICE');
      const a=await repo.read(tx,d.id); clean(a);
      const old=a.commands.find(c=>c.requestId===b.requestId);
      if (old) {requireSame(old.digest,digest(b),'IDEMPOTENCY_CONFLICT');return old;}
      if (!await fresh(tx,a,d)) fail(409,'DEVICE_OFFLINE');
      const p=await repo.policy(tx,d);
      requireSame(b.version,p.version,'SCHEDULE_VERSION_CONFLICT');
      if (!canResume(a.status,b)) fail(409,'STATE_CHANGED');
      retireChangedCommands(a,p,a.context,a.status);
      if (a.commands.some(c=>!c.receipt)) fail(409,'COMMAND_PENDING');
      const record={requestId:b.requestId,digest:digest(b),context:a.context,expiresAt:new Date(Date.now()+30000).toISOString(),
        command:{commandId:randomUUID(),version:b.version,window:b.window},deliveredAt:null,receipt:null};
      a.commands.push(record); await repo.save(tx,d.id,a); return record;
    }),
    exchange:(auth,b)=>base.withRuntimeDevice(auth,async(tx,d)=>{
      requireSame(b.context.identity,identityOf(d),'AUTH_INVALID');
      if (!await currentSession(tx,d,b.context)) fail(409,'SESSION_SUPERSEDED');
      const a=await repo.read(tx,d.id); clean(a);
      if (a.context && digest(a.context)===digest(b.context) && b.sequence<=a.sequence) {
        if (b.sequence!==a.sequence || a.digest!==digest(b)) fail(409,'SEQUENCE_CONFLICT');
        return {...a.reply,confirmed:false,command:null}; // Replay is not a fresh lease confirmation.
      }
      const policy=await repo.policy(tx,d);
      retireChangedCommands(a,policy,b.context,b.status);
      for (const c of a.commands) {
        if (b.status.receipt?.commandId===c.command.commandId && digest(c.context)===digest(b.context)) {
          if (c.receipt && c.receipt.outcome!=='UNKNOWN') requireSame(c.receipt,b.status.receipt,'IDEMPOTENCY_CONFLICT');
          // Older stored records have no delivery timestamp. Keep their existing receipt contract.
          if (c.deliveredAt!==null) c.receipt=b.status.receipt;
        }
      }
      if (b.status.owner==='Schedule' && b.status.sessionId && b.status.window && !a.sessions.some(s=>s.sessionId===b.status.sessionId))
        a.sessions.push({sessionId:b.status.sessionId,window:b.status.window,version:b.status.version,receivedAt:new Date().toISOString()});
      Object.assign(a,{context:b.context,sequence:b.sequence,digest:digest(b),status:b.status,receivedAt:new Date().toISOString()});
      if (b.status.reason === 'EXAM_PAUSED')
        await tx.npepNoiseDisplayReturn.deleteMany({where:{screenBindingId:d.screenBindingId}});
      clean(a);
      const pending=a.commands.find(c=>!c.receipt && canResume(b.status,c.command));
      if (pending && !pending.deliveredAt) pending.deliveredAt=new Date().toISOString();
      a.reply={policy,leaseSeconds:86400,confirmed:true,command:pending?.command??null};
      await repo.save(tx,d.id,a); return a.reply;
    }),
  };
}
