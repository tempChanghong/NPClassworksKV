import {AsyncLocalStorage} from "node:async_hooks";

const accountRequest = new AsyncLocalStorage();

export function withAccountRequest(claims, operation) {
    return accountRequest.run(claims, operation);
}

export function accountRequestClaims(accountId) {
    const claims = accountRequest.getStore();
    return claims?.accountId === accountId ? claims : null;
}
