import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";

const runsDatabase = process.env.RUN_DATABASE_TESTS === "true";
const SUBJECT_FIELDS = ["id", "schoolId", "code", "name", "category", "sortOrder", "createdAt", "updatedAt"];
const SAME_MILLISECOND_GUARD = "2099-01-01T00:00:00.000Z";

/**
 * 学科目录的真实 PostgreSQL + HTTP 回归。
 *
 * 覆盖合同里最容易被漏掉的部分：没有学期也要能列出学科；两个管理员同时提交同一
 * 代码只能有一个成功；创建回执按 actor+school+requestId 归属；回包丢失后能按请求
 * 编号核对且别人不能认领；旧网页入口（无 requestId、无 expectedUpdatedAt）继续可用；
 * 改代码/改名不动学科 id 及其授课规则、任课引用。
 *
 * 断言口径：只在管理员前缀 /api/v2/admin/schools/:schoolId 下说话，错误码取
 * 现有实现里的真实业务码（`utils/errors.js` 的 statusCode/code 形状）。
 */
test("school subject catalog survives termless schools, receipt retries and concurrent codes", {skip: !runsDatabase}, async (t) => {
    const [{prisma}, {default: express}, {default: adminRouter}, {generateAccessToken}] = await Promise.all([
        import("../utils/prisma.js"),
        import("express"),
        import("../routes/v2/academic-admin.js"),
        import("../utils/tokenManager.js"),
    ]);

    const app = express();
    app.use(express.json());
    app.use("/api/v2/admin", adminRouter);
    // 与 middleware/errorHandler.js 同形，但不把预期中的 4xx 堆栈刷进测试输出。
    app.use((error, _request, response, _next) => response.status(error.statusCode || 500).json({
        success: false,
        code: error.code,
        message: error.message,
        details: error.details ?? null,
    }));

    const server = await new Promise((resolve) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;

    const schoolIds = new Set();
    const accountIds = new Set();
    const suffix = randomUUID().slice(0, 8);

    t.after(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    async function makeAccount(label) {
        const account = await prisma.account.create({
            data: {provider: "integration-test", providerId: `${suffix}-${label}-${randomUUID().slice(0, 8)}`},
        });
        accountIds.add(account.id);
        return account;
    }

    async function fixture({role = "ADMIN", withTerm = false} = {}) {
        const school = await prisma.school.create({
            data: {code: `S${suffix}${schoolIds.size}`.toUpperCase(), name: "学科目录测试学校"},
        });
        schoolIds.add(school.id);
        const account = await makeAccount("admin");
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role}});
        const fixtureState = {school, account, token: generateAccessToken(account), schoolId: school.id};
        if (withTerm) {
            fixtureState.term = await prisma.academicTerm.create({
                data: {schoolId: school.id, name: "2099 测试学期", academicYear: 2099, semester: 1, status: "ACTIVE"},
            });
            fixtureState.grade = await prisma.grade.create({
                data: {termId: fixtureState.term.id, code: "G1", name: "高一"},
            });
            fixtureState.classroom = await prisma.workspace.create({
                data: {
                    termId: fixtureState.term.id,
                    gradeId: fixtureState.grade.id,
                    code: "C1",
                    name: "高一（1）班",
                    type: "ADMIN_CLASS",
                },
            });
        }
        return fixtureState;
    }

    async function addAdmin(school) {
        const account = await makeAccount("peer");
        await prisma.schoolMember.create({data: {schoolId: school.id, accountId: account.id, role: "ADMIN"}});
        return {account, token: generateAccessToken(account)};
    }

    async function call(fixtureState, path, {method = "GET", body, token = fixtureState.token} = {}) {
        const headers = {Authorization: `Bearer ${token}`};
        if (body !== undefined) headers["Content-Type"] = "application/json";
        const response = await fetch(origin + path, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(20000),
        });
        const text = await response.text();
        let parsed = null;
        if (text) {
            try {
                parsed = JSON.parse(text);
            } catch {
                parsed = {raw: text.slice(0, 200)};
            }
        }
        return {status: response.status, body: parsed};
    }

    function assertSubjectRecord(record, schoolId, label) {
        assert.ok(record && typeof record === "object", `${label}：学科记录缺失`);
        assert.deepEqual(Object.keys(record).sort(), [...SUBJECT_FIELDS].sort(), `${label}：学科字段与契约不一致`);
        assert.equal(record.schoolId, schoolId, `${label}：学科归属学校不一致`);
        assert.ok(!Number.isNaN(Date.parse(record.createdAt)), `${label}：createdAt 不是时间`);
        assert.ok(!Number.isNaN(Date.parse(record.updatedAt)), `${label}：updatedAt 不是时间`);
    }

    const subjectsPath = (schoolId) => `/api/v2/admin/schools/${schoolId}/subjects`;
    const subjectPath = (schoolId, subjectId) => `${subjectsPath(schoolId)}/${subjectId}`;
    const receiptPath = (schoolId, requestId) => `${subjectsPath(schoolId)}/creation-receipts/${requestId}`;

    /** 版本冲突要在毫秒层面确定，所以给一个远离当前时间的合成版本值。 */
    async function stampVersion(subjectId, iso = SAME_MILLISECOND_GUARD) {
        await prisma.subject.update({where: {id: subjectId}, data: {updatedAt: new Date(iso)}});
    }

    try {
        await t.test("subject catalog works in a school that has no academic term", async () => {
            const fixtureState = await fixture();
            assert.equal(await prisma.academicTerm.count({where: {schoolId: fixtureState.schoolId}}), 0);

            const empty = await call(fixtureState, subjectsPath(fixtureState.schoolId));
            assert.equal(empty.status, 200, `列出学科失败：${empty.body?.code ?? empty.status}`);
            assert.equal(empty.body.data.schoolId, fixtureState.schoolId);
            assert.deepEqual(empty.body.data.subjects, [], "新学校不应有学科");

            const created = await call(fixtureState, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {code: "math", name: "数学", category: "CORE", sortOrder: 10},
            });
            assert.equal(created.status, 201, `创建学科失败：${created.body?.code ?? created.status}`);
            assertSubjectRecord(created.body.data, fixtureState.schoolId, "创建结果");
            assert.equal(created.body.data.code, "MATH", "学科代码应归一化为大写");

            const listed = await call(fixtureState, subjectsPath(fixtureState.schoolId));
            assert.equal(listed.status, 200);
            assert.deepEqual(listed.body.data.subjects.map((subject) => subject.id), [created.body.data.id]);
            assert.equal(listed.body.data.subjects[0].name, "数学");
        });

        await t.test("two administrators submitting one code get exactly one subject", async () => {
            const fixtureState = await fixture();
            const payload = (name) => ({code: "dual", name, category: "OTHER", sortOrder: 0});
            const [first, second] = await Promise.all([
                call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload("并发甲")}),
                call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload("并发乙")}),
            ]);

            const statuses = [first.status, second.status].sort();
            assert.deepEqual(statuses, [201, 409], `并发同码应恰好一胜一败，实际 ${statuses}`);
            const rejected = first.status === 409 ? first : second;
            assert.equal(rejected.body.code, "SUBJECT_CODE_EXISTS", "失败方应报学科代码已存在");
            assert.equal(
                await prisma.subject.count({where: {schoolId: fixtureState.schoolId, code: "DUAL"}}),
                1,
                "并发同码只能落一行",
            );
        });

        await t.test("a creation receipt belongs to its own actor and school", async () => {
            const fixtureState = await fixture();
            const peer = await addAdmin(fixtureState.school);
            const outsider = await fixture();
            const requestId = randomUUID();
            const payload = {code: "geo", name: "地理", category: "CORE", sortOrder: 5, requestId};

            const created = await call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload});
            assert.equal(created.status, 201, `带请求编号创建失败：${created.body?.code ?? created.status}`);
            assertSubjectRecord(created.body.data, fixtureState.schoolId, "带请求编号创建");

            const receipt = await call(fixtureState, receiptPath(fixtureState.schoolId, requestId));
            assert.equal(receipt.status, 200, `读取创建回执失败：${receipt.body?.code ?? receipt.status}`);
            assert.equal(receipt.body.data.requestId, requestId);
            assert.equal(receipt.body.data.subject.id, created.body.data.id);

            const replay = await call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload});
            assert.ok([200, 201].includes(replay.status), `同账号同载荷重放不应失败，实际 ${replay.status}`);
            assert.equal(replay.body.data.id, created.body.data.id, "重放必须返回同一个学科");
            assert.equal(
                await prisma.subject.count({where: {schoolId: fixtureState.schoolId, code: "GEO"}}),
                1,
                "重放不能新增第二行",
            );

            const conflicting = await call(fixtureState, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {...payload, name: "地理（改名）"},
            });
            assert.equal(conflicting.status, 409, `同编号换载荷应被拒绝，实际 ${conflicting.status}`);
            assert.equal(conflicting.body.code, "SUBJECT_CREATION_REQUEST_CONFLICT");

            const peerReceipt = await call(peer, receiptPath(fixtureState.schoolId, requestId));
            assert.equal(peerReceipt.status, 404, "同校另一管理员不应看到别人的创建回执");
            assert.equal(peerReceipt.body.code, "SUBJECT_CREATION_NOT_FOUND");

            const peerPost = await call(peer, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload});
            assert.equal(peerPost.status, 409, "另一账号不能凭同一编号认领这次创建");
            assert.equal(peerPost.body?.data, undefined, "认领失败时不应回传学科");
            assert.equal(
                await prisma.subject.count({where: {schoolId: fixtureState.schoolId, code: "GEO"}}),
                1,
                "越权认领不能产生第二行",
            );

            const outsiderReceipt = await call(outsider, receiptPath(fixtureState.schoolId, requestId));
            assert.equal(outsiderReceipt.status, 403, "外校账号不能查询本校创建回执");
            assert.equal(outsiderReceipt.body.code, "SCHOOL_ADMIN_REQUIRED");
        });

        await t.test("two simultaneous sends of one request id converge on one subject", async () => {
            const fixtureState = await fixture();
            const requestId = randomUUID();
            const payload = {code: "dualreq", name: "并发请求", category: "CORE", sortOrder: 1, requestId};
            const [first, second] = await Promise.all([
                call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload}),
                call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload}),
            ]);

            const statuses = [first.status, second.status];
            assert.ok(
                statuses.every((status) => [200, 201].includes(status)),
                `同一请求编号的并发重发不应失败，实际 ${statuses}（${first.body?.code ?? ""}/${second.body?.code ?? ""}）`,
            );
            assert.equal(
                new Set([first.body.data.id, second.body.data.id]).size,
                1,
                "同一请求编号必须收敛到同一个学科",
            );
            assert.equal(
                await prisma.subject.count({where: {schoolId: fixtureState.schoolId, code: "DUALREQ"}}),
                1,
                "并发同编号只能落一行",
            );
        });

        await t.test("a lost response is recoverable by the request id only for its owner", async () => {
            const fixtureState = await fixture();
            const peer = await addAdmin(fixtureState.school);
            const requestId = randomUUID();
            const payload = {code: "chem", name: "化学", category: "CORE", sortOrder: 7, requestId};

            const written = await call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload});
            assert.equal(written.status, 201, "模拟写入应当先成功");
            // 调用方“丢了回包”，只能凭请求编号回来核对。
            const recovered = await call(fixtureState, receiptPath(fixtureState.schoolId, requestId));
            assert.equal(recovered.status, 200);
            assert.equal(recovered.body.data.subject.id, written.body.data.id);

            const retried = await call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload});
            assert.ok([200, 201].includes(retried.status));
            assert.equal(retried.body.data.id, written.body.data.id, "按原编号重试应命中原记录");

            const peerRecovered = await call(peer, receiptPath(fixtureState.schoolId, requestId));
            assert.equal(peerRecovered.status, 404, "回执不能跨账号认领");

            const unknown = await call(fixtureState, receiptPath(fixtureState.schoolId, randomUUID()));
            assert.equal(unknown.status, 404);
            assert.equal(unknown.body.code, "SUBJECT_CREATION_NOT_FOUND");
        });

        await t.test("the legacy web client keeps working without request ids or version tokens", async () => {
            const fixtureState = await fixture();
            const created = await call(fixtureState, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {code: "bio", name: "生物"},
            });
            assert.equal(created.status, 201, `旧入口创建失败：${created.body?.code ?? created.status}`);
            assertSubjectRecord(created.body.data, fixtureState.schoolId, "旧入口创建");
            assert.equal(created.body.data.category, "OTHER", "缺省分类应为 OTHER");
            assert.equal(created.body.data.sortOrder, 0, "缺省排序应为 0");
            assert.equal(
                await prisma.subject.count({where: {schoolId: fixtureState.schoolId, code: "BIO"}}),
                1,
                "不带编号的创建不应留下回执副作用",
            );

            const renamed = await call(fixtureState, subjectPath(fixtureState.schoolId, created.body.data.id), {
                method: "PATCH",
                body: {name: "生物（新）"},
            });
            assert.equal(renamed.status, 200, `旧入口改名失败：${renamed.body?.code ?? renamed.status}`);
            assert.equal(renamed.body.data.name, "生物（新）");
            assert.equal(renamed.body.data.id, created.body.data.id);

            await stampVersion(created.body.data.id);
            const versioned = await call(fixtureState, subjectPath(fixtureState.schoolId, created.body.data.id), {
                method: "PATCH",
                body: {name: "生物（带版本）", expectedUpdatedAt: SAME_MILLISECOND_GUARD},
            });
            assert.equal(versioned.status, 200, `带版本保存失败：${versioned.body?.code ?? versioned.status}`);
            assert.equal(versioned.body.data.name, "生物（带版本）");

            const stale = await call(fixtureState, subjectPath(fixtureState.schoolId, created.body.data.id), {
                method: "PATCH",
                body: {name: "生物（过期快照）", expectedUpdatedAt: SAME_MILLISECOND_GUARD},
            });
            assert.equal(stale.status, 409, `过期版本应被拒绝，实际 ${stale.status}`);
            assert.equal(stale.body.code, "ORGANIZATION_VERSION_CONFLICT", "沿用 optimisticConcurrencyService 的真实业务码");

            const duplicate = await call(fixtureState, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {code: "bio", name: "重复代码"},
            });
            assert.equal(duplicate.status, 409);
            assert.equal(duplicate.body.code, "SUBJECT_CODE_EXISTS");
        });

        await t.test("two administrators on one subject resolve through the version token", async () => {
            const fixtureState = await fixture();
            const peer = await addAdmin(fixtureState.school);
            const created = await call(fixtureState, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {code: "hist", name: "历史"},
            });
            assert.equal(created.status, 201);
            const subjectId = created.body.data.id;
            await stampVersion(subjectId);

            const first = await call(fixtureState, subjectPath(fixtureState.schoolId, subjectId), {
                method: "PATCH",
                body: {name: "历史（甲）", expectedUpdatedAt: SAME_MILLISECOND_GUARD},
            });
            assert.equal(first.status, 200, `管理员甲保存失败：${first.body?.code ?? first.status}`);

            const second = await call(peer, subjectPath(fixtureState.schoolId, subjectId), {
                method: "PATCH",
                body: {name: "历史（乙）", expectedUpdatedAt: SAME_MILLISECOND_GUARD},
            });
            assert.equal(second.status, 409, "管理员乙用过期版本保存应冲突");
            assert.equal(second.body.code, "ORGANIZATION_VERSION_CONFLICT");
            assert.equal(second.body.details?.current?.id, subjectId, "冲突应回传当前记录");
            assert.equal((await prisma.subject.findUnique({where: {id: subjectId}})).name, "历史（甲）");

            const third = await call(peer, subjectPath(fixtureState.schoolId, subjectId), {
                method: "PATCH",
                body: {name: "历史（乙）", expectedUpdatedAt: first.body.data.updatedAt},
            });
            assert.equal(third.status, 200, `管理员乙用最新版本保存应成功：${third.body?.code ?? third.status}`);
            assert.equal(third.body.data.name, "历史（乙）");
        });

        await t.test("renaming a subject keeps its id, subject rules and teaching assignments", async () => {
            const fixtureState = await fixture({withTerm: true});
            const created = await call(fixtureState, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {code: "art", name: "美术", category: "CORE", sortOrder: 20},
            });
            assert.equal(created.status, 201, `创建被引用的学科失败：${created.body?.code ?? created.status}`);
            const subjectId = created.body.data.id;

            await prisma.administrativeClassSubject.create({
                data: {administrativeClassId: fixtureState.classroom.id, subjectId, deliveryMode: "ADMIN_CLASS"},
            });
            const teacher = await makeAccount("teacher");
            const assignment = await prisma.teachingAssignment.create({
                data: {
                    workspaceId: fixtureState.classroom.id,
                    subjectId,
                    accountId: teacher.id,
                    position: "PRIMARY",
                },
            });

            const renamed = await call(fixtureState, subjectPath(fixtureState.schoolId, subjectId), {
                method: "PATCH",
                body: {code: "art2", name: "美术与设计"},
            });
            assert.equal(renamed.status, 200, `改名失败：${renamed.body?.code ?? renamed.status}`);
            assert.equal(renamed.body.data.id, subjectId, "学科 id 不应随代码变化");
            assert.equal(renamed.body.data.code, "ART2");

            const rule = await prisma.administrativeClassSubject.findUnique({
                where: {
                    administrativeClassId_subjectId: {
                        administrativeClassId: fixtureState.classroom.id,
                        subjectId,
                    },
                },
            });
            assert.ok(rule, "授课规则应仍指向原学科 id");
            assert.equal(rule.deliveryMode, "ADMIN_CLASS");

            const savedAssignment = await prisma.teachingAssignment.findUnique({where: {id: assignment.id}});
            assert.ok(savedAssignment, "任课记录不应被删除");
            assert.equal(savedAssignment.subjectId, subjectId, "任课记录应仍指向原学科 id");
            assert.equal(savedAssignment.position, "PRIMARY");

            const listed = await call(fixtureState, subjectsPath(fixtureState.schoolId));
            const row = listed.body.data.subjects.find((subject) => subject.id === subjectId);
            assert.ok(row, "改名的学科应仍在目录里");
            assert.equal(row.code, "ART2");
            assert.equal(row.name, "美术与设计");
        });

        await t.test("another school never reads or writes this catalog", async () => {
            const owner = await fixture();
            const other = await fixture();
            const created = await call(owner, subjectsPath(owner.schoolId), {
                method: "POST",
                body: {code: "m1", name: "甲校科目"},
            });
            assert.equal(created.status, 201);

            const otherList = await call(other, subjectsPath(other.schoolId));
            assert.equal(otherList.status, 200);
            assert.deepEqual(otherList.body.data.subjects, [], "乙校目录不应包含甲校学科");

            const forbidden = await call(other, subjectsPath(owner.schoolId));
            assert.equal(forbidden.status, 403, "外校管理员不能读取本校目录");
            assert.equal(forbidden.body.code, "SCHOOL_ADMIN_REQUIRED");

            const sameCode = await call(other, subjectsPath(other.schoolId), {
                method: "POST",
                body: {code: "m1", name: "乙校科目"},
            });
            assert.equal(sameCode.status, 201, "不同学校可以使用同一学科代码");
            assert.notEqual(sameCode.body.data.id, created.body.data.id);
        });

        await t.test("a read-only member cannot change the catalog", async () => {
            const fixtureState = await fixture({role: "VIEWER"});
            const listed = await call(fixtureState, subjectsPath(fixtureState.schoolId));
            assert.equal(listed.status, 403, "非管理员不应读取管理端目录");
            assert.equal(listed.body.code, "SCHOOL_ADMIN_REQUIRED");

            const created = await call(fixtureState, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {code: "ro", name: "只读尝试"},
            });
            assert.equal(created.status, 403);
            assert.equal(created.body.code, "SCHOOL_ADMIN_REQUIRED");
            assert.equal(await prisma.subject.count({where: {schoolId: fixtureState.schoolId}}), 0);
        });

        await t.test("an occupied code never hands the occupying subject to another requester", async () => {
            const fixtureState = await fixture();
            const peer = await addAdmin(fixtureState.school);
            const ownerRequest = randomUUID();
            const owner = await call(fixtureState, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {code: "geo", name: "地理", category: "CORE", sortOrder: 5, requestId: ownerRequest},
            });
            assert.equal(owner.status, 201, `创建地理失败：${owner.body?.code ?? owner.status}`);
            assert.equal(owner.body.data.code, "GEO");

            // 另一位管理员发起同码创建：只能拿到冲突，不能拿到对方的学科本体。
            const peerRequest = randomUUID();
            const collision = await call(peer, subjectsPath(fixtureState.schoolId), {
                method: "POST",
                body: {code: "geo", name: "别人的地理", category: "CORE", sortOrder: 5, requestId: peerRequest},
            });
            assert.equal(collision.status, 409, "同码创建应冲突");
            assert.equal(collision.body.code, "SUBJECT_CODE_EXISTS");
            assert.equal(collision.body.data, undefined, "冲突响应不得回传对方学科");

            // 两条回执互不可读：控制台因此无法把别人的学科当成自己刚建的那门。
            const peerReceipt = await call(peer, receiptPath(fixtureState.schoolId, peerRequest));
            assert.equal(peerReceipt.status, 404, "未落库的请求不应有回执");
            assert.equal(peerReceipt.body.code, "SUBJECT_CREATION_NOT_FOUND");
            const peerClaimsOwner = await call(peer, receiptPath(fixtureState.schoolId, ownerRequest));
            assert.equal(peerClaimsOwner.status, 404, "别人不能读取他人请求编号的回执");
            assert.equal(peerClaimsOwner.body.code, "SUBJECT_CREATION_NOT_FOUND");

            const ownerReceipt = await call(fixtureState, receiptPath(fixtureState.schoolId, ownerRequest));
            assert.equal(ownerReceipt.status, 200, `本人回执应可读：${ownerReceipt.body?.code ?? ownerReceipt.status}`);
            assert.equal(ownerReceipt.body.data.requestId, ownerRequest);
            assert.equal(ownerReceipt.body.data.subject.id, owner.body.data.id, "本人回执应指回自己的学科");
            assert.equal(await prisma.subject.count({where: {schoolId: fixtureState.schoolId, code: "GEO"}}), 1);
        });

        await t.test("a create response echoes exactly the submitted fields", async () => {
            const fixtureState = await fixture();
            const requestId = randomUUID();
            const payload = {code: "phy", name: "物理", category: "ELECTIVE", sortOrder: 3, requestId};
            const created = await call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload});
            assert.equal(created.status, 201, `创建物理失败：${created.body?.code ?? created.status}`);
            const subject = created.body.data;
            assertSubjectRecord(subject, fixtureState.schoolId, "创建结果");
            assert.equal(subject.code, "PHY", "代码归一化为大写");
            assert.equal(subject.name, payload.name, "名称应按提交值回显");
            assert.equal(subject.category, payload.category, "类别应按提交值回显");
            assert.equal(subject.sortOrder, payload.sortOrder, "排序应按提交值回显");

            // 同一请求编号重放必须回到同一行，客户端才能据此证明归属。
            const replay = await call(fixtureState, subjectsPath(fixtureState.schoolId), {method: "POST", body: payload});
            assert.ok([200, 201].includes(replay.status), `重放状态码：${replay.status}`);
            assert.equal(replay.body.data.id, subject.id, "重放应返回同一学科");
            assert.equal(replay.body.data.updatedAt, subject.updatedAt, "重放不应再次写入");
            assert.equal(await prisma.subject.count({where: {schoolId: fixtureState.schoolId}}), 1);
        });
    } finally {
        const schools = [...schoolIds];
        const accounts = [...accountIds];
        if (schools.length) {
            await prisma.auditLog.deleteMany({where: {schoolId: {in: schools}}});
            await prisma.school.deleteMany({where: {id: {in: schools}}});
        }
        if (accounts.length) await prisma.account.deleteMany({where: {id: {in: accounts}}});
        await prisma.$disconnect();
    }
});
