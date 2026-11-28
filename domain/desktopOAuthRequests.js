import {createHash, randomBytes, timingSafeEqual} from "node:crypto";

export const isDesktopOAuthKey = value => typeof value === "string" && value.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(value);
const createKey = () => randomBytes(32).toString("base64url");

export class DesktopOAuthRequests {
    #entries = new Map();

    constructor({ttlMs = 300000, maxEntries = 1000, now = Date.now} = {}) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
        this.now = now;
    }

    begin(provider, challenge) {
        if (typeof provider !== "string" || !provider || !isDesktopOAuthKey(challenge)) return null;
        if (this.#entries.size >= this.maxEntries) {
            for (const requestId of this.#entries.keys()) this.#active(requestId);
        }
        if (this.#entries.size >= this.maxEntries) return null;
        const requestId = createKey();
        this.#entries.set(requestId, {provider, challenge, expiresAt: this.now() + this.ttlMs, state: "PENDING"});
        return {requestId, expiresInSeconds: Math.ceil(this.ttlMs / 1000)};
    }

    #active(requestId) {
        const entry = this.#entries.get(requestId);
        if (entry && this.now() < entry.expiresAt) return entry;
        this.#entries.delete(requestId);
        return null;
    }

    open(requestId) {
        const entry = this.#active(requestId);
        if (entry?.state !== "PENDING") return null;
        entry.attempt = createKey();
        entry.confirmed = false;
        return {provider: entry.provider, attempt: entry.attempt};
    }

    confirmBrowser(requestId, attempt) {
        const entry = this.#active(requestId);
        if (entry?.state !== "PENDING" || !attempt || entry.attempt !== attempt || entry.confirmed) return null;
        entry.confirmed = true;
        return {provider: entry.provider, attempt};
    }

    isCurrent(requestId, provider, attempt) {
        const entry = this.#active(requestId);
        return entry?.state === "PENDING" && entry.provider === provider && !!attempt && entry.attempt === attempt;
    }

    complete(requestId, provider, attempt, handoff) {
        if (!this.isCurrent(requestId, provider, attempt)) return false;
        Object.assign(this.#entries.get(requestId), {state: "COMPLETE", handoff});
        return true;
    }

    decline(requestId, provider, attempt) {
        if (!this.isCurrent(requestId, provider, attempt)) return false;
        this.#entries.get(requestId).state = "DECLINED";
        return true;
    }

    #authorized(requestId, verifier) {
        if (!isDesktopOAuthKey(verifier)) return null;
        const entry = this.#active(requestId);
        if (!entry) return null;
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        return timingSafeEqual(Buffer.from(challenge), Buffer.from(entry.challenge)) ? entry : null;
    }

    claim(requestId, verifier) {
        const entry = this.#authorized(requestId, verifier);
        if (!entry) return {state: "UNAVAILABLE"};
        if (entry.state === "PENDING") return {state: "PENDING"};
        if (entry.state === "COMPLETE") {
            entry.state = "CLAIMING";
            return {state: "COMPLETE", handoff: entry.handoff};
        }
        if (entry.state !== "DECLINED") return {state: "UNAVAILABLE"};
        this.#entries.delete(requestId);
        return {state: "DECLINED"};
    }

    deliver(requestId, verifier, sessionId, session) {
        const entry = this.#authorized(requestId, verifier);
        if (entry?.state !== "CLAIMING" || typeof sessionId !== "string" || !sessionId) return false;
        Object.assign(entry, {state: "DELIVERED", sessionId, session});
        return true;
    }

    takeDelivery(requestId, verifier, sessionId) {
        const entry = this.#authorized(requestId, verifier);
        if (entry?.state !== "DELIVERED" || entry.sessionId !== sessionId) return null;
        this.#entries.delete(requestId);
        return {handoff: entry.handoff, session: entry.session};
    }

    cancel(requestId, verifier) {
        if (!this.#authorized(requestId, verifier)) return false;
        return this.#entries.delete(requestId);
    }
}
