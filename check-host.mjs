/**
 * Offline contract check for the host half.
 *
 * A throwaway HTTP server stands in for the DeepSeek platform, and a stand-in
 * DeepSeek authentication service releases the credentials and endpoints the
 * running routes connect. The whole privileged path is exercised: provider
 * gating, credential authorization, the balance request, credential rejection,
 * and the response shaping the card consumes.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";

const { apply } = await import("./lib/index.js");

const seen = [];
const platform = createServer((request, response) => {
	seen.push({ url: request.url, headers: request.headers });
	if (request.headers["x-dsh-auth-token"] === "account-token") {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "0.54", granted_balance: "0.00", topped_up_balance: "0.54" }] }));
		return;
	}
	if (request.headers.authorization === "Bearer api-key") {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "223.06", granted_balance: "0.00", topped_up_balance: "223.06" }] }));
		return;
	}
	response.writeHead(401, { "content-type": "application/json" });
	response.end(JSON.stringify({ error: { message: "invalid key" } }));
});
await new Promise((resolve) => platform.listen(0, "127.0.0.1", resolve));
const platformUrl = `http://127.0.0.1:${String(platform.address().port)}`;

// A second stand-in with a different amount, so a moved endpoint is observable.
const moved = createServer((request, response) => {
	seen.push({ url: request.url, headers: request.headers });
	response.writeHead(200, { "content-type": "application/json" });
	response.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "300.00", granted_balance: "0.00", topped_up_balance: "300.00" }] }));
});
await new Promise((resolve) => moved.listen(0, "127.0.0.1", resolve));
const movedUrl = `http://127.0.0.1:${String(moved.address().port)}`;

/** Authorizations the plugin asked for, so its request shape can be asserted. */
const authorizationRequests = [];
/** Credentials rejected after an HTTP 401. */
const rejections = [];
/** Stand-in for `ctx.deepseekAuth`; each test swaps the release strategy. */
let releaseAuthorization = (request) => {
	if (request.route === "deepseek-official") {
		return { kind: "api-key", endpoint: `${platformUrl}/user/balance`, headers: { authorization: "Bearer api-key" } };
	}
	if (request.route === "deepseek-account") {
		return {
			kind: "account",
			endpoint: `${platformUrl}/user/balance`,
			headers: { "x-dsh-auth-token": "account-token" },
			reject: async () => { rejections.push("account-token"); }
		};
	}
	throw new Error(`unexpected route ${request.route}`);
};

let route;
const webCtx = {
	webServer: {
		register(spec) {
			route = spec;
			return () => {};
		}
	},
	deepseekAuth: {
		async authorize(request) {
			authorizationRequests.push(request);
			return releaseAuthorization(request);
		}
	},
	logger: { warn: () => {} },
	effect: (fn) => fn()
};

/**
 * Build a composition that supplies the two services the route needs and no
 * legacy Connection or credentials service, which is the shape the running
 * Web composition has.
 * @param services - additional services, if a test needs one.
 */
function compositionContext(services = {}) {
	return {
		get: (name) => {
			if (name === "webServer" || name === "deepseekAuth") return webCtx;
			return services[name];
		},
		inject: (names, callback) => {
			if (names.includes("webServer") && names.includes("deepseekAuth")) callback(webCtx);
		},
		effect: (fn) => fn(),
		logger: { warn: () => {} }
	};
}

apply(compositionContext());
const originalRoute = route;

assert.notEqual(route, undefined, "the route registers without a Connection service");
assert.equal(route.kind, "exact", "the route owns its path rather than sharing the /api prefix");
assert.equal(route.path, "/api/dsh-balance");
// WebServer authenticates the page before the handler runs; a route that still
// reached for the removed Connection rejection would answer 400 instead.
assert.equal(route.auth, "required", "the route is admitted only for an authenticated page");

function request(body, headers = {}) {
	return {
		method: "POST",
		headers,
		async *[Symbol.asyncIterator]() {
			yield Buffer.from(JSON.stringify(body));
		}
	};
}

function response() {
	return {
		status: undefined,
		body: undefined,
		writeHead(status) {
			this.status = status;
		},
		end(payload) {
			this.body = JSON.parse(payload);
		}
	};
}

async function callOn(routeSpec, body, headers) {
	const res = response();
	await routeSpec.handler(request(body, headers), res);
	return res;
}

async function call(body, headers) {
	return callOn(route, body, headers);
}

const api = await call({ provider: "deepseek-official" });
assert.equal(api.status, 200);
assert.equal(api.body.kind, "ok");
assert.equal(api.body.source, "DeepSeek API Key");
assert.equal(api.body.isAvailable, true);
assert.equal(api.body.wallets[0].balance, "223.06");
assert.equal(api.body.cached, false, "the first read of a credential is fresh");
assert.equal(seen.at(-1).url, "/user/balance", "the released endpoint carries the balance path");
assert.equal(seen.at(-1).headers.authorization, "Bearer api-key");
assert.deepEqual(authorizationRequests.at(-1), {
	consumer: "ui-balance",
	accepts: ["api-key", "account"],
	billing: "auto",
	route: "deepseek-official",
	destination: { path: "/user/balance" }
}, "the plugin asks the authentication service for the route's billing and the balance path");

const account = await call({ provider: "deepseek-account" });
assert.equal(account.body.kind, "ok");
assert.equal(account.body.source, "DeepSeek Account");
assert.equal(account.body.wallets[0].balance, "0.54");
assert.equal(seen.at(-1).headers["x-dsh-auth-token"], "account-token");
assert.equal(seen.at(-1).headers.authorization, undefined);

// An account-route conversation falls back to the API key, exactly as its model
// requests do; the card names the credential that actually paid.
releaseAuthorization = () => ({
	kind: "api-key",
	endpoint: `${platformUrl}/user/balance`,
	headers: { authorization: "Bearer api-key" }
});
const fallback = await call({ provider: "deepseek-account" });
assert.equal(fallback.body.kind, "ok");
assert.equal(fallback.body.source, "DeepSeek API Key", "the source follows the released credential, not the route");
assert.equal(seen.at(-1).headers.authorization, "Bearer api-key");

const authorizationCallsBeforeUnsupported = authorizationRequests.length;
releaseAuthorization = () => { throw new Error("unsupported providers must not ask for a credential"); };
const unsupported = await call({ provider: "openai" });
assert.equal(unsupported.body.kind, "unsupported");
assert.equal(unsupported.body.provider, "openai");
assert.equal(authorizationRequests.length, authorizationCallsBeforeUnsupported, "an unrelated provider never touches the credential service");

releaseAuthorization = () => undefined;
const missing = await call({ provider: "deepseek-official" });
assert.equal(missing.status, 200);
assert.equal(missing.body.kind, "missing-credential");
assert.equal(missing.body.source, "DeepSeek API Key");

releaseAuthorization = () => { throw new Error("deepseek-auth: the api-key deployment does not resolve"); };
const brokenCredential = await call({ provider: "deepseek-official" });
assert.equal(brokenCredential.status, 200, "a broken credential configuration is a card failure, not a malformed request");
assert.equal(brokenCredential.body.kind, "auth-error");
assert.match(brokenCredential.body.message, /does not resolve/);

// A rejected credential is invalidated through its own rejection so later reads
// do not resend it.
releaseAuthorization = () => ({
	kind: "account",
	endpoint: `${platformUrl}/user/balance`,
	headers: { "x-dsh-auth-token": "expired-token" },
	reject: async () => { rejections.push("expired-token"); }
});
const expired = await call({ provider: "deepseek-account" });
assert.equal(expired.body.kind, "http-error");
assert.equal(expired.body.status, 401);
assert.deepEqual(rejections, ["expired-token"], "an HTTP 401 rejects the exact credential");

// A credential withdrawn while its request is in flight ends the read instead of
// reporting a platform failure.
const revoked = new AbortController();
revoked.abort();
releaseAuthorization = () => ({
	kind: "account",
	endpoint: `${platformUrl}/user/balance`,
	headers: { "x-dsh-auth-token": "revoked-token" },
	revoked: revoked.signal
});
const withdrawn = await call({ provider: "deepseek-account" });
assert.equal(withdrawn.body.kind, "credential-revoked");

const wrongMethod = response();
await route.handler({ method: "GET", headers: {} }, wrongMethod);
assert.equal(wrongMethod.status, 405);
assert.equal(wrongMethod.body.kind, "method-not-allowed");

const badBody = await call("not an object");
assert.equal(badBody.status, 400);

// The same credential is read once per cache window, so two sessions that
// select the same provider do not each spend a platform query.
releaseAuthorization = (request) => {
	if (request.route === "deepseek-official") {
		return { kind: "api-key", endpoint: `${platformUrl}/user/balance`, headers: { authorization: "Bearer api-key" } };
	}
	return {
		kind: "account",
		endpoint: `${platformUrl}/user/balance`,
		headers: { "x-dsh-auth-token": "account-token" },
		reject: async () => {}
	};
};
const platformCallsAfterFirstReads = seen.length;
const repeated = await call({ provider: "deepseek-official" });
assert.equal(repeated.body.kind, "ok");
assert.equal(repeated.body.cached, true, "a repeated read of the same credential is served from the cache");
assert.equal(repeated.body.wallets[0].balance, "223.06");
assert.equal(seen.length, platformCallsAfterFirstReads, "the cached answer costs no further platform request");

// A forced read refreshes the entry, and its own result restarts the window.
const forced = await call({ provider: "deepseek-official", force: true });
assert.equal(forced.body.cached, false, "a forced read bypasses the cache");
assert.equal(seen.length, platformCallsAfterFirstReads + 1, "a forced read does reach the platform");

// A read that races the forced update is served from the entry it just wrote.
const afterForce = await call({ provider: "deepseek-official" });
assert.equal(afterForce.body.cached, true, "a forced read restarts the window for the same credential");

// Another credential is a different entry, not a hit on this one.
const accountAgain = await call({ provider: "deepseek-account" });
assert.equal(accountAgain.body.cached, true, "each credential is cached on its own");

// Every answer carries how long its entry stays usable, which is what the page
// schedules its next automatic read from.
assert.equal(typeof forced.body.expiresInMs, "number", "an answer carries the remaining lifetime of its entry");
assert.ok(forced.body.expiresInMs > 290000 && forced.body.expiresInMs <= 300000, "a forced answer reports almost the whole window");
assert.ok(afterForce.body.expiresInMs > 0 && afterForce.body.expiresInMs <= 300000, "a cached answer reports the remainder of its window");

// Requests that arrive together for one credential share a single platform call:
// several pages whose entry expires at the same moment cost one query, not one each.
const raced = [];
apply(compositionContext(), { cacheTtlMs: 0 });
raced.push(route);
const callsBeforeRace = seen.length;
const raceResponses = [response(), response(), response()];
await Promise.all(raceResponses.map((res) => raced[0].handler(request({ provider: "deepseek-official" }), res)));
assert.equal(seen.length, callsBeforeRace + 1, "three simultaneous reads of one credential cost one platform request");
for (const res of raceResponses) {
	assert.equal(res.body.kind, "ok");
	assert.equal(res.body.cached, false, "every waiter receives the shared platform answer");
	assert.equal(res.body.wallets[0].balance, "223.06");
	// A window below the floor is served as the floor, because the page schedules
	// whatever it is told and would otherwise re-ask at network speed.
	assert.ok(res.body.expiresInMs > 900 && res.body.expiresInMs <= 1000, "a zero-length window is raised to the one-second floor");
}

// The endpoint comes from the authorization rather than a constant here, so a
// deployment that redirects DeepSeek moves the balance read with it.
const movedComposition = [];
releaseAuthorization = () => ({
	kind: "api-key",
	endpoint: `${movedUrl}/user/balance`,
	headers: { authorization: "Bearer api-key" }
});
apply(compositionContext());
movedComposition.push(route);
const movedRead = await callOn(movedComposition[0], { provider: "deepseek-official" });
assert.equal(movedRead.body.kind, "ok");
assert.equal(movedRead.body.wallets[0].balance, "300.00", "the released endpoint is the one the read reaches");
assert.equal(seen.at(-1).url, "/user/balance", "only the deployment's origin is replaced; the path stays the balance path");

// The original composition still serves the entry it stored; the moved
// composition's read did not replace it.
releaseAuthorization = () => ({
	kind: "api-key",
	endpoint: `${platformUrl}/user/balance`,
	headers: { authorization: "Bearer api-key" }
});
const original = await callOn(originalRoute, { provider: "deepseek-official" });
assert.equal(original.body.cached, true);
assert.equal(original.body.wallets[0].balance, "223.06");

await new Promise((resolve) => platform.close(resolve));
await new Promise((resolve) => moved.close(resolve));
console.log("balance host contract checks passed");
