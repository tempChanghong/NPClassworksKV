import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, randomBytes} from 'node:crypto';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// 真实 NPEP HTTP + PostgreSQL：自习记录（0.17 报告）与照片/退出记录（0.15）。
//
// 契约要点（都用标准 NPEP 信封）：
//  0.17 GET /schools/:schoolId/study-sessions?termId=&classId=[&mode=&date=&cursor=&groupId=]
//  0.15 GET /schools/:schoolId/study-photos?termId=&classId=[&date=&cursor=]
//  0.15 GET /schools/:schoolId/study-exit-events?termId=&classId=[&date=&cursor=]
//  0.15 GET /schools/:schoolId/study-photos/:photoId/image[?termId=&classId=]
//  0.15 POST /schools/:schoolId/study-photos/:photoId/delete[?termId=&classId=]
//
// 权限一律是「学校管理者」：OWNER/ADMIN 放行；只有班主任（空间 TEACHER）或
// 普通 VIEWER 的账号拒绝；撤掉管理员身份后同一个会话立即拒绝；跨校一律拒绝。
// 同一班级的两台设备，照片与退出记录只出现在自己那台设备的分组详情里。
// 保留期只收紧旧记录的到期时间。并发修改会让旧的策略预览失效。
//
// 这个文件不打印任何照片内容、设备密钥或账号令牌。

const RUN = process.env.RUN_DATABASE_TESTS === 'true';
const reason = RUN ? undefined : '需要 RUN_DATABASE_TESTS=true 与隔离数据库（DATABASE_URL 指向本机 npclassworks_test*）';
const DAY = 86400000;
const hex = () => randomBytes(32).toString('hex');
const second = value => new Date(Math.floor(value / 1000) * 1000);

test('自习记录、照片与退出记录的范围与保留期', {skip: reason, timeout: 300000}, async t => {
    const url = new URL(process.env.DATABASE_URL);
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
    assert.match(url.pathname, /^\/npclassworks_test(?:_[a-z0-9_]+)?$/);
    const [{prisma}, {default: express}, {createNpepRouter}, {generateAccessToken}, {activateDeployment}, {readDeployment},
        {defaultStudySettings}] = await Promise.all([
        import('../utils/prisma.js'), import('express'), import('../routes/v2/npep.js'), import('../utils/tokenManager.js'),
        import('../scripts/npep-deployment.js'), import('../domain/npep/deployment.js'),
        import('../domain/npep/studySettings.js'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'npep-study-records-'));
    const gateFile = join(directory, 'deployment.json');
    await writeFile(gateFile, JSON.stringify({enabled: false, serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()}));
    await activateDeployment(prisma, gateFile);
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

    async function request(version, path, {body, auth, requestId} = {}) {
        const verb = body === undefined ? 'GET' : 'POST';
        // POST 的信封编号必须与请求头一致；GET 只要一个 UUID。
        const id = requestId ?? body?.requestId ?? randomUUID();
        const response = await fetch(origin + path, {
            method: verb,
            signal: AbortSignal.timeout(15000),
            headers: {
                'Content-Type': 'application/json',
                'X-NPEP-Version': version,
                'X-Request-Id': id,
                ...(auth ? {Authorization: `Bearer ${auth}`} : {}),
            },
            ...(verb === 'POST' ? {body: JSON.stringify(body)} : {}),
        });
        const result = await response.json();
        return {status: response.status, data: result.data, error: result.error, headers: response.headers};
    }
    function ok(response, label) {
        assert.ok(response.status >= 200 && response.status < 300,
            `${label}: ${response.status} ${JSON.stringify(response.error ?? '')}`);
        return response.data;
    }
    function rejected(response, status, label) {
        assert.equal(response.status, status, `${label}: ${response.status} ${JSON.stringify(response.error ?? '')}`);
        return response.error;
    }
    const sessions = (f, query) => request('0.17', `/schools/${f.school.id}/study-sessions?${new URLSearchParams(query)}`, {auth: f.admin.token});
    const photoList = (f, query) => request('0.15', `/schools/${f.school.id}/study-photos?${new URLSearchParams(query)}`, {auth: f.admin.token});
    const exitList = (f, query) => request('0.15', `/schools/${f.school.id}/study-exit-events?${new URLSearchParams(query)}`, {auth: f.admin.token});
    const photoImage = (f, id, query = '') => request('0.15', `/schools/${f.school.id}/study-photos/${id}/image${query ? `?${query}` : ''}`, {auth: f.admin.token});
    const deletePhoto = (f, id, query = '') => {
        const requestId = randomUUID();
        return request('0.15', `/schools/${f.school.id}/study-photos/${id}/delete${query ? `?${query}` : ''}`, {
            auth: f.admin.token, body: {requestId}, requestId,
        });
    };

    async function account(school, role, name) {
        const row = await prisma.account.create({data: {provider: 'npep-test', providerId: randomUUID(), name}});
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: row.id, role}});
        const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: row.id,
            refreshTokenHash: hex(), expiresAt: new Date(Date.now() + 3600000)}});
        return {row, session, token: generateAccessToken(row, session.id)};
    }
    const classroom = (term, grade, name, code) =>
        prisma.workspace.create({data: {termId: term.id, gradeId: grade?.id ?? null, name, code, type: 'ADMIN_CLASS'}});
    async function fixture() {
        const school = await prisma.school.create({data: {code: `SR-${randomUUID()}`, name: '记录隔离学校'}});
        const owner = await account(school, 'OWNER', '所有者');
        const admin = await account(school, 'ADMIN', '管理员');
        const lead = await account(school, 'VIEWER', '班主任');
        const viewer = await account(school, 'VIEWER', '只读');
        const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '记录学期', academicYear: 2099, semester: 1, status: 'ACTIVE'}});
        const grade = await prisma.grade.create({data: {termId: term.id, code: `G${randomUUID().slice(0, 4)}`, name: '高一', sortOrder: 1}});
        const classA = await classroom(term, grade, '高一（1）班', `A${randomUUID().slice(0, 6)}`);
        const classB = await classroom(term, grade, '高一（2）班', `B${randomUUID().slice(0, 6)}`);
        await prisma.workspaceMember.create({data: {workspaceId: classA.id, accountId: lead.row.id, role: 'TEACHER'}});
        const device = async () => {
            const id = randomUUID();
            // 兼容聚合行有设备外键；这里只造一条登记过的大屏记录。
            await prisma.npepDevice.create({data: {id, installationId: randomUUID(), credentialId: randomUUID(), secretHash: hex(),
                serverInstanceId: randomUUID(), deploymentEpoch: randomUUID(), schoolId: school.id,
                administrativeClassId: classA.id, screenBindingId: randomUUID(), bindingRevision: 1,
                deviceName: '记录设备', credentialExpiresAt: new Date(Date.now() + 30 * DAY)}});
            await prisma.npepNoiseDevice.create({data: {deviceId: id, data: {reports: []}}});
            return id;
        };
        const deviceA = await device(), deviceB = await device();
        return {school, owner, admin, lead, viewer, term, grade, classA, classB, deviceA, deviceB};
    }

    // 报告由设备上报，KV 只按 ownership 归档；这里直接写它落库后的样子。
    async function report(f, deviceId, {classId = f.classA.id, start, end, mode = 'Daily', sessionId = randomUUID(), receivedAt = new Date()}) {
        const row = await prisma.npepNoiseDevice.findUnique({where: {deviceId}});
        const data = row.data ?? {};
        const reports = Array.isArray(data.reports) ? data.reports : [];
        reports.push({sessionId, receivedAt: new Date(receivedAt).toISOString(),
            ownership: {schoolId: f.school.id, termId: f.term.id, classId},
            study: {mode, clockSource: 'server', startedAt: start, window: {start, end}}});
        await prisma.npepNoiseDevice.update({where: {deviceId}, data: {data: {...data, reports}}});
        return sessionId;
    }
    async function photo(f, deviceId, {classId = f.classA.id, sessionId, capturedAt = second(Date.now()), expiresAt, state = 'Stored', why = 'Random'}) {
        const eventId = randomUUID();
        await prisma.npepStudyPhoto.create({data: {eventId, deviceId, schoolId: f.school.id, termId: f.term.id, classId,
            leaseId: randomUUID(), version: 'v1', metadata: {sessionId, reason: why, sessionKind: 'Schedule'},
            digest: hex(), storedHash: hex(), width: 8, height: 8, byteCount: 128, capturedAt,
            expiresAt: expiresAt ?? new Date(capturedAt.getTime() + 30 * DAY), state}});
        return eventId;
    }
    async function exit(f, deviceId, {classId = f.classA.id, sessionId, createdAt = second(Date.now()), expiresAt,
        photoEventId = null, eventId = randomUUID()}) {
        await prisma.npepStudyExitEvent.create({data: {eventId, deviceId, schoolId: f.school.id, termId: f.term.id, classId,
            digest: hex(), metadata: {sessionId, reason: 'Random', ...(photoEventId ? {photoEventId} : {})},
            createdAt, expiresAt: expiresAt ?? new Date(createdAt.getTime() + 30 * DAY)}});
        return eventId;
    }

    async function saveRetention(f, days, expectedRevision) {
        const settings = defaultStudySettings();
        settings.photos.retentionDays = days;
        settings.schedule = {...settings.schedule, effectiveFrom: '2026-09-01', rules: [{days: [3], start: '19:15', end: '21:30'}]};
        settings.examSchedule = {...settings.examSchedule, effectiveFrom: '2026-09-01', rules: []};
        const body = {termId: f.term.id, targetType: 'GRADE', targetId: f.grade.id, expectedRevision,
            policy: {mode: 'Override', settings}, requestId: randomUUID()};
        const preview = ok(await request('0.10', `/schools/${f.school.id}/study-settings/preview`, {auth: f.admin.token, body}), '预览保留期');
        assert.match(preview.previewFingerprint ?? '', /^[a-f0-9]{64}$/, '预览给出指纹');
        const response = await request('0.10', `/schools/${f.school.id}/study-settings`, {auth: f.admin.token,
            body: {...body, expectedPreviewFingerprint: preview.previewFingerprint}});
        return ok(response, '保存保留期');
    }
    const photoRow = id => prisma.npepStudyPhoto.findUnique({where: {eventId: id}});
    const exitRow = id => prisma.npepStudyExitEvent.findUnique({where: {eventId: id}});
    // 固定的本地墙钟窗口；只用于分组键，不参与时区解释。
    function window(dayOffset, hour = 19) {
        const base = Date.UTC(2026, 10, 20 + dayOffset, hour, 0, 0);
        return {start: new Date(base).toISOString().slice(0, 19), end: new Date(base + 3600000).toISOString().slice(0, 19)};
    }

    await t.test('普通噪音超过 200 份后仍可按原编号读到归属自习报告', async () => {
        const f = await fixture();
        const {secretHash, digest} = await import('../domain/npep/wire.js');
        const credentialId = randomUUID(), secret = randomBytes(32).toString('base64url');
        const token = `npep1.${credentialId}.${secret}`;
        const {serverInstanceId, deploymentEpoch} = deployment();
        const identity = {serverInstanceId, deploymentEpoch};
        const binding = await prisma.classroomScreenBinding.create({data: {
            schoolId: f.school.id, administrativeClassId: f.classA.id, name: '保留期回归大屏',
            tokenHash: hex(), createdByAccountId: f.owner.row.id,
        }});
        await prisma.npepDevice.update({where: {id: f.deviceA}, data: {
            ...identity, credentialId, secretHash: secretHash(secret), screenBindingId: binding.id,
            bindingRevision: binding.npepBindingRevision, credentialExpiresAt: new Date(Date.now() + DAY),
        }});
        const runId = randomUUID();
        const opened = ok(await request('0.1', '/device/sessions', {auth: token,
            body: {...identity, requestId: randomUUID(), runId, expectedStatusEpoch: 0}}), '打开现用会话');
        const context = {identity: {...identity, deviceId: f.deviceA, bindingRevision: binding.npepBindingRevision, credentialGeneration: 1},
            runId, sessionId: opened.sessionId, statusEpoch: opened.statusEpoch, controlEpoch: randomUUID()};
        const status = {instanceId: randomUUID(), revision: 0, sessionId: null, state: 'Idle', deviceName: null,
            configured: true, startedAt: null, currentDbfs: null, quality: 'Waiting', summary: null,
            algorithm: 'pcm-energy-v1', uploadError: null};
        const date = new Date().toISOString();
        const ordinary = () => ({sessionId: randomUUID(), startedAt: date, endedAt: date, deviceName: null,
            algorithm: 'pcm-energy-v1', outcome: 'Stopped', summary: {
                elapsedSeconds: 2, sampledSeconds: 0, coverage: 0, energyMeanDbfs: null, peakDbfs: null, clippedPercent: 0, frames: 0,
            }});
        const ownership = {schoolId: f.school.id, termId: f.term.id, classId: f.classA.id};
        const study = {...ordinary(), study: {scope: ownership, policyVersion: 'a'.repeat(64), mode: 'Daily', clockSource: 'ClassIsland',
            window: {start: '2026-12-01T19:00:00.000', end: '2026-12-01T20:00:00.000'}}};
        const legacy = value => ({...value, digest: digest(value), receivedAt: date});
        await prisma.npepNoiseDevice.update({where: {deviceId: f.deviceA}, data: {data: {
            status: null, commands: [], reports: [{...legacy(study), ownership}, ...Array.from({length: 199}, () => legacy(ordinary()))],
        }}});
        const exact = {termId: f.term.id, classId: f.classA.id, deviceId: f.deviceA, sessionId: study.sessionId};
        assert.equal(ok(await sessions(f, exact), '挤占前的自习报告').items[0].fragments[0].sessionId, study.sessionId);
        const send = (sequence, reports, target = {token, context}) => request('0.6', '/device/noise-exchange', {auth: target.token,
            body: {requestId: randomUUID(), context: target.context, sequence, status, receipts: [], reports}});
        const next = ordinary();
        assert.deepEqual(ok(await send(1, [next]), '新普通报告').acceptedReports, [next.sessionId]);
        const after = ok(await sessions(f, exact), '挤占后的原自习报告');
        assert.equal(after.items[0].fragments[0].sessionId, study.sessionId);
        assert.deepEqual(after.items[0].fragments[0].ownership, ownership);

        assert.deepEqual(ok(await send(2, [study]), '旧报告丢回包后以原编号重试').acceptedReports, [study.sessionId]);
        const {reports: shadow} = (await prisma.npepNoiseDevice.findUnique({where: {deviceId: f.deviceA}})).data;
        assert.equal(shadow.length, 200);
        assert.equal(shadow.at(-1).sessionId, next.sessionId);
        assert.equal(shadow.some(value => value.sessionId === study.sessionId), false);

        const fragments = Array.from({length: 301}, (_, index) => ({
            ...study, sessionId: randomUUID(), startedAt: new Date(Date.parse(date) + index + 1).toISOString(),
            endedAt: new Date(Date.parse(date) + index + 1).toISOString(),
        }));
        for (let offset = 0; offset < fragments.length; offset += 4) {
            const batch = fragments.slice(offset, offset + 4);
            assert.deepEqual(ok(await send(3 + offset / 4, batch), '连续上报自习片段').acceptedReports, batch.map(value => value.sessionId));
        }
        const scope = {termId: f.term.id, classId: f.classA.id, deviceId: f.deviceA};
        const [{groupId, fragmentCount}] = ok(await sessions(f, scope), '超过旧上限后的分组列表').items;
        assert.equal(fragmentCount, 302);
        const detail = ok(await sessions(f, {...scope, groupId}), '分组详情保持旧客户端契约').items[0];
        assert.equal(detail.fragmentCount, detail.fragments.length);
        assert.equal(detail.fragmentCount, 300);
        assert.equal(detail.truncated, true);
        assert.equal(ok(await sessions(f, exact), '原编号仍可独立回查').items[0].fragments.length, 1);
        const later = {...exact, sessionId: fragments.at(-1).sessionId};
        assert.equal(ok(await sessions(f, later), '超分组显示上限的片段仍可回查').items[0].fragments[0].sessionId, later.sessionId);
        assert.equal(rejected(await send(79, [{...study, deviceName: '改变原内容'}]), 409, '拒绝改写旧报告').code, 'IDEMPOTENCY_CONFLICT');

        const newBinding = await prisma.classroomScreenBinding.update({where: {id: binding.id}, data: {
            administrativeClassId: f.classB.id,
        }});
        rejected(await send(79, [study]), 401, '换绑时数据库撤销旧设备凭据');
        const nextId = randomUUID(), nextSecret = randomBytes(32).toString('base64url'), nextToken = `npep1.${nextId}.${nextSecret}`;
        await prisma.npepDevice.update({where: {id: f.deviceB}, data: {
            ...identity, credentialId: nextId, secretHash: secretHash(nextSecret), screenBindingId: binding.id,
            bindingRevision: newBinding.npepBindingRevision, administrativeClassId: f.classB.id,
        }});
        await prisma.npepNoiseDevice.delete({where: {deviceId: f.deviceB}});
        const nextRun = randomUUID();
        const newSession = ok(await request('0.1', '/device/sessions', {auth: nextToken,
            body: {...identity, requestId: randomUUID(), runId: nextRun, expectedStatusEpoch: 0}}), '新绑定打开会话');
        const nextContext = {identity: {...context.identity, deviceId: f.deviceB, bindingRevision: newBinding.npepBindingRevision},
            runId: nextRun, sessionId: newSession.sessionId, statusEpoch: newSession.statusEpoch, controlEpoch: randomUUID()};
        assert.equal(rejected(await send(1, [study], {token: nextToken, context: nextContext}), 409,
            '拒绝在新绑定重放旧班报告').code, 'BINDING_CHANGED');
        rejected(await sessions(f, {...exact, classId: f.classB.id, deviceId: f.deviceB}), 404, '旧报告不移入新班');
        assert.equal(ok(await sessions(f, scope), '旧班还是原分组').items[0].fragmentCount, 302);

        await prisma.$executeRaw`UPDATE "NpepStudyReport" SET "receivedAt"=clock_timestamp()-interval '31 days'
            WHERE "deviceId"=${f.deviceA}::uuid AND "sessionId"=${study.sessionId}::uuid`;
        await prisma.npepDevice.update({where: {id: f.deviceA}, data: {credentialExpiresAt: new Date(Date.now() - 2 * DAY)}});
        const {cleanupNpep} = await import('../services/npepMaintenanceService.js');
        await cleanupNpep(prisma);
        assert.equal(await prisma.npepDevice.findUnique({where: {id: f.deviceA}}), null);
        const [{count}] = await prisma.$queryRaw`SELECT count(*)::int AS count FROM "NpepStudyReport" WHERE "deviceId"=${f.deviceA}::uuid`;
        assert.equal(count, 301);
        rejected(await sessions(f, exact), 404, '超期片段已清理');
        assert.equal(ok(await sessions(f, later), '设备清除未改变未到期归属').items[0].fragments[0].ownership.classId, f.classA.id);
    });

    await t.test('只有学校管理者能看记录，撤权与跨校都拒绝', async () => {
        const f = await fixture();
        await report(f, f.deviceA, window(0));
        const query = {termId: f.term.id, classId: f.classA.id};

        ok(await sessions(f, query), 'ADMIN 读记录');
        ok(await request('0.17', `/schools/${f.school.id}/study-sessions?${new URLSearchParams(query)}`, {auth: f.owner.token}), 'OWNER 读记录');
        ok(await photoList(f, query), 'ADMIN 读照片');
        ok(await exitList(f, query), 'ADMIN 读退出记录');

        for (const [who, token] of [['班主任（空间 TEACHER）', f.lead.token], ['只读成员', f.viewer.token]]) {
            rejected(await request('0.17', `/schools/${f.school.id}/study-sessions?${new URLSearchParams(query)}`, {auth: token}), 403, `${who} 读记录`);
            rejected(await request('0.15', `/schools/${f.school.id}/study-photos?${new URLSearchParams(query)}`, {auth: token}), 403, `${who} 读照片`);
        }
        rejected(await request('0.17', `/schools/${f.school.id}/study-sessions?${new URLSearchParams(query)}`), 401, '无令牌');

        const other = await fixture();
        rejected(await request('0.17', `/schools/${f.school.id}/study-sessions?${new URLSearchParams(query)}`, {auth: other.admin.token}), 403, '跨校管理员');

        await prisma.schoolMember.deleteMany({where: {schoolId: f.school.id, accountId: f.admin.row.id}});
        rejected(await sessions(f, query), 403, '撤掉管理员身份后同一会话');
        rejected(await photoList(f, query), 403, '撤权后照片列表');
    });

    await t.test('同班两台设备的记录完全隔离', async () => {
        const f = await fixture();
        const w1 = window(0), w2 = window(1), w3 = window(2);
        const sessionA1 = await report(f, f.deviceA, w1);
        const sessionA2 = await report(f, f.deviceA, w2);
        await report(f, f.deviceA, w3);
        const sessionB = await report(f, f.deviceB, w1);

        const photoA = await photo(f, f.deviceA, {sessionId: sessionA1});
        await photo(f, f.deviceA, {sessionId: sessionA2});
        const photoB = await photo(f, f.deviceB, {sessionId: sessionB});
        const exitA = await exit(f, f.deviceA, {sessionId: sessionA1, photoEventId: photoA, eventId: photoA});
        await exit(f, f.deviceB, {sessionId: sessionB, photoEventId: photoB, eventId: photoB});

        const listed = ok(await sessions(f, {termId: f.term.id, classId: f.classA.id}), '班级记录列表');
        assert.equal(listed.items.length, 4, '两台设备各成一组');
        assert.equal(new Set(listed.items.map(item => item.deviceId)).size, 2);
        assert.equal(listed.retentionDays, 30);
        assert.match(listed.legacyNotice, /旧报告/);

        const aGroup = listed.items.find(item => item.deviceId === f.deviceA && item.window.start === w1.start);
        const bGroup = listed.items.find(item => item.deviceId === f.deviceB);
        const detail = ok(await sessions(f, {termId: f.term.id, classId: f.classA.id, groupId: aGroup.groupId}), 'A 台详情');
        assert.equal(detail.items[0].deviceId, f.deviceA, '详情带真实设备维度');
        assert.equal(detail.items[0].fragmentCount, 1);
        assert.equal(detail.items[0].fragments[0].sessionId, sessionA1);
        assert.deepEqual(detail.items[0].photos.map(row => row.eventId), [photoA], '只返回本设备本会话的照片');
        assert.deepEqual(detail.items[0].events.map(row => row.eventId), [exitA], '只返回本设备本会话的退出记录');
        assert.equal(detail.items[0].events[0].photoState, 'Stored');
        assert.equal(detail.items[0].truncated, false);

        const bDetail = ok(await sessions(f, {termId: f.term.id, classId: f.classA.id, groupId: bGroup.groupId}), 'B 台详情');
        assert.deepEqual(bDetail.items[0].photos.map(row => row.eventId), [photoB]);

        const photos = ok(await photoList(f, {termId: f.term.id, classId: f.classA.id}), '班级照片');
        assert.equal(photos.items.length, 3);
        assert.ok(photos.items.every(row => 'deviceId' in row), '列表带设备维度');
        assert.equal(ok(await exitList(f, {termId: f.term.id, classId: f.classA.id}), '班级退出记录').items.length, 2);
    });

    await t.test('保留期只收紧旧记录，不会延长', async () => {
        const f = await fixture();
        const captured = second(Date.now() - 2 * DAY);
        const photoId = await photo(f, f.deviceA, {sessionId: randomUUID(), capturedAt: captured});
        const exitId = await exit(f, f.deviceA, {sessionId: randomUUID(), createdAt: captured});
        const shortPhoto = await photo(f, f.deviceA, {sessionId: randomUUID(), capturedAt: captured,
            expiresAt: new Date(captured.getTime() + DAY)});

        const first = await saveRetention(f, 7, 0);
        assert.equal(first.revision, 1);
        assert.equal((await photoRow(photoId)).expiresAt.getTime(), captured.getTime() + 7 * DAY, '照片到期收紧到 7 天');
        assert.equal((await exitRow(exitId)).expiresAt.getTime(), captured.getTime() + 7 * DAY, '退出记录用服务器接收时间收紧');
        assert.equal((await photoRow(shortPhoto)).expiresAt.getTime(), captured.getTime() + DAY, '已更短的到期不变');

        await saveRetention(f, 30, 1);
        assert.equal((await photoRow(photoId)).expiresAt.getTime(), captured.getTime() + 7 * DAY, '放长保留期不会延长旧记录');
        assert.equal((await exitRow(exitId)).expiresAt.getTime(), captured.getTime() + 7 * DAY, '退出记录同样不延长');
    });

    await t.test('旧网页改策略后已打开的预览立即失效', async () => {
        const f = await fixture();
        // 照片 5 天前拍的，退出记录 2 天前才产生：把保留期收到 3 天时照片过期，退出记录还在。
        const captured = second(Date.now() - 5 * DAY);
        const sessionId = await report(f, f.deviceA, window(0));
        const photoId = await photo(f, f.deviceA, {sessionId, capturedAt: captured});
        await exit(f, f.deviceA, {sessionId, photoEventId: photoId, eventId: photoId, createdAt: second(Date.now() - 2 * DAY)});

        const listed = ok(await sessions(f, {termId: f.term.id, classId: f.classA.id}), '改策略前列表');
        const before = ok(await sessions(f, {termId: f.term.id, classId: f.classA.id, groupId: listed.items[0].groupId}), '改策略前详情');
        assert.equal(before.items[0].photos.length, 1, '改策略前能看到照片');
        assert.equal(before.items[0].events[0].photoState, 'Stored');

        await saveRetention(f, 3, 0);
        const after = ok(await sessions(f, {termId: f.term.id, classId: f.classA.id, groupId: listed.items[0].groupId}), '改策略后详情');
        assert.equal(after.items[0].photos.length, 0, '过期照片不再出现在预览里');
        assert.equal(after.items[0].events[0].photoState, 'Unavailable', '退出记录仍可见但照片不可用');
        rejected(await photoImage(f, photoId, `termId=${f.term.id}&classId=${f.classA.id}`), 404, '过期图片');
    });

    await t.test('图片与删除按学校、学期、班级收窄', async () => {
        const f = await fixture();
        const sessionId = await report(f, f.deviceA, window(0));
        const mine = await photo(f, f.deviceA, {sessionId});
        const otherClass = await photo(f, f.deviceA, {sessionId, classId: f.classB.id});

        rejected(await photoImage(f, mine, `termId=${f.term.id}&classId=${f.classB.id}`), 404, '图片 scope 指向别的班');
        rejected(await deletePhoto(f, mine, `termId=${f.term.id}&classId=${f.classB.id}`), 404, '删除 scope 指向别的班');
        assert.equal((await photoRow(mine)).state, 'Stored', '错的 scope 零写入');

        const removed = ok(await deletePhoto(f, mine, `termId=${f.term.id}&classId=${f.classA.id}`), '按 scope 删除');
        assert.equal(removed.state, 'Deleted');
        assert.equal((await photoRow(mine)).state, 'Deleted');
        rejected(await photoImage(f, mine, `termId=${f.term.id}&classId=${f.classA.id}`), 404, '删除后图片');
        rejected(await deletePhoto(f, randomUUID()), 404, '不存在的照片');
        assert.equal((await photoRow(otherClass)).state, 'Stored', '别的班/别的行不受影响');

        rejected(await photoList(f, {termId: f.term.id, classId: randomUUID()}), 404, '不存在的班级');
        rejected(await photoList(f, {termId: randomUUID(), classId: f.classA.id}), 404, '不存在的学期');
        rejected(await photoList(f, {termId: f.term.id}), 400, '缺班级');
        rejected(await sessions(f, {termId: f.term.id, classId: f.classA.id, mode: 'Night'}), 400, '未知模式');
        rejected(await sessions(f, {termId: f.term.id, classId: f.classA.id, cursor: 'x', groupId: 'y'}), 400, 'cursor 与 groupId 互斥');
    });

    await t.test('列表分页：记录 20 组、照片 30 张', async () => {
        const f = await fixture();
        const classC = await classroom(f.term, f.grade, '高一（3）班', `C${randomUUID().slice(0, 6)}`);
        for (let index = 0; index < 21; index++) {
            await report(f, f.deviceA, {classId: classC.id, ...window(0, 8 + index)});
        }
        const page1 = ok(await sessions(f, {termId: f.term.id, classId: classC.id}), '第一页');
        assert.equal(page1.items.length, 20);
        assert.ok(page1.cursor, '第一页之后还有一页');
        const page2 = ok(await sessions(f, {termId: f.term.id, classId: classC.id, cursor: page1.cursor}), '第二页');
        assert.equal(page2.items.length, 1);
        assert.equal(page2.cursor, null);

        const sessionId = randomUUID();
        for (let index = 0; index < 31; index++) {
            await photo(f, f.deviceA, {classId: classC.id, sessionId, capturedAt: second(Date.now() - index * 60000)});
        }
        const photos = ok(await photoList(f, {termId: f.term.id, classId: classC.id}), '照片第一页');
        assert.equal(photos.items.length, 30);
        assert.ok(photos.cursor, '照片还有下一页');
        const rest = ok(await photoList(f, {termId: f.term.id, classId: classC.id, cursor: photos.cursor}), '照片第二页');
        assert.equal(rest.items.length, 1);
        assert.equal(rest.cursor, null);
        assert.ok(!photos.items.some(row => row.eventId === rest.items[0].eventId), '两页不重叠');
    });

    await t.test('迟到超过 30 天的报告不出现', async () => {
        const f = await fixture();
        const onTime = window(0), late = window(1), tooLate = window(2);
        await report(f, f.deviceA, onTime);
        await report(f, f.deviceA, late);
        await report(f, f.deviceA, {...tooLate, receivedAt: new Date(Date.now() - 31 * DAY)});
        const row = await prisma.npepNoiseDevice.findUnique({where: {deviceId: f.deviceA}});
        assert.equal(row.data.reports.length, 3);

        const listed = ok(await sessions(f, {termId: f.term.id, classId: f.classA.id}), '迟到报告');
        assert.ok(listed.items.some(item => item.window.start === onTime.start), '当天的报告在');
        assert.ok(listed.items.some(item => item.window.start === late.start), '一天前的报告在');
        assert.ok(!listed.items.some(item => item.window.start === tooLate.start), '31 天前的报告被丢弃');
        assert.equal(listed.items.length, 2);
    });

    await t.test('越权请求不泄漏其他学校/班级的存在性', async () => {
        const f = await fixture();
        const other = await fixture();
        const query = {termId: other.term.id, classId: other.classA.id};
        rejected(await request('0.17', `/schools/${f.school.id}/study-sessions?${new URLSearchParams(query)}`, {auth: f.admin.token}), 404, '别的学校的班级');
        const foreign = await request('0.17', `/schools/${f.school.id}/study-sessions?${new URLSearchParams(query)}`, {auth: other.admin.token});
        assert.equal(foreign.status, 403, '别校管理员读本校路径被拒');
        const unknown = rejected(await request('0.17', `/schools/${f.school.id}/study-sessions?${new URLSearchParams({
            termId: f.term.id, classId: f.classA.id, groupId: Buffer.from(JSON.stringify('nope')).toString('base64url')})}`, {auth: f.admin.token}), 404, '未知分组');
        assert.equal(unknown.code, 'NOT_FOUND');
        assert.ok(!JSON.stringify(unknown).includes(other.classA.name), '错误体不含班级名');
    });
});
