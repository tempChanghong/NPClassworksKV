import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import bcrypt from 'bcrypt';
import {hash} from '../../domain/npep/wire.js';
import {defaultStudySettings} from '../../domain/npep/studySettings.js';
export async function verifyNoiseScheduleRuntimeDatabase(t,{fixture,request,prisma,req,activate,open,identity,directory,origin}) {
  const policy={mode:'Override',rules:[{days:[4],start:'19:00',end:'20:00'}]};
  const n7=(path,options={})=>request(path,{...options,headers:{'X-NPEP-Version':'0.7',...options.headers}});
  async function setup() {
    const f=await fixture();
    f.grade=await prisma.grade.create({data:{termId:f.term.id,code:'TWO',name:'高二'}});
    await prisma.workspace.update({where:{id:f.workspace.id},data:{gradeId:f.grade.id}});
    assert.equal((await n7(`/schools/${f.school.id}/noise-schedules`,{auth:f.admin,body:req({termId:f.term.id,targetType:'GRADE',targetId:f.grade.id,expectedRevision:0,policy})})).status,200);
    return f;
  }
  await t.test('N4.3c real HTTP/SQL policy version, scope, session, schema and state freshness',async()=>{
    const f=await setup(),d=await activate(f),session=await open(d);
    const context={identity:{...identity,deviceId:d.deviceId,bindingRevision:d.bindingRevision,credentialGeneration:1},runId:session.body.runId,sessionId:session.sessionId,statusEpoch:session.statusEpoch,controlEpoch:randomUUID()};
    const status={capability:'noise.schedule',version:null,source:'None',owner:'None',reason:'POLICY_EXPIRED',schoolNow:null,clockReady:false,dateNeedsReview:false,window:null,next:null,sessionId:null,leaseRemainingSeconds:0,receipt:null};
    const b=req({context,sequence:1,status}),first=await n7('/device/noise-schedule',{auth:d.auth,body:b});
    assert.equal(first.status,200,first.error?.code);assert.equal(first.data.policy.source,'Grade');assert.equal(first.data.confirmed,true);
    assert.equal((await n7('/device/noise-schedule',{auth:d.auth,body:b})).data.confirmed,false);
    assert.equal((await n7('/device/noise-schedule',{auth:d.auth,body:{...b,status:{...status,reason:'DISABLED'}}})).error.code,'SEQUENCE_CONFLICT');
    const management=`/schools/${f.school.id}/devices/${d.deviceId}/noise-schedule`;
    assert.equal((await n7(management,{auth:f.admin})).data.applied,false);
    const applied=req({context,sequence:2,status:{...status,source:'Grade',version:first.data.policy.version}});
    assert.equal((await n7('/device/noise-schedule',{auth:d.auth,body:applied})).status,200);
    assert.equal((await n7(management,{auth:f.admin})).data.applied,true);
    const moved=await prisma.grade.create({data:{termId:f.term.id,code:'OTHER',name:'其他年级'}});
    await prisma.workspace.update({where:{id:f.workspace.id},data:{gradeId:moved.id}});
    const changed=await n7('/device/noise-schedule',{auth:d.auth,body:req({context,sequence:3,status:applied.status})});
    assert.notEqual(changed.data.policy.version,first.data.policy.version); assert.equal(changed.data.policy.source,'None');
    assert.equal((await n7(management,{auth:f.admin})).data.applied,false);
    assert.equal((await n7('/device/noise-schedule',{auth:d.auth,body:req({context:{...context,sessionId:randomUUID()},sequence:4,status})})).error.code,'SESSION_SUPERSEDED');
    assert.equal((await n7('/device/noise-schedule',{auth:d.auth,body:req({context,sequence:4,status:{...status,schoolNow:'2026-02-30T10:00:00.000'}})})).status,400);
    const other=await fixture(); assert.equal((await n7(management,{auth:other.admin})).status,403);
  });
  await t.test('an expired 0.7 session cannot renew a lease, and the next session can reconnect',async()=>{
    const f=await setup(),d=await activate(f),session=await open(d);
    const context={identity:{...identity,deviceId:d.deviceId,bindingRevision:d.bindingRevision,credentialGeneration:1},
      runId:session.body.runId,sessionId:session.sessionId,statusEpoch:session.statusEpoch,controlEpoch:randomUUID()};
    const status={capability:'noise.schedule',version:null,source:'None',owner:'None',reason:'POLICY_EXPIRED',
      schoolNow:null,clockReady:false,dateNeedsReview:false,window:null,next:null,sessionId:null,leaseRemainingSeconds:0,receipt:null};
    const exchange=(c,sequence)=>n7('/device/noise-schedule',{auth:d.auth,body:req({context:c,sequence,status})});
    const management=`/schools/${f.school.id}/devices/${d.deviceId}/noise-schedule`;
    assert.equal((await exchange(context,1)).data.confirmed,true);
    assert.equal((await n7(management,{auth:f.admin})).data.online,true);
    await prisma.npepSessionReceipt.update({where:{sessionId:session.sessionId},data:{expiresAt:new Date(0)}});
    const rejected=await exchange(context,2);
    assert.equal(rejected.status,409);
    assert.equal(rejected.error.code,'SESSION_SUPERSEDED');
    assert.equal((await n7(management,{auth:f.admin})).data.online,false);

    const next=await open(d,session.statusEpoch);
    const reconnected={...context,runId:next.body.runId,sessionId:next.sessionId,statusEpoch:next.statusEpoch};
    assert.equal((await exchange(reconnected,1)).data.confirmed,true);
    assert.equal((await n7(management,{auth:f.admin})).data.online,true);
    assert.equal((await exchange(context,3)).error.code,'SESSION_SUPERSEDED');
  });
  await t.test('N4.3c actual .NET scheduler and 0.6/0.7 transport through disposable SQL', {skip:!process.env.NPEP_N3_ACCEPTANCE_DLL,timeout:120000},async()=>{
    const f=await setup(),screenToken=randomUUID(),screenPin='725316';
    await prisma.classroomScreenBinding.update({where:{id:f.binding.id},
      data:{tokenHash:hash(screenToken),pinHash:await bcrypt.hash(screenPin,10)}});
    const file=join(directory,'noise-schedule-fixture.json');
    await writeFile(file,JSON.stringify({kind:'NOISE_SCHEDULE_DISPOSABLE_DATABASE',origin:origin.replace('/api/v2/npep',''),adminToken:f.admin,
      screenToken,screenPin,schoolId:f.school.id,screenBindingId:f.binding.id}));
    const child=spawn('dotnet',[process.env.NPEP_N3_ACCEPTANCE_DLL,'--noise-schedule-http',file,join(directory,'desktop-schedule')],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',c=>{output+=c;});child.stderr.on('data',c=>{output+=c;});
    const code=await new Promise((done,reject)=>{child.once('error',reject);child.once('exit',done);});
    assert.equal(code,0,output);assert.match(output,/PASS NOISE SCHEDULE/);
    const result=await n7('/screen/noise-schedule',{headers:{'X-Classworks-Screen-Token':screenToken}});
    assert.equal(result.data.sessions.length,2);assert.equal(result.data.commands[0].receipt.outcome,'ACCEPTED');
    await prisma.classroomScreenBinding.update({where:{id:f.binding.id},data:{tokenHash:hash(randomUUID()),credentialVersion:{increment:1}}});
    assert.equal((await n7('/screen/noise-schedule',{headers:{'X-Classworks-Screen-Token':screenToken}})).status,401);
  });
  await t.test('0.7 stops offering an original resume when school replaces its policy',async()=>{
    const f=await setup(),d=await activate(f),session=await open(d),screenToken=randomUUID();
    await prisma.classroomScreenBinding.update({where:{id:f.binding.id},data:{tokenHash:hash(screenToken)}});
    const context={identity:{...identity,deviceId:d.deviceId,bindingRevision:d.bindingRevision,credentialGeneration:1},
      runId:session.body.runId,sessionId:session.sessionId,statusEpoch:session.statusEpoch,controlEpoch:randomUUID()};
    const window={start:'2026-10-01T19:00:00.000',end:'2026-10-01T20:00:00.000'};
    const status={capability:'noise.schedule',version:null,source:'Grade',owner:'None',reason:'WINDOW_SKIPPED',
      schoolNow:'2026-10-01T19:02:00.000',clockReady:true,dateNeedsReview:false,window,next:null,sessionId:null,leaseRemainingSeconds:86400,receipt:null};
    const exchange=(sequence,observed)=>n7('/device/noise-schedule',{auth:d.auth,body:req({context,sequence,status:observed})});
    status.version=(await exchange(1,status)).data.policy.version;
    assert.equal((await exchange(2,status)).status,200);
    const resume=body=>n7('/screen/noise-schedule/resume',{headers:{'X-Classworks-Screen-Token':screenToken},body});
    const original=req({version:status.version,window});
    const queued=await resume(original);
    assert.equal(queued.status,200,queued.error?.code);
    assert.deepEqual((await exchange(3,status)).data.command,queued.data.command);
    const write=await n7(`/schools/${f.school.id}/noise-schedules`,{auth:f.admin,body:req({termId:f.term.id,targetType:'GRADE',
      targetId:f.grade.id,expectedRevision:1,policy:{...policy,rules:[{...policy.rules[0],end:'20:30'}]}})});
    assert.equal(write.status,200,write.error?.code);
    const changed=(await exchange(4,status)).data;
    assert.notEqual(changed.policy.version,status.version);
    assert.equal(changed.command,null);
    const received=await resume(original);
    assert.equal(received.data.command.commandId,queued.data.command.commandId);
    assert.equal(received.data.receipt.outcome,'UNKNOWN');
  });
  await t.test('0.11 stores a late delivered receipt in PostgreSQL under the original request without capture attribution',async t=>{
    const f=await setup(),d=await activate(f),session=await open(d);
    const settings=defaultStudySettings();
    settings.schedule.effectiveFrom='2026-10-01';
    settings.schedule.rules=[{days:[4],start:'19:00',end:'20:00'}];
    await prisma.npepStudySetting.create({data:{schoolId:f.school.id,termId:f.term.id,targetType:'GRADE',targetId:f.grade.id,
      revision:1,policy:{mode:'Override',settings},updatedBy:f.account.id}});
    const device=(route,body,version='0.10')=>request(`/device/study-settings${route}`,{auth:d.auth,body,headers:{'X-NPEP-Version':version}});
    const configuration=await device('');
    assert.equal(configuration.status,200,configuration.error?.code);
    const {version,identity:deviceIdentity}=configuration.data;
    const context={identity:deviceIdentity,runId:session.body.runId,sessionId:session.sessionId,statusEpoch:session.statusEpoch};
    const window={start:'2026-10-01T19:00:00.000',end:'2026-10-01T20:00:00.000'};
    const schoolNow='2026-10-01T19:02:00.000';
    const status={reason:'WINDOW_SKIPPED',clockReady:true,schoolNow,window};
    const apply=sequence=>device('/receipt',req({context,sequence,status:{...status,version,policyState:'APPLIED',
      presentationState:'NOT_INTEGRATED',captureState:'NOT_INTEGRATED',phase:'Blocked'}}));
    const applied=await apply(1);
    assert.equal(applied.status,200,applied.error?.code);
    const execute=(sequence,execution)=>device('/execution',req({context,version,sequence,status:{...status,...execution}}));
    const stopped=await execute(1,{owner:'None',state:'Stopped',sessionId:null,signalFresh:false});
    assert.equal(stopped.status,200,stopped.error?.code);
    const exchange=(sequence,receipt=null)=>device('/resume-exchange',req({context,version,sequence,receipt}),'0.11');
    assert.equal((await exchange(1)).status,200);
    const original=req({version,window});
    const resume=()=>request(`/schools/${f.school.id}/devices/${d.deviceId}/study-settings/resume`,
      {auth:f.admin,body:original,headers:{'X-NPEP-Version':'0.11'}});
    const queued=await resume();
    assert.equal(queued.status,200,queued.error?.code);
    const command=queued.data.command;
    assert.deepEqual((await exchange(2)).data.command,command);
    // Let the delivery deadline elapse while retaining the same live device session.
    t.mock.timers.enable({apis:['Date'],now:Date.parse(queued.data.expiresAt)+1});
    assert.equal((await apply(2)).status,200);
    assert.equal((await exchange(3)).data.command,null);
    assert.equal((await resume()).data.receipt.outcome,'UNKNOWN');
    const receipt={commandId:command.commandId,outcome:'ACCEPTED'};
    assert.equal((await exchange(4,receipt)).data.command,null);
    assert.deepEqual((await resume()).data.receipt,receipt);
    const sampled=await execute(2,{owner:'Schedule',state:'Active',sessionId:randomUUID(),reason:'WINDOW_ACTIVE',signalFresh:true});
    assert.equal(sampled.status,200,sampled.error?.code);
    const saved=await prisma.npepFieldActionReceipt.findUniqueOrThrow({where:{commandId:command.commandId}});
    assert.equal(saved.requestId,original.requestId);
    assert.equal(saved.data.outcome,'ACCEPTED');
    assert.equal(saved.data.expiresAt,queued.data.expiresAt);
    assert.equal(saved.data.sampleAt??null,null);
  });
}
