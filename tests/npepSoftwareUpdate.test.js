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
    assert.ok(compareVersion('1.1.10.0','1.1.2.99')>0);
    assert.equal(validVersion('1.2.3.65536'),false);
    assert.equal(validAdminUpdate({requestId:randomUUID(),expectedRevision:0,action:'APPROVE',targetVersion:target,url:'https://input'}),false);
  } finally { await rm(path,{force:true}); await rm(dir,{recursive:true}); }
});

function fixture() {
  const d={id:randomUUID(),schoolId:'school',administrativeClassId:'class',screenBindingId:'screen',bindingRevision:1,
    serverInstanceId:randomUUID(),deploymentEpoch:randomUUID(),sessionId:randomUUID(),statusEpoch:1};
  const runId=randomUUID(), claims={accountId:'admin'};
  const tx={npepAudit:{create:async()=>{}},npepSessionReceipt:{findUnique:async()=>({deviceId:d.id,runId,statusEpoch:d.statusEpoch,expiresAt:new Date(Date.now()+10000)})}};
  const base={withRuntimeAdmin:async(_claims,_school,_id,fn)=>fn(tx,d),withRuntimeDevice:async(_auth,fn)=>fn(tx,d)};
  let row,sequence=0;
  const log=new Map();
  const repo={load:async()=>structuredClone(row),save:async(_tx,_id,data)=>{row=structuredClone(data);},
    request:async(_tx,_school,id)=>log.get(id),remember:async(_tx,_school,id,data)=>{log.set(id,data);}};
  const catalog={status:'AVAILABLE',releases:[release(current),release(target)]};
  const service=createSoftwareUpdateService(base,repo,async()=>catalog);
  const write=(action,expectedRevision,extra={})=>service.write(claims,d.schoolId,d.id,{requestId:randomUUID(),action,expectedRevision,...extra});
  const exchange=(enrollmentId,extra={})=>service.exchange({},{
    requestId:randomUUID(),context:{identity:{serverInstanceId:d.serverInstanceId,deploymentEpoch:d.deploymentEpoch,
      deviceId:d.id,bindingRevision:d.bindingRevision,credentialGeneration:1},sessionId:d.sessionId,runId,statusEpoch:d.statusEpoch},
    sequence:++sequence,runningVersion:current,receipt:null,localConsent:!!enrollmentId,consentEnrollmentId:enrollmentId,...extra});
  return {write,exchange,read:()=>service.read(claims,d.schoolId,d.id),d,catalog};
}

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
