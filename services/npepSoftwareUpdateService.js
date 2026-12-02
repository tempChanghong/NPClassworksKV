import {randomUUID} from 'node:crypto';
import {digest,fail,NpepError} from '../domain/npep/wire.js';
import {compareVersion, readUpdateCatalog, statusVersionMatches, validAdminUpdate, validUpdateExchange} from '../domain/npep/softwareUpdate.js';

const terminal = new Set(['SUCCEEDED','FAILED','CANCELLED']);
const preparing = new Set(['APPROVED','DEFERRED']);
const executing = new Set(['INSTALLING','AWAITING_RESTART']);
const rolledBack = new Set(['ROLLED_BACK','ROLLBACK_SUCCEEDED']);
const awaitingLocalRecovery = new Set(['RECOVERY_REQUIRED','ROLLBACK_FAILED','APP_START_FAILED']);
const preflightFreshnessMs = 60_000;
const repository = {
  async load(tx,id) {
    return (await tx.$queryRaw`SELECT data FROM "NpepSoftwareUpdate" WHERE "deviceId"=${id}::uuid`)[0]?.data;
  },
  async save(tx,id,row) {
    await tx.$executeRaw`INSERT INTO "NpepSoftwareUpdate" ("deviceId",data) VALUES (${id}::uuid,${JSON.stringify(row)}::jsonb)
      ON CONFLICT ("deviceId") DO UPDATE SET data=EXCLUDED.data`;
  },
  async request(tx,schoolId,requestId) {
    return (await tx.$queryRaw`SELECT data FROM "NpepManagementRequest" WHERE "schoolId"=${schoolId} AND "requestId"=${requestId}::uuid`)[0]?.data;
  },
  async remember(tx,schoolId,requestId,data) {
    await tx.$executeRaw`INSERT INTO "NpepManagementRequest" ("schoolId","requestId",data)
      VALUES (${schoolId},${requestId}::uuid,${JSON.stringify(data)}::jsonb)`;
  },
};
function identity(d) {
  return {serverInstanceId:d.serverInstanceId,deploymentEpoch:d.deploymentEpoch,deviceId:d.id,bindingRevision:d.bindingRevision,credentialGeneration:1};
}
function deviceScope(d) {
  return digest({...identity(d),credentialId:d.credentialId,schoolId:d.schoolId,classId:d.administrativeClassId,screenId:d.screenBindingId});
}
function publicPlan(row, device) {
  const plan=row.plan;
  if (!plan) return null;
  const {id,targetVersion,state,reason,updatedAt,release,previousRelease}=plan;
  const common={id,targetVersion,state,reason,updatedAt,rollbackConfirmedAt:plan.rollbackConfirmedAt??null};
  return device ? {...common,release,previousRelease,canReportRollback:canReportRollback(row)}
    : {...common,previousVersion:previousRelease?.version??null,...(plan.failureBeforeRollback ? {failureBeforeRollback:plan.failureBeforeRollback} : {})};
}
function canReportRollback(row) {
  const plan=row.plan;
  return row.enrollment==='MANAGED' && plan?.state==='FAILED' && !!plan.installRunId && awaitingLocalRecovery.has(plan.reason);
}
function stamp(plan, state, reason=null) {
  if (plan.state===state && plan.reason===reason) return;
  Object.assign(plan,{state,reason,updatedAt:new Date().toISOString()});
}
function advance(row) {
  if (!Number.isSafeInteger(row.revision+1)) fail(409,'REVISION_CONFLICT');
  row.revision++;
}
function snapshot(row,device) {
  return {product:'NPEduTools',managed:row.enrollment==='MANAGED',enrollment:row.enrollment,enrollmentId:row.enrollmentId,
    revision:row.revision,plan:publicPlan(row,device),observedVersion:row.observation?.version??null,lastSeenAt:row.observation?.at??null};
}
function preflightEvidence(row,device) {
  const now=Date.now(), observation=row.observation;
  const observedAt=Date.parse(observation?.at);
  const statusAt=device.lastSeenAt?.getTime();
  let observedVersionValidUntil=null;
  if (device.sessionId && device.lastSequence>0 && observation?.epoch===device.statusEpoch &&
      observedAt<=now && statusAt<=now && statusVersionMatches(device.status?.appVersion,observation.version,{requireEvidence:true})) {
    const deadline=Math.min(observedAt+preflightFreshnessMs,statusAt+preflightFreshnessMs,device.credentialExpiresAt?.getTime());
    if (deadline>now) observedVersionValidUntil=new Date(deadline).toISOString();
  }
  return {checkedAt:new Date(now).toISOString(),observedVersionValidUntil};
}
async function assertSession(tx,d,context) {
  if (digest(context.identity)!==digest(identity(d)) || context.sessionId!==d.sessionId || context.statusEpoch!==d.statusEpoch)
    fail(409,'SESSION_SUPERSEDED');
  const session=await tx.npepSessionReceipt.findUnique({where:{sessionId:d.sessionId}});
  if (!session || session.deviceId!==d.id || session.runId!==context.runId || session.statusEpoch!==d.statusEpoch ||
      session.expiresAt <= new Date()) fail(409,'SESSION_SUPERSEDED');
}

export function createSoftwareUpdateService(base,repo=repository,catalogProvider=readUpdateCatalog) {
  async function load(tx,d) {
    const scope=deviceScope(d);
    const row=await repo.load(tx,d.id);
    return row?.scope===scope ? row : {scope,revision:0,enrollment:'UNMANAGED',enrollmentId:null,plan:null,observation:null};
  }
  async function audit(tx,d,action,actorId=null) {
    await tx.npepAudit.create({data:{id:randomUUID(),schoolId:d.schoolId,actorId,action,objectId:d.id}});
  }
  function overview(row,catalog,device) {
    const invited=row.enrollment==='INVITED';
    return {...snapshot(row,false),catalogStatus:catalog.status,catalog:catalog.releases.map(({version})=>({version})),
      bindingId:device.screenBindingId,bindingRevision:device.bindingRevision,
      canWithdrawInvitation:invited,
      invitationLastExchangeAt:invited && row.observation?.invitationId===row.enrollmentId ? row.observation.at : null};
  }
  async function checkWrite(tx,d,claims,schoolId,body) {
    if (body.bindingId!==undefined && (body.bindingId!==d.screenBindingId || body.bindingRevision!==d.bindingRevision))
      fail(409,'BINDING_CHANGED');
    const row=await load(tx,d);
    const signature=digest({operation:'software-update',scope:row.scope,body});
    const previous=await repo.request(tx,schoolId,body.requestId);
    if (previous) {
      if (previous.digest!==signature || previous.receipt && previous.receipt.actorId!==claims.accountId) fail(409,'IDEMPOTENCY_CONFLICT');
    } else if (body.expectedRevision!==row.revision) fail(409,'REVISION_CONFLICT');
    return {row,signature,previous};
  }
  return {
    async read(claims,schoolId,id) {
      const scope=await base.withRuntimeAdmin(claims,schoolId,id,(_tx,d)=>deviceScope(d));
      const catalog=structuredClone(await catalogProvider());
      return base.withRuntimeAdmin(claims,schoolId,id,async(tx,d)=>{
        if (scope!==deviceScope(d)) fail(409,'BINDING_CHANGED');
        const row=await load(tx,d);
        return {...overview(row,catalog,d),pilotEvidence:preflightEvidence(row,d)};
      });
    },
    receipt: (claims,schoolId,deviceId,requestId,{bindingId,bindingRevision,expectedRevision}) =>
      base.withScheduleAdmin(claims,schoolId,async(tx,config)=>{
        const scope={schoolId,bindingId,deviceId,bindingRevision,requestId,expectedRevision};
        const previous=await repo.request(tx,schoolId,requestId);
        const screen=await tx.classroomScreenBinding.findUnique({where:{id:bindingId},
          select:{schoolId:true,administrativeClassId:true,administrativeClass:{select:{termId:true}}}});
        if (screen?.schoolId!==schoolId) fail(404,'SOFTWARE_UPDATE_RECEIPT_NOT_FOUND');
        if (previous) {
          const {receipt}=previous;
          if (receipt?.actorId!==claims.accountId || receipt.serverInstanceId!==config.serverInstanceId ||
              receipt.deploymentEpoch!==config.deploymentEpoch ||
              Object.entries(scope).some(([key,value])=>receipt.data?.[key]!==value))
            fail(404,'SOFTWARE_UPDATE_RECEIPT_NOT_FOUND');
          return receipt.data;
        }
        // With no durable record, only a still-current target and original revision can support an explicit retry.
        try {
          const {device,target}=await base.fieldActionTarget(tx,config,schoolId,deviceId,
            {bindingId,classId:screen.administrativeClassId,termId:screen.administrativeClass?.termId});
          if (target.state==='ACTIVE' && target.bindingRevision===bindingRevision && (await load(tx,device)).revision===expectedRevision)
            return {...scope,state:'MISSING',revision:null,action:null,targetVersion:null,enrollmentId:null};
        } catch (error) {
          if (!(error instanceof NpepError)) throw error;
        }
        fail(404,'SOFTWARE_UPDATE_RECEIPT_NOT_FOUND');
      }),
    async write(claims,schoolId,id,body) {
      if (!validAdminUpdate(body)) fail(400,'INVALID_REQUEST');
      const before=await base.withRuntimeAdmin(claims,schoolId,id,async(tx,d)=>{
        const {row,previous}=await checkWrite(tx,d,claims,schoolId,body);
        return {scope:row.scope,previous};
      });
      // An already completed request is independent of today's catalog or disk.
      if (before.previous) return before.previous.result;
      const catalog=structuredClone(await catalogProvider());
      return base.withRuntimeAdmin(claims,schoolId,id,async(tx,d)=>{
        if (before.scope!==deviceScope(d)) fail(409,'BINDING_CHANGED');
        const {row,signature,previous}=await checkWrite(tx,d,claims,schoolId,body);
        if (previous) return previous.result;
        if (body.action==='ENROLL') {
          if (row.enrollment!=='UNMANAGED') fail(409,'UPDATE_ALREADY_ENROLLED');
          row.enrollment='INVITED'; row.enrollmentId=randomUUID();
        } else if (body.action==='WITHDRAW_INVITATION') {
          if (row.enrollment!=='INVITED' || row.enrollmentId!==body.enrollmentId) fail(409,'UPDATE_ENROLLMENT_CHANGED');
          row.enrollment='UNMANAGED'; row.enrollmentId=null;
        } else if (body.action==='CANCEL') {
          if (!row.plan || !preparing.has(row.plan.state)) fail(409,'UPDATE_NOT_CANCELLABLE');
          stamp(row.plan,'CANCELLED');
        } else {
          if (row.enrollment!=='MANAGED') fail(409,'UPDATE_NOT_MANAGED');
          if (row.plan && !terminal.has(row.plan.state)) fail(409,'UPDATE_ALREADY_PENDING');
          if (!row.observation || row.observation.epoch!==d.statusEpoch) fail(409,'UPDATE_VERSION_UNKNOWN');
          if (catalog.status!=='AVAILABLE') fail(409,'UPDATE_CATALOG_UNAVAILABLE');
          const release=catalog.releases.find(r=>r.version===body.targetVersion);
          const previousRelease=catalog.releases.find(r=>r.version===row.observation.version);
          if (!release) fail(409,'UPDATE_RELEASE_UNAVAILABLE');
          if (compareVersion(body.targetVersion,row.observation.version)<=0) fail(409,'UPDATE_NOT_NEWER');
          if (!previousRelease) fail(409,'UPDATE_ROLLBACK_UNAVAILABLE');
          row.plan={id:randomUUID(),targetVersion:release.version,state:'APPROVED',reason:null,
            updatedAt:new Date().toISOString(),release,previousRelease,installEpoch:null};
        }
        advance(row);
        const result=overview(row,catalog,d);
        const receipt={actorId:claims.accountId,serverInstanceId:d.serverInstanceId,deploymentEpoch:d.deploymentEpoch,
          data:{schoolId,bindingId:d.screenBindingId,deviceId:d.id,bindingRevision:d.bindingRevision,requestId:body.requestId,
            expectedRevision:body.expectedRevision,state:'ACCEPTED',revision:result.revision,action:body.action,
            targetVersion:body.targetVersion??null,enrollmentId:body.enrollmentId??null}};
        await repo.save(tx,d.id,row);
        await repo.remember(tx,schoolId,body.requestId,{digest:signature,result,receipt});
        await audit(tx,d,'SOFTWARE_UPDATE_'+body.action,claims.accountId);
        return result;
      });
    },
    exchange: (auth,body) => {
      if (!validUpdateExchange(body)) fail(400,'INVALID_REQUEST');
      return base.withRuntimeDevice(auth,async(tx,d)=>{
        await assertSession(tx,d,body.context);
        const row=await load(tx,d);
        const old=row.observation;
        const signature=digest(body);
        if (old?.epoch===d.statusEpoch && body.sequence<=old.sequence) {
          if (old.sequence!==body.sequence || old.digest!==signature) fail(409,'SEQUENCE_CONFLICT');
          return snapshot(row,true);
        }
        // One run has one assembly version. An installer callback in the old
        // process cannot turn its target into the observed running version.
        if (old?.epoch===d.statusEpoch && old.version!==body.runningVersion) fail(409,'UPDATE_VERSION_CHANGED');
        if (body.localConsent && body.consentEnrollmentId!==row.enrollmentId) fail(409,'UPDATE_ENROLLMENT_CHANGED');
        const invitationId=row.enrollment==='INVITED' ? row.enrollmentId : null;
        if (row.enrollment==='INVITED' && body.localConsent) {
          row.enrollment='MANAGED'; advance(row); await audit(tx,d,'SOFTWARE_UPDATE_CONSENT_GRANTED');
        } else if (row.enrollment==='MANAGED' && !body.localConsent) {
          row.enrollment='INVITED'; row.enrollmentId=randomUUID(); advance(row);
          if (row.plan && preparing.has(row.plan.state)) stamp(row.plan,'CANCELLED','CONSENT_WITHDRAWN');
          await audit(tx,d,'SOFTWARE_UPDATE_CONSENT_WITHDRAWN');
        }
        const p=row.plan, prior=p?.state, receipt=body.receipt;
        if (receipt && (!p || receipt.planId!==p.id)) fail(409,'UPDATE_PLAN_CHANGED');
        const n1Matches=statusVersionMatches(d.status?.appVersion,body.runningVersion);
        if (receipt && !terminal.has(p.state)) {
          if (receipt.state==='INSTALLING') {
            if (row.enrollment!=='MANAGED') fail(409,'UPDATE_NOT_MANAGED');
            if (body.runningVersion!==p.previousRelease.version || !n1Matches) fail(409,'UPDATE_VERSION_CHANGED');
            if (!preparing.has(p.state) && !(p.state==='INSTALLING' && p.installEpoch===d.statusEpoch)) fail(409,'UPDATE_STATE_CONFLICT');
            p.installEpoch=d.statusEpoch;
            p.installRunId=body.context.runId;
          } else if (receipt.state==='DEFERRED') {
            if (!preparing.has(p.state)) fail(409,'UPDATE_STATE_CONFLICT');
          } else if (receipt.state==='AWAITING_RESTART') {
            if (!executing.has(p.state)) fail(409,'UPDATE_STATE_CONFLICT');
            if (receipt.reason===null && !p.installerCompletion) {
              p.installerCompletion={requestId:body.requestId,epoch:d.statusEpoch,receivedAt:new Date().toISOString()};
            }
          }
          stamp(p,receipt.state,receipt.reason);
        } else if (receipt?.state==='FAILED' && rolledBack.has(receipt.reason) && canReportRollback(row)) {
          // A later on-site recovery can replace an inconclusive installer result for this job.
          p.failureBeforeRollback={reason:p.reason,at:p.updatedAt};
          stamp(p,'FAILED',receipt.reason);
        }
        // Claiming installation does not prove this plan installed the package.
        // Apply the receipt first so an explicit failure wins over a version match.
        if (p?.state==='AWAITING_RESTART' && p.reason===null && d.statusEpoch>p.installEpoch &&
            body.runningVersion===p.targetVersion && n1Matches) {
          stamp(p,'SUCCEEDED');
        }
        if (p && prior!==p.state) await audit(tx,d,'SOFTWARE_UPDATE_'+p.state);
        if (p?.state==='FAILED' && row.enrollment==='MANAGED' && rolledBack.has(p.reason) && !p.rollbackConfirmedAt &&
            p.installRunId && body.context.runId!==p.installRunId && Number.isSafeInteger(p.installEpoch) &&
            p.installEpoch>0 && d.statusEpoch>p.installEpoch && body.runningVersion===p.previousRelease?.version &&
            d.lastSequence>0 && d.lastSeenAt && statusVersionMatches(d.status?.appVersion,body.runningVersion,{requireEvidence:true})) {
          p.rollbackConfirmedAt=new Date().toISOString();
          await audit(tx,d,'SOFTWARE_UPDATE_ROLLBACK_CONFIRMED');
        }
        row.observation={version:body.runningVersion,epoch:d.statusEpoch,sequence:body.sequence,digest:signature,at:new Date().toISOString(),invitationId};
        await repo.save(tx,d.id,row);
        return snapshot(row,true);
      });
    },
  };
}
