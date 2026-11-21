import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, randomBytes} from 'node:crypto';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {defaultStudySettings} from '../domain/npep/studySettings.js';
import {png} from './helpers/npepSeatingFixture.js';

// 学校自习管理的独立回归：真实 Express 路由 + 真实 PostgreSQL，不连任何开发实例。
// 0.10 管自习设置（预览证据、七天日历、保存回执），0.14 管座位图（绑定、下载/应用/可见证据）。
// 需要 RUN_DATABASE_TESTS=true，且 DATABASE_URL 指向本机 npclassworks_test* 数据库。

const enabled = process.env.RUN_DATABASE_TESTS === 'true';
const HOUR = 3600000;

/*
 * 日历用例固定在一张手写的学期日历上，不读系统时钟：
 * 2026-11-16 周一、11-19 周四、11-20 周五、11-21 周六、11-22 周日、11-26 周四、11-27 周五。
 * 日常规则只写在周四（22:30 开始、次日 00:30 结束），所以任何周六/周日窗口都来自例外或跨午夜。
 */
const THURSDAY_NIGHT = {days: [4], start: '22:30', end: '00:30'};
const FRIDAY_EVENING = {days: [5], start: '19:00', end: '20:00'};
const EXAM_FRIDAY = {days: [5], start: '08:00', end: '09:30'};
const THURSDAY_EXCEPTIONS = [{date: '2026-11-21', kind: 'UseWeekday', weekday: 4},
    {date: '2026-11-27', kind: 'Skip', weekday: null}];

function settingsOf({rules = [THURSDAY_NIGHT], exceptions = [], examRules = [], examExceptions = [], effectiveFrom = '2026-09-01'} = {}) {
    const settings = defaultStudySettings();
    settings.schedule = {timeZone: 'Asia/Shanghai', effectiveFrom, effectiveTo: null,
        rules: structuredClone(rules), exceptions: structuredClone(exceptions)};
    settings.examSchedule = {timeZone: 'Asia/Shanghai', effectiveFrom, effectiveTo: null,
        rules: structuredClone(examRules), exceptions: structuredClone(examExceptions)};
    return settings;
}
const override = options => ({mode: 'Override', settings: settingsOf(options)});
const span = window => [window.start, window.end];

test('学校自习管理：预览证据、七天日历与两代客户端回执', {skip: enabled ? false : '需要 RUN_DATABASE_TESTS=true 与隔离数据库（DATABASE_URL 指向本机 npclassworks_test*）', timeout: 300000}, async t => {
    const url = new URL(process.env.DATABASE_URL);
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), '隔离数据库必须在本机');
    assert.match(url.pathname, /^\/npclassworks_test/, '必须使用专用的 npclassworks_test* 数据库，不得连开发库');

    const [{prisma}, {default: express}, {createNpepRouter}, {generateAccessToken},
        {readDeployment}, {activateDeployment}] = await Promise.all([
        import('../utils/prisma.js'), import('express'), import('../routes/v2/npep.js'),
        import('../utils/tokenManager.js'), import('../domain/npep/deployment.js'), import('../scripts/npep-deployment.js'),
    ]);

    const directory = await mkdtemp(join(tmpdir(), 'npep-study-plan-'));
    const gateFile = join(directory, 'deployment.json');
    const identity = {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()};
    await writeFile(gateFile, JSON.stringify({enabled: false, ...identity}));
    await activateDeployment(prisma, gateFile);
    const deployment = () => readDeployment({NPEP_ENABLED: 'true', NPEP_DEPLOYMENT_FILE: gateFile});

    const app = express();
    app.use('/api/v2/npep', createNpepRouter({deployment, rateLimits: false}));
    const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    const origin = `http://127.0.0.1:${server.address().port}/api/v2/npep`;
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); });

    async function request(version, path, {auth, body} = {}) {
        const method = body === undefined ? 'GET' : 'POST';
        const requestId = body?.requestId ?? randomUUID();
        const response = await fetch(origin + path, {method, signal: AbortSignal.timeout(20000),
            headers: {'Content-Type': 'application/json', 'X-NPEP-Version': version, 'X-Request-Id': requestId,
                ...(auth ? {Authorization: `Bearer ${auth}`} : {})},
            ...(method === 'POST' ? {body: JSON.stringify(body)} : {})});
        const result = await response.json();
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(result.protocolVersion, version === '0.14' ? '0.14' : '0.10');
        assert.equal(result.requestId, requestId, '回执要带回调用方的请求编号');
        return {status: response.status, requestId, data: result.data, error: result.error};
    }
    const data = (response, label) => {
        assert.equal(response.status, 200, `${label} 期望 200，实际 ${response.status} ${JSON.stringify(response.error)}`);
        return response.data;
    };
    const failure = (response, status, label, code) => {
        assert.equal(response.status, status, `${label} 期望 ${status}，实际 ${response.status} ${JSON.stringify(response.data)}`);
        if (code) assert.equal(response.error?.code, code, `${label} 的错误码`);
        return response;
    };

    // ---- 夹具 -------------------------------------------------------------

    async function fixture(code) {
        const school = await prisma.school.create({data: {code, name: `自习管理回归 ${code}`}});
        const account = await prisma.account.create({data: {provider: 'npep-test', providerId: randomUUID()}});
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: 'ADMIN'}});
        const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: account.id,
            refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + HOUR)}});
        const term = await prisma.academicTerm.create({data: {schoolId: school.id, name: '本学期', academicYear: 2099,
            semester: 1, status: 'ACTIVE'}});
        return {school, account, session, term, admin: generateAccessToken(account, session.id)};
    }
    const grade = (f, name, sortOrder) => prisma.grade.create({data: {termId: f.term.id, code: name, name, sortOrder}});
    const classroom = (f, gradeRow, name, code) => prisma.workspace.create({data: {termId: f.term.id,
        gradeId: gradeRow.id, name, code, type: 'ADMIN_CLASS', isActive: true}});
    const binding = (f, classroomRow, name) => prisma.classroomScreenBinding.create({data: {schoolId: f.school.id,
        administrativeClassId: classroomRow.id, name, tokenHash: randomBytes(32).toString('hex'),
        createdByAccountId: f.account.id}});
    const device = (f, bindingRow, classroomRow, deviceName) => prisma.npepDevice.create({data: {id: randomUUID(),
        installationId: randomUUID(), credentialId: randomUUID(), secretHash: randomBytes(32).toString('hex'),
        serverInstanceId: identity.serverInstanceId, deploymentEpoch: identity.deploymentEpoch,
        schoolId: f.school.id, administrativeClassId: classroomRow.id, screenBindingId: bindingRow.id,
        bindingRevision: bindingRow.npepBindingRevision, deviceName, state: 'ACTIVE',
        credentialExpiresAt: new Date(Date.now() + HOUR)}});
    const studyPath = f => `/schools/${f.school.id}/study-settings`;
    async function save(f, body) {
        const requestId = body.requestId ?? randomUUID();
        const preview = data(await request('0.10', `${studyPath(f)}/preview`, {auth: f.admin,
            body: {...body, requestId}}), '预览');
        // previewDate 是预览专用字段（写接口按严格结构校验），保存时必须摘掉，
        // 否则会以 400 INVALID_REQUEST 静默失败——保存结果由调用方用返回值里的 response 断言。
        const write = {...body};
        delete write.previewDate;
        const response = await request('0.10', studyPath(f), {auth: f.admin, body: {...write, requestId,
            expectedPreviewFingerprint: preview.previewFingerprint}});
        return {preview, requestId, response};
    }
    async function calendar(f, gradeRow, from, days) {
        const query = new URLSearchParams({termId: f.term.id, gradeId: gradeRow.id, from, days: String(days)});
        return data(await request('0.10', `${studyPath(f)}/calendar?${query}`, {auth: f.admin}), '日历');
    }
    const cell = (page, classId, date) => page.classes.find(row => row.classId === classId).dates.find(entry => entry.date === date);

    const f = await fixture(`STUDY-${randomUUID()}`);

    // ---- 1. 预览不再砍到 50 行，并给出每班改动证据 -----------------------------

    const bigGrade = await grade(f, '大年级', 1);
    const many = await Promise.all(Array.from({length: 51}, (_, index) =>
        classroom(f, bigGrade, `高一（${index + 1}）班`, `S${String(index + 1).padStart(2, '0')}`)));
    const capBody = {termId: f.term.id, targetType: 'GRADE', targetId: bigGrade.id, expectedRevision: 0,
        policy: override({}), previewDate: '2026-11-19'};

    await t.test('预览返回全部班级并附改动前后与精确复核版本', async () => {
        const preview = data(await request('0.10', `${studyPath(f)}/preview`, {auth: f.admin,
            body: {requestId: randomUUID(), ...capBody}}), '51 班预览');
        assert.equal(preview.totalClasses, 51);
        assert.equal(preview.truncated, false, '目录没有超过 1000 个班，不应声明截断');
        assert.equal(preview.items.length, 51, '51 个班必须全部返回，不能再砍到 50 行');
        assert.deepEqual(preview.items.map(row => row.classId).sort(), many.map(row => row.id).sort());
        for (const item of preview.items) {
            assert.ok(item.before && typeof item.before === 'object', '每项要带改动前的解析结果');
            assert.ok(Array.isArray(item.beforeWindows), '每项要带改动前的日常窗口');
            assert.ok(Array.isArray(item.beforeExamWindows), '每项要带改动前的考试窗口');
            assert.equal(item.before.source, 'None', '还没有任何设置时，改动前就是 None');
            assert.match(item.reviewVersion, /^[0-9a-f]{64}$/, '复核版本是按班精确的 SHA-256');
        }
        assert.equal(new Set(preview.items.map(row => row.reviewVersion)).size, 51, '按班计算，不能复用一个全局版本');
        const again = data(await request('0.10', `${studyPath(f)}/preview`, {auth: f.admin,
            body: {requestId: randomUUID(), ...capBody}}), '再预览一次');
        assert.deepEqual(again.items.map(row => row.reviewVersion), preview.items.map(row => row.reviewVersion),
            '同一份数据两次预览的复核版本必须稳定');
        t.diagnostic('51 班的预览与复核版本稳定');
    });

    await t.test('复核版本只随该班自己的规则变化', async () => {
        const before = data(await request('0.10', `${studyPath(f)}/preview`, {auth: f.admin,
            body: {requestId: randomUUID(), ...capBody}}), '改动前预览');
        const {response} = await save(f, {termId: f.term.id, targetType: 'CLASS', targetId: many[0].id,
            expectedRevision: 0, policy: override({rules: [FRIDAY_EVENING]})});
        data(response, '单个班保存');
        const after = data(await request('0.10', `${studyPath(f)}/preview`, {auth: f.admin,
            body: {requestId: randomUUID(), ...capBody}}), '改动后预览');
        assert.equal(after.items.length, 51);
        const known = new Map(before.items.map(row => [row.classId, row.reviewVersion]));
        for (const item of after.items) {
            if (item.classId === many[0].id) assert.notEqual(item.reviewVersion, known.get(item.classId),
                '这个班换了规则，复核版本必须变');
            else assert.equal(item.reviewVersion, known.get(item.classId), `${item.classId} 没动，复核版本不该变`);
        }
    });

    // ---- 2. 七天日历：例外、跨午夜、日常与考试互不覆盖 -------------------------

    const g7 = await grade(f, '七年级', 2);
    const c71 = await classroom(f, g7, '初一（1）班', 'G71');
    const c72 = await classroom(f, g7, '初一（2）班', 'G72');

    await t.test('周六调周四、前晚跨午夜与精确停排', async () => {
        data((await save(f, {termId: f.term.id, targetType: 'GRADE', targetId: g7.id, expectedRevision: 0,
            policy: override({rules: [THURSDAY_NIGHT], exceptions: THURSDAY_EXCEPTIONS,
                examRules: [EXAM_FRIDAY], examExceptions: [{date: '2026-11-20', kind: 'Skip', weekday: null}]})})).response,
            '七年级规则');

        const week = await calendar(f, g7, '2026-11-16', 7);
        assert.equal(week.termId, f.term.id);
        assert.equal(week.gradeId, g7.id);
        assert.equal(week.from, '2026-11-16');
        assert.equal(week.days, 7);
        assert.deepEqual(week.classes.map(row => row.classId).sort(), [c71.id, c72.id].sort());
        assert.deepEqual(week.classes.find(row => row.classId === c71.id).dates.map(entry => entry.date),
            ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22']);

        const saturday = cell(week, c71.id, '2026-11-21');
        assert.equal(saturday.daily.weekday, 4, '周六已被调成周四');
        assert.equal(saturday.daily.exception, 'UseWeekday');
        assert.deepEqual(saturday.daily.windows.map(span), [['2026-11-21T22:30:00', '2026-11-22T00:30:00']],
            '周六按周四的规则给出窗口');

        const sunday = cell(week, c71.id, '2026-11-22');
        assert.equal(sunday.daily.exception, null);
        assert.deepEqual(sunday.daily.windows.map(span), [['2026-11-21T22:30:00', '2026-11-22T00:30:00']],
            '跨午夜窗口出现在次日，但起始时间仍是前一晚，只去重不改写');

        const normalThursday = cell(week, c71.id, '2026-11-19');
        assert.equal(normalThursday.daily.weekday, 4);
        assert.equal(normalThursday.daily.exception, null);
        assert.deepEqual(normalThursday.daily.windows.map(span), [['2026-11-19T22:30:00', '2026-11-20T00:30:00']]);

        const friday = cell(week, c71.id, '2026-11-20');
        assert.equal(friday.exam.exception, 'Skip');
        assert.deepEqual(friday.exam.windows, [], '考试日停排后不再给考试窗口');

        const later = await calendar(f, g7, '2026-11-24', 7);
        const skipped = cell(later, c71.id, '2026-11-27');
        assert.equal(skipped.daily.exception, 'Skip');
        assert.deepEqual(skipped.daily.windows.map(span), [['2026-11-26T22:30:00', '2026-11-27T00:30:00']],
            '停排只管这一天自己开始的窗口，前一日跨过来的仍然保留原起始');
        assert.deepEqual(skipped.exam.windows.map(span), [['2026-11-27T08:00:00', '2026-11-27T09:30:00']],
            '同一天考试安排不受日常停排影响');
    });

    await t.test('改日常安排不改考试安排，窗口按开始日与按日历日分开给', async () => {
        const saved = await save(f, {termId: f.term.id, targetType: 'GRADE', targetId: g7.id, expectedRevision: 1,
            previewDate: '2026-11-20',
            policy: override({rules: [THURSDAY_NIGHT, FRIDAY_EVENING], exceptions: THURSDAY_EXCEPTIONS,
                examRules: [EXAM_FRIDAY], examExceptions: [{date: '2026-11-20', kind: 'Skip', weekday: null}]})});
        const applied = data(saved.response, '保存日常安排');
        assert.equal(applied.revision, 2, '上一版是 1，这次改完必须真的落库为 2');
        const [persisted] = await prisma.$queryRaw`SELECT policy, revision FROM "NpepStudySetting"
            WHERE "schoolId" = ${f.school.id} AND "termId" = ${f.term.id}
                AND "targetType" = 'GRADE' AND "targetId" = ${c71.gradeId}`;
        assert.equal(persisted.revision, 2);
        assert.deepEqual(persisted.policy.settings.schedule.rules, [THURSDAY_NIGHT, FRIDAY_EVENING]);
        assert.equal(await prisma.npepStudySetting.count({where: {schoolId: f.school.id, termId: f.term.id,
            targetType: 'CLASS', targetId: c71.id}}), 0, 'c71 仍由刚写入的年级版本决定');
        const preview = saved.preview;

        const item = preview.items.find(row => row.classId === c71.id);
        assert.deepEqual(item.windows.map(span), [['2026-11-20T19:00:00', '2026-11-20T20:00:00']],
            '旧编辑器的 windows 仍按开始日列窗口，只给当天开始的那些');
        assert.deepEqual(item.calendarWindows.map(span),
            [['2026-11-19T22:30:00', '2026-11-20T00:30:00'], ['2026-11-20T19:00:00', '2026-11-20T20:00:00']],
            'calendarWindows 按真实日历日算，前一夜跨午夜的尾段也在里面');

        const week = await calendar(f, g7, '2026-11-16', 7);
        assert.equal(week.classes.find(row => row.classId === c71.id).source, 'Grade');
        const friday = cell(week, c71.id, '2026-11-20');
        assert.deepEqual(friday.daily.windows.map(span),
            [['2026-11-19T22:30:00', '2026-11-20T00:30:00'], ['2026-11-20T19:00:00', '2026-11-20T20:00:00']],
            '周五既承接前一晚的尾段，也有当天自己的日常安排');
        assert.deepEqual(friday.exam.windows, [], '考试停排没有被日常安排覆盖');
    });

    // ---- 3. 继承、独立与关闭，以及旧噪音安排的标记 -----------------------------

    await t.test('七年级继承、八年级独立、九年级关闭，旧噪音不冒充新设置', async () => {
        const c73 = await classroom(f, g7, '初一（3）班', 'G73');
        await prisma.npepStudySetting.create({data: {schoolId: f.school.id, termId: f.term.id, targetType: 'CLASS',
            targetId: c73.id, revision: 1, policy: {mode: 'Inherit', settings: null}, updatedBy: f.account.id}});

        const g8 = await grade(f, '八年级', 3);
        const c81 = await classroom(f, g8, '初二（1）班', 'G81');
        data((await save(f, {termId: f.term.id, targetType: 'GRADE', targetId: g8.id, expectedRevision: 0,
            policy: {mode: 'Disabled', settings: null}})).response, '八年级关闭');
        data((await save(f, {termId: f.term.id, targetType: 'CLASS', targetId: c81.id, expectedRevision: 0,
            policy: override({rules: [FRIDAY_EVENING]})})).response, '初二一班自带规则');

        const g9 = await grade(f, '九年级', 4);
        const c91 = await classroom(f, g9, '初三（1）班', 'G91');
        data((await save(f, {termId: f.term.id, targetType: 'GRADE', targetId: g9.id, expectedRevision: 0,
            policy: {mode: 'Disabled', settings: null}})).response, '九年级关闭');
        // 旧噪音规则还在库里：它是历史事实，但不能让「关闭」回退成有安排。
        await prisma.npepNoiseSchedulePolicy.create({data: {schoolId: f.school.id, termId: f.term.id,
            targetType: 'CLASS', targetId: c91.id, revision: 1,
            policy: {mode: 'Override', rules: [{days: [1], start: '18:00', end: '19:00'}]},
            updatedBy: f.account.id}});

        const seven = await calendar(f, g7, '2026-11-16', 7);
        const byClass = id => seven.classes.find(row => row.classId === id);
        assert.equal(byClass(c71.id).source, 'Grade');
        assert.equal(byClass(c72.id).source, 'Grade');
        assert.equal(byClass(c73.id).source, 'Grade', '显式 Inherit 仍然继承年级');
        assert.equal(byClass(c73.id).localMode, 'Inherit');

        const eight = await calendar(f, g8, '2026-11-16', 7);
        assert.equal(eight.classes[0].classId, c81.id);
        assert.equal(eight.classes[0].source, 'Class', '班级独立设置盖过年级关闭');
        assert.equal(eight.classes[0].localMode, 'Override');
        assert.deepEqual(cell(eight, c81.id, '2026-11-20').daily.windows.map(span),
            [['2026-11-20T19:00:00', '2026-11-20T20:00:00']]);

        const nine = await calendar(f, g9, '2026-11-16', 7);
        assert.equal(nine.classes[0].classId, c91.id);
        assert.equal(nine.classes[0].source, 'Disabled');
        assert.deepEqual(nine.classes[0].dates.flatMap(entry => entry.daily.windows), [],
            '关闭的年级不许回退到旧噪音规则');
        assert.equal(nine.classes[0].legacyNoise, false, '关闭不是「旧噪音安排」，不该标成需要迁移');
    });

    await t.test('只有旧噪音安排的班标记为 None 且带 legacyNoise', async () => {
        const g10 = await grade(f, '十年级', 5);
        const c101 = await classroom(f, g10, '高一（1）班', 'G101');
        await prisma.npepNoiseSchedulePolicy.create({data: {schoolId: f.school.id, termId: f.term.id,
            targetType: 'GRADE', targetId: g10.id, revision: 1,
            policy: {mode: 'Override', rules: [{days: [2], start: '19:00', end: '20:30'}]},
            updatedBy: f.account.id}});
        const page = await calendar(f, g10, '2026-11-16', 3);
        assert.equal(page.classes[0].classId, c101.id);
        assert.equal(page.classes[0].source, 'None', '没有新的自习设置就是 None，不能按旧噪音冒充');
        assert.equal(page.classes[0].legacyNoise, true, '旧噪音安排要显式标出来');
        assert.deepEqual(cell(page, c101.id, '2026-11-17').daily.windows.map(span),
            [['2026-11-17T19:00:00', '2026-11-17T20:30:00']], '旧规则按周二 19:00 显示，供迁移时对照');
        assert.deepEqual(cell(page, c101.id, '2026-11-16').daily.windows, []);
    });

    await t.test('班级改回继承年级后，旧噪音回退重新出现', async () => {
        const g14 = await grade(f, '十四年级', 5);
        const c141 = await classroom(f, g14, '补录（1）班', 'G141');
        // 旧噪音留在库里：年级只有旧规则、没有新的自习设置。
        await prisma.npepNoiseSchedulePolicy.create({data: {schoolId: f.school.id, termId: f.term.id,
            targetType: 'GRADE', targetId: g14.id, revision: 1,
            policy: {mode: 'Override', rules: [{days: [3], start: '18:00', end: '19:00'}]},
            updatedBy: f.account.id}});

        const plain = await calendar(f, g14, '2026-11-16', 3);
        assert.equal(plain.classes[0].source, 'None');
        assert.equal(plain.classes[0].legacyNoise, true);
        assert.deepEqual(cell(plain, c141.id, '2026-11-18').daily.windows.map(span),
            [['2026-11-18T18:00:00', '2026-11-18T19:00:00']], '还没有新设置时，旧噪音按迁移期事实显示');

        const replaced = await save(f, {termId: f.term.id, targetType: 'CLASS', targetId: c141.id, expectedRevision: 0,
            policy: override({rules: [FRIDAY_EVENING]})});
        data(replaced.response, '班级自带规则');
        const replacedItem = replaced.preview.items.find(row => row.classId === c141.id);
        assert.deepEqual([replacedItem.legacyNoiseBefore, replacedItem.legacyNoiseAfter,
            replacedItem.legacyNoiseReplaced], [true, false, true], '用新规则顶掉旧噪音时，预览要说明替换了哪份旧安排');

        const covered = await calendar(f, g14, '2026-11-16', 7);
        assert.equal(covered.classes[0].source, 'Class');
        assert.equal(covered.classes[0].legacyNoise, false, '已经设了新规则，就不能再标成旧噪音');
        assert.deepEqual(cell(covered, c141.id, '2026-11-18').daily.windows, [], '被顶掉的旧规则不再显示');

        const reverted = await save(f, {termId: f.term.id, targetType: 'CLASS', targetId: c141.id, expectedRevision: 1,
            policy: {mode: 'Inherit', settings: null}});
        data(reverted.response, '改回继承');
        const revertedItem = reverted.preview.items.find(row => row.classId === c141.id);
        assert.deepEqual([revertedItem.legacyNoiseBefore, revertedItem.legacyNoiseAfter], [false, true],
            '改回继承后，旧噪音回退又要重新标出来');

        const inherited = await calendar(f, g14, '2026-11-16', 7);
        assert.equal(inherited.classes[0].source, 'None');
        assert.equal(inherited.classes[0].localMode, 'Inherit');
        assert.equal(inherited.classes[0].legacyNoise, true, '回退到继承后，旧噪音安排重新可见');
        assert.deepEqual(cell(inherited, c141.id, '2026-11-18').daily.windows.map(span),
            [['2026-11-18T18:00:00', '2026-11-18T19:00:00']], '回退后看到的仍是原来那份旧规则');
    });

    // ---- 4. 保存、回执与并发 ---------------------------------------------------

    await t.test('保存回执按请求编号可读，同账号重试幂等、改内容冲突', async () => {
        const g11 = await grade(f, '十一年级', 6);
        const c111 = await classroom(f, g11, '高二（1）班', 'G111');
        const body = {termId: f.term.id, targetType: 'CLASS', targetId: c111.id, expectedRevision: 0,
            policy: override({rules: [FRIDAY_EVENING]})};
        const {response, requestId} = await save(f, body);
        const saved = data(response, '保存');
        assert.equal(saved.revision, 1);

        const receipt = data(await request('0.10', `${studyPath(f)}/requests/${requestId}`, {auth: f.admin}), '回执');
        assert.equal(receipt.revision, 1);
        assert.equal(receipt.targetId, c111.id);
        assert.equal(receipt.policy.mode, 'Override', '回执要原样给出当初保存的策略');

        const replay = data(await request('0.10', studyPath(f), {auth: f.admin, body: {...body, requestId,
            expectedPreviewFingerprint: saved.previewFingerprint}}), '重试');
        assert.deepEqual(replay, saved, '同账号重试返回同一份回执');

        const mutated = {...body, requestId, policy: override({rules: [FRIDAY_EVENING]})};
        mutated.policy.settings.homework.rotationSeconds = 90;
        failure(await request('0.10', studyPath(f), {auth: f.admin, body: {...mutated,
            expectedPreviewFingerprint: saved.previewFingerprint}}), 409, '改内容重试', 'IDEMPOTENCY_CONFLICT');

        failure(await request('0.10', `${studyPath(f)}/requests/${randomUUID()}`, {auth: f.admin}),
            404, '不存在的回执', 'STUDY_REQUEST_NOT_FOUND');
    });

    await t.test('跨校与无权限的账号读不到回执', async () => {
        const other = await fixture(`STUDY-OTHER-${randomUUID()}`);
        const g12 = await grade(f, '十二年级', 7);
        const c121 = await classroom(f, g12, '高三（1）班', 'G121');
        const {requestId} = await save(f, {termId: f.term.id, targetType: 'CLASS', targetId: c121.id,
            expectedRevision: 0, policy: override({rules: [FRIDAY_EVENING]})});
        failure(await request('0.10', `${studyPath(f)}/requests/${requestId}`, {auth: other.admin}),
            403, '他校管理员读本校回执', 'SCHOOL_ADMIN_REQUIRED');
        failure(await request('0.10', `${studyPath(other)}/requests/${requestId}`, {auth: other.admin}),
            404, '在自己学校查别校回执', 'STUDY_REQUEST_NOT_FOUND');
        failure(await request('0.10', `${studyPath(f)}/requests/${requestId}`),
            401, '没有令牌', 'AUTH_INVALID');
    });

    await t.test('两个班同时保存时，旧预览仍须复核，重新确认后互不覆盖', async () => {
        const g13 = await grade(f, '十三年级', 8);
        const [a, b] = await Promise.all([
            classroom(f, g13, '补习（1）班', 'G131'), classroom(f, g13, '补习（2）班', 'G132')]);
        const drafts = [[a, FRIDAY_EVENING], [b, THURSDAY_NIGHT]].map(([room, rule]) => ({
            termId: f.term.id, targetType: 'CLASS', targetId: room.id, expectedRevision: 0,
            policy: override({rules: [rule]}), requestId: randomUUID()}));
        const previews = await Promise.all(drafts.map(async body => data(await request('0.10', `${studyPath(f)}/preview`,
            {auth: f.admin, body}), '并发预览')));
        const responses = await Promise.all(drafts.map((body, index) => request('0.10', studyPath(f),
            {auth: f.admin, body: {...body, expectedPreviewFingerprint: previews[index].previewFingerprint}})));
        const staleIndex = responses.findIndex(response => response.status === 409);
        assert.ok(staleIndex >= 0);
        assert.equal(data(responses[1 - staleIndex], '先保存的班').revision, 1);
        failure(responses[staleIndex], 409, '另一个班需重新核对', 'STUDY_PREVIEW_CHANGED');
        assert.equal(await prisma.npepStudySetting.count({where: {schoolId: f.school.id, termId: f.term.id,
            targetType: 'CLASS', targetId: drafts[staleIndex].targetId}}), 0);
        const reviewed = await save(f, drafts[staleIndex]);
        assert.equal(data(reviewed.response, '复核后保存另一班').revision, 1);
        const page = await calendar(f, g13, '2026-11-16', 7);
        const one = page.classes.find(row => row.classId === a.id);
        const two = page.classes.find(row => row.classId === b.id);
        assert.equal(one.source, 'Class');
        assert.equal(two.source, 'Class');
        assert.deepEqual(one.dates.find(entry => entry.date === '2026-11-20').daily.windows.map(span),
            [['2026-11-20T19:00:00', '2026-11-20T20:00:00']]);
        assert.deepEqual(two.dates.find(entry => entry.date === '2026-11-19').daily.windows.map(span),
            [['2026-11-19T22:30:00', '2026-11-20T00:30:00']]);
    });

    // ---- 5. 座位图：绑定列表、下载/应用证据与回执 -----------------------------

    const seat = await fixture(`SEAT-${randomUUID()}`);
    const seatGrade = await grade(seat, '座位年级', 1);
    const seatClass = await classroom(seat, seatGrade, '座位（1）班', 'SEAT1');
    const seatBinding = await binding(seat, seatClass, '前屏');
    const rearBinding = await binding(seat, seatClass, '后屏');
    const seatDevice = await device(seat, seatBinding, seatClass, '大屏一');
    const seatPath = `/schools/${seat.school.id}/seating`;
    const seatQuery = `?termId=${seat.term.id}&classId=${seatClass.id}`;

    await t.test('座位图发布一版，列表给出每块屏的绑定与配对设备', async () => {
        const requestId = randomUUID();
        const published = data(await request('0.14', seatPath, {auth: seat.admin, body: {requestId,
            termId: seat.term.id, classId: seatClass.id, expectedRevision: 0, action: 'image',
            image: png().toString('base64')}}), '发布座位图');
        assert.equal(published.revision, 1);
        assert.match(published.hash, /^[0-9a-f]{64}$/);

        await prisma.npepSeatingReceipt.create({data: {deviceId: seatDevice.id, schoolId: seat.school.id,
            termId: seat.term.id, classId: seatClass.id, data: {revision: 1, appliedHash: published.hash,
                visible: true, renderAgeMs: 4000, receivedAt: new Date(Date.now() - 5000).toISOString(),
                downloadedVersion: published.hash, downloadedReceivedAt: new Date(Date.now() - 60000).toISOString(),
                downloaded: {revision: 1, hash: published.hash}}}});

        const page = data(await request('0.14', seatPath + seatQuery, {auth: seat.admin}), '座位列表');
        assert.equal(page.current.revision, 1);
        const bindings = new Map(page.bindings.map(row => [row.bindingId, row]));
        assert.equal(page.bindings.length, 2);
        assert.deepEqual([bindings.get(seatBinding.id).name, bindings.get(seatBinding.id).deviceId],
            ['前屏', seatDevice.id], '绑定 ID 用当前真实匹配的配对设备');
        assert.deepEqual([bindings.get(rearBinding.id).name, bindings.get(rearBinding.id).deviceId],
            ['后屏', null], '没有配对设备的大屏就是 null');

        const row = page.receipts.find(item => item.deviceId === seatDevice.id);
        assert.equal(row.bindingId, seatBinding.id, '回执要指明属于哪块屏');
        assert.ok(row.observationAgeMs >= 4000 && row.observationAgeMs < 120000, '观测年龄按回执时间算');
        assert.ok(row.downloadedAgeMs >= 60000, '下载年龄单列，不拿观测时间冒充');
        assert.equal(row.downloaded, false, '没有 15 秒内的下载证据（这里下载是 60 秒前），就不能算下载到位');
        assert.equal(row.current, true, '应用证据对得上当前版本');
        assert.equal(row.visible, true, '可见性是设备自己报的，照实给出');
    });

    await t.test('下载、应用、可见分开：旧图不宣称新图已应用', async () => {
        const page = data(await request('0.14', seatPath + seatQuery, {auth: seat.admin}), '座位列表');
        const current = page.current;
        await prisma.npepSeatingReceipt.update({where: {deviceId: seatDevice.id}, data: {data: {
            revision: current.revision, appliedHash: current.hash, visible: false, renderAgeMs: 900,
            receivedAt: new Date().toISOString(),
            downloadedVersion: current.hash, downloadedReceivedAt: new Date().toISOString(),
            downloaded: {revision: current.revision - 1, hash: null}}}});
        const after = data(await request('0.14', seatPath + seatQuery, {auth: seat.admin}), '座位列表');
        const row = after.receipts.find(item => item.deviceId === seatDevice.id);
        assert.equal(row.downloaded, false, '下载版本对不上当前策略，不能算下载完成');
        assert.equal(row.downloadedAgeMs < 15000, true);
        assert.equal(row.visible, false);
        assert.equal(row.downloadedAt !== null, true, '下载时间照实给出，即使还不算完成');
    });

    await t.test('座位回执按请求编号只读，跨校读不到', async () => {
        const requestId = randomUUID();
        data(await request('0.14', seatPath, {auth: seat.admin, body: {requestId, termId: seat.term.id,
            classId: seatClass.id, expectedRevision: 1, action: 'image', image: png().toString('base64')}}), '再发布');
        const receipt = data(await request('0.14', `${seatPath}/requests/${requestId}${seatQuery}`,
            {auth: seat.admin}), '座位回执');
        assert.equal(receipt.revision, 2);
        failure(await request('0.14', `${seatPath}/requests/${randomUUID()}${seatQuery}`, {auth: seat.admin}),
            404, '不存在的座位回执', 'SEATING_REQUEST_NOT_FOUND');
        const other = await fixture(`SEAT-OTHER-${randomUUID()}`);
        failure(await request('0.14', `${seatPath}/requests/${requestId}${seatQuery}`, {auth: other.admin}),
            403, '他校管理员读座位回执', 'SCHOOL_ADMIN_REQUIRED');
    });

    // ---- 6. 预览后切换启用学期：旧方案作废，已写回执仍是本人的 ---------------

    // 换学期会改这张学校的状态，所以单独开一个学校夹具，不动上面已跑过的用例。
    const late = await fixture(`STUDY-TERM-${randomUUID()}`);
    const lateGrade = await grade(late, '换学期年级', 1);
    const lateClass = await classroom(late, lateGrade, '换学期一班', 'T1A');
    const lateBody = {termId: late.term.id, targetType: 'CLASS', targetId: lateClass.id,
        expectedRevision: 0, policy: override({rules: [FRIDAY_EVENING]})};
    const settingsCount = async () => Number((await prisma.$queryRaw`SELECT count(*)::int AS "count"
        FROM "NpepStudySetting" WHERE "schoolId" = ${late.school.id}`)[0].count);
    const requestCount = async () => Number((await prisma.$queryRaw`SELECT count(*)::int AS "count"
        FROM "NpepStudySettingRequest" WHERE "schoolId" = ${late.school.id}`)[0].count);

    await t.test('预览后切换启用学期：旧学期保存 409 TERM_NOT_ACTIVE，不写入；已写回执仍只属于本人', async () => {
        const first = await save(late, lateBody);
        assert.equal(data(first.response, '旧学期保存').revision, 1);
        assert.equal(await settingsCount(), 1);
        assert.equal(await requestCount(), 1);

        // 新学期连同它自己的行政班一起建好，再在一个事务里把 ACTIVE 从旧学期挪过去。
        const nextTerm = await prisma.academicTerm.create({data: {schoolId: late.school.id, name: '新学期',
            academicYear: 2100, semester: 1, status: 'DRAFT'}});
        const nextGrade = await prisma.grade.create({data: {termId: nextTerm.id, code: 'N1', name: '换学期年级', sortOrder: 1}});
        const nextClass = await prisma.workspace.create({data: {termId: nextTerm.id, gradeId: nextGrade.id,
            name: '新学期一班', code: 'N1A', type: 'ADMIN_CLASS', isActive: true}});
        await prisma.$transaction(async tx => {
            await tx.academicTerm.update({where: {id: late.term.id}, data: {status: 'ARCHIVED'}});
            await tx.academicTerm.update({where: {id: nextTerm.id}, data: {status: 'ACTIVE'}});
        });

        // 旧学期连预览都进不去：catalog 只认当前启用学期。
        failure(await request('0.10', `${studyPath(late)}/preview`, {auth: late.admin,
            body: {...lateBody, requestId: randomUUID()}}), 409, '旧学期预览', 'TERM_NOT_ACTIVE');

        // 同一个旧方案换一个新请求编号再提交：学期门在指纹之前，一行都不能写。
        const staleRequestId = randomUUID();
        failure(await request('0.10', studyPath(late), {auth: late.admin, body: {...lateBody,
            requestId: staleRequestId, expectedPreviewFingerprint: first.preview.previewFingerprint}}),
        409, '旧学期保存', 'TERM_NOT_ACTIVE');
        assert.equal(await settingsCount(), 1, '旧学期保存没有新增设置行');
        assert.equal(await requestCount(), 1, '被拒的保存也不留请求回执');
        assert.equal((await prisma.$queryRaw`SELECT "requestId" FROM "NpepStudySettingRequest"
            WHERE "schoolId" = ${late.school.id} AND "requestId" = ${staleRequestId}::uuid`).length, 0);
        const [stored] = await prisma.$queryRaw`SELECT revision FROM "NpepStudySetting"
            WHERE "schoolId" = ${late.school.id} AND "termId" = ${late.term.id}
              AND "targetType" = 'CLASS' AND "targetId" = ${lateClass.id}`;
        assert.equal(stored.revision, 1, '旧学期已写入的设置原地不动');

        // 新学期自己照常可用，学期门按请求里的 termId 判，不是全局坏掉。
        const freshBody = {termId: nextTerm.id, targetType: 'CLASS', targetId: nextClass.id,
            expectedRevision: 0, policy: override({rules: [FRIDAY_EVENING]})};
        const fresh = data(await request('0.10', `${studyPath(late)}/preview`, {auth: late.admin,
            body: {...freshBody, requestId: randomUUID()}}), '新学期预览');
        assert.equal(fresh.items[0].before.source, 'None', '新学期从零开始，不继承旧学期设置');

        // 已写入的回执不受换学期影响：本人能读、也能按原编号重放同一份结果。
        const owner = data(await request('0.10', `${studyPath(late)}/requests/${first.requestId}`,
            {auth: late.admin}), '本人读旧学期回执');
        assert.equal(owner.revision, 1);
        const replay = data(await request('0.10', studyPath(late), {auth: late.admin, body: {...lateBody,
            requestId: first.requestId, expectedPreviewFingerprint: first.preview.previewFingerprint}}),
        '按原编号重放');
        assert.deepEqual(replay, owner, '同编号重放给出同一份回执，而不是重新预览');

        // 同校另一位管理员既读不到，也不能用同一个编号冒领。
        const colleague = await prisma.account.create({data: {provider: 'npep-test', providerId: randomUUID()}});
        await prisma.schoolMember.create({data: {schoolId: late.school.id, accountId: colleague.id, role: 'ADMIN'}});
        const colleagueSession = await prisma.accountSession.create({data: {id: randomUUID(), accountId: colleague.id,
            refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + HOUR)}});
        const colleagueToken = generateAccessToken(colleague, colleagueSession.id);
        failure(await request('0.10', `${studyPath(late)}/requests/${first.requestId}`, {auth: colleagueToken}),
            404, '同校另一位管理员读别人的回执', 'STUDY_REQUEST_NOT_FOUND');
        failure(await request('0.10', studyPath(late), {auth: colleagueToken, body: {...lateBody,
            requestId: first.requestId, expectedPreviewFingerprint: first.preview.previewFingerprint}}),
        409, '同校另一位管理员冒领同一编号', 'IDEMPOTENCY_CONFLICT');
        assert.equal(await settingsCount(), 1, '冒领也没有新增设置行');
    });
});
