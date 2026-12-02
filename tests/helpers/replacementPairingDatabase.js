import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {hash, validate} from '../../domain/npep/wire.js';

const classPassword = 'isolated-replacement-class';
const token = () => randomBytes(32).toString('base64url');

// Uses the real NPEP router and the database owned by the native integration fixture.
export async function verifyReplacementPairingDatabase(t, {fixture, request, prisma, req, identity, activate, open, sample}) {
  const v16 = (path, options = {}) => request(path, {...options, headers: {'X-NPEP-Version': '0.16'}});
  const classManagement = (f, body) => v16(`/schools/${f.school.id}/class-management/${f.binding.id}`, {auth: f.admin, body});
  const replacementPath = (f, bindingId = f.binding.id) => `/schools/${f.school.id}/screen-bindings/${bindingId}/replacements`;
  const pairPath = p => `/pairings/${p.id}`;

  async function checked(resultPromise, status) {
    const result = await resultPromise;
    assert.equal(result.status, status, result.error?.code);
    return result.data;
  }

  async function rejected(resultPromise, status, code) {
    const result = await resultPromise;
    assert.equal(result.status, status, result.error?.code);
    if (code) assert.equal(result.error.code, code);
    assert.equal(result.data, undefined, 'failure must not return credentials or registration');
  }

  async function setAccess(f, enabled, secret = null) {
    const current = await checked(classManagement(f), 200);
    return checked(classManagement(f, req({enabled, secret, expectedRevision: current.revision,
      expectedClassId: current.classId, expectedBindingRevision: current.bindingRevision,
      expectedPairingRevision: current.pairingRevision})), 200);
  }

  async function configured() {
    const f = await fixture();
    await setAccess(f, true, classPassword);
    return f;
  }

  function candidateBody(f, name, extra = {}) {
    return req({...identity, installationId: randomUUID(), deviceName: name, appVersion: '1.1.10', pairingSecret: token(),
      requestedCapabilities: ['device.status'], screenBindingId: f.binding.id, secret: classPassword, ...extra});
  }

  const submitted = (body, data) => ({id: data.pairingId, auth: `npepp1.${data.pairingId}.${body.pairingSecret}`, body, data});
  const create = async (f, name) => {
    const body = candidateBody(f, name);
    const started = Date.now();
    const data = await checked(v16('/pairings/replacement', {body}), 201);
    const day = 24 * 60 * 60 * 1000;
    assert.ok(Date.parse(data.expiresAt) >= started + day && Date.parse(data.expiresAt) <= Date.now() + day);
    return submitted(body, data);
  };
  const poll = (p, auth = p.auth) => request(pairPath(p), {auth});
  const confirm = (p, body) => request(`${pairPath(p)}/confirm`, {auth: p.auth, body});
  const confirmationBody = approval => req({...identity, approvalId: approval, credentialId: randomUUID(), deviceSecret: token()});
  const deviceAuth = body => `npep1.${body.credentialId}.${body.deviceSecret}`;
  const list = (f, auth = f.admin) => v16(replacementPath(f), {auth});
  const detail = (f, p, auth = f.admin) => v16(`${replacementPath(f)}/${p.id}`, {auth});
  const review = (f, p, action, body, auth = f.admin, bindingId = f.binding.id) =>
    v16(`${replacementPath(f, bindingId)}/${p.id}/${action}`, {auth, body});
  const receipt = (f, p, requestId, auth = f.admin, bindingId = f.binding.id) =>
    v16(`${replacementPath(f, bindingId)}/${p.id}/receipts/${requestId}`, {auth});
  const reviewBody = old => req({expectedDeviceId: old.deviceId, expectedBindingRevision: old.bindingRevision});
  const liveDevices = f => prisma.npepDevice.findMany({where: {screenBindingId: f.binding.id, state: 'ACTIVE'}, select: {id: true}});

  async function assertIncumbent(f, old) {
    assert.deepEqual(await liveDevices(f), [{id: old.deviceId}]);
    assert.equal((await checked(request('/device/me', {auth: old.auth}), 200)).deviceId, old.deviceId);
  }

  async function assertProgress(f, p, progress, deviceId = null, firstReportedAt = null) {
    const detailResult = await checked(detail(f, p), 200);
    assert.equal(detailResult.pairingId, p.id);
    assert.equal(detailResult.progress, progress);
    assert.equal(detailResult.deviceId, deviceId);
    assert.equal(detailResult.firstReportedAt, firstReportedAt);
  }

  await t.test('Replacement requires an occupied, preauthorized screen and leaves password, manual and web admission unchanged', async () => {
    const f = await configured();
    const body = candidateBody(f, '原教室终端');
    await rejected(v16('/pairings/replacement', {body}), 409, 'BINDING_CHANGED');
    assert.deepEqual(await liveDevices(f), []);
    assert.equal(await prisma.npepPairing.count({where: {screenBindingId: f.binding.id}}), 0);
    const old = submitted(body, await checked(request('/pairings/password', {body}), 201));
    const approval = await checked(poll(old), 200);
    assert.equal(approval.state, 'APPROVED');
    assert.equal(approval.screenBindingId, f.binding.id);
    const credentials = confirmationBody(approval.approvalId);
    const installed = {...await checked(confirm(old, credentials), 201), auth: deviceAuth(credentials)};

    const next = candidateBody(f, '新教室终端');
    await rejected(request('/pairings/password', {body: next}), 409, 'BINDING_OCCUPIED');
    const {secret: unused, ...withoutPassword} = next;
    await rejected(request('/pairings/apply', {body: withoutPassword}), 409, 'BINDING_OCCUPIED');
    const screenToken = token();
    await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {tokenHash: hash(screenToken)}});
    await rejected(request('/screen/pairing', {headers: {'X-Classworks-Screen-Token': screenToken}, body: req({})}), 409, 'BINDING_OCCUPIED');
    await rejected(v16('/pairings/replacement', {body: {...next, secret: 'incorrect-class-password'}}), 403, 'MANAGEMENT_SECRET_INVALID');
    assert.deepEqual((await checked(list(f), 200)).items, []);

    await setAccess(f, false);
    await rejected(v16('/pairings/replacement', {body: next}), 403, 'MANAGEMENT_SECRET_INVALID');
    assert.deepEqual((await checked(list(f), 200)).items, []);
    await assertIncumbent(f, installed);
    await setAccess(f, true);
    const pending = await checked(v16('/pairings/replacement', {body: next}), 201);
    assert.equal(pending.state, 'PENDING');
    const replay = await checked(v16('/pairings/replacement', {body: next}), 200);
    assert.equal(replay.pairingId, pending.pairingId);
    await rejected(v16('/pairings/replacement', {body: {...next, deviceName: 'changed'}}), 409, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await checked(list(f), 200)).items.length, 1);
    await assertIncumbent(f, installed);
  });

  await t.test('Replacement review is restricted to the school and exact binding, exposes only review data and fences stale review forms', async () => {
    const f = await configured(), foreign = await fixture(), old = await activate(f), p = await create(f, '待核对终端');
    const anotherScreen = await prisma.classroomScreenBinding.create({data: {schoolId: f.school.id,
      administrativeClassId: f.workspace.id, name: '同校另一台大屏', tokenHash: hash(token()), createdByAccountId: f.account.id}});
    const approval = reviewBody(old);
    await rejected(list(f, foreign.admin), 403, 'SCHOOL_ADMIN_REQUIRED');
    await rejected(detail(f, p, foreign.admin), 403, 'SCHOOL_ADMIN_REQUIRED');
    await rejected(v16(replacementPath(foreign, f.binding.id), {auth: foreign.admin}), 404, 'NOT_FOUND');
    await rejected(review(f, p, 'approve', approval, foreign.admin), 403, 'SCHOOL_ADMIN_REQUIRED');
    await rejected(review(f, p, 'reject', approval, foreign.admin), 403, 'SCHOOL_ADMIN_REQUIRED');
    await rejected(list(f, p.auth), 401, 'AUTH_INVALID');
    await rejected(review(f, p, 'approve', approval, old.auth), 401, 'AUTH_INVALID');
    await rejected(poll(p, f.admin), 401, 'AUTH_INVALID');
    await rejected(review(f, p, 'approve', approval, f.admin, anotherScreen.id), 404, 'NOT_FOUND');
    await rejected(request(`/schools/${f.school.id}/pairings/${p.id}/approve`, {auth: f.admin,
      body: req({screenBindingId: anotherScreen.id, capabilities: ['device.status']})}), 409, 'PAIRING_STATE_CONFLICT');
    await rejected(review(f, p, 'approve', {...approval, expectedDeviceId: randomUUID()}), 409, 'BINDING_CHANGED');
    await rejected(review(f, p, 'approve', {...approval, expectedBindingRevision: old.bindingRevision + 1}), 409, 'BINDING_CHANGED');
    await rejected(review(f, p, 'reject', {...approval, secret: classPassword}), 400, 'INVALID_REQUEST');
    const {items} = await checked(list(f), 200);
    assert.deepEqual(items, [{pairingId: p.id, deviceName: '待核对终端', appVersion: p.body.appVersion, expiresAt: p.data.expiresAt,
      expectedDeviceId: old.deviceId, currentDeviceName: 'NPEduTools测试', expectedBindingRevision: old.bindingRevision, state: 'PENDING'}]);
    assert.deepEqual((await checked(v16(replacementPath(f, anotherScreen.id), {auth: f.admin}), 200)).items, []);
    await rejected(v16(`${replacementPath(f, anotherScreen.id)}/${p.id}`, {auth: f.admin}), 404, 'NOT_FOUND');
    await prisma.schoolMember.update({where: {schoolId_accountId: {schoolId: f.school.id, accountId: f.account.id}}, data: {role: 'VIEWER'}});
    await rejected(list(f), 403, 'SCHOOL_ADMIN_REQUIRED');
    await rejected(review(f, p, 'approve', approval), 403, 'SCHOOL_ADMIN_REQUIRED');
    assert.equal((await checked(poll(p), 200)).state, 'PENDING');
    await assertIncumbent(f, old);
  });

  await t.test('Replacement approval is idempotent and keeps the old session live while the candidate polls', async () => {
    const f = await configured(), old = await activate(f), oldSession = await open(old), p = await create(f, '待现场确认终端');
    assert.equal((await checked(poll(p), 200)).state, 'PENDING');
    await assertProgress(f, p, 'AWAITING_REVIEW');
    await rejected(confirm(p, confirmationBody(randomUUID())), 409, 'PAIRING_STATE_CONFLICT');
    const decision = reviewBody(old);
    const approved = await checked(review(f, p, 'approve', decision), 200);
    assert.equal(approved.state, 'APPROVED');
    assert.deepEqual(await checked(review(f, p, 'approve', decision), 200), approved);
    await rejected(review(f, p, 'reject', decision), 409, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await prisma.npepAudit.count({where: {objectId: p.id, action: 'REPLACEMENT_APPROVED'}}), 1);
    await checked(request('/device/status', {auth: old.auth, body: sample(oldSession)}), 200);
    await assertIncumbent(f, old);
    await assertProgress(f, p, 'AWAITING_CONFIRMATION');

    const approval = await checked(poll(p), 200);
    assert.equal(approval.state, 'APPROVED');
    assert.equal(validate('approvedPairing', approval), true, 'replacement poll must remain readable by the existing protocol');
    assert.equal(approval.screenBindingId, f.binding.id);
    assert.equal(approval.administrativeClassId, f.workspace.id);
    await rejected(request('/device/me', {auth: deviceAuth(confirmationBody(approval.approvalId))}), 401, 'AUTH_INVALID');
  });

  await t.test('Replacement review receipt proves the original decision independently of later pairing and binding state', async () => {
    const f = await configured(), old = await activate(f);
    const p = await create(f, '核对同意回执终端'), denial = await create(f, '核对拒绝回执终端');
    const expired = await create(f, '不再可审终端');
    const decision = reviewBody(old), rejecting = reviewBody(old), unaccepted = reviewBody(old);
    const check = (pair, body, state, action) => ({schoolId: f.school.id, bindingId: f.binding.id,
      pairingId: pair.id, ...body, state, decision: action});
    const notFound = 'REPLACEMENT_REVIEW_RECEIPT_NOT_FOUND';
    assert.deepEqual(await checked(receipt(f, p, decision.requestId), 200), check(p, decision, 'MISSING', null));
    await prisma.npepPairing.update({where: {id: expired.id}, data: {expiresAt: new Date(Date.now() - 60000)}});
    await rejected(receipt(f, expired, unaccepted.requestId), 404, notFound);
    await rejected(receipt(f, p, 'not-a-request-id'), 400, 'INVALID_REQUEST');
    await rejected(receipt(f, p, decision.requestId, old.auth), 401, 'AUTH_INVALID');
    await checked(review(f, denial, 'reject', rejecting), 200);
    assert.deepEqual(await checked(receipt(f, denial, rejecting.requestId), 200), check(denial, rejecting, 'ACCEPTED', 'CANCELLED'));
    await rejected(receipt(f, denial, rejecting.requestId, f.admin, 'other-screen'), 404, notFound);
    await rejected(receipt(f, denial, unaccepted.requestId), 404, notFound);

    const another = await fixture();
    await rejected(receipt(f, p, decision.requestId, another.admin), 403, 'SCHOOL_ADMIN_REQUIRED');
    await prisma.schoolMember.create({data: {schoolId: f.school.id, accountId: another.account.id, role: 'ADMIN'}});
    await checked(review(f, p, 'approve', decision, another.admin), 200); // The original write committed even if its reply was lost.
    await rejected(receipt(f, p, decision.requestId), 404, notFound);
    assert.deepEqual(await checked(receipt(f, p, decision.requestId, another.admin), 200), check(p, decision, 'ACCEPTED', 'APPROVED'));
    const approval = await checked(poll(p), 200);
    await checked(confirm(p, confirmationBody(approval.approvalId)), 201);
    assert.equal((await checked(detail(f, p), 200)).state, 'ACTIVATED');
    await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {npepBindingRevision: {increment: 1}}});
    assert.deepEqual(await checked(receipt(f, p, decision.requestId, another.admin), 200), check(p, decision, 'ACCEPTED', 'APPROVED'));
    assert.deepEqual(await checked(receipt(f, denial, rejecting.requestId), 200), check(denial, rejecting, 'ACCEPTED', 'CANCELLED'));
    await rejected(receipt(f, p, unaccepted.requestId, another.admin), 404, notFound);
    assert.equal(await prisma.npepAudit.count({where: {objectId: p.id, action: 'REPLACEMENT_APPROVED'}}), 1);
    assert.equal(await prisma.npepAudit.count({where: {objectId: denial.id, action: 'REPLACEMENT_REJECTED'}}), 1);
    await prisma.schoolMember.delete({where: {schoolId_accountId: {schoolId: f.school.id, accountId: another.account.id}}});
    await rejected(receipt(f, p, decision.requestId, another.admin), 403, 'SCHOOL_ADMIN_REQUIRED');
  });

  await t.test('Replacement activation is atomic and duplicate confirm returns one registration', async () => {
    const f = await configured(), old = await activate(f), oldSession = await open(old), p = await create(f, '正式接替终端');
    await checked(review(f, p, 'approve', reviewBody(old)), 200);
    const approval = await checked(poll(p), 200);
    await checked(request('/device/status', {auth: old.auth, body: sample(oldSession)}), 200);
    const body = confirmationBody(approval.approvalId);
    await rejected(request('/device/me', {auth: deviceAuth(body)}), 401, 'AUTH_INVALID');
    await rejected(confirm(p, {...body, approvalId: randomUUID()}), 409, 'PAIRING_STATE_CONFLICT');
    await rejected(confirm(p, {...body, credentialId: old.body.credentialId}), 409, 'CREDENTIAL_ID_CONFLICT');
    await checked(request('/device/status', {auth: old.auth, body: sample(oldSession, 2)}), 200);
    await assertIncumbent(f, old);

    const replies = await Promise.all([confirm(p, body), confirm(p, body)]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 201]);
    const registration = replies[0].data;
    assert.deepEqual(replies[1].data, registration);
    assert.equal(registration.screenBindingId, f.binding.id);
    assert.equal(registration.schoolId, f.school.id);
    assert.equal(registration.administrativeClassId, f.workspace.id);
    assert.notEqual(registration.deviceId, old.deviceId);
    assert.deepEqual(await liveDevices(f), [{id: registration.deviceId}]);
    const replaced = await prisma.npepDevice.findUniqueOrThrow({where: {id: old.deviceId}, select: {state: true, sessionId: true, revokedAt: true}});
    assert.equal(replaced.state, 'REVOKED');
    assert.equal(replaced.sessionId, null);
    assert.ok(replaced.revokedAt);
    await rejected(request('/device/me', {auth: old.auth}), 401, 'AUTH_INVALID');
    await rejected(request('/device/status', {auth: old.auth, body: sample(oldSession, 3)}), 401, 'AUTH_INVALID');
    assert.equal((await checked(poll(p), 200)).deviceId, registration.deviceId);
    assert.deepEqual((await checked(list(f), 200)).items, []);
    await assertProgress(f, p, 'AWAITING_REPORT', registration.deviceId);
    assert.equal((await checked(list(f), 200)).latestHandover.pairingId, p.id);

    const newAuth = deviceAuth(body);
    assert.equal((await checked(request('/device/me', {auth: newAuth}), 200)).deviceId, registration.deviceId);
    const session = await open({auth: newAuth}, registration.statusEpoch);
    await assertProgress(f, p, 'AWAITING_REPORT', registration.deviceId);
    const firstSample = sample(session);
    const firstReport = await checked(request('/device/status', {auth: newAuth, body: firstSample}), 200);
    await assertProgress(f, p, 'REPORTED', registration.deviceId, firstReport.receivedAt);
    assert.equal((await checked(list(f), 200)).latestHandover.firstReportedAt, firstReport.receivedAt);
    await checked(request('/device/status', {auth: newAuth, body: firstSample}), 200);
    await assertProgress(f, p, 'REPORTED', registration.deviceId, firstReport.receivedAt);
    const repeated = await checked(confirm(p, body), 200);
    assert.equal(repeated.deviceId, registration.deviceId);
    assert.equal(repeated.credentialExpiresAt, registration.credentialExpiresAt);
    assert.equal(repeated.statusEpoch, session.statusEpoch);
    await rejected(confirm(p, {...body, deviceSecret: token()}), 409, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await prisma.npepAudit.count({where: {objectId: registration.deviceId, action: 'DEVICE_ACTIVATED'}}), 1);
    const reopened = await open({auth: newAuth}, session.statusEpoch);
    await assertProgress(f, p, 'REPORTED', registration.deviceId, firstReport.receivedAt);
    const nextReport = await checked(request('/device/status', {auth: newAuth, body: sample(reopened)}), 200);
    assert.notEqual(nextReport.receivedAt, firstReport.receivedAt);
    await assertProgress(f, p, 'REPORTED', registration.deviceId, firstReport.receivedAt);
    assert.equal(await prisma.npepAudit.count({where: {objectId: p.id, action: 'REPLACEMENT_FIRST_REPORT'}}), 1);
  });

  await t.test('Replacement rejection and pending or approved expiry never interrupt the incumbent', async () => {
    const f = await configured(), old = await activate(f), oldSession = await open(old);
    const declined = await create(f, '已拒绝申请');
    const decision = reviewBody(old);
    const receipt = await checked(review(f, declined, 'reject', decision), 200);
    assert.equal(receipt.state, 'CANCELLED');
    assert.deepEqual(await checked(review(f, declined, 'reject', decision), 200), receipt);
    assert.equal((await checked(poll(declined), 200)).state, 'CANCELLED');
    await assertProgress(f, declined, 'CANCELLED');
    await rejected(confirm(declined, confirmationBody(randomUUID())), 409, 'PAIRING_STATE_CONFLICT');
    await rejected(review(f, declined, 'approve', reviewBody(old)), 409, 'PAIRING_STATE_CONFLICT');
    assert.equal(await prisma.npepAudit.count({where: {objectId: declined.id, action: 'REPLACEMENT_REJECTED'}}), 1);

    const pending = await create(f, '等待时到期');
    const approved = await create(f, '批准后到期');
    await checked(review(f, approved, 'approve', reviewBody(old)), 200);
    const approval = await checked(poll(approved), 200);
    // Move only these fixture rows past the deadline instead of waiting for the real TTL.
    assert.equal((await prisma.npepPairing.updateMany({where: {id: {in: [pending.id, approved.id]}},
      data: {expiresAt: new Date(Date.now() - 1000)}})).count, 2);
    await rejected(poll(pending), 410, 'PAIRING_EXPIRED');
    await rejected(review(f, pending, 'approve', reviewBody(old)), 410, 'PAIRING_EXPIRED');
    await rejected(confirm(approved, confirmationBody(approval.approvalId)), 410, 'PAIRING_EXPIRED');
    await assertProgress(f, pending, 'EXPIRED');
    await assertProgress(f, approved, 'EXPIRED');
    assert.deepEqual((await checked(list(f), 200)).items, []);
    await checked(request('/device/status', {auth: old.auth, body: sample(oldSession)}), 200);
    await assertIncumbent(f, old);
  });

  await t.test('Replacement confirmation rechecks preauthorization after approval without revoking the incumbent', async () => {
    const f = await configured(), old = await activate(f), p = await create(f, '持旧口令申请');
    await checked(review(f, p, 'approve', reviewBody(old)), 200);
    const approval = await checked(poll(p), 200);
    await setAccess(f, true, 'isolated-replacement-rotated');
    await rejected(confirm(p, confirmationBody(approval.approvalId)), 409, 'PREAUTHORIZATION_CHANGED');
    await assertIncumbent(f, old);
  });

  await t.test('Replacement confirmation rechecks the approval session and keeps the old heartbeat active when it is revoked', async () => {
    const f = await configured(), old = await activate(f), oldSession = await open(old), p = await create(f, '审批会话失效');
    await checked(review(f, p, 'approve', reviewBody(old)), 200);
    const approval = await checked(poll(p), 200);
    await prisma.accountSession.update({where: {id: f.session.id}, data: {revokedAt: new Date()}});
    await rejected(confirm(p, confirmationBody(approval.approvalId)), 403, 'APPROVER_NO_LONGER_AUTHORIZED');
    await checked(request('/device/status', {auth: old.auth, body: sample(oldSession)}), 200);
    await assertIncumbent(f, old);
  });

  await t.test('Replacement activation rolls back revocation and competing cancellations when the new device INSERT fails', async () => {
    const f = await configured(), old = await activate(f), oldSession = await open(old);
    const candidate = await create(f, 'isolated-fail-replacement-insert'), alternate = await create(f, '仍可审阅的候选');
    await checked(review(f, candidate, 'approve', reviewBody(old)), 200);
    const approval = await checked(poll(candidate), 200);
    const body = confirmationBody(approval.approvalId);

    // The isolated constraint affects only this synthetic candidate's INSERT, after the old row is staged for revocation.
    await prisma.$executeRaw`ALTER TABLE "NpepDevice" ADD CONSTRAINT "test_replacement_insert_failure"
      CHECK ("deviceName" <> 'isolated-fail-replacement-insert') NOT VALID`;
    try {
      await rejected(confirm(candidate, body), 503, 'TEMPORARILY_UNAVAILABLE');
      await assertIncumbent(f, old);
      await checked(request('/device/status', {auth: old.auth, body: sample(oldSession)}), 200);
      await assertProgress(f, candidate, 'AWAITING_CONFIRMATION');
      await assertProgress(f, alternate, 'AWAITING_REVIEW');
      await rejected(request('/device/me', {auth: deviceAuth(body)}), 401, 'AUTH_INVALID');
      assert.equal(await prisma.npepAudit.count({where: {OR: [
        {objectId: old.deviceId, action: 'DEVICE_REVOKED'}, {objectId: candidate.id, action: 'REPLACEMENT_ACTIVATED'},
      ]}}), 0);
    } finally {
      await prisma.$executeRaw`ALTER TABLE "NpepDevice" DROP CONSTRAINT "test_replacement_insert_failure"`;
    }

    const retry = await checked(confirm(candidate, body), 201);
    assert.deepEqual(await liveDevices(f), [{id: retry.deviceId}]);
    await assertProgress(f, alternate, 'CANCELLED');
  });

  await t.test('Competing approved replacement confirmations create only one active device and never replace the winner', async () => {
    const f = await configured(), old = await activate(f);
    const candidates = await Promise.all([create(f, '并发候选甲'), create(f, '并发候选乙')]);
    const pending = await create(f, '还未批准的候选');
    await Promise.all(candidates.map(p => checked(review(f, p, 'approve', reviewBody(old)), 200)));
    await assertIncumbent(f, old);
    const approvals = await Promise.all(candidates.map(p => checked(poll(p), 200)));
    assert.ok(approvals.every(a => a.state === 'APPROVED'));
    const confirmations = approvals.map(a => confirmationBody(a.approvalId));
    const replies = await Promise.all(candidates.map((p, index) => confirm(p, confirmations[index])));
    assert.deepEqual(replies.map(r => r.status).sort(), [201, 409]);
    const winner = replies.findIndex(r => r.status === 201), loser = 1 - winner;
    const {deviceId} = replies[winner].data;
    assert.deepEqual(await liveDevices(f), [{id: deviceId}]);
    await rejected(request('/device/me', {auth: deviceAuth(confirmations[loser])}), 401, 'AUTH_INVALID');
    await rejected(confirm(candidates[loser], confirmations[loser]), 409);
    await assertProgress(f, candidates[loser], 'CANCELLED');
    await assertProgress(f, pending, 'CANCELLED');
    assert.deepEqual((await checked(list(f), 200)).items, []);
    assert.equal((await checked(confirm(candidates[winner], confirmations[winner]), 200)).deviceId, deviceId);
    assert.equal((await checked(request('/device/me', {auth: deviceAuth(confirmations[winner])}), 200)).deviceId, deviceId);
    assert.deepEqual(await liveDevices(f), [{id: deviceId}]);
  });
}
