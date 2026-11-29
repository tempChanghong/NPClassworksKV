import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {managementVerifier, managementWriteValid, verifyManagementSecret} from '../domain/npep/schoolManagement.js';
import {createSchoolManagementService} from '../services/npepSchoolManagementService.js';

function fixture() {
  const credentials=new Map(),requests=new Map(),equipment=new Map(),inventories=new Map(),audits=[];
  const d={id:randomUUID(),schoolId:'school',administrativeClassId:'class',screenBindingId:'screen',serverInstanceId:randomUUID(),deploymentEpoch:randomUUID(),bindingRevision:1,sessionId:randomUUID(),statusEpoch:1};
  const context={identity:{serverInstanceId:d.serverInstanceId,deploymentEpoch:d.deploymentEpoch,deviceId:d.id,bindingRevision:1,credentialGeneration:1},sessionId:d.sessionId,runId:randomUUID(),statusEpoch:1};
  const b={id:'screen',name:'前屏',administrativeClassId:'class',administrativeClass:{id:'class',name:'一班',termId:'term'},
    npepBindingRevision:1,npepPairingRevision:0,npepPairingEnabled:false};
  const tx={classroomScreenBinding:{findMany:async()=>[b],update:async({data})=>{b.npepPairingEnabled=data.npepPairingEnabled;b.npepPairingRevision++;return b;}},
    npepDevice:{findMany:async()=>[d]},npepScreenPairingTicket:{updateMany:async()=>{}},
    npepAudit:{create:async x=>audits.push(x)},npepSessionReceipt:{findUnique:async()=>({deviceId:d.id,...context,expiresAt:new Date(Date.now()+60000)})}};
  const config={serverInstanceId:d.serverInstanceId,deploymentEpoch:d.deploymentEpoch};
  const base={withScheduleAdmin:async(_c,_s,fn)=>fn(tx,config),withRuntimeDevice:async(_a,fn)=>fn(tx,d),withRuntimeAdmin:async(_c,_s,_id,fn)=>fn(tx,d)};
  const repo={binding:async()=>b,credential:async()=>credentials.get('class')??null,saveCredential:async(_t,_s,_c,x)=>credentials.set('class',x),
    request:async(_t,_s,id)=>requests.get(id),saveRequest:async(_t,_s,id,x)=>requests.set(id,x),equipment:async()=>equipment.get(d.id)??{revision:0,locked:false,microphoneId:null,cameraId:null},
    saveEquipment:async(_t,_d,x)=>equipment.set(d.id,x),inventory:async()=>inventories.get(d.id),saveInventory:async(_t,_d,x)=>inventories.set(d.id,x)};
  return {service:createSchoolManagementService(base,repo),d,context,b,credentials,requests,equipment,inventories,audits};
}
const claims={accountId:'admin'};
const command=(extra={})=>({requestId:randomUUID(),expectedRevision:0,enabled:true,secret:'school-password',...extra});
function inventory(f,extra={}){return {requestId:randomUUID(),context:f.context,sequence:1,microphones:[{id:'mic',name:'麦克风'}],cameras:[{id:'cam',name:'摄像头'}],unlocked:false,appliedRevision:0,credentialRevision:0,selectedMicrophoneId:'mic',selectedCameraId:'cam',error:null,...extra};}

test('password verifier uses randomized salt and does not accept malformed credentials',()=>{
  const a=managementVerifier('school-password'),b=managementVerifier('school-password');
  assert.notEqual(a.salt,b.salt);assert(verifyManagementSecret('school-password',a));assert(!verifyManagementSecret('another-password',a));assert(!verifyManagementSecret('school-password',{...a,iterations:1}));
});
test('class must have a password before preauthorization; CAS, replay and reset stay separate',async()=>{
  const f=fixture();await assert.rejects(f.service.write(claims,'school','screen',command({secret:null})),{code:'MANAGEMENT_NOT_CONFIGURED'});
  const body=command();const first=await f.service.write(claims,'school','screen',body);assert.equal(first.revision,1);assert.equal(first.enabled,true);
  assert.deepEqual(await f.service.write(claims,'school','screen',body),first);assert.equal(f.audits.length,1);
  await assert.rejects(f.service.write(claims,'school','screen',{...body,secret:'changed-password'}),{code:'IDEMPOTENCY_CONFLICT'});
  await assert.rejects(f.service.write(claims,'school','screen',command()),{code:'REVISION_CONFLICT'});
  await f.service.write(claims,'school','screen',command({expectedRevision:1,secret:'new-password'}));
  const read=await f.service.read(claims,'school','screen');assert.equal(read.revision,2);assert(!Object.hasOwn(read,'verifier'));assert(!JSON.stringify(f.requests.values().next().value).includes('school-password'));
});
test('scoped admission settings require all three target fields, while older requests remain valid',()=>{
  const target={expectedClassId:'class',expectedBindingRevision:1,expectedPairingRevision:0};
  assert.ok(managementWriteValid(command()));
  assert.ok(managementWriteValid(command(target)));
  assert.ok(managementWriteValid(command({...target,requireUnpaired:true})));
  assert.equal(managementWriteValid(command({requireUnpaired:true})),false);
  assert.equal(managementWriteValid(command({...target,requireUnpaired:'true'})),false);
  for (const key of Object.keys(target)) {
    const partial=command(target); delete partial[key];
    assert.equal(managementWriteValid(partial),false);
  }
  for (const invalid of [{expectedClassId:''},{expectedClassId:['class']},{expectedPairingRevision:-1},{expectedBindingRevision:1.5}])
    assert.equal(managementWriteValid(command({...target,...invalid})),false);
});

test('a screen move or a newer direct-admission setting rejects an older Console form before any changes',async()=>{
  const f=fixture();
  const read=()=>f.service.read(claims,'school','screen');
  const write=body=>f.service.write(claims,'school','screen',body);
  const original=await read();
  const from=snapshot=>command({expectedClassId:snapshot.classId,expectedBindingRevision:snapshot.bindingRevision,
    expectedPairingRevision:snapshot.pairingRevision,expectedRevision:snapshot.revision});
  const issued=from(original);
  const saved=await write(issued);
  assert.deepEqual(saved,await read());
  assert.deepEqual(await write(issued),saved);
  // An existing client toggles one screen without changing the shared class password.
  await write(command({expectedRevision:saved.revision,secret:null,enabled:false}));
  await assert.rejects(write(from(saved)),{code:'REVISION_CONFLICT'});
  const current=await read();
  assert.equal(current.enabled,false);
  assert.equal(current.revision,saved.revision);
  f.b.administrativeClassId='different-class';
  await assert.rejects(write(from(current)),{code:'BINDING_CHANGED'});
  f.b.administrativeClassId=current.classId; f.b.npepBindingRevision++;
  await assert.rejects(write(from(current)),{code:'BINDING_CHANGED'});
  assert.equal(f.credentials.get('class').revision,saved.revision);
  assert.equal(f.requests.size,2);
  assert.equal(f.audits.length,2);
});

test('device policy is authenticated scope and inventory must match the live session',async()=>{
  const f=fixture(),body=inventory(f);await f.service.observe({},body);
  assert.equal((await f.service.devicePolicy({})).identity.deviceId,f.d.id);
  await assert.rejects(f.service.observe({},inventory(f,{context:{...f.context,runId:randomUUID()}})),{code:'SESSION_SUPERSEDED'});
  await assert.rejects(f.service.observe({},inventory(f,{context:{...f.context,identity:{...f.context.identity,deviceId:randomUUID()}}})),{code:'SESSION_SUPERSEDED'});
  await assert.rejects(f.service.observe({},inventory(f,{context:{...f.context,sessionId:'bad'}})),{code:'INVALID_REQUEST'});
  f.d.statusEpoch=2;
  await assert.rejects(f.service.observe({},inventory(f)),{code:'SESSION_SUPERSEDED'});
});
test('inventory sequence rejects stale observations and changed same-sequence content',async()=>{
  const f=fixture(),body=inventory(f,{sequence:2});await f.service.observe({},body);await f.service.observe({},body);
  await assert.rejects(f.service.observe({},inventory(f)),{code:'SEQUENCE_CONFLICT'});
  await assert.rejects(f.service.observe({},{...body,unlocked:true}),{code:'SEQUENCE_CONFLICT'});
});
test('malformed inventory cannot inject duplicated devices, unbounded state, or extra authority',async()=>{
  const f=fixture();
  for(const extra of [{cameras:[null]},{microphones:[{id:'mic',name:'one'},{id:'mic',name:'two'}]},{selectedCameraId:{}},{error:'x'.repeat(101)},{owner:true},{appliedRevision:-1}])
    await assert.rejects(f.service.observe({},inventory(f,extra)),{code:'INVALID_REQUEST'});
});
test('remote selection only uses fresh inventory and exact device IDs; it acknowledges configuration only',async()=>{
  const f=fixture(),body={requestId:randomUUID(),expectedRevision:0,locked:true,microphoneId:'mic',cameraId:'cam'};
  await assert.rejects(f.service.setEquipment(claims,'school',f.d.id,body),{code:'EQUIPMENT_INVENTORY_STALE'});
  await f.service.observe({},inventory(f));
  const p=await f.service.setEquipment(claims,'school',f.d.id,body);assert.equal(p.revision,1);assert.equal(p.locked,true);
  assert.deepEqual(await f.service.setEquipment(claims,'school',f.d.id,body),p);
  await assert.rejects(f.service.setEquipment(claims,'school',f.d.id,{...body,requestId:randomUUID(),expectedRevision:1,microphoneId:'unknown'}),{code:'EQUIPMENT_UNAVAILABLE'});
  f.inventories.get(f.d.id).receivedAt='invalid';
  await assert.rejects(f.service.setEquipment(claims,'school',f.d.id,{...body,requestId:randomUUID(),expectedRevision:1}),{code:'EQUIPMENT_INVENTORY_STALE'});
});

const equipmentCommand = (expectedRevision, changes = {}) => ({
  requestId: randomUUID(), expectedRevision, locked: true, microphoneId: 'mic', cameraId: 'cam', ...changes,
});

test('old policies and receipts default to no local permission or override', async () => {
  const f = fixture();
  const read = () => f.service.equipment(claims, 'school', f.d.id);
  assert.equal((await read()).policy.allowLocalMicrophoneChange, false);
  assert.equal((await read()).inventory, null);
  assert.equal((await f.service.devicePolicy({})).equipment.allowLocalMicrophoneChange, false);
  await f.service.observe({}, inventory(f));
  const snapshot = await read();
  assert.equal(snapshot.inventory.supportsLocalMicrophoneChange, false);
  assert.equal(snapshot.inventory.localMicrophoneOverride, null);
  await assert.rejects(f.service.setEquipment(claims, 'school', f.d.id,
    equipmentCommand(0, {allowLocalMicrophoneChange:true})), {code:'LOCAL_MICROPHONE_CHANGE_UNSUPPORTED'});
  assert.equal((await read()).policy.revision, 0);
  assert.equal(f.audits.length, 0);
});

test('consent and override reports preserve retries, old editor compatibility and explicit re-selection', async () => {
  const f = fixture();
  const send = body => f.service.setEquipment(claims, 'school', f.d.id, body);
  const get = () => f.service.equipment(claims, 'school', f.d.id);
  await f.service.observe({}, inventory(f, {supportsLocalMicrophoneChange:true, localMicrophoneOverride:null}));
  await assert.rejects(send(equipmentCommand(0, {locked:false,allowLocalMicrophoneChange:true})),
    {code:'LOCAL_MICROPHONE_CHANGE_UNAVAILABLE'});
  const grant = equipmentCommand(0, {allowLocalMicrophoneChange:true});
  assert.equal((await send(grant)).revision, 1);
  await send(grant);
  await assert.rejects(send({...grant,allowLocalMicrophoneChange:false}), {code:'IDEMPOTENCY_CONFLICT'});
  await assert.rejects(send(equipmentCommand(0)), {code:'REVISION_CONFLICT'});
  assert.equal((await f.service.devicePolicy({})).equipment.allowLocalMicrophoneChange, true);
  const updated = inventory(f, {sequence:2, supportsLocalMicrophoneChange:true, localMicrophoneOverride:'backup',
    selectedMicrophoneId:'backup', appliedRevision:1, microphones:[{id:'mic',name:'A'},{id:'backup',name:'B'}],
    selectedCameraId:null, cameras:[]});
  await f.service.observe({}, updated);
  await f.service.observe({}, updated);
  assert.equal((await get()).inventory.localMicrophoneOverride, 'backup');
  assert.equal((await get()).policy.microphoneId, 'mic');
  assert.equal((await get()).inventory.unlocked, false);
  const reselected = await send(equipmentCommand(1));
  assert.equal(reselected.allowLocalMicrophoneChange, true);
  assert.equal(reselected.cameraId, 'cam');
  assert.equal(reselected.revision, 2);
  assert.equal((await get()).inventory.appliedRevision, 1);
  assert.equal((await get()).inventory.localMicrophoneOverride, 'backup');
  await f.service.observe({}, inventory(f, {sequence:3,supportsLocalMicrophoneChange:true,localMicrophoneOverride:null,appliedRevision:2}));
  assert.equal((await get()).inventory.localMicrophoneOverride, null);
  const actions = f.audits.map(row => row.data.action);
  assert.deepEqual(actions, ['EQUIPMENT_POLICY_UPDATED', 'LOCAL_MICROPHONE_CHANGE_ALLOWED', 'LOCAL_MICROPHONE_OVERRIDE_REPORTED',
    'EQUIPMENT_POLICY_UPDATED', 'LOCAL_MICROPHONE_OVERRIDE_CLEARED']);
});

test('grant can preserve missing configured endpoints; pure revocation can be queued offline', async () => {
  const f = fixture();
  const send = body => f.service.setEquipment(claims, 'school', f.d.id, body);
  await f.service.observe({}, inventory(f));
  await send(equipmentCommand(0));
  await f.service.observe({}, inventory(f, {sequence:2, supportsLocalMicrophoneChange:true,
    microphones:[], cameras:[], error:'EQUIPMENT_UNAVAILABLE'}));
  assert.equal((await send(equipmentCommand(1, {allowLocalMicrophoneChange:true}))).allowLocalMicrophoneChange, true);
  await assert.rejects(send(equipmentCommand(2)), {code:'EQUIPMENT_UNAVAILABLE'});
  f.inventories.clear();
  await assert.rejects(send(equipmentCommand(2, {allowLocalMicrophoneChange:false, microphoneId:null})), {code:'EQUIPMENT_INVENTORY_STALE'});
  assert.equal((await send(equipmentCommand(2, {allowLocalMicrophoneChange:false}))).allowLocalMicrophoneChange, false);
  assert.equal(f.audits.at(-1).data.action, 'LOCAL_MICROPHONE_CHANGE_DISABLED');
  await assert.rejects(send(equipmentCommand(3, {allowLocalMicrophoneChange:true})), {code:'EQUIPMENT_INVENTORY_STALE'});
});

test('new capability and local endpoint fields are strict, observations never grant access', async () => {
  const f = fixture();
  for (const value of [null, 0, 'true']) {
    await assert.rejects(f.service.observe({}, inventory(f, {supportsLocalMicrophoneChange:value})), {code:'INVALID_REQUEST'});
    assert.throws(() => f.service.setEquipment(claims, 'school', f.d.id, equipmentCommand(0, {allowLocalMicrophoneChange:value})),
      {code:'INVALID_REQUEST'});
  }
  for (const value of ['', 'b'.repeat(2049), 1, {}, 'control\n']) {
    await assert.rejects(f.service.observe({}, inventory(f, {supportsLocalMicrophoneChange:true,localMicrophoneOverride:value})), {code:'INVALID_REQUEST'});
  }
  await assert.rejects(f.service.observe({}, inventory(f, {localMicrophoneOverride:'backup'})), {code:'INVALID_REQUEST'});
  await f.service.observe({}, inventory(f, {supportsLocalMicrophoneChange:true,localMicrophoneOverride:'backup'}));
  assert.equal((await f.service.devicePolicy({})).equipment.allowLocalMicrophoneChange, false);
});

test('devices skipping camera-only updates see the last microphone decision, including on old rows and retries', async () => {
  const f = fixture();
  const send = body => f.service.setEquipment(claims, 'school', f.d.id, body);
  const changes = {allowLocalMicrophoneChange:true, locked:true, microphoneId:'mic', cameraId:'cam'};
  f.equipment.set(f.d.id, {revision:7, ...changes});
  assert.equal((await f.service.devicePolicy({})).equipment.microphonePolicyRevision, 7);
  await f.service.observe({}, inventory(f, {supportsLocalMicrophoneChange:true,localMicrophoneOverride:'backup',
    cameras:[{id:'cam',name:'One'},{id:'cam2',name:'Two'}]}));
  const first = equipmentCommand(7, {cameraId:'cam2'});
  const second = equipmentCommand(8, {cameraId:null, allowLocalMicrophoneChange:true});
  assert.equal((await send(first)).microphonePolicyRevision, 7);
  const latest = await send(second);
  assert.equal(latest.revision, 9);
  assert.equal(latest.microphonePolicyRevision, 7);
  assert.deepEqual((await f.service.devicePolicy({})).equipment, latest);
  assert.deepEqual((await f.service.equipment(claims, 'school', f.d.id)).policy, latest);
  assert.equal((await send(first)).revision, 8);
  assert.deepEqual(await send(second), latest);
  const reselect = equipmentCommand(9, {cameraId:null});
  const selected = await send(reselect);
  assert.equal(selected.microphonePolicyRevision, 10);
  const afterReselect = await send(equipmentCommand(10, {cameraId:'cam'}));
  assert.equal(afterReselect.microphonePolicyRevision, 10);
  assert.equal((await send(equipmentCommand(11, {allowLocalMicrophoneChange:false}))).microphonePolicyRevision, 12);
  assert.equal((await send(equipmentCommand(12, {locked:false, cameraId:'cam2'}))).microphonePolicyRevision, 13);
  assert.throws(() => send(equipmentCommand(13, {microphonePolicyRevision:7})), {code:'INVALID_REQUEST'});

  // An old request log did not have a marker; its own revision is the safe fallback.
  delete f.requests.get(reselect.requestId).result.microphonePolicyRevision;
  assert.equal((await send(reselect)).microphonePolicyRevision, 10);
});
