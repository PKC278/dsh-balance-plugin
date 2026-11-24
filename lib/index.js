/**
* Host half of the DeepSeek balance card.
*
* The browser cannot access provider credentials, so this half owns the single
* privileged operation: obtain a credential that can pay for the selected route,
* request the balance endpoint with it, and hand the browser only the resulting
* amounts. The credential itself never crosses into the page.
*
* Credential selection and the deployment behind it belong to
* `ctx.deepseekAuth`, the service the model routes themselves use. It orders the
* credential kinds by the route's billing, binds each kind to the deployment the
* route's settings name, and releases ready-to-send request headers. This half
* therefore carries neither a credential reference nor an endpoint: redirecting
* DeepSeek to another Messages-compatible deployment moves the balance read with
* it, and the account sign-in is released only for the inference origin it was
* granted for. When the balance endpoint answers HTTP 401, the credential's own
* invalidation runs, so a rejected key or sign-in is not retried for the rest of
* its cache window.
*
* The cache belongs to this half as well, so the page never has to judge it: a
* request either allows reuse, in which case an entry still inside its window is
* answered as it stands, or forces a platform read. Every successful answer
* carries how long its entry stays usable, which is what the page schedules its
* next automatic request from, so a reconfigured `cacheTtlMs` moves the page's
* cadence with it instead of leaving a second constant behind. The window itself
* is floored at `MIN_CACHE_TTL_MS`, since the page no longer clamps what it is
* given. Requests that arrive together for one credential share a single
* platform call, so several open pages cost one query per window rather than one
* per page.
*
* Only the two DeepSeek routes are queried, matching the providers whose
* balances this endpoint reports: the official API key and the signed-in
* account. Any other selected provider resolves to `unsupported`, so no
* credential of an unrelated vendor is ever accessed.
*
* The route is admitted by WebServer's own authentication policy, which the
* page's session cookie satisfies. A token carried by this half would have to
* reach the page through the boot payload, which the desktop shell snapshots
* once at host start, so a plugin installed mid-session could never obtain it;
* the route's `required` policy also keeps the Connection source fence in force
* without this package naming Connection at all.
*/
import { createHash } from "node:crypto";

/** Exact route the balance card calls. */
const ROUTE = "/api/dsh-balance";
/**
* Balance route below the origin of the deployment that pays for the request.
* The platform exposes it at its root while provider endpoints carry their
* protocol prefix, which is why only a path is named here.
*/
const BALANCE_PATH = "/user/balance";
/** Request timeout; the card retries on the next poll after a failure. */
const REQUEST_TIMEOUT_MS = 8000;
/** Cap on the response body read from DeepSeek. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** How long a successful read is reused for the same credential. */
const DEFAULT_CACHE_TTL_MS = 300000;
/**
* Shortest cache window this half honours. It lives here because the page
* schedules its next read straight from that window and no longer clamps it
* itself: a window of zero would have the page re-ask at network speed, and every
* one of those reads would reach the platform.
*/
const MIN_CACHE_TTL_MS = 1000;
/** Entries kept before the oldest is dropped, so a stream of credentials cannot grow the cache without bound. */
const MAX_CACHE_ENTRIES = 32;
/** Domain separator of the cache key; the version marks the endpoint-shaped key. */
const CACHE_KEY_PREFIX = "dsh-balance-cache-v2";
/** Credential kinds the balance endpoint accepts; the authentication service orders them. */
const AUTH_ACCEPTS = ["api-key", "account"];
/** Label of each credential kind, shown as the amount's source. */
const AUTH_KIND_LABELS = {
	"api-key": "DeepSeek API Key",
	account: "DeepSeek Account"
};

/**
* The only providers this plugin queries, keyed by LLM route. A route that is
* absent here is refused rather than guessed at, so no credential of another
* vendor is ever accessed or sent. The label names the route when no credential
* of any kind resolved.
*/
const PROVIDERS = {
	"deepseek-official": { label: AUTH_KIND_LABELS["api-key"] },
	"deepseek-account": { label: AUTH_KIND_LABELS.account }
};

/** Route entry of a provider, when it is one of the DeepSeek routes. */
function providerEntry(provider) {
	if (typeof provider !== "string" || provider === "") return undefined;
	return Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : undefined;
}

/** Write one JSON response and end it. */
function sendJson(response, status, body) {
	const payload = JSON.stringify(body);
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(payload)
	});
	response.end(payload);
}

/** Read and parse the request body, rejecting anything that is not a small JSON object. */
async function readJsonBody(request) {
	const chunks = [];
	let bytes = 0;
	for await (const chunk of request) {
		bytes += chunk.length;
		if (bytes > 16 * 1024) throw new Error("request body too large");
		chunks.push(chunk);
	}
	if (chunks.length === 0) return {};
	const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("request body must be a JSON object");
	return parsed;
}

/** Read one decimal amount from the platform payload without losing precision. */
function amountOf(value) {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/**
* Normalize the platform payload into the small shape the card renders.
* The platform names the headline amount `total_balance`; older payloads call it
* `balance`, so both are accepted in that order.
*/
function summarize(payload) {
	const wallets = Array.isArray(payload.balance_infos)
		? payload.balance_infos.map((wallet) => {
			const source = wallet !== null && typeof wallet === "object" ? wallet : {};
			return {
				currency: typeof source.currency === "string" ? source.currency : "CNY",
				balance: amountOf(source.total_balance) ?? amountOf(source.balance),
				granted: amountOf(source.granted_balance),
				toppedUp: amountOf(source.topped_up_balance)
			};
		}).filter((wallet) => wallet.balance !== undefined)
		: [];
	return { isAvailable: payload.is_available === true, wallets };
}

/**
* Fingerprint one request for the cache. The credential is hashed rather than
* stored, so the map never holds a secret, and two sessions that end up sending
* the same credential share a single entry. The endpoint is part of the key, so
* a redeployed deployment never answers from another deployment's entry.
* @param provider - LLM provider route.
* @param endpoint - absolute URL the request will reach.
* @param headers - the credential headers about to be sent.
* @returns a stable cache key.
*/
function fingerprint(provider, endpoint, headers) {
	return createHash("sha256").update(CACHE_KEY_PREFIX).update("\0").update(provider).update("\0").update(endpoint).update("\0").update(JSON.stringify(Object.entries(headers).sort(([left], [right]) => left.localeCompare(right)))).digest("hex");
}

/**
* DeepSeek balance card: route admission and the single platform request.
* @param ctx - Host plugin context.
* @param config - optional `cacheTtlMs` override.
*/
export function apply(ctx, config = {}) {
	const configuredTtlMs = Number.isFinite(config.cacheTtlMs) && config.cacheTtlMs >= 0 ? config.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
	// A window shorter than the floor is served as the floor: the page schedules
	// whatever it is told, so a very short window would only make it ask again.
	const cacheTtlMs = Math.max(MIN_CACHE_TTL_MS, configuredTtlMs);
	/** Successful reads by credential fingerprint; a new read for the same credential replaces its entry. */
	const cache = new Map();
	/** Platform read in progress per fingerprint, awaited by every request that arrives while it runs. */
	const inFlight = new Map();

	/**
	* Ask the authentication service for a credential that can pay for one DeepSeek
	* route. The service reads the route's billing order, so a conversation on the
	* account route falls back to the API key exactly as its model requests do, and
	* the released headers belong to the deployment that route names.
	* @param auth - the mounted DeepSeek authentication service.
	* @param provider - LLM provider route.
	* @returns the authorization, or undefined when no kind has a credential.
	*/
	const authorizeBalance = (auth, provider) => auth.authorize({
		consumer: "ui-balance",
		accepts: AUTH_ACCEPTS,
		billing: "auto",
		route: provider,
		destination: { path: BALANCE_PATH }
	});

	/** Ask the platform for the wallets this credential can see. */
	const fetchBalance = async (authorization) => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		// A sign-out aborts the credential while a read may still carry it, so the
		// platform request ends with the same lifetime as the credential.
		const signal = authorization.revoked === undefined
			? controller.signal
			: AbortSignal.any([controller.signal, authorization.revoked]);
		try {
			const response = await fetch(authorization.endpoint, {
				method: "GET",
				headers: { accept: "application/json", ...authorization.headers },
				signal
			});
			const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
			if (response.status === 401 && authorization.reject !== undefined) {
				// The destination has rejected this exact credential; invalidating it keeps
				// every later request from resending it. Its own failure is contained, so the
				// platform rejection remains the failure this read reports.
				try {
					await authorization.reject();
				} catch (_invalidationFailed) {
					// The destination's rejection is the failure to report; the next 401 retries.
				}
			}
			if (!response.ok) return { kind: "http-error", status: response.status, message: text.slice(0, 400) };
			let payload;
			try {
				payload = JSON.parse(text);
			} catch (_invalid) {
				return { kind: "invalid-response", message: text.slice(0, 200) };
			}
			return { kind: "ok", payload: summarize(payload) };
		} catch (error) {
			if (authorization.revoked?.aborted === true) return { kind: "credential-revoked", message: "the credential was withdrawn" };
			return { kind: "network-error", message: error instanceof Error ? error.message : String(error) };
		} finally {
			clearTimeout(timer);
		}
	};

	/**
	* Read the platform at most once per credential at a time. A request that
	* arrives while a read for the same credential is running awaits that read
	* instead of starting a second one, which is what keeps several pages whose
	* entry expires together from spending one query each.
	* @param key - credential fingerprint.
	* @param authorization - credential and endpoint for this request.
	* @returns the platform result, shared by every waiter and storing the entry.
	*/
	const upstreamOnce = (key, authorization) => {
		const pending = inFlight.get(key);
		if (pending !== undefined) return pending;
		const started = fetchBalance(authorization).then((result) => {
			if (result.kind === "ok") {
				if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
					const oldest = cache.keys().next();
					if (!oldest.done) cache.delete(oldest.value);
				}
				cache.set(key, { at: Date.now(), result });
			}
			return result;
		}).finally(() => {
			// Only this call may clear the slot: deleting by key could drop the pending
			// read a later request has already registered under the same fingerprint.
			if (inFlight.get(key) === started) inFlight.delete(key);
		});
		inFlight.set(key, started);
		return started;
	};

	/**
	* How long one cached entry stays usable. It is the only cache fact the page is
	* allowed to schedule from, which keeps the subtraction on this side of the
	* route. A partly spent entry can therefore report a few milliseconds; the next
	* read then finds the window closed and refreshes it.
	* @param entry - the cached entry, or undefined when no read has stored one.
	* @returns milliseconds left of that entry's window.
	*/
	const remainingOf = (entry) => Math.max(0, cacheTtlMs - (entry === undefined ? 0 : Date.now() - entry.at));

	/**
	* Request once through the cache. A plain request is answered from a valid
	* entry and reaches the platform once it has expired; a forced request always
	* reaches the platform. Only a successful answer is stored, so a failure or an
	* unavailable account is retried on the next request instead of being frozen
	* for the whole window, and every successful request restarts that window from
	* now.
	* @param key - credential fingerprint.
	* @param authorization - credential and endpoint for this request.
	* @param force - bypass the entry and refresh it.
	* @returns the answer, carrying the remaining lifetime of its entry.
	*/
	const readBalance = async (key, authorization, force) => {
		const entry = cache.get(key);
		if (!force && entry !== undefined && Date.now() - entry.at < cacheTtlMs) {
			return { ...entry.result, cached: true, expiresInMs: remainingOf(entry) };
		}
		const result = await upstreamOnce(key, authorization);
		if (result.kind !== "ok") return { ...result, cached: false };
		return { ...result, cached: false, expiresInMs: remainingOf(cache.get(key)) };
	};

	ctx.inject(["webServer", "deepseekAuth"], (webCtx) => {
		webCtx.effect(() => webCtx.webServer.register({
			kind: "exact",
			path: ROUTE,
			// The card is ambient session state; only an authenticated page may ask for it.
			// Hiding the route behind a token of its own would break a plugin installed
			// mid-session, because the boot payload cannot gain one after the page loaded.
			auth: "required",
			handler: async (request, response) => {
				try {
					if (request.method !== "POST") {
						sendJson(response, 405, { kind: "method-not-allowed" });
						return;
					}
					const body = await readJsonBody(request);
					const provider = typeof body.provider === "string" ? body.provider : "";
					const entry = providerEntry(provider);
					if (entry === undefined) {
						sendJson(response, 200, { kind: "unsupported", provider });
						return;
					}
					let authorization;
					try {
						authorization = await authorizeBalance(webCtx.deepseekAuth, provider);
					} catch (error) {
						// A broken credential configuration is not a malformed page request: report
						// it as the card's failure state instead of a 400 the page cannot explain.
						webCtx.logger?.warn(error instanceof Error ? error : new Error(String(error)));
						sendJson(response, 200, {
							kind: "auth-error",
							provider,
							source: entry.label,
							message: error instanceof Error ? error.message : String(error)
						});
						return;
					}
					if (authorization === undefined) {
						sendJson(response, 200, { kind: "missing-credential", provider, source: entry.label });
						return;
					}
					// The source follows the credential that actually pays, which differs from
					// the route when an account-route conversation falls back to the API key.
					const source = AUTH_KIND_LABELS[authorization.kind] ?? entry.label;
					const key = fingerprint(provider, authorization.endpoint, authorization.headers);
					// `force` is the whole cache decision the page gets to make: it is
					// absent on the automatic path and set by a click and by the end of a
					// turn, which are the two moments the page knows the amount is stale.
					const result = await readBalance(key, authorization, body.force === true);
					sendJson(response, 200, result.kind === "ok"
						? { kind: "ok", provider, source, cached: result.cached, expiresInMs: result.expiresInMs, ...result.payload }
						: { kind: result.kind, provider, source, status: result.status, message: result.message });
				} catch (error) {
					webCtx.logger?.warn(error instanceof Error ? error : new Error(String(error)));
					sendJson(response, 400, { kind: "bad-request" });
				}
			}
		}), "ui-balance: balance route");
	});
}

export const name = "ui-balance";
