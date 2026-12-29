import assert from "node:assert/strict";
import {test} from "node:test";
import http from "node:http";
import bcrypt from "bcrypt";
import express from "express";
import {prisma} from "../utils/prisma.js";
import router from "../routes/v2/classroom-screens.js";
import {bindingSnapshot} from "../services/browserScreenRetirement.js";
import {previewBrowserScreens, releaseBrowserScreens} from "../services/browserScreenInventory.js";

const web = {Origin: "https://example.test"};
const native = "a".repeat(32);
function request(server, path, input, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({hostname: "127.0.0.1", port: server.address().port,
            method: input ? "POST" : "GET", path, headers: {"Content-Type": "application/json", ...headers}}, res => {
            let text = "";
            res.on("data", chunk => text += chunk);
            res.on("end", () => resolve({status: res.statusCode, body: JSON.parse(text)}));
        });
        req.on("error", reject);
        req.end(JSON.stringify(input));
    });
}

test("old web cannot acquire or reuse a screen, local recovery issues no token, native can log in after release", async t => {
    const app = express();
    app.use(express.json(), router);
    app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({code: error.code}));
    const server = await new Promise(resolve => {
        const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    t.after(() => server.close());
    const proxy = http.createServer((req, res) => {
        const upstream = http.request({host: "127.0.0.1", port: server.address().port,
            method: req.method, path: req.url, headers: req.headers}, reply => {
            res.writeHead(reply.statusCode, reply.headers);
            reply.pipe(res);
        });
        upstream.on("error", () => res.destroy());
        req.pipe(upstream);
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => proxy.close());
    const input = {schoolCode: "ABC", loginCode: "ROOM", pin: "1234", deviceFingerprint: "device-legacy"};
    const row = {id: "room", schoolId: "school", administrativeClassId: "class", deviceFingerprint: input.deviceFingerprint,
        loginCode: "ROOM", pinHash: await bcrypt.hash(input.pin, 4), tokenHash: "original",
        credentialVersion: 2, npepBindingRevision: 3, npepPairingRevision: 4, npepPairingEnabled: true,
        loginFailures: 2, isActive: true, administrativeClass: {id: "class", subjectRules: [], isActive: true, term: {status: "ACTIVE"}}};
    const events = [];
    function stub(target, key, fn) {
        const old = target[key];
        target[key] = t.mock.fn(fn);
        t.after(() => { target[key] = old; });
    }
    const model = prisma.classroomScreenBinding;
    stub(prisma.school, "findUnique", async () => ({id: "school"}));
    stub(prisma, "$transaction", async cb => cb(prisma));
    stub(prisma, "$queryRaw", async () => []);
    stub(prisma.auditLog, "create", async ({data}) => events.push(data));
    stub(prisma.auditLog, "findMany", async ({where}) => events.filter(e => e.metadata.snapshot === where.metadata.equals));
    stub(model, "findFirst", async () => row);
    stub(model, "findMany", async () => [row]);
    stub(model, "findUnique", async ({where}) => where.schoolId_deviceFingerprint
        || (where.tokenHash && where.tokenHash !== row.tokenHash) ? null : row);
    stub(model, "update", async ({data}) => Object.assign(row, data));
    stub(model, "updateMany", async ({data, where}) => {
        assert.equal(where.deviceFingerprint, row.deviceFingerprint);
        assert.equal(where.tokenHash, row.tokenHash);
        const version = row.credentialVersion;
        Object.assign(row, data, {credentialVersion: version + data.credentialVersion.increment});
        return {count: 1};
    });
    for (const headers of [web, {Origin: "null"}, {"Sec-Fetch-Site": "same-origin"},
        {"Sec-Fetch-Dest": "empty"}, {"User-Agent": "Mozilla/5.0"}]) {
        const login = await request(proxy, "/login", {...input, deviceFingerprint: native}, headers);
        assert.equal(login.status, 410);
        assert.equal(login.body.code, "BROWSER_SCREEN_RETIRED");
        assert.equal((await request(proxy, "/session", undefined, headers)).status, 410);
        assert.equal((await request(proxy, "/publications", {}, headers)).status, 410);
        assert.equal((await request(proxy, "/notification-deliveries", {}, headers)).status, 410);
        assert.equal((await request(proxy, "/notification-deliveries/banjian", {}, headers)).status, 410);
    }
    assert.equal((await request(server, "/login", input)).status, 410);
    assert.equal(prisma.school.findUnique.mock.calls.length, 0);
    assert.equal((await request(server, "/recover-local", {...input, deviceFingerprint: "other"}, web)).status, 401);
    assert.equal((await request(server, "/login", {...input, deviceFingerprint: native})).status, 409);
    assert.deepEqual((await previewBrowserScreens(prisma, "school")).counts, {review: 1});
    const recovered = await request(server, "/recover-local", input, web);
    assert.deepEqual(recovered.body.data, {bindingId: "room"});
    assert.equal(row.tokenHash, "original");
    row.lockedUntil = new Date(Date.now() + 30000);
    assert.equal((await request(server, "/recover-local", input, web)).status, 429);
    assert.equal((await previewBrowserScreens(prisma, "school")).rows[0].locked, true);
    row.lockedUntil = null;
    const plan = await previewBrowserScreens(prisma, "school");
    assert.deepEqual(plan.counts, {browser: 1});
    assert.doesNotMatch(JSON.stringify(plan), /original|device-legacy|pinHash|tokenHash/);
    const apply = () => releaseBrowserScreens(prisma, "school", plan);
    assert.deepEqual((await apply()).counts, {"not-approved": 1});
    Object.assign(plan.rows[0], {confirmedBrowser: true, workReviewed: true});
    await assert.rejects(releaseBrowserScreens(prisma, "other", plan));
    row.npepPairingRevision++;
    assert.deepEqual((await apply()).counts, {changed: 1});
    row.npepPairingRevision--;
    assert.deepEqual((await apply()).counts, {released: 1});
    assert.equal(row.loginFailures, 2);
    assert.equal(row.npepPairingEnabled, true);
    assert.notEqual(row.tokenHash, "original");
    assert.equal(row.credentialVersion, 3);
    assert.deepEqual((await apply()).counts, {"missing-or-released": 1});
    const login = await request(proxy, "/login", {...input, deviceFingerprint: native}, {"User-Agent": "Banjian"});
    assert.equal(login.status, 200);
    assert.ok(login.body.data.token);
    const session = await request(proxy, "/session", undefined,
        {"X-Classworks-Screen-Token": login.body.data.token, "User-Agent": "Banjian"});
    assert.equal(session.status, 200);
    assert.equal(session.body.data.workspaces[0].id, "class");
    assert.equal((await request(server, "/session", undefined, {"X-Classworks-Screen-Token": "old"})).status, 401);
    assert.equal(row.deviceFingerprint, native);
    assert.deepEqual((await previewBrowserScreens(prisma, "school")).counts, {protected: 1});
    assert.deepEqual((await apply()).counts, {changed: 1});
    assert.equal(model.updateMany.mock.calls.length, 1);
});

test("legacy native fingerprints, conflicting evidence and unknown clients never qualify by inference", async () => {
    const db = {classroomScreenBinding: {findMany: async () => [
        {deviceFingerprint: native}, {deviceFingerprint: null}, {deviceFingerprint: "device-x", firstWebLoginAt: new Date()},
    ]}, auditLog: {findMany: async ({where}) => where.metadata.equals === bindingSnapshot({deviceFingerprint: native})
        ? [{action: "SCREEN_LOCAL_RECOVERY"}] : []}};
    assert.deepEqual((await previewBrowserScreens(db, "school")).counts, {review: 2, unbound: 1});
});
