import {randomUUID} from 'node:crypto';
import {createCredentialProgress, credentialProgressSnapshot, passwordProgressTargets, PASSWORD_ROTATION} from './npepCredentialProgress.js';
import {prepareFirstClassroomScreen} from './npepFirstClassroomScreen.js';
import {fail, digest, UUID} from '../domain/npep/wire.js';
import {actionPolicyReceiptValid, websitePolicyReceiptValid, managementVerifier, managementRequestDigest, managementWriteValid, equipmentEndpointValid, equipmentWriteValid} from '../domain/npep/schoolManagement.js';

export const schoolManagementRepository = {
  async binding(tx, schoolId, id) {
    const initial = await tx.classroomScreenBinding.findUnique({where:{id},include:{administrativeClass:true}});
    if (!initial || initial.schoolId !== schoolId || !initial.administrativeClass?.termId) fail(404,'NOT_FOUND');
    await tx.$queryRaw`SELECT id FROM "AcademicTerm" WHERE id=${initial.administrativeClass.termId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id=${initial.administrativeClassId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "ClassroomScreenBinding" WHERE id=${id} FOR UPDATE`;
    const b = await tx.classroomScreenBinding.findUnique({where:{id},include:{administrativeClass:{include:{term:true}}}});
    if (!b?.isActive || b.schoolId !== schoolId || !b.administrativeClass?.isActive || b.administrativeClass.type !== 'ADMIN_CLASS' || b.administrativeClass.term?.status !== 'ACTIVE' || b.administrativeClass.term.schoolId !== schoolId || b.administrativeClassId !== initial.administrativeClassId || b.administrativeClass.termId !== initial.administrativeClass.termId) fail(409,'BINDING_CHANGED');
    return b;
  },
  async credential(tx, schoolId, classId) {
    return (await tx.$queryRaw`SELECT revision::float8 AS revision, verifier, "updatedAt" FROM "NpepClassManagement" WHERE "schoolId"=${schoolId} AND "classId"=${classId}`)[0] ?? null;
  },
  async saveCredential(tx, schoolId, classId, row) {
    await tx.$executeRaw`INSERT INTO "NpepClassManagement" ("schoolId","classId",revision,verifier,"updatedAt") VALUES (${schoolId},${classId},${row.revision},${JSON.stringify(row.verifier)}::jsonb,${new Date(row.updatedAt)}) ON CONFLICT ("schoolId","classId") DO UPDATE SET revision=EXCLUDED.revision,verifier=EXCLUDED.verifier,"updatedAt"=EXCLUDED."updatedAt"`;
  },
  async request(tx, schoolId, id) { return (await tx.$queryRaw`SELECT data FROM "NpepManagementRequest" WHERE "schoolId"=${schoolId} AND "requestId"=${id}::uuid`)[0]?.data ?? null; },
  async saveRequest(tx, schoolId, id, data) { await tx.$executeRaw`INSERT INTO "NpepManagementRequest" ("schoolId","requestId",data) VALUES (${schoolId},${id}::uuid,${JSON.stringify(data)}::jsonb)`; },
  async equipment(tx, deviceId) { return (await tx.$queryRaw`SELECT data FROM "NpepEquipmentPolicy" WHERE "deviceId"=${deviceId}::uuid`)[0]?.data ?? {revision:0,microphoneId:null,cameraId:null,locked:false}; },
  async saveEquipment(tx, deviceId, data) { await tx.$executeRaw`INSERT INTO "NpepEquipmentPolicy" ("deviceId",data) VALUES (${deviceId}::uuid,${JSON.stringify(data)}::jsonb) ON CONFLICT ("deviceId") DO UPDATE SET data=EXCLUDED.data`; },
  async inventory(tx, deviceId) { return (await tx.$queryRaw`SELECT data FROM "NpepEquipmentInventory" WHERE "deviceId"=${deviceId}::uuid`)[0]?.data ?? null; },
  async saveInventory(tx, deviceId, data) { await tx.$executeRaw`INSERT INTO "NpepEquipmentInventory" ("deviceId",data) VALUES (${deviceId}::uuid,${JSON.stringify(data)}::jsonb) ON CONFLICT ("deviceId") DO UPDATE SET data=EXCLUDED.data`; },
};

export function createSchoolManagementService(base, repo=schoolManagementRepository, classroomPolicy=null, websitePolicy=null) {
  const admissionSettings = (row, binding) => ({
    configured:!!row, revision:row?.revision ?? 0, updatedAt:row?.updatedAt ?? null,
    enabled:binding.npepPairingEnabled, screenBindingId:binding.id, classId:binding.administrativeClassId,
    bindingRevision:binding.npepBindingRevision, pairingRevision:binding.npepPairingRevision
  });
  const publicPolicy = row => ({...row, allowLocalMicrophoneChange: row.allowLocalMicrophoneChange === true,
    microphonePolicyRevision: row.microphonePolicyRevision ?? row.revision});
  const publicInventory = row => row ? {...row, supportsLocalMicrophoneChange: row.supportsLocalMicrophoneChange === true,
    localMicrophoneOverride: row.localMicrophoneOverride ?? null} : null;
  async function audit(tx, schoolId, actorId, action, objectId) { await tx.npepAudit.create({data:{id:randomUUID(),schoolId,actorId,action,objectId}}); }
  return {
    credentialProgress: createCredentialProgress(base, repo),
    prepareFirstScreen: (claims, schoolId, classId, body) => base.withScheduleAdmin(claims, schoolId,
      tx => prepareFirstClassroomScreen(tx, repo, claims.accountId, schoolId, classId, body)),
    read: (claims,schoolId,bindingId) => base.withScheduleAdmin(claims,schoolId,async tx => {
      const b=await repo.binding(tx,schoolId,bindingId);
      return admissionSettings(await repo.credential(tx,schoolId,b.administrativeClassId), b);
    }),
    write: (claims,schoolId,bindingId,body) => {
      if(!managementWriteValid(body))fail(400,'INVALID_REQUEST');
      return base.withScheduleAdmin(claims,schoolId,async (tx,config) => {
        const b=await repo.binding(tx,schoolId,bindingId), hash=managementRequestDigest(body);
        const previous=await repo.request(tx,schoolId,body.requestId);
        if(previous){if(previous.digest!==hash || previous.target!==bindingId ||
          previous.actorId && previous.actorId!==claims.accountId)fail(409,'IDEMPOTENCY_CONFLICT');return previous.result;}
        if (body.expectedClassId !== undefined) {
          if (body.expectedClassId !== b.administrativeClassId || body.expectedBindingRevision !== b.npepBindingRevision)
            fail(409,'BINDING_CHANGED');
          if (body.expectedPairingRevision !== b.npepPairingRevision) fail(409,'REVISION_CONFLICT');
        }
        if (body.requireUnpaired && await tx.npepDevice.findFirst({
          where:{screenBindingId:b.id,state:'ACTIVE',credentialExpiresAt:{gt:new Date()}}, select:{id:true}
        })) fail(409,'BINDING_OCCUPIED');
        const current=await repo.credential(tx,schoolId,b.administrativeClassId);
        if((current?.revision ?? 0)!==body.expectedRevision)fail(409,'REVISION_CONFLICT');
        if(body.enabled && !current && body.secret===null)fail(409,'MANAGEMENT_NOT_CONFIGURED');
        let saved=current;
        if(body.secret!==null){if(body.expectedRevision>=Number.MAX_SAFE_INTEGER)fail(409,'REVISION_CONFLICT');saved={revision:body.expectedRevision+1,verifier:managementVerifier(body.secret),updatedAt:new Date().toISOString()};await repo.saveCredential(tx,schoolId,b.administrativeClassId,saved);}
        if(b.npepPairingRevision>=Number.MAX_SAFE_INTEGER)fail(409,'REVISION_CONFLICT');
        const updated = await tx.classroomScreenBinding.update({where:{id:b.id},data:{npepPairingEnabled:body.enabled,npepPairingRevision:{increment:1}}});
        await tx.npepScreenPairingTicket.updateMany({where:{screenBindingId:b.id,state:'READY'},data:{state:'CANCELLED'}});
        const result=admissionSettings(saved, updated);
        const rotation = body.secret === null ? {} : {kind: PASSWORD_ROTATION, actorId: claims.accountId,
          progress: {termId: b.administrativeClass.termId, scopeKind: 'CLASS', scopeId: b.administrativeClassId,
            revision: result.revision, scopeName: b.administrativeClass.name, ...credentialProgressSnapshot(config,
              await passwordProgressTargets(tx, config, schoolId, b.administrativeClass))}};
        await repo.saveRequest(tx,schoolId,body.requestId,{target:bindingId,digest:hash,result,...rotation});
        await audit(tx,schoolId,claims.accountId,'CLASS_MANAGEMENT_UPDATED',b.id);return result;
      });
    },
    devicePolicy: (auth, actionSchemaVersion = 1, websiteSchemaVersion = 0) => base.withRuntimeDevice(auth, async(tx,d) => ({
      identity:{serverInstanceId:d.serverInstanceId,deploymentEpoch:d.deploymentEpoch,deviceId:d.id,bindingRevision:d.bindingRevision,credentialGeneration:1},
      credentialReceiptSupported:true,
      credential:await repo.credential(tx,d.schoolId,d.administrativeClassId), equipment:publicPolicy(await repo.equipment(tx,d.id)),
      actionPolicy:await classroomPolicy?.devicePolicy(tx,d,actionSchemaVersion),
      ...(classroomPolicy ? {supportsManagedBackgroundReceipt: true} : {}),
      ...(websiteSchemaVersion ? {websitePolicy: await websitePolicy?.devicePolicy(tx, d, websiteSchemaVersion)} : {}),
    })),
    equipment: (claims,schoolId,deviceId) => base.withRuntimeAdmin(claims,schoolId,deviceId,async(tx,d)=>({
      policy:publicPolicy(await repo.equipment(tx,d.id)),inventory:publicInventory(await repo.inventory(tx,d.id))})),
    setEquipment: (claims,schoolId,deviceId,body) => {
      if(!equipmentWriteValid(body))fail(400,'INVALID_REQUEST');
      return base.withRuntimeAdmin(claims,schoolId,deviceId,async(tx,d)=>{
        const hash=digest(body), previous=await repo.request(tx,schoolId,body.requestId);
        if(previous){if(previous.target!==deviceId || previous.digest!==hash)fail(409,'IDEMPOTENCY_CONFLICT');return publicPolicy(previous.result);}
        const old=publicPolicy(await repo.equipment(tx,d.id)), inventory=await repo.inventory(tx,d.id);
        if(old.revision!==body.expectedRevision || old.revision>=Number.MAX_SAFE_INTEGER)fail(409,'REVISION_CONFLICT');
        const wasAllowed = old.allowLocalMicrophoneChange === true;
        const allowLocalMicrophoneChange = body.allowLocalMicrophoneChange ?? wasAllowed;
        const micChanged = body.microphoneId !== old.microphoneId;
        const cameraChanged = body.cameraId !== old.cameraId;
        const lockChanged = body.locked !== old.locked;
        const permissionChanged = wasAllowed !== allowLocalMicrophoneChange;
        const permissionOnly = permissionChanged && !lockChanged && !micChanged && !cameraChanged;
        // A school can withdraw an existing grant even while the device is offline.
        if (!permissionOnly || allowLocalMicrophoneChange) {
          const age = Date.now() - Date.parse(inventory?.receivedAt);
          if (!Number.isFinite(age) || age < 0 || age > 60000) fail(409,'EQUIPMENT_INVENTORY_STALE');
        }
        if (!permissionOnly) {
          // Republishing the same microphone ends a local override. An unchanged,
          // unplugged camera must not prevent publishing a valid microphone.
          if (body.microphoneId !== null && (micChanged || lockChanged || !cameraChanged) &&
              !inventory.microphones.some(item => item.id === body.microphoneId)) fail(409,'EQUIPMENT_UNAVAILABLE');
          if (body.cameraId !== null && (cameraChanged || lockChanged || body.microphoneId === null) &&
              !inventory.cameras.some(item => item.id === body.cameraId)) fail(409,'EQUIPMENT_UNAVAILABLE');
        }
        if (allowLocalMicrophoneChange && !wasAllowed) {
          if (!body.locked) fail(409,'LOCAL_MICROPHONE_CHANGE_UNAVAILABLE');
          if (inventory.supportsLocalMicrophoneChange !== true) fail(409,'LOCAL_MICROPHONE_CHANGE_UNSUPPORTED');
        }
        const revision = old.revision + 1;
        const cameraOnly = cameraChanged && !micChanged && !lockChanged && !permissionChanged;
        const result={revision, microphonePolicyRevision:cameraOnly ? old.microphonePolicyRevision : revision,
          microphoneId:body.microphoneId,cameraId:body.cameraId,locked:body.locked,allowLocalMicrophoneChange,updatedAt:new Date().toISOString()};
        await repo.saveEquipment(tx,d.id,result);
        await repo.saveRequest(tx,schoolId,body.requestId,{target:deviceId,digest:hash,result});
        await audit(tx,schoolId,claims.accountId,'EQUIPMENT_POLICY_UPDATED',d.id);
        if (permissionChanged) {
          await audit(tx,schoolId,claims.accountId,allowLocalMicrophoneChange ? 'LOCAL_MICROPHONE_CHANGE_ALLOWED' : 'LOCAL_MICROPHONE_CHANGE_DISABLED',d.id);
        }
        return result;
      });
    },
    observe: (auth,body) => base.withRuntimeDevice(auth,async(tx,d)=>{
      const keys=['requestId','context','sequence','microphones','cameras','unlocked','appliedRevision','credentialRevision','selectedMicrophoneId','selectedCameraId','error','supportsLocalMicrophoneChange','localMicrophoneOverride','actionPolicyReceipt','websitePolicyReceipt','credentialReceipt'];
      if(!body || Object.keys(body).some(k=>!keys.includes(k)) || !UUID.test(body.requestId ?? '') || !UUID.test(body.context?.sessionId ?? '') || !UUID.test(body.context?.runId ?? '') || !Number.isSafeInteger(body.context?.statusEpoch) || body.context.statusEpoch < 1 || Object.keys(body.context).some(k=>!['identity','sessionId','runId','statusEpoch'].includes(k)))fail(400,'INVALID_REQUEST');
      if(digest(body.context?.identity)!==digest({serverInstanceId:d.serverInstanceId,deploymentEpoch:d.deploymentEpoch,deviceId:d.id,bindingRevision:d.bindingRevision,credentialGeneration:1}))fail(409,'SESSION_SUPERSEDED');
      const session=await tx.npepSessionReceipt.findUnique({where:{sessionId:body.context?.sessionId}});
      if(!session || session.deviceId!==d.id || d.sessionId!==session.sessionId || d.statusEpoch!==body.context.statusEpoch || session.runId!==body.context.runId || session.statusEpoch!==body.context.statusEpoch || session.expiresAt<=new Date())fail(409,'SESSION_SUPERSEDED');
      if(!Number.isSafeInteger(body.sequence) || body.sequence<=0 || !Array.isArray(body.microphones) || !Array.isArray(body.cameras) || body.microphones.length>128 || body.cameras.length>128)fail(400,'INVALID_REQUEST');
      for(const item of [...body.microphones,...body.cameras])if(!item || typeof item.id!=='string'||item.id.length>2048||!item.id.length||typeof item.name!=='string'||item.name.length>512||!item.name.length||/[\p{Cc}\p{Cf}]/u.test(item.id+item.name)||Object.keys(item).some(k=>!['id','name'].includes(k)))fail(400,'INVALID_REQUEST');
      for(const list of [body.microphones,body.cameras])if(new Set(list.map(x=>x.id)).size!==list.length)fail(400,'INVALID_REQUEST');
      for(const key of ['selectedMicrophoneId','selectedCameraId'])if(!equipmentEndpointValid(body[key]))fail(400,'INVALID_REQUEST');
      if (Object.hasOwn(body,'supportsLocalMicrophoneChange') && typeof body.supportsLocalMicrophoneChange !== 'boolean') fail(400,'INVALID_REQUEST');
      if (Object.hasOwn(body,'localMicrophoneOverride') && (!equipmentEndpointValid(body.localMicrophoneOverride) ||
          (body.localMicrophoneOverride !== null && body.supportsLocalMicrophoneChange !== true))) fail(400,'INVALID_REQUEST');
      if (Object.hasOwn(body,'credentialReceipt')) {
        const proof = body.credentialReceipt;
        if (!proof || Object.keys(proof).length !== 3 || !Number.isSafeInteger(proof.targetRevision) || proof.targetRevision < 0 ||
            proof.appliedRevision !== body.credentialRevision ||
            !(proof.error === null && proof.appliedRevision === proof.targetRevision ||
              typeof proof.error === 'string' && /^[A-Z0-9_]{1,100}$/.test(proof.error))) fail(400,'INVALID_REQUEST');
      }
      if (Object.hasOwn(body,'actionPolicyReceipt') && !actionPolicyReceiptValid(body.actionPolicyReceipt)) fail(400,'INVALID_REQUEST');
      if (Object.hasOwn(body,'websitePolicyReceipt') && !websitePolicyReceiptValid(body.websitePolicyReceipt)) fail(400,'INVALID_REQUEST');
      if(body.error!==null && (typeof body.error!=='string'||!/^[_A-Z0-9]{1,100}$/.test(body.error)))fail(400,'INVALID_REQUEST');
      const policy=await repo.equipment(tx,d.id), old=await repo.inventory(tx,d.id), same=old?.context?.sessionId===body.context.sessionId;
      if(same && body.sequence<old.sequence)fail(409,'SEQUENCE_CONFLICT');
      if(same && body.sequence===old.sequence){if(old.digest!==digest(body))fail(409,'SEQUENCE_CONFLICT');return {confirmed:true,revision:policy.revision};}
      if(typeof body.unlocked!=='boolean'||!Number.isSafeInteger(body.appliedRevision)||body.appliedRevision<0||!Number.isSafeInteger(body.credentialRevision)||body.credentialRevision<0)fail(400,'INVALID_REQUEST');
      if(body.unlocked && !old?.unlocked)await audit(tx,d.schoolId,null,'EQUIPMENT_LOCALLY_UNLOCKED',d.id);
      if ((body.localMicrophoneOverride ?? null) !== (old?.localMicrophoneOverride ?? null)) {
        await audit(tx,d.schoolId,null,body.localMicrophoneOverride ? 'LOCAL_MICROPHONE_OVERRIDE_REPORTED' : 'LOCAL_MICROPHONE_OVERRIDE_CLEARED',d.id);
      }
      const receivedAt = new Date().toISOString();
      // A legacy report is still valid equipment evidence, but cannot speak
      // for the current policy. Preserve the last positive acknowledgement as history.
      const prior = old && digest(old.context?.identity ?? null) === digest(body.context.identity) ? old : null;
      const lastActionPolicyObservation = body.actionPolicyReceipt?.policyId ? {receipt: body.actionPolicyReceipt, receivedAt} :
        prior?.lastActionPolicyObservation ?? (prior?.actionPolicyReceipt?.policyId ? {receipt: prior.actionPolicyReceipt, receivedAt: prior.receivedAt} : null);
      await repo.saveInventory(tx,d.id,{...body,digest:digest(body),receivedAt,...(lastActionPolicyObservation ? {lastActionPolicyObservation} : {})});
      return {confirmed:true,revision:policy.revision};
    }),
  };
}
