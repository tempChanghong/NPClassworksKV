import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, randomBytes} from 'node:crypto';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {defaultStudySettings} from '../domain/npep/studySettings.js';

// 学校自习「展示与当天作业」的独立回归：真实 Express 路由 + 真实 PostgreSQL。
// 只覆盖 0.10 的只读展示（GET /study-settings/display）与它的输入——既有预览/保存接口。
// 需要 RUN_DATABASE_TESTS=true，且 DATABASE_URL 指向本机 npclassworks_test* 数据库，不连任何开发实例。

const enabled = process.env.RUN_DATABASE_TESTS === 'true';
const HOUR = 3600000;

// 固定日历，不读系统时钟。
const DAY = '2026-11-19';
const NEXT_DAY = '2026-11-20';

function settingsOf({homework = {}, rules = []} = {}) {
    const settings = defaultStudySettings();
    settings.schedule = {timeZone: 'Asia/Shanghai', effectiveFrom: '2026-09-01', effectiveTo: null,
        rules: structuredClone(rules), exceptions: []};
    settings.examSchedule = {timeZone: 'Asia/Shanghai', effectiveFrom: '2026-09-01', effectiveTo: null,
        rules: [], exceptions: []};
    settings.homework = {enabled: true, sourceMode: 'OwnClass', sourceClassIds: [], rotationSeconds: 60, ...homework};
    return settings;
}

test('学校自习展示与当天作业：双投递按发布去重、可见范围、展示独立与回执',
    {skip: enabled ? false : '需要 RUN_DATABASE_TESTS=true 与隔离数据库（DATABASE_URL 指向本机 npclassworks_test*）', timeout: 300000}, async t => {
    const url = new URL(process.env.DATABASE_URL);
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), '隔离数据库必须在本机');
    assert.match(url.pathname, /^\/npclassworks_test/, '必须使用专用的 npclassworks_test* 数据库，不得连开发库');

    const [{prisma}, {default: express}, {createNpepRouter}, {generateAccessToken},
        {readDeployment}, {activateDeployment}] = await Promise.all([
        import('../utils/prisma.js'), import('express'), import('../routes/v2/npep.js'),
        import('../utils/tokenManager.js'), import('../domain/npep/deployment.js'), import('../scripts/npep-deployment.js'),
    ]);

    const directory = await mkdtemp(join(tmpdir(), 'npep-study-display-'));
    const gateFile = join(directory, 'deployment.json');
    const existing = await prisma.npepDeployment.findUnique({where: {id: 'current'}});
    const identity = existing ? {serverInstanceId: existing.serverInstanceId, deploymentEpoch: existing.deploymentEpoch}
        : {serverInstanceId: randomUUID(), deploymentEpoch: randomUUID()};
    await writeFile(gateFile, JSON.stringify({enabled: existing !== null, ...identity}));
    if (!existing) await activateDeployment(prisma, gateFile);
    const deployment = () => readDeployment({NPEP_ENABLED: 'true', NPEP_DEPLOYMENT_FILE: gateFile});

    const app = express();
    app.use('/api/v2/npep', createNpepRouter({deployment, rateLimits: false}));
    const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    const origin = `http://127.0.0.1:${server.address().port}/api/v2/npep`;
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); });

    async function request(path, {auth, body} = {}) {
        const method = body === undefined ? 'GET' : 'POST';
        const requestId = body?.requestId ?? randomUUID();
        const response = await fetch(origin + path, {method, signal: AbortSignal.timeout(20000),
            headers: {'Content-Type': 'application/json', 'X-NPEP-Version': '0.10', 'X-Request-Id': requestId,
                ...(auth ? {Authorization: `Bearer ${auth}`} : {})},
            ...(method === 'POST' ? {body: JSON.stringify(body)} : {})});
        const result = await response.json();
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(result.protocolVersion, '0.10');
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

    async function school() {
        const row = await prisma.school.create({data: {code: `STUDY-DISPLAY-${randomUUID()}`, name: '自习展示回归'}});
        const account = await prisma.account.create({data: {provider: 'npep-test', providerId: randomUUID()}});
        await prisma.schoolMember.create({data: {schoolId: row.id, accountId: account.id, role: 'ADMIN'}});
        const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: account.id,
            refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + HOUR)}});
        const term = await prisma.academicTerm.create({data: {schoolId: row.id, name: '本学期', academicYear: 2099,
            semester: 1, status: 'ACTIVE'}});
        return {row, account, term, admin: generateAccessToken(account, session.id)};
    }
    async function extraAdmin(f) {
        const account = await prisma.account.create({data: {provider: 'npep-test', providerId: randomUUID()}});
        await prisma.schoolMember.create({data: {schoolId: f.row.id, accountId: account.id, role: 'ADMIN'}});
        const session = await prisma.accountSession.create({data: {id: randomUUID(), accountId: account.id,
            refreshTokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + HOUR)}});
        return generateAccessToken(account, session.id);
    }
    const grade = (f, name, sortOrder) => prisma.grade.create({data: {termId: f.term.id, code: name, name, sortOrder}});
    const classroom = (f, gradeRow, name, code) => prisma.workspace.create({data: {termId: f.term.id,
        gradeId: gradeRow.id, name, code, type: 'ADMIN_CLASS', isActive: true}});
    const subject = (f, name, code) => prisma.subject.create({data: {schoolId: f.row.id, name, code}});
    const courseGroup = (f, gradeRow, subjectRow, room, name, code) => prisma.workspace.create({data: {
        termId: f.term.id, gradeId: gradeRow.id, subjectId: subjectRow.id, name, code, type: 'COURSE_GROUP', isActive: true,
        sourceClasses: {create: [{administrativeClassId: room.id}]}}});
    const walkingRule = (f, room, subjectRow) => prisma.administrativeClassSubject.create({data: {
        administrativeClassId: room.id, subjectId: subjectRow.id, deliveryMode: 'COURSE_GROUP', isCompulsory: false}});
    const assignment = (f, {title, content = '', subjectId = null, boardDate = DAY, status = 'PUBLISHED',
        publishAt = new Date(Date.now() - HOUR), expiresAt = null, targets = []}) => prisma.publication.create({data: {id: randomUUID(),
        type: 'ASSIGNMENT', status, title, content, subjectId,
        boardDate: boardDate ? new Date(`${boardDate}T00:00:00Z`) : null, publishAt, expiresAt, revision: 1,
        targets: {create: targets.map(workspaceId => ({workspaceId}))}}});

    const base = f => `/schools/${f.row.id}/study-settings`;
    const displayPath = (f, classId, date = DAY, termId = f.term.id) =>
        `${base(f)}/display?${new URLSearchParams({termId, classId, date})}`;
    const display = async (f, classId, {date = DAY, auth} = {}) =>
        data(await request(displayPath(f, classId, date), {auth: auth ?? f.admin}), `展示 ${classId}`);
    const write = (f, targetType, targetId, expectedRevision, policy, extra = {}) => ({requestId: randomUUID(),
        termId: f.term.id, targetType, targetId, expectedRevision, policy, ...extra});
    async function save(f, body) {
        const preview = data(await request(`${base(f)}/preview`, {auth: f.admin, body}), '预览');
        const {previewDate, displayClassId, ...writeBody} = body;
        const saved = data(await request(base(f), {auth: f.admin, body: {...writeBody,
            expectedPreviewFingerprint: preview.previewFingerprint}}), '保存');
        // 预览与保存共用同一个请求编号（写接口要求 requestId 幂等），回执按它查。
        return {preview, saved, requestId: body.requestId};
    }

    const f = await school();
    // 同校八班；C1 的物理按走班上课，所以「物理 A1」既是 C1 的来源，也能被单独投递。
    const g = await grade(f, '高一', 1);
    const rooms = await Promise.all(Array.from({length: 8}, (_, index) =>
        classroom(f, g, `高一（${index + 1}）班`, `D${String(index + 1).padStart(2, '0')}`)));
    const [c1, c2, c3, c4] = rooms;
    const physics = await subject(f, '物理', 'PHY');
    const a1 = await courseGroup(f, g, physics, c1, '物理 A1', 'PHY-A1');
    await walkingRule(f, c1, physics);

    // 年级先给全校八个班开作业（本班来源），C1 再单独收窄为「只含本班 + 走班组」。
    const gradeHomework = {enabled: true, sourceMode: 'OwnClass', sourceClassIds: [], rotationSeconds: 60};
    await save(f, write(f, 'GRADE', g.id, 0, {mode: 'Override', settings: settingsOf({homework: gradeHomework})}));
    const classHomework = {enabled: true, sourceMode: 'SelectedClasses', sourceClassIds: [c1.id], rotationSeconds: 60};
    const classSaved = await save(f, write(f, 'CLASS', c1.id, 0,
        {mode: 'Override', settings: settingsOf({homework: classHomework})}));

    const both = await assignment(f, {title: '物理：受力分析', content: '课本 32 页 1—3 题', subjectId: physics.id,
        targets: [c1.id, a1.id]});
    const groupOnly = await assignment(f, {title: '物理 A1 单独布置', content: '只投给走班组', subjectId: physics.id,
        targets: [a1.id]});
    const otherClass = await assignment(f, {title: '数学：习题', content: '练习册 12 页', targets: [c2.id]});
    const draft = await assignment(f, {title: '物理：草稿', content: '还没发布', subjectId: physics.id,
        targets: [c1.id], status: 'DRAFT'});
    const tomorrow = await assignment(f, {title: '物理：明天的作业', content: '明天才显示', subjectId: physics.id,
        targets: [c1.id], boardDate: NEXT_DAY});
    const future = await assignment(f, {title: '物理：还没到点', content: '到点才显示', subjectId: physics.id,
        targets: [c1.id], publishAt: new Date(Date.now() + HOUR)});

    const expired = await assignment(f, {title: '物理：已过可见期', content: '已过期', targets: [c1.id],
        expiresAt: new Date(Date.now() - HOUR / 2)});

    // ---- 1. 双投递：一条作业投给两个来源，只在展示里出现一次并带两个来源标签 ------------

    await t.test('双投递按发布 ID 去重，两个来源都出现在标签里', async () => {
        const page = await display(f, c1.id);
        assert.equal(page.state, 'Available');
        assert.equal(page.schoolId, f.row.id);
        assert.equal(page.termId, f.term.id);
        assert.equal(page.classId, c1.id);
        assert.equal(page.date, DAY);
        assert.equal(page.source, 'Class', '本班有独立设置，来源应是 Class');
        assert.ok(page.presentation && typeof page.presentation === 'object', '展示设置要原样带回');
        assert.equal(page.homework.sourceMode, 'SelectedClasses');
        assert.ok(!('reason' in page), '正常展示不带 reason');

        const ids = page.items.map(item => item.id);
        assert.equal(new Set(ids).size, ids.length, '同一份发布只能出现一次，不能按目标重复');
        const row = page.items.find(item => item.id === both.id);
        assert.ok(row, '投给本班与走班组的作业要出现');
        assert.equal(row.subject, '物理');
        assert.equal(row.title, '物理：受力分析');
        assert.match(row.content, /课本 32 页/);
        assert.deepEqual(row.sources.map(source => source.id).sort(), [c1.id, a1.id].sort(),
            '两个来源都要列出来，供大屏并排显示两个标签');
        assert.ok(row.sources.every(source => typeof source.name === 'string' && source.name.length), '标签要有名字');
        assert.deepEqual(page.sources.map(source => source.id).sort(), [c1.id, a1.id].sort(),
            '来源集合是本班 + 物理 A1');
        assert.equal(page.sources.find(source => source.id === a1.id).type, 'COURSE_GROUP');
    });

    // ---- 2. 可见范围：异班、草稿、次日、未到点都不出现 ------------------------------

    await t.test('异班、草稿、次日与未到点的作业都不可见；只投走班组的仍可见', async () => {
        const page = await display(f, c1.id);
        const ids = page.items.map(item => item.id);
        assert.ok(!ids.includes(otherClass.id), '别的班的作业不该出现在本班展示');
        assert.ok(!ids.includes(draft.id), '草稿不能出现在展示里');
        assert.ok(!ids.includes(tomorrow.id), 'boardDate 是次日的作业不该出现在今天');
        assert.ok(!ids.includes(future.id), 'publishAt 未来的作业不该提前出现');
        assert.ok(!ids.includes(expired.id), '过了 expiresAt 的作业不该出现在教室展示');
        const only = page.items.find(item => item.id === groupOnly.id);
        assert.ok(only, '只投给走班组的作业，本班大屏仍应看到');
        assert.deepEqual(only.sources.map(source => source.id), [a1.id], '只投给走班组时只有走班组标签');

        const tomorrowPage = await display(f, c1.id, {date: NEXT_DAY});
        assert.ok(tomorrowPage.items.some(item => item.id === tomorrow.id), '到了 boardDate 才出现');
        assert.ok(!tomorrowPage.items.some(item => item.id === both.id), '昨天 boardDate 的作业不在次日重复');
        assert.equal(tomorrowPage.state, 'Available');

        const c2Page = await display(f, c2.id);
        assert.ok(c2Page.items.some(item => item.id === otherClass.id), '作业在自己的班可见');
        assert.ok(!c2Page.items.some(item => item.id === both.id), '投给 C1/A1 的作业不该出现在 C2');
        assert.equal(c2Page.source, 'Grade', 'C2 没有独立设置，来源应是继承的年级');

        const c4Page = await display(f, c4.id);
        assert.equal(c4Page.state, 'Empty', '开了作业但当天没有内容时是 Empty');
        assert.deepEqual(c4Page.items, []);
    });

    // ---- 3. 展示编辑：展示样式可改，夹带非展示设置被拒；作业来源当前算展示范围 ---------

    await t.test('展示编辑只收展示字段；夹带照片设置被拒，保存后展示随之变化', async () => {
        const current = data(await request(base(f), {auth: f.admin}), '读设置');
        const revision = current.settings.find(setting => setting.targetId === c1.id).revision;
        assert.equal(revision, classSaved.saved.revision);

        const body = write(f, 'CLASS', c1.id, revision,
            {mode: 'Override', settings: settingsOf({homework: classHomework})},
            {displayEdit: {makeIndependent: false}, previewDate: DAY, displayClassId: c1.id});
        const preview = data(await request(`${base(f)}/preview`, {auth: f.admin, body}), '展示预览');
        assert.equal(preview.display?.state, 'Available', '预览要附上本班的展示结果');
        assert.equal(preview.display.classId, c1.id);
        assert.equal(preview.display.date, DAY);

        const restyled = structuredClone(body);
        restyled.requestId = randomUUID();
        restyled.policy.settings.presentation.noiseDisplay = 'StatusDbfs';
        const styled = data(await request(`${base(f)}/preview`, {auth: f.admin, body: restyled}), '切换展示样式预览');
        assert.equal(styled.display.presentation.noiseDisplay, 'StatusDbfs');
        assert.equal(styled.display.state, 'Available', '切换展示样式不该影响当天作业');

        // 夹带非展示设置：照片保留天数属于保护字段，展示编辑不能顺带改。
        const smuggled = structuredClone(body);
        smuggled.requestId = randomUUID();
        smuggled.policy.settings.photos.retentionDays = 7;
        failure(await request(`${base(f)}/preview`, {auth: f.admin, body: smuggled}), 409,
            '展示编辑夹带照片设置', 'STUDY_DISPLAY_BASE_CHANGED');

        // 管理员可以明确更换行政班来源。下面另验预览后意外变动的走班来源。
        const swapped = structuredClone(body);
        swapped.requestId = randomUUID();
        swapped.policy.settings.homework.sourceClassIds = [c2.id];
        const swappedPreview = data(await request(`${base(f)}/preview`, {auth: f.admin, body: swapped}),
            '预览管理员选择的新作业来源');
        assert.deepEqual(swappedPreview.display.homework.sourceClassIds, [c2.id]);
        assert.deepEqual(swappedPreview.display.items.map(item => item.id), [otherClass.id],
            '换来源后展示按新来源取作业');

        // 保存展示字段：不带 previewDate / displayClassId（写接口只收严格结构）。
        const {previewDate, displayClassId, ...writeBody} = restyled;
        void previewDate; void displayClassId;
        const savedDisplay = data(await request(base(f), {auth: f.admin, body: {...writeBody,
            expectedPreviewFingerprint: styled.previewFingerprint}}), '保存展示字段');
        assert.equal(savedDisplay.revision, revision + 1);
        const after = await display(f, c1.id);
        assert.equal(after.presentation.noiseDisplay, 'StatusDbfs');
        assert.equal(after.state, 'Available', '只改展示字段不该影响当天作业');
    });

    await t.test('预览后来源走班等量替换，旧预览零写入且只能重新核对', async () => {
        const current = data(await request(base(f), {auth: f.admin}), '读当前策略');
        const row = current.settings.find(setting => setting.targetId === c1.id);
        const policy = structuredClone(row.policy);
        policy.settings.homework.rotationSeconds = 30;
        const body = write(f, 'CLASS', c1.id, row.revision, policy, {displayEdit: {makeIndependent: false}});
        const before = data(await request(`${base(f)}/preview`, {auth: f.admin,
            body: {...body, previewDate: DAY, displayClassId: c1.id}}), '核对原 A1');
        assert.deepEqual(before.display.sources.map(source => source.id).sort(), [c1.id, a1.id].sort());

        const a2 = await courseGroup(f, g, physics, c2, '物理 A2', 'PHY-A2');
        await prisma.$transaction([
            prisma.workspaceSourceClass.deleteMany({where: {workspaceId: a1.id, administrativeClassId: c1.id}}),
            prisma.workspaceSourceClass.create({data: {workspaceId: a2.id, administrativeClassId: c1.id}}),
        ]);
        try {
            failure(await request(base(f), {auth: f.admin, body: {...body, expectedPreviewFingerprint: before.previewFingerprint}}),
                409, '原人数不变但绑定的走班不同', 'STUDY_PREVIEW_CHANGED');
            failure(await request(`${base(f)}/requests/${body.requestId}`, {auth: f.admin}), 404, '无旧请求回执', 'STUDY_REQUEST_NOT_FOUND');
            const after = data(await request(base(f), {auth: f.admin}), '再读策略');
            assert.deepEqual(after.settings.find(setting => setting.targetId === c1.id), row);
            const rechecked = data(await request(`${base(f)}/preview`, {auth: f.admin,
                body: {...body, previewDate: DAY, displayClassId: c1.id}}), '重新核对 A2');
            assert.deepEqual(rechecked.display.sources.map(source => source.id).sort(), [c1.id, a2.id].sort());
            assert.notEqual(rechecked.previewFingerprint, before.previewFingerprint);
        } finally {
            await prisma.$transaction([
                prisma.workspace.delete({where: {id: a2.id}}),
                prisma.workspaceSourceClass.create({data: {workspaceId: a1.id, administrativeClassId: c1.id}}),
            ]);
        }
    });

    // ---- 4. 继承的班与独立的班：声明必须与事实一致 --------------------------------

    await t.test('继承班只能先独立；独立后再声明独立会被拒', async () => {
        const gradeSettings = {mode: 'Override', settings: settingsOf({homework: gradeHomework})};
        const inherited = write(f, 'CLASS', c3.id, 0, gradeSettings,
            {displayEdit: {makeIndependent: false}, previewDate: DAY, displayClassId: c3.id});
        assert.equal((await display(f, c3.id)).source, 'Grade');
        failure(await request(`${base(f)}/preview`, {auth: f.admin, body: inherited}), 409,
            '继承班声明独立', 'STUDY_DISPLAY_INHERITANCE_CHANGED');

        const independent = {...inherited, requestId: randomUUID(), displayEdit: {makeIndependent: true, expectedGradeId: g.id, expectedGradeRevision: 1}};
        const preview = data(await request(`${base(f)}/preview`, {auth: f.admin, body: independent}), '独立预览');
        assert.equal(preview.display.source, 'Class');

        const {previewDate, displayClassId, ...writeBody} = independent;
        void previewDate; void displayClassId;
        data(await request(base(f), {auth: f.admin, body: {...writeBody,
            expectedPreviewFingerprint: preview.previewFingerprint}}), '保存独立设置');
        assert.equal((await display(f, c3.id)).source, 'Class');

        // 现在这个班已经是独立设置，再声明 makeIndependent=true 就与事实不符。
        const again = {...independent, requestId: randomUUID(), expectedRevision: 1};
        failure(await request(`${base(f)}/preview`, {auth: f.admin, body: again}), 409,
            '独立后再声明独立', 'STUDY_DISPLAY_INHERITANCE_CHANGED');
    });

    await t.test('继承班首次预览与提交都锁定所看年级及版本', async () => {
        const room = rooms[4];
        const original = {mode: 'Override', settings: settingsOf({homework: {...gradeHomework, rotationSeconds: 30}})};
        const displayEdit = {makeIndependent: true, expectedGradeId: g.id, expectedGradeRevision: 1};
        const edit = write(f, 'CLASS', room.id, 0, original, {displayEdit});
        const preview = async body => request(`${base(f)}/preview`, {auth: f.admin, body: {...body, previewDate: DAY, displayClassId: room.id}});
        const other = {...f, admin: await extraAdmin(f)};
        const applyGrade = (version, source) => save(other, write(f, 'GRADE', g.id, version, {mode: 'Override',
            settings: settingsOf({homework: {...gradeHomework, sourceMode: 'SelectedClasses', sourceClassIds: [source.id]}})}));
        await applyGrade(1, c2);
        failure(await preview(edit), 409, '首次预览前继承来源已变', 'STUDY_DISPLAY_BASE_CHANGED');
        failure(await preview({...edit, displayEdit: {...displayEdit, expectedGradeRevision: 2, expectedGradeId: randomUUID()}}),
            409, '年级版本相同但 ID 不同', 'STUDY_DISPLAY_BASE_CHANGED');
        failure(await preview({...edit, displayEdit: {makeIndependent: true}}), 400, '首次独立缺继承基线', 'INVALID_REQUEST');
        const updated = structuredClone(edit);
        updated.policy.settings.homework = {...updated.policy.settings.homework, sourceMode: 'SelectedClasses', sourceClassIds: [c2.id]};
        updated.displayEdit.expectedGradeRevision = 2;
        const checked = data(await preview(updated), '新基线重新预览');
        assert.deepEqual([checked.display.homework.sourceClassIds, checked.display.homework.rotationSeconds], [[c2.id], 30]);
        await applyGrade(2, c4);
        failure(await request(base(f), {auth: f.admin, body: {...updated, expectedPreviewFingerprint: checked.previewFingerprint}}),
            409, '预览后继承来源再次变更', 'STUDY_DISPLAY_BASE_CHANGED');
        failure(await request(`${base(f)}/requests/${edit.requestId}`, {auth: f.admin}), 404, '无独立回执', 'STUDY_REQUEST_NOT_FOUND');
        assert.ok(!data(await request(base(f), {auth: f.admin}), '查班级策略').settings.some(row => row.targetId === room.id));
        const latest = await display(f, room.id);
        assert.deepEqual([latest.source, latest.homework.sourceClassIds, latest.homework.rotationSeconds], ['Grade', [c4.id], 60]);
    });

    // ---- 5. 回执与关闭作业 --------------------------------------------------------

    await t.test('保存结果只本人能读回；关掉作业后展示变成 Off', async () => {
        const other = await extraAdmin(f);
        const receiptPath = `${base(f)}/requests/${classSaved.requestId}`;
        const receipt = data(await request(receiptPath, {auth: f.admin}), '本人回执');
        assert.equal(receipt.revision, classSaved.saved.revision);
        assert.equal(receipt.policy.settings.homework.sourceMode, 'SelectedClasses');
        failure(await request(receiptPath, {auth: other}), 404, '他人回执', 'STUDY_REQUEST_NOT_FOUND');
        failure(await request(`${base(f)}/requests/${randomUUID()}`, {auth: f.admin}), 404,
            '不存在的回执', 'STUDY_REQUEST_NOT_FOUND');

        const current = data(await request(base(f), {auth: f.admin}), '读设置');
        const row = current.settings.find(setting => setting.targetId === c1.id);
        const off = write(f, 'CLASS', c1.id, row.revision, {mode: 'Override',
            settings: settingsOf({homework: {enabled: false, sourceMode: 'OwnClass', sourceClassIds: [], rotationSeconds: 60}})});
        await save(f, off);
        const offPage = await display(f, c1.id);
        assert.equal(offPage.state, 'Off');
        assert.deepEqual(offPage.items, [], '关掉作业后展示不再带内容');
    });

    await t.test('来源班停用后展示待核对；学期切换和管理员撤权禁止读取', async () => {
        const current = data(await request(base(f), {auth: f.admin}), '读当前策略');
        const row = current.settings.find(setting => setting.targetId === c3.id);
        const policy = structuredClone(row.policy);
        policy.settings.homework = {...policy.settings.homework, sourceMode: 'SelectedClasses', sourceClassIds: [c4.id]};
        await save(f, write(f, 'CLASS', c3.id, row.revision, policy, {displayEdit: {makeIndependent: false}}));
        await prisma.workspace.update({where: {id: c4.id}, data: {isActive: false}});
        const unavailable = await display(f, c3.id);
        assert.deepEqual([unavailable.state, unavailable.reason, unavailable.items], ['Unavailable', 'STUDY_SOURCE_UNAVAILABLE', []]);

        await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: 'ARCHIVED'}});
        try {
            failure(await request(displayPath(f, c3.id), {auth: f.admin}), 409, '离开原启用学期后旧页不再读取', 'TERM_NOT_ACTIVE');
        } finally {
            await prisma.academicTerm.update({where: {id: f.term.id}, data: {status: 'ACTIVE'}});
        }
        const membership = {schoolId: f.row.id, accountId: f.account.id};
        await prisma.schoolMember.updateMany({where: membership, data: {role: 'VIEWER'}});
        try {
            failure(await request(displayPath(f, c3.id), {auth: f.admin}), 403, '原管理员撤权', 'SCHOOL_ADMIN_REQUIRED');
        } finally {
            await prisma.schoolMember.updateMany({where: membership, data: {role: 'ADMIN'}});
        }
    });

    // ---- 6. 只读接口的参数与权限 --------------------------------------------------

    await t.test('展示接口只接受完整三件套，跨校与他人学校都拒绝', async () => {
        const missing = `${base(f)}/display?${new URLSearchParams({termId: f.term.id, classId: c1.id})}`;
        failure(await request(missing, {auth: f.admin}), 400, '缺日期', 'INVALID_REQUEST');
        const extra = `${base(f)}/display?${new URLSearchParams({termId: f.term.id, classId: c1.id, date: DAY, x: '1'})}`;
        failure(await request(extra, {auth: f.admin}), 400, '多余参数', 'INVALID_REQUEST');
        failure(await request(displayPath(f, c1.id, '2026-13-01'), {auth: f.admin}), 400, '非法日期', 'INVALID_REQUEST');
        failure(await request(displayPath(f, randomUUID()), {auth: f.admin}), 404, '不存在的班', 'NOT_FOUND');
        failure(await request(displayPath(f, c1.id), {}), 401, '匿名', 'AUTH_INVALID');

        const outsider = await school();
        failure(await request(displayPath(f, c1.id), {auth: outsider.admin}), 403, '外校管理员', 'SCHOOL_ADMIN_REQUIRED');

        const empty = await school();
        const emptyGrade = await grade(empty, '高一', 1);
        const emptyRoom = await classroom(empty, emptyGrade, '高一（1）班', 'E01');
        const noPolicy = await display(empty, emptyRoom.id);
        assert.equal(noPolicy.state, 'NoPolicy');
        assert.equal(noPolicy.source, 'None');
        assert.equal(noPolicy.homework, null);
        assert.deepEqual(noPolicy.items, []);
    });
});
