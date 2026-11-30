// Shared helpers for the faucet's public page-load GETs.
//
// The signing faucet Lambda runs with reserved concurrency 1 on purpose (one signer, sequential nonces), so when several
// requests arrive at once (a page load sends /status, /sweep/config, /prize ... together; a lab loads many pages at once)
// AWS answers 429 "ReservedFunctionConcurrentInvocationLimitExceeded" for all but one. Those answers, and network
// errors, say nothing about the data: they are retried with backoff and jitter, and when every try failed the caller
// must treat the result as UNKNOWN, never as a real answer (for example "no prize published").
//
// The read-only routes can also be served by a separate read-only Lambda without that limit (REACT_APP_FAUCET_READ_URL,
// see infrastructure/faucet/README.md "Read-only function"). faucetReadUrl() picks it for the configured faucet.

export const RETRY_DELAYS_MS = [1000, 3000, 7000, 15000]; // 5 tries in all, about 26 s in the worst case
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const trimUrl = (value) => String(value || "").trim().replace(/\/+$/, "");

export const isRetryableStatus = (status) => RETRYABLE_STATUSES.has(status);
// +-25 % so a lab full of pages that loaded together does not retry in lockstep.
export const jitteredDelay = (ms, random = Math.random) => Math.round(ms * (0.75 + random() * 0.5));

// Retry-After in ms (delta seconds or an HTTP date), or null when absent or unreadable. Cross-origin, the browser only
// exposes it when the server lists it in Access-Control-Expose-Headers; without it this is null and the body decides.
export const retryAfterMs = (response, nowMs = Date.now()) => {
  const raw = response?.headers?.get?.("retry-after");
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const text = String(raw).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
};

// The faucet's own per-window limit answers 429 { "error": "rate_limited" } with Retry-After = the window (600 s). Retrying
// it cannot succeed within our delays and only adds to the caller's counters, so it is final. AWS throttles (429 with
// "Rate Exceeded" / ReservedFunctionConcurrentInvocationLimitExceeded, not that JSON) clear in moments and are retried.
const readJsonQuietly = async (response) => {
  try {
    const copy = typeof response.clone === "function" ? response.clone() : response;
    return typeof copy.json === "function" ? await copy.json() : null;
  } catch {
    return null;
  }
};
export const isApplicationRateLimit = async (response, delays = RETRY_DELAYS_MS, nowMs = Date.now()) => {
  if (response?.status !== 429) return false;
  const after = retryAfterMs(response, nowMs);
  if (after !== null && after > Math.max(0, ...delays)) return true;
  const body = await readJsonQuietly(response);
  return body !== null && typeof body === "object" && body.error === "rate_limited";
};

// fetch() with retries on network errors, AWS throttles (429) and 502/503/504. Resolves the last Response (which may still be
// a retryable status once the tries are used up, or the faucet's own 429 "rate_limited", returned at once) or rejects with
// the last network error. A short Retry-After (no longer than the largest delay) replaces the next delay.
export const fetchWithRetry = async (fetchImpl, url, init, { delays = RETRY_DELAYS_MS, sleep = defaultSleep, random = Math.random, now = Date.now } = {}) => {
  for (let attempt = 0; ; attempt += 1) {
    let response = null;
    let failure = null;
    try { response = await fetchImpl(url, init); } catch (error) { failure = error || new Error("network"); }
    const retry = failure !== null || (isRetryableStatus(response.status) && !(await isApplicationRateLimit(response, delays, now())));
    if (!retry || attempt >= delays.length) {
      if (failure) throw failure;
      return response;
    }
    const after = failure === null ? retryAfterMs(response, now()) : null;
    await sleep(after !== null ? after : jitteredDelay(delays[attempt], random));
  }
};

// The base URL for the public read-only GETs of `faucetUrl`: REACT_APP_FAUCET_READ_URL when it is set and `faucetUrl` is
// the configured REACT_APP_FAUCET_URL, otherwise `faucetUrl` itself (an older stack without the read-only function).
export const faucetReadUrl = (faucetUrl, env = process.env) => {
  const asked = trimUrl(faucetUrl);
  const read = trimUrl(env.REACT_APP_FAUCET_READ_URL);
  return read && asked && asked === trimUrl(env.REACT_APP_FAUCET_URL) ? read : asked;
};
