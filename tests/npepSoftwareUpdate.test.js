import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {compareVersion,readUpdateCatalog,statusVersionMatches,validAdminUpdate,validVersion} from '../domain/npep/softwareUpdate.js';
import {createSoftwareUpdateService} from '../services/npepSoftwareUpdateService.js';

const release=version=>({version,url:'https://updates.example.org/'+version+'.zip',sha256:'b'.repeat(64),sizeBytes:4096});
const current='1.1.10.0', target='1.1.11.0';
test('release catalog is deployment-controlled, canonical, unique, HTTPS and free of executable arguments',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'np-release-catalog-')), path=join(dir,'catalog.json');
  try {
    const write=async releases=>{
      await writeFile(path,JSON.stringify({releases}));
      return (await readUpdateCatalog(path)).status;
    };
    assert.equal((await readUpdateCatalog('')).status,'NOT_CONFIGURED');
    assert.equal((await readUpdateCatalog(path)).status,'UNAVAILABLE');
    assert.equal(await write([release(current),release(target)]),'AVAILABLE');
    assert.deepEqual((await readUpdateCatalog(path)).releases.map(r=>r.version),[target,current]);
    for (const change of [{url:'file:///c:/installer.zip'},{url:'http://updates.example.org/a.zip'},{url:'https://user:pass@server/x'},
      {sha256:'F'.repeat(64)},{version:'1.01.1.0'},{sizeBytes:-1},{command:'install'}])
      assert.equal(await write([{...release(current),...change}]),'UNAVAILABLE');
    assert.equal(await write([release(current),release(current)]),'UNAVAILABLE');
    assert.equal(statusVersionMatches('v1.1.10 · EVA-02（二号机）','1.1.10.1'),true);
    assert.equal(statusVersionMatches('v1.1.10 · EVA-02（二号机）','1.1.100.1'),false);
    assert.equal(statusVersionMatches('v1.1.10.0 · 测试','1.1.10.1'),false);
    assert.equal(statusVersionMatches('v1.1.10.1 · 测试','1.1.10.1'),true);
    assert.equal(statusVersionMatches('nightly',current),true);
    assert.equal(statusVersionMatches('nightly',current,{requireEvidence:true}),false);
    assert.ok(compareVersion('1.1.10.0','1.1.2.99')>0);
    assert.equal(validVersion('1.2.3.65536'),false);
    assert.equal(validAdminUpdate({requestId:randomUUID(),expectedRevision:0,action:'APPROVE',targetVersion:target,url:'https://input'}),false);
  } finally { await rm(path,{force:true}); await rm(dir,{recursive:true}); }
});

function fixture({legacyHandoff=false,onCatalog=()=>{}}={}) {
  const d={id:randomUUID(),schoolId:'school',administrativeClassId:'class',screenBindingId:'screen',bindingRevision:1,
    serverInstanceId:randomUUID(),deploymentEpoch:randomUUID(),sessionId:randomUUID(),statusEpoch:1,
    credentialExpiresAt:new Date(Date.now()+120000),lastSequence:0};
  let runId=randomUUID();
  const claims={accountId:'admin'};
  const audits=[];
  const tx={npepAudit:{create:async({data})=>audits.push(data)},npepSessionReceipt:{findUnique:async()=>({deviceId:d.id,runId,statusEpoch:d.statusEpoch,expiresAt:new Date(Date.now()+10000)})}};
  let insideAdmin = false;
  const base={withRuntimeAdmin:async(_claims,_school,_id,fn)=>{
    insideAdmin = true;
    try {return await fn(tx,d);} finally {insideAdmin = false;}
  },withRuntimeDevice:async(_auth,fn)=>fn(tx,d)};
  let row,sequence=0;
  const log=new Map();
  const repo={load:async()=>structuredClone(row),save:async(_tx,_id,data)=>{
    row=structuredClone(data);
    if (legacyHandoff && row.plan?.state==='INSTALLING') delete row.plan.installRunId;
  },
    request:async(_tx,_school,id)=>log.get(id),remember:async(_tx,_school,id,data)=>{log.set(id,data);}};
  const catalog={status:'AVAILABLE',releases:[release(current),release(target)]};
  const service=createSoftwareUpdateService(base,repo,async()=>{
    await onCatalog({device: d, insideAdmin});
    return catalog;
  });
  const write=(action,expectedRevision,extra={})=>service.write(claims,d.schoolId,d.id,{requestId:randomUUID(),action,expectedRevision,...extra});
  const exchange=(enrollmentId,extra={})=>service.exchange({},{
    requestId:randomUUID(),context:{identity:{serverInstanceId:d.serverInstanceId,deploymentEpoch:d.deploymentEpoch,
      deviceId:d.id,bindingRevision:d.bindingRevision,credentialGeneration:1},sessionId:d.sessionId,runId,statusEpoch:d.statusEpoch},
    sequence:++sequence,runningVersion:current,receipt:null,localConsent:!!enrollmentId,consentEnrollmentId:enrollmentId,...extra});
  function openSession(restart) {
    d.statusEpoch++; d.sessionId=randomUUID(); sequence=0;
    d.status=null; d.lastSequence=0; d.lastSeenAt=null;
    if (restart) runId=randomUUID();
  }
  function observe(appVersion) {
    d.status={appVersion}; d.lastSequence++; d.lastSeenAt=new Date();
  }
  return {write,exchange,openSession,observe,read:()=>service.read(claims,d.schoolId,d.id),d,catalog,audits};
}

test('release catalog avoids the school transaction and old bindings cannot reuse its results', async () => {
  let catalogReads = 0, changeBinding = false;
  const f = fixture({onCatalog({device, insideAdmin}) {
    assert.equal(insideAdmin, false);
    catalogReads++;
    if (changeBinding) device.bindingRevision++;
  }});
  const requestId = randomUUID();
  const enroll = () => f.write('ENROLL', 0, {requestId});
  const original = await enroll();
  assert.deepEqual(await enroll(), original);
  assert.equal(catalogReads, 1, 'original receipt does not wait on present-day catalog');
  changeBinding = true;
  await assert.rejects(f.read(), {code: 'BINDING_CHANGED'});

  const write = fixture({onCatalog({device}) {device.bindingRevision++;}});
  await assert.rejects(write.write('ENROLL', 0), {code: 'BINDING_CHANGED'});
  assert.equal(write.audits.length, 0);
});

test('pilot preflight GET attaches a deadline only to matching, fresh evidence from the current Host session',async()=>{
  const f=fixture(), invited=await f.write('ENROLL',0);
  assert.equal(invited.pilotEvidence,undefined,'write replies must not replay fresh evidence');
  assert.equal((await f.read()).enrollment,'INVITED');
  assert.equal((await f.read()).pilotEvidence.observedVersionValidUntil,null);
  const managed=await f.exchange(invited.enrollmentId);
  assert.equal(managed.pilotEvidence,undefined,'device exchange shape stays unchanged');
  assert.equal((await f.read()).pilotEvidence.observedVersionValidUntil,null);
  f.observe(target);
  assert.equal((await f.read()).pilotEvidence.observedVersionValidUntil,null);
  f.observe(current);
  const fresh=await f.read();
  assert.equal(fresh.observedVersion,current);
  assert.ok(Date.parse(fresh.pilotEvidence.observedVersionValidUntil)>Date.parse(fresh.pilotEvidence.checkedAt));
  assert.ok(Date.parse(fresh.pilotEvidence.observedVersionValidUntil)-Date.parse(fresh.lastSeenAt)<=60000);
  f.d.lastSeenAt=new Date(Date.now()-61000);
  const old=await f.read();
  assert.equal(old.observedVersion,current);
  assert.equal(old.lastSeenAt,fresh.lastSeenAt);
  assert.equal(old.pilotEvidence.observedVersionValidUntil,null);
  f.openSession(true);
  f.observe(current);
  assert.equal((await f.read()).pilotEvidence.observedVersionValidUntil,null,'new processes cannot reuse old maintenance exchange');
  await f.exchange(invited.enrollmentId);
  assert.ok((await f.read()).pilotEvidence.observedVersionValidUntil);
  assert.deepEqual(f.audits.map(a=>a.action),['SOFTWARE_UPDATE_ENROLL','SOFTWARE_UPDATE_CONSENT_GRANTED']);
});

test('rollback proof requires a plan receipt, its approved baseline and a different Host run',async()=>{
  const f=fixture(), {enrollmentId}=await f.write('ENROLL',0);
  await f.exchange(enrollmentId);
  const {plan}=await f.write('APPROVE',2,{targetVersion:target});
  assert.equal(plan.previousVersion,current);
  const receipt=(state,reason=null)=>({planId:plan.id,state,reason});
  await f.exchange(enrollmentId,{receipt:receipt('INSTALLING')});
  await f.exchange(enrollmentId,{receipt:receipt('FAILED','RECOVERY_REQUIRED')});
  f.openSession(false);
  assert.equal((await f.exchange(enrollmentId)).plan.canReportRollback,true);
  await assert.rejects(f.exchange(enrollmentId,{receipt:{...receipt('FAILED','ROLLED_BACK'),planId:randomUUID()}}),{code:'UPDATE_PLAN_CHANGED'});
  assert.equal((await f.exchange(enrollmentId,{receipt:receipt('FAILED','ROLLED_BACK')})).plan.rollbackConfirmedAt,null);
  f.openSession(true);
  assert.equal((await f.exchange(enrollmentId,{runningVersion:target})).plan.rollbackConfirmedAt,null);
  f.openSession(true);
  // The maintenance exchange itself cannot stand in for a current Host status report.
  assert.equal((await f.exchange(enrollmentId)).plan.rollbackConfirmedAt,null);
  f.observe('unrecognized status label');
  assert.equal((await f.exchange(enrollmentId)).plan.rollbackConfirmedAt,null);
  f.observe(target);
  assert.equal((await f.exchange(enrollmentId)).plan.rollbackConfirmedAt,null);
  f.observe(current);
  const replay={requestId:randomUUID(),sequence:10};
  const response=await f.exchange(enrollmentId,replay);
  assert.ok(Number.isFinite(Date.parse(response.plan.rollbackConfirmedAt)));
  assert.equal(response.observedVersion,current);
  assert.ok(Number.isFinite(Date.parse(response.lastSeenAt)));
  assert.deepEqual(await f.exchange(enrollmentId,replay),response);
  f.openSession(true);
  await f.exchange(enrollmentId,{runningVersion:target});
  const now=await f.read();
  assert.equal(now.observedVersion,target);
  assert.equal(now.plan.state,'FAILED');
  assert.equal(now.plan.reason,'ROLLED_BACK');
  assert.equal(now.plan.failureBeforeRollback.reason,'RECOVERY_REQUIRED');
  assert.ok(Number.isFinite(Date.parse(now.plan.failureBeforeRollback.at)));
  assert.equal(now.plan.rollbackConfirmedAt,response.plan.rollbackConfirmedAt);
  assert.equal(f.audits.filter(a=>a.action==='SOFTWARE_UPDATE_ROLLBACK_CONFIRMED').length,1);
});

test('old-version startup alone and failure before installation provide no rollback proof',async()=>{
  const f=fixture(), {enrollmentId}=await f.write('ENROLL',0);
  await f.exchange(enrollmentId);
  let {plan}=await f.write('APPROVE',2,{targetVersion:target});
  await f.exchange(enrollmentId,{receipt:{planId:plan.id,state:'FAILED',reason:'ROLLED_BACK'}});
  f.openSession(true);
  assert.equal((await f.exchange(enrollmentId)).plan.rollbackConfirmedAt,null);
  ({plan}=await f.write('APPROVE',3,{targetVersion:target}));
  await f.exchange(enrollmentId,{receipt:{planId:plan.id,state:'INSTALLING',reason:null}});
  f.openSession(true);
  assert.equal((await f.exchange(enrollmentId)).plan.rollbackConfirmedAt,null);
  f.observe(current);
  const back=await f.exchange(enrollmentId,{receipt:{planId:plan.id,state:'FAILED',reason:'ROLLBACK_SUCCEEDED'}});
  assert.ok(back.plan.rollbackConfirmedAt);
  assert.equal((await f.write('APPROVE',4,{targetVersion:target})).plan.rollbackConfirmedAt,null);
});

test('a legacy handoff and a device without current maintenance consent cannot supply new recovery proof',async()=>{
  for (const legacyHandoff of [false,true]) {
    const f=fixture({legacyHandoff}), {enrollmentId}=await f.write('ENROLL',0);
    await f.exchange(enrollmentId);
    const {plan}=await f.write('APPROVE',2,{targetVersion:target});
    const receipt=(state,reason=null)=>({planId:plan.id,state,reason});
    await f.exchange(enrollmentId,{receipt:receipt('INSTALLING')});
    await f.exchange(enrollmentId,{receipt:receipt('FAILED','RECOVERY_REQUIRED')});
    f.openSession(true);
    const consent=legacyHandoff ? enrollmentId : null;
    const result=await f.exchange(consent,{receipt:receipt('FAILED','ROLLED_BACK')});
    assert.equal(result.plan.canReportRollback,false);
    assert.equal(result.plan.reason,'RECOVERY_REQUIRED');
    assert.equal(result.plan.rollbackConfirmedAt,null);
  }
});

test('withdrawal is bound to the displayed invitation and has a distinct wire contract',()=>{
  const command={action:'WITHDRAW_INVITATION',requestId:randomUUID(),expectedRevision:1,enrollmentId:randomUUID()};
  assert.ok(validAdminUpdate(command));
  for (const change of [{action:'CANCEL'},{action:'ENROLL'},{targetVersion:target},{enrollmentId:null},
    {enrollmentId:'not an invitation'},{expectedRevision:-1}]) assert.equal(validAdminUpdate({...command,...change}),false);
  const {enrollmentId,...withoutId}=command;
  assert.equal(validAdminUpdate(withoutId),false);
});

test('an invitation has its own maintenance observation, and withdrawal retries cannot affect a new invitation',async()=>{
  const f=fixture();
  const earlier={requestId:randomUUID(),sequence:1};
  await f.exchange(null,earlier);
  const a=await f.write('ENROLL',0);
  assert.equal(a.canWithdrawInvitation,true);
  assert.equal(a.observedVersion,current);
  assert.equal(a.invitationLastExchangeAt,null);
  await f.exchange(null,earlier);
  assert.equal((await f.read()).invitationLastExchangeAt,null);
  await f.exchange(null);
  const seen=await f.read();
  assert.ok(seen.invitationLastExchangeAt);
  assert.equal(seen.invitationLastExchangeAt,seen.lastSeenAt);

  const withdrawal={requestId:randomUUID(),enrollmentId:a.enrollmentId};
  const removed=await f.write('WITHDRAW_INVITATION',a.revision,withdrawal);
  assert.equal(removed.canWithdrawInvitation,false);
  assert.equal(removed.enrollment,'UNMANAGED');
  assert.equal(removed.enrollmentId,null);
  assert.equal(removed.invitationLastExchangeAt,null);
  assert.equal(removed.lastSeenAt,seen.lastSeenAt);
  assert.equal(removed.revision,a.revision+1);
  const b=await f.write('ENROLL',removed.revision);
  assert.notEqual(b.enrollmentId,a.enrollmentId);
  assert.equal(b.invitationLastExchangeAt,null);
  assert.deepEqual(await f.write('WITHDRAW_INVITATION',a.revision,withdrawal),removed);
  assert.equal(f.audits.filter(entry=>entry.action==='SOFTWARE_UPDATE_WITHDRAW_INVITATION').length,1);
  await assert.rejects(f.write('WITHDRAW_INVITATION',b.revision,{enrollmentId:a.enrollmentId}),{code:'UPDATE_ENROLLMENT_CHANGED'});
  await assert.rejects(f.exchange(a.enrollmentId),{code:'UPDATE_ENROLLMENT_CHANGED'});
  const {pilotEvidence,...currentInvite}=await f.read();
  assert.equal(pilotEvidence.observedVersionValidUntil,null);
  assert.deepEqual(currentInvite,b);
  await f.exchange(b.enrollmentId);
  const managed=await f.read();
  assert.equal(managed.canWithdrawInvitation,false);
  await assert.rejects(f.write('WITHDRAW_INVITATION',b.revision,{enrollmentId:b.enrollmentId}),{code:'REVISION_CONFLICT'});
  await assert.rejects(f.write('WITHDRAW_INVITATION',managed.revision,{enrollmentId:b.enrollmentId}),{code:'UPDATE_ENROLLMENT_CHANGED'});
  assert.equal((await f.read()).enrollment,'MANAGED');
});

test('withdrawing a pending invitation preserves the recorded outcome of an earlier update',async()=>{
  const f=fixture();
  const invitation=await f.write('ENROLL',0);
  await f.exchange(invitation.enrollmentId);
  await f.write('APPROVE',2,{targetVersion:target});
  const pending=await f.exchange(null);
  assert.equal(pending.plan.reason,'CONSENT_WITHDRAWN');
  const before=await f.read();
  const after=await f.write('WITHDRAW_INVITATION',pending.revision,{enrollmentId:pending.enrollmentId});
  assert.deepEqual(after.plan,before.plan);
});

test('consent belongs to the invitation and binding, and cannot be replayed on another class',async()=>{
  const f=fixture();
  const {enrollmentId}=await f.write('ENROLL',0);
  await f.exchange(enrollmentId);
  const approved=await f.write('APPROVE',2,{targetVersion:target});
  assert.equal(approved.plan.state,'APPROVED');
  const withdrawn=await f.exchange(null);
  assert.equal(withdrawn.plan.state,'CANCELLED');
  assert.equal(withdrawn.enrollment,'INVITED'); assert.notEqual(withdrawn.enrollmentId,enrollmentId);
  await assert.rejects(f.exchange(enrollmentId),{code:'UPDATE_ENROLLMENT_CHANGED'});
  f.d.bindingRevision++; f.d.administrativeClassId='other';
  const clean=await f.read();
  assert.equal(clean.enrollment,'UNMANAGED'); assert.equal(clean.plan,null); assert.equal(clean.observedVersion,null);
  await assert.rejects(f.exchange(withdrawn.enrollmentId),{code:'UPDATE_ENROLLMENT_CHANGED'});
});

test('approval cannot downgrade, replace a pending job, use an unknown release or proceed without rollback',async()=>{
  const f=fixture(), {enrollmentId}=await f.write('ENROLL',0);
  await f.exchange(enrollmentId);
  const approve=(version,revision=2)=>f.write('APPROVE',revision,{targetVersion:version});
  await assert.rejects(approve(current),{code:'UPDATE_NOT_NEWER'});
  await assert.rejects(approve('2.0.0.0'),{code:'UPDATE_RELEASE_UNAVAILABLE'});
  f.catalog.releases=[release(target)];
  await assert.rejects(approve(target),{code:'UPDATE_ROLLBACK_UNAVAILABLE'});
  f.catalog.releases.push(release(current));
  const originalRequest=randomUUID();
  const approval=await f.write('APPROVE',2,{targetVersion:target,requestId:originalRequest});
  await assert.rejects(approve(target,3),{code:'UPDATE_ALREADY_PENDING'});
  const cancelled=await f.write('CANCEL',3);
  assert.equal(cancelled.plan.state,'CANCELLED');
  const delayed=await f.exchange(enrollmentId,{receipt:{planId:approval.plan.id,state:'INSTALLING',reason:null}});
  assert.equal(delayed.plan.state,'CANCELLED');
  const replacement=await approve(target,4);
  assert.notEqual(replacement.plan.id,approval.plan.id);
  assert.deepEqual(await f.write('APPROVE',2,{targetVersion:target,requestId:originalRequest}),approval);
  assert.equal((await f.read()).plan.id,replacement.plan.id);
  await assert.rejects(f.exchange(enrollmentId,{receipt:{planId:approval.plan.id,state:'INSTALLING',reason:null}}),{code:'UPDATE_PLAN_CHANGED'});
  await assert.rejects(f.exchange(enrollmentId,{runningVersion:'1.1.9.0',receipt:{planId:replacement.plan.id,state:'INSTALLING',reason:null}}),{code:'UPDATE_VERSION_CHANGED'});
});

test('completion needs this installer receipt and a matching new Host; retries and negative outcomes stay distinct',async t=>{
  for (const scenario of ['new host reports installer result at startup','new host looks up result later',
    'busy report without installer result','failure wins after prior installer completion']) {
    await t.test(scenario,async()=>{
      const f=fixture(), {enrollmentId}=await f.write('ENROLL',0);
      await f.exchange(enrollmentId);
      const {plan}=await f.write('APPROVE',2,{targetVersion:target});
      const receipt=(state,reason=null)=>({planId:plan.id,state,reason});
      await f.exchange(enrollmentId,{receipt:receipt('INSTALLING')});
      if (scenario.startsWith('failure')) await f.exchange(enrollmentId,{receipt:receipt('AWAITING_RESTART')});
      if (scenario.startsWith('busy')) await f.exchange(enrollmentId,{receipt:receipt('AWAITING_RESTART','BUSY')});
      f.d.statusEpoch++; f.d.sessionId=randomUUID();
      if (scenario.endsWith('later') || scenario.startsWith('busy')) {
        const waiting=await f.exchange(enrollmentId,{runningVersion:target});
        assert.equal(waiting.plan.state,scenario.startsWith('busy')?'AWAITING_RESTART':'INSTALLING');
      }
      const failed=scenario.startsWith('failure');
      const retry={runningVersion:target,sequence:10,requestId:randomUUID(),
        receipt:failed ? receipt('FAILED','ROLLED_BACK') : receipt('AWAITING_RESTART')};
      const outcome=await f.exchange(enrollmentId,retry);
      assert.equal(outcome.plan.state,failed?'FAILED':'SUCCEEDED');
      assert.equal(outcome.plan.reason,failed?'ROLLED_BACK':null);
      // Lost response: replaying exactly this first acknowledgement from the new run is safe.
      assert.deepEqual(await f.exchange(enrollmentId,retry),outcome);
    });
  }
});
