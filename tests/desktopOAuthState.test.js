import assert from "node:assert/strict";
import {test} from "node:test";
import {createHash, randomBytes} from "node:crypto";
import {DesktopOAuthRequests} from "../domain/desktopOAuthRequests.js";

// 本文件只测 domain/desktopOAuthRequests.js 的状态机，不起 HTTP。
// 契约：begin(provider, challenge=S256(verifier))；open() 每调用一次就换一轮 attempt；
// claim/cancel 都要用 verifier 原值（服务端自己算 SHA-256 后与 challenge 比对）。

const key = () => randomBytes(32).toString("base64url");
const challengeOf = verifier => createHash("sha256").update(verifier).digest("base64url");

function store(options = {}) {
    let now = 1_000;
    const requests = new DesktopOAuthRequests(Object.assign({now: () => now}, options));
    return {requests, advance: ms => {now += ms;}};
}

function start(requests, provider = "hly") {
    const verifier = key();
    const began = requests.begin(provider, challengeOf(verifier));
    assert.ok(began, "begin 应接受合法的 provider 与 S256 challenge");
    return {verifier, requestId: began.requestId, expiresInSeconds: began.expiresInSeconds};
}

test("desktop OAuth request state machine", async t => {
    await t.test("begin validates provider and challenge", () => {
        const {requests} = store();
        assert.equal(requests.begin("", challengeOf(key())), null, "provider 不能为空");
        assert.equal(requests.begin("hly", "short"), null, "challenge 必须是 43 位 base64url");
        assert.equal(requests.begin("hly", challengeOf(key()) + "x"), null);
        assert.equal(requests.begin("hly", challengeOf(key()) + "\n"), null);
        const began = requests.begin("hly", challengeOf(key()));
        assert.match(began.requestId, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(began.expiresInSeconds, 300);
        assert.equal(store({ttlMs: 120_000}).requests.begin("hly", challengeOf(key())).expiresInSeconds, 120);
        assert.equal(store({ttlMs: 4_500}).requests.begin("hly", challengeOf(key())).expiresInSeconds, 5,
            "秒数向上取整，不能是 4500");
    });

    await t.test("a claim waits for the browser to finish", () => {
        const {requests} = store();
        const {verifier, requestId} = start(requests);
        assert.deepEqual(requests.claim(requestId, verifier), {state: "PENDING"});
        assert.deepEqual(requests.claim(requestId, verifier), {state: "PENDING"}, "完成前重复领取不消费");
    });

    await t.test("the browser hand-off must be confirmed once per attempt", () => {
        const {requests} = store();
        const {requestId} = start(requests);
        assert.equal(requests.confirmBrowser(requestId, key()), null, "没打开过浏览器就不能确认");
        const open = requests.open(requestId);
        assert.equal(requests.confirmBrowser(requestId, key()), null, "attempt 不匹配不能确认");
        assert.equal(requests.confirmBrowser(requestId, open.attempt)?.provider, "hly");
        assert.equal(requests.confirmBrowser(requestId, open.attempt), null, "同一轮不能重复确认（表单重放失效）");
        assert.equal(requests.isCurrent(requestId, "hly", open.attempt), true, "确认后本轮仍然有效");
        const reopened = requests.open(requestId);
        assert.notEqual(reopened.attempt, open.attempt, "重开浏览器换 attempt");
        assert.equal(requests.confirmBrowser(requestId, open.attempt), null, "旧 attempt 失效");
        assert.ok(requests.confirmBrowser(requestId, reopened.attempt), "新 attempt 需要重新确认");
    });

    await t.test("the handoff is returned exactly once", () => {
        const {requests} = store();
        const {verifier, requestId} = start(requests);
        const open = requests.open(requestId);
        assert.equal(open.provider, "hly");
        const handoff = {provider: "hly", providerId: "account-1", email: "teacher@example.test"};
        assert.equal(requests.complete(requestId, "hly", open.attempt, handoff), true);
        const claimed = requests.claim(requestId, verifier);
        assert.equal(claimed.state, "COMPLETE");
        assert.deepEqual(claimed.handoff, handoff);
        assert.deepEqual(requests.claim(requestId, verifier), {state: "UNAVAILABLE"}, "领取只发生一次");
    });

    await t.test("reopening the browser retires the earlier attempt", () => {
        const {requests} = store();
        const {verifier, requestId} = start(requests);
        const first = requests.open(requestId);
        const second = requests.open(requestId);
        assert.equal(second.provider, "hly");
        assert.notEqual(second.attempt, first.attempt, "重开浏览器必须换一轮 attempt");
        assert.equal(requests.isCurrent(requestId, "hly", first.attempt), false);
        assert.equal(requests.isCurrent(requestId, "hly", second.attempt), true);
        assert.equal(requests.complete(requestId, "hly", first.attempt, {provider: "hly"}), false,
            "旧窗口的回调不得改写本轮");
        assert.equal(requests.complete(requestId, "hly", second.attempt, {provider: "hly", window: 2}), true);
        assert.equal(requests.claim(requestId, verifier).state, "COMPLETE");
        assert.equal(requests.open(requestId), null, "完成之后不能再开新窗口");
    });

    await t.test("the challenge is a SHA-256 of the verifier", () => {
        const {requests} = store();
        const verifier = key();
        const {requestId} = requests.begin("hly", verifier);
        assert.ok(requestId, "verifier 本身也是 43 位 base64url，会被当作 challenge 收下");
        requests.open(requestId);
        assert.deepEqual(requests.claim(requestId, verifier), {state: "UNAVAILABLE"},
            "challenge 存的是摘要，claim 必须哈希后再比对");
    });

    await t.test("a wrong verifier never consumes the request", () => {
        const {requests} = store();
        const {verifier, requestId} = start(requests);
        const open = requests.open(requestId);
        requests.complete(requestId, "hly", open.attempt, {provider: "hly"});
        assert.deepEqual(requests.claim(requestId, key()), {state: "UNAVAILABLE"});
        assert.equal(requests.claim(requestId, verifier).state, "COMPLETE", "错误 verifier 不能消费请求");
        assert.deepEqual(requests.claim(requestId, key()), {state: "UNAVAILABLE"});
    });

    await t.test("one request's verifier does not read another request", () => {
        const {requests} = store();
        const mine = start(requests);
        const other = start(requests);
        requests.complete(other.requestId, "hly", requests.open(other.requestId).attempt, {provider: "hly"});
        assert.equal(requests.claim(mine.requestId, other.verifier).state, "UNAVAILABLE", "别人的 verifier 读不到我的请求");
        assert.equal(requests.claim(other.requestId, other.verifier).state, "COMPLETE");
    });

    await t.test("a provider mismatch cannot complete or read the request", () => {
        const {requests} = store();
        const {verifier, requestId} = start(requests, "stcn");
        const open = requests.open(requestId);
        assert.equal(requests.isCurrent(requestId, "dlass", open.attempt), false);
        assert.equal(requests.complete(requestId, "dlass", open.attempt, {provider: "dlass"}), false);
        assert.equal(requests.complete(requestId, "stcn", open.attempt, {provider: "stcn"}), true);
        assert.equal(requests.claim(requestId, verifier).state, "COMPLETE");
    });

    await t.test("declining keeps the claim honest until it is answered", () => {
        const {requests} = store();
        const {verifier, requestId} = start(requests);
        const open = requests.open(requestId);
        assert.equal(requests.decline(requestId, "hly", key()), false, "错误 attempt 不能拒绝");
        assert.equal(requests.decline(requestId, "hly", open.attempt), true);
        assert.equal(requests.isCurrent(requestId, "hly", open.attempt), false);
        assert.equal(requests.complete(requestId, "hly", open.attempt, {provider: "hly"}), false,
            "拒绝后浏览器不得再写入");
        assert.equal(requests.open(requestId), null);
        assert.deepEqual(requests.claim(requestId, verifier), {state: "DECLINED"});
        assert.deepEqual(requests.claim(requestId, verifier), {state: "UNAVAILABLE"}, "DECLINED 也只读一次");
    });

    await t.test("cancelling drops the request for good", () => {
        const {requests} = store();
        const {verifier, requestId} = start(requests);
        const open = requests.open(requestId);
        assert.equal(requests.cancel(requestId, key()), false, "错误 verifier 不能取消");
        assert.equal(requests.isCurrent(requestId, "hly", open.attempt), true, "错误 verifier 不改状态");
        assert.equal(requests.cancel(requestId, verifier), true);
        assert.equal(requests.cancel(requestId, verifier), false, "已取消不能再取消");
        assert.deepEqual(requests.claim(requestId, verifier), {state: "UNAVAILABLE"});
        assert.equal(requests.isCurrent(requestId, "hly", open.attempt), false);
        assert.equal(requests.complete(requestId, "hly", open.attempt, {provider: "hly"}), false);
    });

    await t.test("an expired request is unavailable and cannot be reopened", () => {
        const {requests, advance} = store({ttlMs: 30_000});
        const {verifier, requestId} = start(requests);
        const open = requests.open(requestId);
        requests.complete(requestId, "hly", open.attempt, {provider: "hly"});
        advance(30_000);
        assert.equal(requests.open(requestId), null);
        assert.equal(requests.isCurrent(requestId, "hly", open.attempt), false);
        assert.deepEqual(requests.claim(requestId, verifier), {state: "UNAVAILABLE"});
        assert.equal(requests.cancel(requestId, verifier), false);
        const fresh = start(requests);
        assert.notEqual(fresh.requestId, requestId, "过期后仍可开新请求");
    });

    await t.test("the store stays bounded without dropping live requests", () => {
        const {requests, advance} = store({maxEntries: 2, ttlMs: 1_000});
        const first = start(requests);
        const second = start(requests);
        assert.equal(requests.begin("hly", challengeOf(key())), null, "满员时新请求被拒，而不是挤掉活请求");
        assert.ok(requests.isCurrent(first.requestId, "hly", requests.open(first.requestId).attempt));
        assert.ok(requests.isCurrent(second.requestId, "hly", requests.open(second.requestId).attempt));
        advance(1_000);
        assert.equal(requests.open(first.requestId), null, "过期请求会被清掉");
        assert.ok(requests.begin("hly", challengeOf(key())), "腾出位置后可以再开");
    });
});

// 领取确认（deliver / takeDelivery）：客户端拿到 COMPLETE 回包后，用同一 verifier 与自己的会话确认「已读到」，
// 服务端只交一次 handoff。
test("desktop OAuth delivery confirmation", async t => {
    const session = "session-a";
    const handoff = {provider: "hly", providerId: "subject-1", email: "teacher@school.test"};
    function completed() {
        const {requests} = store();
        const {verifier, requestId} = start(requests);
        const open = requests.open(requestId);
        assert.ok(requests.confirmBrowser(requestId, open.attempt));
        assert.ok(requests.complete(requestId, "hly", open.attempt, handoff));
        return {requests, verifier, requestId};
    }

    await t.test("a request that was never picked up cannot be confirmed", () => {
        const {requests} = store();
        const {verifier, requestId} = start(requests);
        assert.equal(requests.deliver(requestId, verifier, session), false, "还没领取就没有可确认的响应");
        assert.equal(requests.takeDelivery(requestId, verifier, session), null);
        const closed = completed();
        assert.equal(requests.deliver(closed.requestId, closed.verifier, session), false,
            "浏览器完成但还没 claim 时也不能确认");
        assert.equal(requests.takeDelivery(closed.requestId, closed.verifier, session), null);
    });

    await t.test("only the confirming session may take the delivery, and only once", () => {
        const {requests, verifier, requestId} = completed();
        const claimed = requests.claim(requestId, verifier);
        assert.equal(claimed.state, "COMPLETE");
        assert.deepEqual(claimed.handoff, handoff);
        assert.deepEqual(requests.claim(requestId, verifier), {state: "UNAVAILABLE"}, "已领取的编号再次领取不可用");
        assert.equal(requests.takeDelivery(requestId, verifier, session), null, "还没确认时取不到");

        assert.equal(requests.deliver(requestId, key(), session), false, "错误 verifier 不能确认");
        assert.equal(requests.deliver(requestId, verifier, ""), false, "必须带会话");
        assert.equal(requests.deliver(requestId, verifier, "session-b", {token: "b"}), true);
        assert.equal(requests.deliver(requestId, verifier, "session-a", {token: "a"}), false, "只确认一次");

        assert.equal(requests.takeDelivery(requestId, verifier, "session-a"), null, "别的会话取不到已确认的交接");
        assert.deepEqual(requests.takeDelivery(requestId, verifier, "session-b"), {handoff, session: {token: "b"}},
            "handoff 原样保留，并返回确认会话的载荷");
        assert.equal(requests.takeDelivery(requestId, verifier, "session-b"), null, "只交一次");
        assert.deepEqual(requests.claim(requestId, verifier), {state: "UNAVAILABLE"});
    });

    await t.test("a cancelled request cannot be confirmed", () => {
        const {requests, verifier, requestId} = completed();
        assert.equal(requests.claim(requestId, verifier).state, "COMPLETE");
        assert.equal(requests.cancel(requestId, verifier), true);
        assert.equal(requests.deliver(requestId, verifier, session), false);
        assert.equal(requests.takeDelivery(requestId, verifier, session), null);
    });
});
