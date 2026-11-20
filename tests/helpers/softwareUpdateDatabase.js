import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function verifySoftwareUpdateDatabase(t,{fixture,request,activate,open,sample,directory,identity}) {
  await t.test('software update: consent, concurrent approval, immutable releases and receipt from a new running Host', async () => {
    const home=await fixture(), foreign=await fixture(), device=await activate(home);
    const command=async (path,auth,body) => request(path,{auth,body,headers:{'X-NPEP-Version':'0.18'}});
    const path='/schools/'+home.school.id+'/devices/'+device.deviceId+'/software-update';
    const admin=(action,expectedRevision,more={}) => command(path,home.admin,{requestId:randomUUID(),action,expectedRevision,...more});
    let session=await open(device);
    const current='1.1.10.1', target='1.1.11.2';
    const release=version=>({version,url:'https://updates.example.org/'+version+'.zip',sha256:'a'.repeat(64),sizeBytes:3456});
    const catalogPath=join(directory,'update-catalog.json'), previous=process.env.NPEP_UPDATE_CATALOG_FILE;
    await writeFile(catalogPath,JSON.stringify({releases:[release(current),release(target)]}));
    process.env.NPEP_UPDATE_CATALOG_FILE=catalogPath;
    try {
      assert.equal((await command(path,foreign.admin)).status,403);
      const initial=(await command(path,home.admin)).data;
      assert.equal(initial.managed,false); assert.equal(initial.enrollment,'UNMANAGED');
      assert.deepEqual(initial.catalog.map(r=>r.version),[target,current]);
      const invitation=(await admin('ENROLL',0)).data;
      assert.equal(invitation.enrollment,'INVITED');
      assert.equal((await admin('APPROVE',1,{targetVersion:target})).error.code,'UPDATE_NOT_MANAGED');
      let sequence=0;
      const context=()=>({identity:{...identity,deviceId:device.deviceId,bindingRevision:device.bindingRevision,credentialGeneration:1},
        runId:session.body.runId,sessionId:session.sessionId,statusEpoch:session.statusEpoch});
      const input=(overrides={})=>({requestId:randomUUID(),context:context(),sequence:++sequence,runningVersion:current,
        localConsent:true,consentEnrollmentId:invitation.enrollmentId,receipt:null,...overrides});
      const exchange=body=>command('/device/software-update/exchange',device.auth,body);
      assert.equal((await exchange(input({consentEnrollmentId:randomUUID()}))).error.code,'UPDATE_ENROLLMENT_CHANGED');
      assert.equal((await exchange(input())).data.enrollment,'MANAGED');
      const approvedBody={requestId:randomUUID(),action:'APPROVE',expectedRevision:2,targetVersion:target};
      const [a,b]=await Promise.all([command(path,home.admin,approvedBody),command(path,home.admin,approvedBody)]);
      assert.equal(a.status,200); assert.equal(a.data.plan.id,b.data.plan.id); assert.equal(a.data.revision,3);
      assert.equal((await admin('APPROVE',2,{targetVersion:target})).error.code,'REVISION_CONFLICT');
      const planId=a.data.plan.id;
      await writeFile(catalogPath,JSON.stringify({releases:[]}));
      const receipt=state=>({planId,state,reason:null});
      const deferred=input({receipt:{...receipt('DEFERRED'),reason:'CLASS_IN_SESSION'}});
      const response=(await exchange(deferred)).data;
      assert.equal(response.plan.state,'DEFERRED');
      assert.deepEqual(response.plan.release,release(target));
      assert.deepEqual(response.plan.previousRelease,release(current));
      assert.equal((await exchange(deferred)).data.plan.state,'DEFERRED');
      assert.equal((await exchange({...deferred,receipt:null})).error.code,'SEQUENCE_CONFLICT');
      assert.equal((await exchange(input({receipt:receipt('SUCCEEDED')}))).status,400);
      const originalStatus=sample(session);
      originalStatus.status.appVersion='v1.1.10 · 测试';
      assert.equal((await request('/device/status',{auth:device.auth,body:originalStatus})).status,200);
      const start=input({receipt:receipt('INSTALLING')});
      assert.equal((await exchange(start)).data.plan.state,'INSTALLING');
      assert.equal((await admin('CANCEL',3)).error.code,'UPDATE_NOT_CANCELLABLE');
      const busy={...receipt('AWAITING_RESTART'),reason:'BUSY'};
      assert.equal((await exchange(input({receipt:busy}))).data.plan.state,'AWAITING_RESTART');
      assert.equal((await exchange(input({runningVersion:target}))).error.code,'UPDATE_VERSION_CHANGED');
      const stale=input();
      session=await open(device,session.statusEpoch); sequence=0;
      assert.equal((await exchange(stale)).error.code,'SESSION_SUPERSEDED');
      const status=sample(session);
      status.status.appVersion='v1.1.10 · 测试';
      assert.equal((await request('/device/status',{auth:device.auth,body:status})).status,200);
      assert.equal((await exchange(input({runningVersion:target}))).data.plan.state,'AWAITING_RESTART');
      const newStatus=sample(session,2);
      newStatus.status.appVersion='v1.1.11 · 测试';
      await request('/device/status',{auth:device.auth,body:newStatus});
      assert.equal((await exchange(input({runningVersion:target}))).data.plan.state,'AWAITING_RESTART');
      const completed=input({runningVersion:target,receipt:receipt('AWAITING_RESTART')});
      assert.equal((await exchange(completed)).data.plan.state,'SUCCEEDED');
      assert.equal((await exchange(completed)).data.plan.state,'SUCCEEDED');
      assert.equal((await command(path,home.admin)).data.plan.state,'SUCCEEDED');
      const revoked=await request('/schools/'+home.school.id+'/devices/'+device.deviceId+'/revoke',{
        auth:home.admin,body:{requestId:randomUUID(),expectedBindingRevision:device.bindingRevision}});
      assert.equal(revoked.status,200);
      assert.equal((await exchange(input())).status,401);
    } finally {
      if (previous===undefined) delete process.env.NPEP_UPDATE_CATALOG_FILE;
      else process.env.NPEP_UPDATE_CATALOG_FILE=previous;
    }
  });
}
