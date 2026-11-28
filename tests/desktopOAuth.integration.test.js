import assert from "node:assert/strict";
import {test, before, after} from "node:test";
import express from "express";
import {createHash, randomBytes} from "node:crypto";
import {oauthProviders} from "../config/oauth.js";
import router from "../routes/accounts.js";

// 只覆盖桌面 OAuth 的 HTTP 外壳：不需要数据库、不触发真实提供方跳转。
// 完整「浏览器回调 → 兑换令牌」链路由产品侧夹具覆盖。
const key = () => randomBytes(32).toString("base64url");
const challengeOf = verifier => createHash("sha256").update(verifier).digest("base64url");

let server, origin;
const restore = [];
function stub(object, name, value) {
    const previous = object[name];
    object[name] = value;
    restore.push(() => {object[name] = previous;});
}
function configured(id, provider) {
    const previous = {...provider};
    Object.assign(provider, {clientId: "test-client", clientSecret: "test-secret"});
    restore.push(() => Object.assign(provider, previous));
    return id;
}

before(async () => {
    // 交接页要展示提供方域名，生产由 BASE_URL 提供；缺省会抛 ERR_INVALID_URL（见 README 的配置前提）。
    process.env.BASE_URL = "http://127.0.0.1:3999";
    configured("hly", oauthProviders.hly);
    configured("stcn", oauthProviders.stcn);
    const app = express();
    app.use(express.json({limit: "16kb"}));
    app.use("/api/accounts", router);
    app.use((error, req, res, _next) => res.status(error.statusCode ?? 500).json({success: false, code: error.code}));
    await new Promise(resolve => {
        server = app.listen(0, "127.0.0.1", () => {
            origin = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});

after(async () => {
    for (const undo of restore.reverse()) undo();
    await new Promise(resolve => server.close(resolve));
});

async function call(method, path, body) {
    const response = await fetch(origin + "/api/accounts" + path, {
        method,
        headers: body ? {"content-type": "application/json"} : undefined,
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let payload = null;
    try {payload = text ? JSON.parse(text) : null;} catch {payload = text;}
    return {status: response.status, body: payload};
}

async function send(method, path, {json, form, cookie} = {}) {
    const headers = {};
    if (json) headers["content-type"] = "application/json";
    if (form) headers["content-type"] = "application/x-www-form-urlencoded";
    if (cookie) headers.cookie = cookie;
    const response = await fetch(origin + "/api/accounts" + path, {
        method,
        headers,
        body: json ? JSON.stringify(json) : form,
        redirect: "manual"          // 交接页会 302 到真实提供方，测试不能跟随出去
    });
    const text = await response.text();
    let body = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* HTML 交接页保持原文 */ }
    const cookies = response.headers.getSetCookie?.() ?? [];
    return {status: response.status, location: response.headers.get("location"), text, body, cookies};
}

async function begin(provider = "hly") {
    const verifier = key();
    const response = await call("POST", "/oauth/desktop/begin", {provider, challenge: challengeOf(verifier)});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return {verifier, requestId: response.body.data.requestId};
}

test("desktop OAuth HTTP shell", async t => {
    await t.test("providers only lists configured ones", async () => {
        const response = await call("GET", "/oauth/desktop/providers");
        assert.equal(response.status, 200);
        const ids = response.body.data.map(row => row.id);
        assert.ok(ids.includes("hly") && ids.includes("stcn"));
        for (const row of response.body.data) {
            assert.equal(typeof row.name, "string");
            assert.equal(row.clientSecret, undefined, "绝不能回显密钥");
        }
    });

    await t.test("begin refuses unknown providers and malformed challenges", async () => {
        assert.equal((await call("POST", "/oauth/desktop/begin", {provider: "nope", challenge: challengeOf(key())})).status, 400);
        assert.equal((await call("POST", "/oauth/desktop/begin", {provider: "hly", challenge: "short"})).status, 400);
        assert.equal((await call("POST", "/oauth/desktop/begin", {provider: "hly", challenge: key()})).status, 200,
            "verifier 原文形状上也合格，所以 begin 只做形状校验；真正的摘要比对在 claim");
    });

    await t.test("unknown or finished requests answer 410", async () => {
        const missing = key();
        assert.equal((await call("POST", `/oauth/desktop/${missing}/claim`, {verifier: key()})).status, 410);
        assert.equal((await call("POST", `/oauth/desktop/${missing}/cancel`, {verifier: key()})).status, 410);
        const browser = await call("GET", `/oauth/desktop/${missing}/browser`);
        assert.equal(browser.status, 410);
        assert.match(String(browser.body), /桌面请求已结束/);
    });

    await t.test("claim stays pending until the browser finishes, wrong verifier does not consume", async () => {
        const {verifier, requestId} = await begin();
        const wrong = await call("POST", `/oauth/desktop/${requestId}/claim`, {verifier: key()});
        assert.equal(wrong.status, 410);
        assert.equal(wrong.body.code, "OAUTH_DESKTOP_UNAVAILABLE");
        const pending = await call("POST", `/oauth/desktop/${requestId}/claim`, {verifier});
        assert.equal(pending.status, 200);
        assert.deepEqual(pending.body.data, {state: "PENDING"});
        assert.equal((await call("POST", `/oauth/desktop/${requestId}/cancel`, {verifier})).status, 204);
        assert.equal((await call("POST", `/oauth/desktop/${requestId}/claim`, {verifier})).status, 410,
            "取消后请求不可再领取");
        assert.equal((await call("POST", `/oauth/desktop/${requestId}/cancel`, {verifier})).status, 410);
    });

    await t.test("the browser page waits for an explicit confirm and never echoes a verifier", async () => {
        const {verifier, requestId} = await begin();
        const page = await send("GET", `/oauth/desktop/${requestId}/browser`);
        assert.equal(page.status, 200, "先看到确认页，不能被直接送到提供方");
        assert.equal(page.location, null);
        assert.match(page.text, /核对桌面登录/);
        assert.match(page.text, new RegExp(`<code>${requestId.slice(0, 8)}</code>`), "展示大小写敏感的 8 位核对码");
        assert.match(page.text, /身份提供方/);
        assert.doesNotMatch(page.text, /access_token|refresh_token|authorization_code/);
        const hidden = /name="confirm" value="([A-Za-z0-9_-]{43})"/.exec(page.text);
        assert.ok(hidden, "确认页要带隐藏的 confirm 字段");
        const cookie = (page.cookies.find(row => row.startsWith("np-desktop-oauth-")) ?? "").split(";")[0];
        assert.ok(cookie.includes("="), "确认页必须种下同一浏览器的核验 cookie");

        const before = await send("POST", `/oauth/desktop/${requestId}/claim`, {json: {verifier}});
        assert.deepEqual(before.body.data, {state: "PENDING"}, "没点确认之前不能算完成");

        const wrongNonce = await send("POST", `/oauth/desktop/${requestId}/browser`, {form: "confirm=not-the-attempt", cookie});
        assert.equal(wrongNonce.status, 410, "错误 nonce 不能继续");
        const afterWrong = await send("POST", `/oauth/desktop/${requestId}/claim`, {json: {verifier}});
        assert.equal(afterWrong.body.data.state, "PENDING", "错误 nonce 不得消费请求");

        const confirmed = await send("POST", `/oauth/desktop/${requestId}/browser`, {form: `confirm=${hidden[1]}`, cookie});
        assert.equal(confirmed.status, 302, "手动确认后才跳到提供方");
        assert.match(String(confirmed.location), /^https?:\/\//);
        assert.doesNotMatch(String(confirmed.location), /access_token|refresh_token/);
    });

    await t.test("the web flow keeps its own challenge requirement", async () => {
        const bare = await call("GET", "/oauth/hly");
        assert.equal(bare.status, 400);
        assert.equal(bare.body.code, "OAUTH_HANDOFF_CHALLENGE_REQUIRED");
        const unknown = await call("GET", `/oauth/desktop/../hly?handoff_challenge=${key()}`);
        assert.ok(unknown.status >= 400, "路径穿越不能绕到网页流程");
    });
});
