import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function verifySoftwareUpdateDatabase(t,{fixture,request,activate,open,sample,directory,identity}) {
  const {prisma} = await import('../../utils/prisma.js');
  const headers = {'X-NPEP-Version': '0.18'};
  const action = (name, expectedRevision, fields = {}) => ({requestId: randomUUID(), action: name, expectedRevision, ...fields});
  const withdraw = (invite, expectedRevision = invite.revision) =>
    action('WITHDRAW_INVITATION', expectedRevision, {enrollmentId: invite.enrollmentId});
  function ok(response) {
    assert.equal(response.status, 200, response.error?.code);
    return response.data;
  }
  function conflict(response, code) {
    assert.equal(response.status, 409, response.error?.code);
    assert.equal(response.error.code, code);
  }
  async function invitationFixture() {
    const home = await fixture(), device = await activate(home), session = await open(device);
    const path = `/schools/${home.school.id}/devices/${device.deviceId}/software-update`;
    const manage = (body, auth = home.admin) => request(path, {body, auth, headers});
    const context = {identity: {...identity, deviceId: device.deviceId, bindingRevision: device.bindingRevision, credentialGeneration: 1},
      runId: session.body.runId, sessionId: session.sessionId, statusEpoch: session.statusEpoch};
    let sequence = 0;
    const exchangeBody = (consentEnrollmentId = null) => ({requestId: randomUUID(), sequence: ++sequence, context,
      runningVersion: '1.1.10.1', localConsent: consentEnrollmentId !== null, consentEnrollmentId, receipt: null});
    const exchange = body => request('/device/software-update/exchange', {auth: device.auth, body, headers});
    return {home, device, session, manage, exchangeBody, exchange};
  }

  await t.test('software maintenance receipt belongs to the original administrator and binding', async () => {
    const {home, device, manage} = await invitationFixture();
    const {generateAccessToken} = await import('../../utils/tokenManager.js');
    const path = `/schools/${home.school.id}/devices/${device.deviceId}/software-update`;
    const binding = {bindingId: home.binding.id, bindingRevision: device.bindingRevision};
    const scope = {...binding, expectedRevision: 0};
    const original = action('ENROLL', 0, binding);
    const read = (requestId, changes = {}, auth = home.admin, target = path) =>
      request(`${target}/receipts/${requestId}?${new URLSearchParams({...scope, ...changes})}`, {auth, headers});
    const missing = async promise => {
      const response = await promise;
      assert.equal(response.status, 404);
      assert.equal(response.error.code, 'SOFTWARE_UPDATE_RECEIPT_NOT_FOUND');
      assert.equal(response.data, undefined);
    };
    const expected = {schoolId: home.school.id, ...scope, deviceId: device.deviceId, requestId: original.requestId,
      state: 'ACCEPTED', revision: 1, action: 'ENROLL', targetVersion: null, enrollmentId: null};
    assert.deepEqual(ok(await read(original.requestId)), {...expected, state: 'MISSING', revision: null, action: null});
    assert.equal(ok(await manage()).bindingId, binding.bindingId);
    assert.equal(ok(await manage()).bindingRevision, binding.bindingRevision);
    assert.equal((await read(original.requestId, {expectedRevision: '00'})).status, 400);
    assert.equal((await read(original.requestId, {expectedRevision: '9007199254740992'})).status, 400);
    assert.equal((await read(original.requestId, {arbitrary: 'query'})).status, 400);
    assert.equal((await manage({...original, bindingRevision: undefined})).status, 400);
    conflict(await manage({...original, bindingRevision: binding.bindingRevision + 1}), 'BINDING_CHANGED');
    assert.equal(await prisma.npepAudit.count({where: {objectId: device.deviceId, action: 'SOFTWARE_UPDATE_ENROLL'}}), 0);
    const invitation = ok(await manage(original)); // An intermediary may lose this successful reply.
    assert.equal(invitation.bindingId, binding.bindingId);
    assert.deepEqual(ok(await read(original.requestId)), expected);
    await missing(read(original.requestId, {expectedRevision: 1}));
    await missing(read(original.requestId, {bindingRevision: binding.bindingRevision + 1}));
    await missing(read(randomUUID()));

    const another = await fixture();
    assert.equal((await read(original.requestId, {}, another.admin)).status, 403);
    await prisma.schoolMember.create({data: {schoolId: home.school.id, accountId: another.account.id, role: 'ADMIN'}});
    await missing(read(original.requestId, {}, another.admin));
    conflict(await manage(original, another.admin), 'IDEMPOTENCY_CONFLICT');
    await missing(read(original.requestId, {bindingId: another.binding.id}));
    await missing(read(original.requestId, {}, home.admin, path.replace(device.deviceId, randomUUID())));
    const otherWrite = action('WITHDRAW_INVITATION', invitation.revision, {...binding, enrollmentId: invitation.enrollmentId});
    assert.equal(ok(await manage(otherWrite, another.admin)).revision, 2);
    assert.deepEqual(ok(await read(original.requestId)), expected, 'the other administrator\'s later action cannot replace the original receipt');
    await missing(read(otherWrite.requestId, {expectedRevision: 1}));

    // A current session for the same administrator can reopen the original record.
    const newSession = await prisma.accountSession.create({data: {id: randomUUID(), accountId: home.account.id,
      refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 60000)}});
    const renewed = generateAccessToken(home.account, newSession.id);
    await prisma.accountSession.update({where: {id: home.session.id}, data: {revokedAt: new Date()}});
    assert.equal((await read(original.requestId)).status, 401);
    assert.deepEqual(ok(await read(original.requestId, {}, renewed)), expected);
    await prisma.classroomScreenBinding.update({where: {id: home.binding.id}, data: {npepBindingRevision: {increment: 1}}});
    await prisma.npepDevice.update({where: {id: device.deviceId}, data: {state: 'REVOKED'}});
    assert.deepEqual(ok(await read(original.requestId, {}, renewed)), expected, 'historical confirmation is separate from current target');
    await missing(read(randomUUID(), {}, renewed));
    assert.equal(await prisma.npepAudit.count({where: {objectId: device.deviceId, action: 'SOFTWARE_UPDATE_ENROLL'}}), 1);
    // Records created before scoped metadata was introduced stay unconfirmed.
    await prisma.$executeRaw`UPDATE "NpepManagementRequest" SET data=data-'receipt'
      WHERE "schoolId"=${home.school.id} AND "requestId"=${original.requestId}::uuid`;
    await missing(read(original.requestId, {}, renewed));
  });

  await t.test('software update: withdraw an offline invitation, preserve teaching and isolate a reissued invitation', async () => {
    const {home, device, session, manage, exchangeBody, exchange} = await invitationFixture();
    const beforeInvite = exchangeBody();
    ok(await exchange(beforeInvite));
    const initial = ok(await manage());
    assert.equal(initial.canWithdrawInvitation, false);
    assert.equal(initial.invitationLastExchangeAt, null);
    const first = ok(await manage(action('ENROLL', initial.revision)));
    assert.equal(first.canWithdrawInvitation, true);
    assert.equal(first.invitationLastExchangeAt, null);
    assert.ok(first.lastSeenAt, 'a previous ordinary exchange is visible in general history');
    ok(await exchange(beforeInvite));
    assert.equal(ok(await manage()).invitationLastExchangeAt, null, 'pre-invitation retry is not a new exchange');
    const firstPoll = exchangeBody();
    ok(await exchange(firstPoll));
    const seen = ok(await manage());
    assert.ok(Number.isFinite(Date.parse(seen.invitationLastExchangeAt)));
    assert.equal(seen.invitationLastExchangeAt, seen.lastSeenAt);

    const removal = withdraw(first);
    const foreign = await fixture();
    assert.equal((await manage(removal, foreign.admin)).status, 403);
    await prisma.schoolMember.create({data: {schoolId: home.school.id, accountId: foreign.account.id, role: 'VIEWER'}});
    assert.equal((await manage(removal, foreign.admin)).status, 403);
    assert.equal((await manage(removal, device.auth)).status, 401);
    assert.equal((await manage(action('WITHDRAW_INVITATION', first.revision))).status, 400);
    assert.equal((await manage({...removal, enrollmentId: 'invalid'})).status, 400);
    assert.equal(ok(await manage()).revision, first.revision);

    await prisma.npepDevice.update({where: {id: device.deviceId}, data: {lastSeenAt: new Date(Date.now() - 120000)}});
    const overview = ok(await request(`/schools/${home.school.id}/device-overview`, {auth: home.admin}));
    assert.equal(overview.items.find(item => item.deviceId === device.deviceId).connectivity, 'OFFLINE');
    const removed = ok(await manage(removal));
    assert.equal(removed.enrollment, 'UNMANAGED');
    assert.equal(removed.revision, first.revision + 1);
    assert.equal(removed.enrollmentId, null);
    assert.equal(removed.invitationLastExchangeAt, null);
    assert.equal(removed.canWithdrawInvitation, false);
    assert.deepEqual(ok(await manage(removal)), removed, 'lost response can be replayed');
    conflict(await manage({...removal, enrollmentId: randomUUID()}), 'IDEMPOTENCY_CONFLICT');
    conflict(await exchange(exchangeBody(first.enrollmentId)), 'UPDATE_ENROLLMENT_CHANGED');
    ok(await request('/device/status', {auth: device.auth, body: sample(session)}));
    const teaching = ok(await request('/device/notifications', {auth: device.auth, headers: {'X-NPEP-Version': '0.2'}}));
    assert.ok(Array.isArray(teaching.items));

    const second = ok(await manage(action('ENROLL', removed.revision)));
    assert.notEqual(second.enrollmentId, first.enrollmentId);
    assert.equal(second.invitationLastExchangeAt, null);
    ok(await exchange(firstPoll));
    assert.equal(ok(await manage()).invitationLastExchangeAt, null, 'retry for first invitation cannot acknowledge the second');
    ok(await manage(removal));
    conflict(await manage(withdraw(first, second.revision)), 'UPDATE_ENROLLMENT_CHANGED');
    conflict(await exchange(exchangeBody(first.enrollmentId)), 'UPDATE_ENROLLMENT_CHANGED');
    const pending = ok(await manage());
    assert.equal(pending.enrollmentId, second.enrollmentId);
    assert.equal(pending.canWithdrawInvitation, true);
    assert.equal(pending.invitationLastExchangeAt, null);
    ok(await exchange(exchangeBody()));
    assert.ok(Number.isFinite(Date.parse(ok(await manage()).invitationLastExchangeAt)));
    const granted = ok(await exchange(exchangeBody(second.enrollmentId)));
    assert.equal(granted.enrollment, 'MANAGED');
    conflict(await manage(withdraw(second)), 'REVISION_CONFLICT');
    conflict(await manage(withdraw(second, granted.revision)), 'UPDATE_ENROLLMENT_CHANGED');
    const managed = ok(await manage());
    assert.equal(managed.canWithdrawInvitation, false);
    assert.equal(managed.invitationLastExchangeAt, null);
    assert.equal(managed.revision, second.revision + 1);
    assert.equal(await prisma.npepAudit.count({where: {objectId: device.deviceId, action: 'SOFTWARE_UPDATE_WITHDRAW_INVITATION'}}), 1);
  });

  await t.test('software update: racing local consent and school withdrawal commit only the winning transition', async () => {
    const {device, manage, exchangeBody, exchange} = await invitationFixture();
    const pending = ok(await manage(action('ENROLL', 0)));
    const [consent, removal] = await Promise.all([exchange(exchangeBody(pending.enrollmentId)), manage(withdraw(pending))]);
    assert.deepEqual([consent.status, removal.status].sort(), [200, 409]);
    const consentWon = consent.status === 200;
    if (consentWon) conflict(removal, 'REVISION_CONFLICT');
    else conflict(consent, 'UPDATE_ENROLLMENT_CHANGED');
    const final = ok(await manage());
    assert.equal(final.enrollment, consentWon ? 'MANAGED' : 'UNMANAGED');
    assert.equal(final.enrollmentId, consentWon ? pending.enrollmentId : null);
    assert.equal(final.revision, pending.revision + 1);
    assert.equal(final.canWithdrawInvitation, false);
    assert.equal(final.invitationLastExchangeAt, null);
    const actions = await prisma.npepAudit.findMany({where: {objectId: device.deviceId,
      action: {in: ['SOFTWARE_UPDATE_CONSENT_GRANTED','SOFTWARE_UPDATE_WITHDRAW_INVITATION']}}, select: {action: true}});
    assert.deepEqual(actions, [{action: consentWon ? 'SOFTWARE_UPDATE_CONSENT_GRANTED' : 'SOFTWARE_UPDATE_WITHDRAW_INVITATION'}]);
  });

  await t.test('software update: read-only pilot preflight distinguishes pending consent, stale evidence and an actually missing recovery entry', async () => {
    const {home,device,session,manage,exchangeBody,exchange}=await invitationFixture();
    const version='1.1.10.1', target='1.1.11.2';
    const catalogPath=join(directory,'pilot-preflight-catalog.json'), previous=process.env.NPEP_UPDATE_CATALOG_FILE;
    await writeFile(catalogPath,JSON.stringify({releases:[{version:target,url:'https://updates.example.org/target.zip',sha256:'a'.repeat(64),sizeBytes:3456}]}));
    process.env.NPEP_UPDATE_CATALOG_FILE=catalogPath;
    try {
      const invitation=ok(await manage(action('ENROLL',0)));
      const pending=ok(await manage());
      assert.equal(pending.enrollment,'INVITED');
      assert.equal(pending.pilotEvidence.observedVersionValidUntil,null);
      const granted=ok(await exchange(exchangeBody(invitation.enrollmentId)));
      const status=sample(session);
      status.status.appVersion=version;
      ok(await request('/device/status',{auth:device.auth,body:status}));
      const fresh=ok(await manage());
      assert.equal(fresh.observedVersion,version);
      assert.ok(Date.parse(fresh.pilotEvidence.observedVersionValidUntil)>Date.parse(fresh.pilotEvidence.checkedAt));
      assert.equal(fresh.catalogStatus,'AVAILABLE');
      assert.deepEqual(fresh.catalog.map(release=>release.version),[target]);
      assert.equal(fresh.plan,null);
      assert.equal(fresh.revision,granted.revision,'read-only preflight did not create a plan or advance revision');
      const other=await fixture();
      assert.equal((await manage(undefined,other.admin)).status,403);
      assert.equal(fresh.revision,ok(await manage()).revision);
      await prisma.npepDevice.update({where:{id:device.deviceId},data:{lastSeenAt:new Date(Date.now()-61000)}});
      const stale=ok(await manage());
      assert.equal(stale.pilotEvidence.observedVersionValidUntil,null);
      assert.equal(stale.observedVersion,version);
      assert.equal(stale.lastSeenAt,fresh.lastSeenAt);
      assert.equal(await prisma.npepAudit.count({where:{schoolId:home.school.id,objectId:device.deviceId,action:'SOFTWARE_UPDATE_APPROVE'}}),0);
    } finally {
      if (previous===undefined) delete process.env.NPEP_UPDATE_CATALOG_FILE;
      else process.env.NPEP_UPDATE_CATALOG_FILE=previous;
    }
  });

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

      const next='1.1.12.0';
      await writeFile(catalogPath,JSON.stringify({releases:[release(target),release(next)]}));
      const retry=ok(await admin('APPROVE',a.data.revision,{targetVersion:next})).plan;
      assert.equal(retry.previousVersion,target);
      const outcome=(reason)=>({planId:retry.id,state:'FAILED',reason});
      const report=receipt=>exchange(input({runningVersion:target,receipt}));
      ok(await report({planId:retry.id,state:'INSTALLING',reason:null}));
      ok(await report(outcome('RECOVERY_REQUIRED')));
      assert.equal(ok(await report(null)).plan.canReportRollback,true);
      const installer=ok(await report(outcome('ROLLED_BACK'))).plan;
      assert.equal(installer.reason,'ROLLED_BACK');
      assert.equal(installer.rollbackConfirmedAt,null);
      session=await open(device,session.statusEpoch); sequence=0;
      const withoutStatus=ok(await report(null));
      assert.equal(withoutStatus.plan.rollbackConfirmedAt,null);
      assert.equal(withoutStatus.observedVersion,target);
      assert.ok(Number.isFinite(Date.parse(withoutStatus.lastSeenAt)));
      const running=sample(session);
      running.status.appVersion='unrecognized status label';
      ok(await request('/device/status',{auth:device.auth,body:running}));
      assert.equal(ok(await report(null)).plan.rollbackConfirmedAt,null);
      const witnessed=sample(session,2);
      witnessed.status.appVersion=target;
      ok(await request('/device/status',{auth:device.auth,body:witnessed}));
      const resumed=ok(await report(null));
      assert.ok(Number.isFinite(Date.parse(resumed.plan.rollbackConfirmedAt)));
      assert.equal(ok(await report(null)).plan.rollbackConfirmedAt,resumed.plan.rollbackConfirmedAt);
      const recovered=ok(await command(path,home.admin));
      assert.equal(recovered.plan.id,retry.id);
      assert.equal(recovered.plan.state,'FAILED');
      assert.equal(recovered.plan.rollbackConfirmedAt,resumed.plan.rollbackConfirmedAt);
      assert.equal(recovered.observedVersion,target);
      assert.equal(await prisma.npepAudit.count({where:{objectId:device.deviceId,action:'SOFTWARE_UPDATE_ROLLBACK_CONFIRMED'}}),1);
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
