import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, randomBytes, createHash} from 'node:crypto';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// 教室设备现场处置：真实 NPEP HTTP + 真实 PostgreSQL。
//
// 被测（0.19 管理面；原教室设备协议 0.10/0.11 与旧网页路径不动）：
//   GET  /schools/:schoolId/devices/:id/field-actions?termId&classId&bindingId
//   POST /schools/:schoolId/devices/:id/field-actions
//   GET  /schools/:schoolId/devices/:id/field-actions/requests/:receiptId（同样三件 scope）
//
// 合同口径（2026-11-23 主审更正）：
//   * 撤销成功立即是终态：outcome=REVOKED、commandId/expiresAt=null；只收回本设备的原生授权，
//     不动网页、不动同绑定上的另一屏，**不推进绑定版本**；只有 RESUME 才回到 QUEUED。
//   * 回执按 **账号** 绑定：同账号的另一有效管理会话能读回本人旧回执；其他管理员、未知编号 404。
//   * 状态上报与撤销都不改绑定版本；要制造陈旧只能显式改夹具里的绑定版本，或用旧入口真的调班/换机。
//   * 失效/旧设备仍返回原 target（可能同时给出 currentDevice），只有 resume.reason，没有 revoke.reason；
//     token 为 null 即不可办（body 里 reviewToken 必须是 64 位 hex，编不出就发不出去）。
//
// 不打印设备密钥、账号令牌或作业内容。

const HOUR = 3600000;
const DAY = 24 * HOUR;
const VERSION = '0.19';
const HEX64 = /^[a-f0-9]{64}$/;

test('教室设备现场处置：复核证据、双方竞争、回执与设备身份边界',
    {skip: process.env.RUN_DATABASE_TESTS !== 'true', timeout: 180000}, async t => {
        const url = new URL(process.env.DATABASE_URL);
        assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), '隔离数据库必须在本机');
        assert.match(url.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/,
            '必须使用专用的 npclassworks_test* 数据库，不得连开发库');

        const [{prisma}, {default: express}, {createNpepRouter}, {generateAccessToken},
            {activateDeployment}, {readDeployment}] = await Promise.all([
            import('../utils/prisma.js'), import('express'), import('../routes/v2/npep.js'),
            import('../utils/tokenManager.js'), import('../scripts/npep-deployment.js'),
            import('../domain/npep/deployment.js'),
        ]);

        const directory = await mkdtemp(join(tmpdir(), 'npep-field-actions-'));
        const gateFile = join(directory, 'deployment.json');
        const existing = await prisma.npepDeployment.findUnique({where: {id: 'current'}});
        const identity = existing ? {serverInstanceId: existing.serverInstanceId, deploymentEpoch: existing.deploymentEpoch}
            : {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()};
        await writeFile(gateFile, JSON.stringify({enabled: existing !== null, ...identity}));
        if (!existing) await activateDeployment(prisma, gateFile);
        const deployment = () => readDeployment({NPEP_ENABLED: 'true', NPEP_DEPLOYMENT_FILE: gateFile});

        const app = express();
        app.use('/api/v2/npep', createNpepRouter({deployment, rateLimits: false}));
        const server = await new Promise(resolve => {
            const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
        });
        const origin = `http://127.0.0.1:${server.address().port}/api/v2/npep`;
        t.after(async () => {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
            await prisma.$disconnect();
        });

        async function request(path, {body, auth, version = VERSION} = {}) {
            const verb = body === undefined ? 'GET' : 'POST';
            const requestId = body?.requestId ?? randomUUID();
            const response = await fetch(origin + path, {
                method: verb, signal: AbortSignal.timeout(15000),
                headers: {'Content-Type': 'application/json', 'X-NPEP-Version': version, 'X-Request-Id': requestId,
                    ...(auth ? {Authorization: `Bearer ${auth}`} : {})},
                ...(verb === 'POST' ? {body: JSON.stringify(body)} : {})});
            const result = await response.json();
            assert.equal(response.headers.get('cache-control'), 'no-store');
            return {status: response.status, data: result.data, error: result.error, protocolVersion: result.protocolVersion};
        }
        function ok(response, label) {
            assert.ok(response.status >= 200 && response.status < 300,
                `${label}: ${response.status} ${JSON.stringify(response.error ?? response.data)}`);
            assert.ok(response.data, `${label}: 缺少 data 信封`);
            return response.data;
        }
        function failure(response, status, label, code) {
            assert.equal(response.status, status, `${label}: ${response.status} ${JSON.stringify(response.error ?? response.data)}`);
            if (code) assert.equal(response.error?.code, code, `${label} 的错误码`);
            return response;
        }
        // 「不可办」：token 为 null 时客户端只能编一个 hex 去试，服务端必须拒绝而不是照办。
        function notActionable(response, label) {
            assert.ok([409, 422].includes(response.status),
                `${label}: 期望 409/422（不可办），实际 ${response.status} ${JSON.stringify(response.error ?? response.data)}`);
            return response;
        }

        const secrets = () => randomBytes(32).toString('base64url');
        const hash = value => createHash('sha256').update(value).digest('hex');
        const fakeToken = () => randomBytes(32).toString('hex');

        // ---- 夹具 ---------------------------------------------------------

        async function account(schoolId, role = 'ADMIN') {
            const row = await prisma.account.create({data: {provider: 'npep-test', providerId: randomUUID(), name: '现场管理员'}});
            await prisma.schoolMember.create({data: {schoolId, accountId: row.id, role}});
            const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: row.id,
                refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + HOUR)}});
            return {row, sessionId: session.id, token: generateAccessToken(row, session.id)};
        }

        async function school() {
            const row = await prisma.school.create({data: {code: `FIELD-${randomUUID()}`, name: '现场处置隔离学校'}});
            const admin = await account(row.id);
            const term = await prisma.academicTerm.create({data: {schoolId: row.id, name: '本学期', academicYear: 2099,
                semester: 1, status: 'ACTIVE'}});
            const room = await prisma.workspace.create({data: {termId: term.id, name: '高一（1）班',
                code: `FA${randomUUID().slice(0, 6)}`, type: 'ADMIN_CLASS', isActive: true}});
            const binding = await prisma.classroomScreenBinding.create({data: {schoolId: row.id,
                administrativeClassId: room.id, name: '高一（1）班大屏', tokenHash: randomBytes(32).toString('hex'),
                createdByAccountId: admin.row.id, npepBindingRevision: 1}});
            return {school: row, term, room, binding, admin: admin.token, adminId: admin.row.id,
                adminSession: admin.sessionId};
        }

        // 同账号的另一条有效会话（回执按账号，不按会话）。
        async function otherSession(f) {
            const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: f.adminId,
                refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + HOUR)}});
            return generateAccessToken({id: f.adminId}, session.id);
        }

        // 直接写设备行：现场处置只关心「原生设备 + 绑定 + 会话/凭证状态」，不需要重放配对。
        async function device(f, {state = 'ACTIVE', bindingRevision = 1, sessionId = randomUUID(),
            expiresIn = 90 * DAY, name = '教室大屏', lastSeenAt = new Date(Date.now() - 2000)} = {}) {
            const credentialId = randomUUID();
            const secret = secrets();
            const row = await prisma.npepDevice.create({data: {id: randomUUID(), installationId: randomUUID(),
                credentialId, secretHash: hash(secret), serverInstanceId: identity.serverInstanceId,
                deploymentEpoch: identity.deploymentEpoch, schoolId: f.school.id,
                administrativeClassId: f.room.id, screenBindingId: f.binding.id, bindingRevision,
                deviceName: name, state, credentialExpiresAt: new Date(Date.now() + expiresIn),
                sessionId, lastSeenAt}});
            return {...row, credentialId, secret, auth: `npep1.${credentialId}.${secret}`};
        }

        const scope = (f, extra = {}) => new URLSearchParams({termId: f.term.id, classId: f.room.id,
            bindingId: f.binding.id, ...extra}).toString();
        const base = (f, d) => `/schools/${f.school.id}/devices/${d.id}/field-actions`;
        const review = async (f, d, {auth = f.admin, version = VERSION, query = scope(f)} = {}) =>
            request(`${base(f, d)}?${query}`, {auth, version});
        const act = async (f, d, {action, revision, token, requestId = randomUUID(), auth = f.admin}) =>
            request(base(f, d), {auth, body: {requestId, termId: f.term.id, classId: f.room.id, bindingId: f.binding.id,
                expectedBindingRevision: revision, action, reviewToken: token}});
        const receiptPath = (f, d, requestId) => `${base(f, d)}/requests/${requestId}?${scope(f)}`;
        const receipt = (f, d, requestId, {auth = f.admin} = {}) => request(receiptPath(f, d, requestId), {auth});
        const bindingRevision = async f =>
            (await prisma.classroomScreenBinding.findUniqueOrThrow({where: {id: f.binding.id}})).npepBindingRevision;

        // ---- 1. 复核证据与权限 --------------------------------------------

        await t.test('复核返回目标快照与两份证据，版本、参数与权限都受控', async () => {
            const f = await school();
            const d = await device(f);
            const page = ok(await review(f, d), '复核');

            assert.equal(page.target?.schoolId, f.school.id);
            assert.equal(page.target?.termId, f.term.id);
            assert.equal(page.target?.classId, f.room.id);
            assert.equal(page.target?.bindingId, f.binding.id);
            assert.equal(page.target?.deviceId, d.id, '路径上的设备就是目标设备');
            assert.equal(page.target?.deviceName, d.deviceName);
            assert.equal(page.target?.state, 'ACTIVE');
            assert.equal(page.target?.bindingRevision, 1, '绑定版本来自设备当前的绑定版本');
            assert.ok(page.target.lastSeenAt, '要能看到设备最后上报时间');
            assert.equal(page.currentDevice?.deviceId, d.id, '当前在该绑定上工作的就是它');

            assert.ok(page.resume, '恢复证据不能缺');
            assert.ok(page.resume.reason, '要说清这个设备为什么能/不能恢复');
            assert.ok(typeof page.resume.version === 'string' || page.resume.version === null);
            assert.equal(page.revoke && Object.hasOwn(page.revoke, 'reason'), false,
                '撤销侧不给 reason：不可办就只是 token 为 null');

            // 健康设备应当两边都可办（本用例不执行，避免把后续用例的前提用掉）。
            assert.ok(HEX64.test(page.revoke.reviewToken ?? ''), `撤销令牌应为 64 位 hex，实际 ${page.revoke.reviewToken}`);
            assert.ok(HEX64.test(page.resume.reviewToken ?? '') || page.resume.reviewToken === null,
                '恢复令牌要么可办（hex），要么明确为 null');

            // 协议版本：管理面只认 0.19。
            failure(await review(f, d, {version: '0.18'}), 426, '旧协议版本', 'PROTOCOL_UNSUPPORTED');

            // 参数：三件 scope 缺一不可，多一个也不行。
            failure(await request(`${base(f, d)}?termId=${f.term.id}&classId=${f.room.id}`, {auth: f.admin}), 400,
                '缺绑定', 'INVALID_REQUEST');
            failure(await request(`${base(f, d)}?${scope(f, {extra: '1'})}`, {auth: f.admin}), 400,
                '多余参数', 'INVALID_REQUEST');

            failure(await request(`${base(f, d)}?${scope(f)}`), 401, '匿名', 'AUTH_INVALID');

            // 跨校与只读成员。
            const other = await school();
            const crossed = await review(f, d, {auth: other.admin});
            assert.ok([403, 404].includes(crossed.status), `跨校应拒绝，实际 ${crossed.status}`);
            const viewer = await account(f.school.id, 'VIEWER');
            failure(await review(f, d, {auth: viewer.token}), 403, '只读成员', 'SCHOOL_ADMIN_REQUIRED');
        });

        // ---- 2. 双管理员竞争 ----------------------------------------------

        await t.test('两个管理员同时撤销：只落一条、版本不动，输的一方查不到回执', async () => {
            const f = await school();
            const second = await account(f.school.id);
            const d = await device(f);
            const first = ok(await review(f, d), '复核 A');
            const other = ok(await review(f, d, {auth: second.token}), '复核 B');
            assert.equal(first.target.bindingRevision, other.target.bindingRevision, '两份复核看到同一版依据');

            const bindingBefore = await bindingRevision(f);
            const deviceBefore = (await prisma.npepDevice.findUniqueOrThrow({where: {id: d.id}})).bindingRevision;
            const requestA = randomUUID();
            const requestB = randomUUID();
            const results = await Promise.all([
                act(f, d, {action: 'REVOKE', revision: first.target.bindingRevision, token: first.revoke.reviewToken,
                    requestId: requestA}),
                act(f, d, {action: 'REVOKE', revision: other.target.bindingRevision, token: other.revoke.reviewToken,
                    requestId: requestB, auth: second.token}),
            ]);
            const winners = results.filter(row => row.status >= 200 && row.status < 300);
            const losers = results.filter(row => row.status === 409);
            assert.equal(winners.length, 1,
                `两方只能有一方成功：${JSON.stringify(results.map(r => [r.status, r.error?.code ?? r.data?.outcome]))}`);
            assert.equal(losers.length, 1, '另一方必须是 409');
            assert.equal(losers[0].error?.code, 'FIELD_ACTION_CHANGED', '撤销依据已被别人用掉');

            const winnerIsFirst = results[0].status !== 409;
            const loserRequestId = winnerIsFirst ? requestB : requestA;
            const winnerRequestId = winnerIsFirst ? requestA : requestB;

            const winner = ok(results[winnerIsFirst ? 0 : 1], '赢家回执');
            assert.equal(winner.requestId, winnerRequestId);
            assert.equal(winner.action, 'REVOKE');
            assert.equal(winner.outcome, 'REVOKED', '撤销立即是终态');
            assert.equal(winner.commandId, null, '撤销没有排队命令');
            assert.equal(winner.expiresAt, null, '撤销没有有效期');
            assert.equal(winner.deviceProcessedAt, null);
            assert.equal(winner.sampleAt, null);
            assert.equal(winner.target?.state, 'REVOKED');

            assert.equal(await bindingRevision(f), bindingBefore, '撤销不动绑定版本');
            assert.equal((await prisma.npepDevice.findUniqueOrThrow({where: {id: d.id}})).bindingRevision, deviceBefore,
                '设备上的绑定版本也不动');
            const stored = await prisma.npepDevice.findUniqueOrThrow({where: {id: d.id}});
            assert.equal(stored.state, 'REVOKED', '原生授权要真的被撤销');
            assert.ok(stored.revokedAt, '撤销时间要落库');

            // 输的一方从自己的请求编号查不到任何回执；赢家本人能读回。
            failure(await receipt(f, d, loserRequestId), 404, '输家查回执', 'FIELD_ACTION_NOT_FOUND');
            ok(await receipt(f, d, winnerRequestId), '赢家查回执');

            // 撤销后同一目标两边都不可办（token 均为 null）。
            const after = ok(await review(f, d), '撤销后复核');
            assert.equal(after.revoke.reviewToken, null, '已经撤销过就不能再撤销一次');
            assert.equal(after.resume.reviewToken, null, '被撤销的设备不能靠恢复回到现场');
            assert.ok(after.resume.reason, '要给出不能恢复的具体原因');
            assert.equal(after.target.deviceId, d.id, '仍指向原来的目标设备');
            assert.equal(after.target.state, 'REVOKED');

            notActionable(await act(f, d, {action: 'REVOKE', revision: after.target.bindingRevision,
                token: fakeToken()}), '撤销后再撤销');
            notActionable(await act(f, d, {action: 'RESUME', revision: after.target.bindingRevision,
                token: fakeToken()}), '撤销后恢复');
        });

        // ---- 3. 回执按账号：同账号别的会话能读，别人读不到 ----------------

        await t.test('回执按账号可读：同账号另一会话读得回，其他管理员与陌生编号 404', async () => {
            const f = await school();
            const d = await device(f);
            const page = ok(await review(f, d), '复核');
            const requestId = randomUUID();
            const accepted = ok(await act(f, d, {action: 'REVOKE', revision: page.target.bindingRevision,
                token: page.revoke.reviewToken, requestId}), '撤销请求');
            assert.equal(accepted.requestId, requestId);
            assert.equal(accepted.action, 'REVOKE');
            assert.equal(accepted.outcome, 'REVOKED');
            assert.equal(accepted.target?.deviceId, d.id);
            assert.ok(accepted.acceptedAt);

            const mine = ok(await receipt(f, d, requestId), '本人回执');
            assert.deepEqual(mine, accepted, '回执就是当时那份结果，不重新解释');

            const elsewhere = await otherSession(f);
            const sameAccount = ok(await receipt(f, d, requestId, {auth: elsewhere}), '同账号另一会话');
            assert.deepEqual(sameAccount, accepted, '回执按账号绑定，不按会话');

            // 同一请求重发：回同一份回执，不产生第二条命令。
            const replay = ok(await act(f, d, {action: 'REVOKE', revision: page.target.bindingRevision,
                token: page.revoke.reviewToken, requestId}), '同请求重发');
            assert.deepEqual(replay, accepted);

            // 同编号换动作或换载荷 → 幂等冲突。
            const conflicted = await act(f, d, {action: 'RESUME', revision: page.target.bindingRevision,
                token: fakeToken(), requestId});
            failure(conflicted, 409, '同编号换载荷', 'IDEMPOTENCY_CONFLICT');

            // 其他管理员、别的学校、陌生编号都读不到。
            const stranger = await account(f.school.id);
            failure(await receipt(f, d, requestId, {auth: stranger.token}), 404, '其他管理员', 'FIELD_ACTION_NOT_FOUND');
            const other = await school();
            const otherDevice = await device(other);
            failure(await receipt(other, otherDevice, requestId, {auth: other.admin}), 404, '别的学校', 'FIELD_ACTION_NOT_FOUND');
            failure(await receipt(f, d, randomUUID()), 404, '不存在的编号', 'FIELD_ACTION_NOT_FOUND');

            // 回执查询同样只认 0.19 与三件 scope。
            failure(await request(`${receiptPath(f, d, requestId)}&extra=1`, {auth: f.admin}), 400, '回执多余参数', 'INVALID_REQUEST');
        });

        // ---- 4. 陈旧依据 ---------------------------------------------------

        await t.test('依据变了（显式改绑定版本）旧令牌作废，重新复核只报不可办', async () => {
            const f = await school();
            const d = await device(f);
            const page = ok(await review(f, d), '复核');
            const staleRevision = page.target.bindingRevision;
            const staleToken = page.revoke.reviewToken;

            // 状态上报/撤销都不改绑定版本，所以这里显式模拟「旧入口真的调过班/换过机」的结果。
            await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {npepBindingRevision: staleRevision + 1}});
            await prisma.npepDevice.update({where: {id: d.id}, data: {bindingRevision: staleRevision + 1}});

            failure(await act(f, d, {action: 'REVOKE', revision: staleRevision, token: staleToken}),
                409, '旧依据提交', 'FIELD_ACTION_CHANGED');

            // 绑定版本一动，库里的触发器会把该绑定下的设备判为 INVALIDATED（迁移
            // 20260920120000_npep_n1 的 BINDING_INVALIDATED），所以重新复核看到的是
            // 「还是原目标，但已经办不了」，而不是一张新令牌。
            assert.equal((await prisma.npepDevice.findUniqueOrThrow({where: {id: d.id}})).state, 'INVALIDATED');

            const fresh = ok(await review(f, d), '重新复核');
            assert.equal(fresh.target.bindingRevision, staleRevision + 1, '版本要跟着走');
            assert.equal(fresh.target.deviceId, d.id, '目标仍是路径上的那台');
            assert.equal(fresh.target.state, 'INVALIDATED', '失效要如实标出来');
            assert.equal(fresh.currentDevice, null, '这条绑定上已经没有在岗设备');
            assert.equal(fresh.revoke.reviewToken, null, '失效设备不再给撤销令牌');
            assert.equal(fresh.resume.reviewToken, null, '也不能再恢复');

            notActionable(await act(f, d, {action: 'REVOKE', revision: fresh.target.bindingRevision,
                token: fakeToken()}), '换版本后撤销失效设备');
            notActionable(await act(f, d, {action: 'REVOKE', revision: fresh.target.bindingRevision,
                token: staleToken}), '换版本后拿旧令牌再试');
            assert.equal(await bindingRevision(f), staleRevision + 1, '撤销自己不再推进版本');
        });

        // ---- 5. 换机 / 过期凭证 --------------------------------------------

        await t.test('换机后旧设备仍显示原目标但不给令牌，撤销只收本设备', async () => {
            const f = await school();
            const old = await device(f, {name: '被换下的旧主机'});
            const page = ok(await review(f, old), '旧设备的复核');
            assert.equal(page.currentDevice?.deviceId, old.id);

            // 旧入口调班/换机 = 绑定版本前进；触发器把旧设备判为失效，新设备才在岗。
            await prisma.classroomScreenBinding.update({where: {id: f.binding.id}, data: {npepBindingRevision: 2}});
            const replacement = await device(f, {name: '新装主机', bindingRevision: 2});

            const after = ok(await review(f, old), '换机后复核旧设备');
            assert.equal(after.currentDevice?.deviceId, replacement.id, '当前设备要改成接手的那台');
            assert.equal(after.target.deviceId, old.id, '目标仍然是路径上的那台，不能偷换');
            assert.equal(after.target.state, 'INVALIDATED');
            assert.equal(after.resume.reviewToken, null, '旧主机不能再恢复');
            assert.ok(after.resume.reason, '要说明为什么不能恢复');
            assert.equal(after.revoke.reviewToken, null, '不在岗位上的设备不再给撤销令牌');
            assert.equal(after.revoke && Object.hasOwn(after.revoke, 'reason'), false, '撤销侧没有 reason');

            notActionable(await act(f, old, {action: 'RESUME', revision: after.target.bindingRevision,
                token: fakeToken()}), '换机后恢复旧设备');
            notActionable(await act(f, old, {action: 'REVOKE', revision: after.target.bindingRevision,
                token: fakeToken()}), '换机后撤销旧设备');

            // 新设备不受影响。
            const untouched = await prisma.npepDevice.findUniqueOrThrow({where: {id: replacement.id}});
            assert.equal(untouched.state, 'ACTIVE');
            assert.equal(untouched.bindingRevision, 2);
            const pageNew = ok(await review(f, replacement), '新设备复核');
            assert.equal(pageNew.currentDevice?.deviceId, replacement.id);
            assert.ok(HEX64.test(pageNew.revoke.reviewToken ?? ''), '当前设备才是可撤销的那台');
        });

        await t.test('过期凭证的设备：目标仍可复核，但两边都不可办', async () => {
            const f = await school();
            const expired = await device(f, {name: '凭证过期主机', expiresIn: -DAY});
            const page = ok(await review(f, expired), '过期设备复核');
            assert.equal(page.target.deviceId, expired.id);
            assert.equal(page.target.state, 'EXPIRED', '过期要如实标出来');
            assert.equal(page.resume.reviewToken, null, '凭证过期的设备不能恢复');
            assert.ok(page.resume.reason, '要说清是因为凭证/会话失效');
            assert.equal(page.revoke.reviewToken, null, '不在岗位上的设备不给撤销令牌');
            assert.equal(page.currentDevice, null, '过期设备不能算当前设备');

            notActionable(await act(f, expired, {action: 'RESUME', revision: page.target.bindingRevision,
                token: fakeToken()}), '过期设备恢复');
            notActionable(await act(f, expired, {action: 'REVOKE', revision: page.target.bindingRevision,
                token: fakeToken()}), '过期设备撤销');
        });

        // ---- 6. 同一绑定上的两台设备：原目标 ID 不串 ----------------------

        await t.test('同一绑定上的两台设备各自留痕，撤销一台不动另一台', async () => {
            const f = await school();
            const first = await device(f, {name: '主机甲'});
            const second = await device(f, {name: '主机乙', state: 'INVALIDATED', sessionId: null});

            const pageFirst = ok(await review(f, first), '甲复核');
            assert.equal(pageFirst.currentDevice?.deviceId, first.id, '只有活着的那台算当前设备');
            const pageSecond = ok(await review(f, second), '乙复核');
            assert.equal(pageSecond.target.deviceId, second.id);
            assert.equal(pageSecond.currentDevice?.deviceId, first.id, '另一台看到的是真正在跑的那台');

            const revoked = ok(await act(f, first, {action: 'REVOKE', revision: pageFirst.target.bindingRevision,
                token: pageFirst.revoke.reviewToken}), '撤销甲');
            assert.equal(revoked.target.deviceId, first.id);

            const stillThere = await prisma.npepDevice.findUniqueOrThrow({where: {id: second.id}});
            assert.equal(stillThere.state, 'INVALIDATED', '乙的状态不能被甲的操作改掉');
            // 乙没有发过请求，自然没有回执。
            failure(await receipt(f, second, revoked.requestId), 404, '乙查甲的回执', 'FIELD_ACTION_NOT_FOUND');
        });
    });
