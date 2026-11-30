import { fetchWithRetry, isApplicationRateLimit, retryAfterMs, RETRY_DELAYS_MS } from "./faucetFetch.mjs";
import { fetchFaucetStatus } from "./faucetClient.mjs";
import { fetchPrize } from "./prizeClient.mjs";

// A minimal Response stand-in: headers.get, json(), and clone() like the real one (the body can be read once per copy).
const response = (status, body, headers = {}) => {
  const make = () => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => (typeof body === "string" ? JSON.parse(body) : body),
    clone: () => make(),
  });
  return make();
};
const APP_LIMIT = () => response(429, { error: "rate_limited" }, { "retry-after": "600" });
const AWS_THROTTLE = () => response(429, { Message: "Rate Exceeded." });
const noSleep = { sleep: async () => {} };

describe("faucet fetch retry", () => {
  test("the faucet's own 429 rate_limited is returned at once: exactly one call", async () => {
    const fetchImpl = jest.fn(async () => response(429, { error: "rate_limited" }));
    const result = await fetchWithRetry(fetchImpl, "https://f.example/status", { method: "GET" }, noSleep);
    expect(result.status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await result.json()).toEqual({ error: "rate_limited" }); // the caller can still read the body
  });

  test("an AWS throttle (429 that is not the faucet's JSON) is retried, then the real answer is used", async () => {
    const answers = [AWS_THROTTLE(), response(429, "not json at all"), response(200, { open: true })];
    const fetchImpl = jest.fn(async () => answers.shift());
    const delays = [];
    const result = await fetchWithRetry(fetchImpl, "https://f.example/status", {}, { sleep: async (ms) => { delays.push(ms); }, random: () => 0.5 });
    expect(result.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([1000, 3000]);
  });

  test("a Retry-After longer than the largest delay (600 s) is not retried, whatever the body", async () => {
    const fetchImpl = jest.fn(async () => response(429, { Message: "Rate Exceeded." }, { "retry-after": "600" }));
    const result = await fetchWithRetry(fetchImpl, "https://f.example/status", {}, noSleep);
    expect(result.status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("a short Retry-After (at most 15 s) is honoured as the next delay", async () => {
    const answers = [response(503, null, { "retry-after": "2" }), response(429, null, { "retry-after": "15" }), response(200, {})];
    const delays = [];
    await fetchWithRetry(async () => answers.shift(), "u", {}, { sleep: async (ms) => { delays.push(ms); }, random: () => 1 });
    expect(delays).toEqual([2000, 15000]);
  });

  test("502-504 and network errors are still retried", async () => {
    const answers = [response(502, null), response(504, null), null, response(200, {})];
    const fetchImpl = jest.fn(async () => { const next = answers.shift(); if (!next) throw new TypeError("Failed to fetch"); return next; });
    expect((await fetchWithRetry(fetchImpl, "u", {}, noSleep)).status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  test("Retry-After parsing: seconds, an HTTP date, absent", () => {
    expect(retryAfterMs(response(429, null, { "retry-after": "7" }))).toBe(7000);
    expect(retryAfterMs(response(429, null, { "retry-after": new Date(1_000_000 + 30_000).toUTCString() }), 1_000_000)).toBe(30_000);
    expect(retryAfterMs(response(429, null))).toBeNull();
    expect(retryAfterMs({ status: 429 })).toBeNull();
  });

  test("isApplicationRateLimit is only ever true for a 429", async () => {
    expect(await isApplicationRateLimit(APP_LIMIT())).toBe(true);
    expect(await isApplicationRateLimit(AWS_THROTTLE())).toBe(false);
    expect(await isApplicationRateLimit(response(400, { error: "rate_limited" }))).toBe(false);
    expect(await isApplicationRateLimit(response(429, null, { "retry-after": String(Math.max(...RETRY_DELAYS_MS) / 1000) }))).toBe(false);
  });

  test("callers keep their fallbacks: the faucet's 429 is 'unknown' for /prize and /status, after one call", async () => {
    const prizeFetch = jest.fn(async () => APP_LIMIT());
    expect((await fetchPrize({ faucetUrl: "https://f.example", fetchImpl: prizeFetch, retry: noSleep })).published).toBeNull();
    expect(prizeFetch).toHaveBeenCalledTimes(1);
    const statusFetch = jest.fn(async () => APP_LIMIT());
    expect((await fetchFaucetStatus({ faucetUrl: "https://f.example", fetchImpl: statusFetch, retry: noSleep })).open).toBeNull();
    expect(statusFetch).toHaveBeenCalledTimes(1);
  });
});
