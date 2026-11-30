// The read-only faucet function (index.readHandler): only the public GETs, never the key, same rate limits as the signing function.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { Wallet } from "ethers";

const require = createRequire(import.meta.url);
const { createFaucetHandler, READ_ONLY_ROUTES, loadConfig } = require("../../infrastructure/faucet/handler.js");
const { createMemoryStore } = require("../../infrastructure/faucet/memoryStore.js");

const CONFIG = { chainId: 23293, amountWei: 10n ** 17n, rateLimit: 1000, globalRateLimit: 10000, rateWindowSeconds: 600, leaseSeconds: 60, confirmTimeoutMs: 1000, absentChecks: 1, absentDelayMs: 0, sweepAddress: "0x00000000000000000000000000000000000000aa" };
const parse = (response) => JSON.parse(response.body);

const setup = ({ config = {} } = {}) => {
  const store = createMemoryStore();
  const keyReads = { count: 0 };
  const common = { store, chain: {}, config: { ...CONFIG, ...config }, getRateSalt: async () => "shared-salt", now: () => 1_700_000_000_000, log: () => {} };
  const read = createFaucetHandler({ ...common, readOnly: true, getPrivateKey: async () => { keyReads.count += 1; throw new Error("read-only"); }, getAdminSecret: async () => null });
  const signer = createFaucetHandler({ ...common, getPrivateKey: async () => Wallet.createRandom().privateKey, getAdminSecret: async () => null });
  const call = (handler, path, method = "GET", { body, ip = "198.51.100.9" } = {}) => handler({
    rawPath: path, body: body === undefined ? undefined : JSON.stringify(body), requestContext: { http: { method, sourceIp: ip } },
  });
  return { store, read, signer, call, keyReads };
};

test("serves exactly the public GETs: /status, /sweep/config, /prize, /inbox", async () => {
  const t = setup();
  assert.deepEqual(Object.keys(READ_ONLY_ROUTES).sort(), ["/inbox", "/prize", "/status", "/sweep/config"]);
  await t.store.setState(true, 100);
  await t.store.setPrize({ winnerAddress: Wallet.createRandom().address, drawId: "d" }, 100);
  assert.deepEqual(parse(await t.call(t.read, "/status")), { open: true, updatedAt: new Date(100_000).toISOString(), pidMode: "allowlist" });
  assert.equal(parse(await t.call(t.read, "/prize")).published, true);
  const config = parse(await t.call(t.read, "/sweep/config"));
  assert.equal(config.sweepAddress.toLowerCase(), CONFIG.sweepAddress);
  assert.equal(config.chainId, 23293);
  assert.equal((await t.call(t.read, "/inbox")).statusCode, 400, "inbox runs (and refuses a request without a signature)");
  assert.equal(t.keyReads.count, 0, "the key is never asked for");
});

test("every other route answers 404 (or 405 for a wrong method), and nothing is written", async () => {
  const t = setup();
  for (const path of ["/claim", "/prize/claim", "/inbox/ack", "/sweep/arm", "/sweep/heartbeat", "/admin/state", "/admin/status", "/admin/prize", "/admin/prize/claim", "/admin/messages", "/admin/sweeps", "/seller-bots/deployed", "/nope"]) {
    for (const method of ["GET", "POST"]) {
      const response = await t.call(t.read, path, method, { body: method === "POST" ? { pid: "x", address: Wallet.createRandom().address } : undefined });
      assert.equal(response.statusCode, 404, `${method} ${path}`);
    }
  }
  assert.equal((await t.call(t.read, "/status", "POST")).statusCode, 405);
  assert.equal((await t.call(t.read, "/prize", "POST")).statusCode, 405);
  assert.equal(t.store.pids.size, 0);
  assert.equal(t.store.prizeClaims.size, 0);
  assert.equal(t.keyReads.count, 0);
});

test("a sweep config without a configured sweep address answers null instead of reading the key", async () => {
  const t = setup({ config: { sweepAddress: "" } });
  const config = parse(await t.call(t.read, "/sweep/config"));
  assert.equal(config.sweepAddress, null);
});

test("rate limits are shared with the signing function (same table, scopes and salt)", async () => {
  const t = setup({ config: { statusRateLimit: 3 } });
  assert.equal((await t.call(t.read, "/status")).statusCode, 200);
  assert.equal((await t.call(t.signer, "/status")).statusCode, 200);
  assert.equal((await t.call(t.read, "/status")).statusCode, 200);
  assert.equal((await t.call(t.signer, "/status")).statusCode, 429, "the fourth request from the same caller is over the limit on either function");
  assert.equal((await t.call(t.read, "/status")).statusCode, 429);
  assert.equal((await t.call(t.read, "/status", "GET", { ip: "203.0.113.5" })).statusCode, 200, "another caller is not affected");
});

test("/status does not use the small /claim limit: a lab behind one address can load many pages", async () => {
  const t = setup({ config: { rateLimit: 2, globalRateLimit: 5 } });
  for (let i = 0; i < 50; i += 1) assert.equal((await t.call(t.read, "/status")).statusCode, 200, `page load ${i + 1}`);
  const tight = setup({ config: { rateLimit: 1000, globalRateLimit: 10000, statusRateLimit: 1000, statusGlobalRateLimit: 2 } });
  const codes = [];
  for (let i = 0; i < 3; i += 1) codes.push((await tight.call(tight.read, "/status", "GET", { ip: `192.0.2.${i}` })).statusCode);
  assert.deepEqual(codes, [200, 200, 429], "the global status limit still applies");
});

test("status limits: defaults 3000 / 30000; a value that is not a number falls back instead of switching the limit off", () => {
  const base = { FAUCET_PID_MODE: "allowlist", CHAIN_ID: "23295", FAUCET_AMOUNT_WEI: "1" };
  const defaults = loadConfig(base);
  assert.equal(defaults.statusRateLimit, 3000);
  assert.equal(defaults.statusGlobalRateLimit, 30000);
  const tuned = loadConfig({ ...base, STATUS_RATE_LIMIT_PER_WINDOW: "500", STATUS_GLOBAL_RATE_LIMIT_PER_WINDOW: "0" });
  assert.equal(tuned.statusRateLimit, 500);
  assert.equal(tuned.statusGlobalRateLimit, 0, "0 is a deliberate value (every /status refused), not a typo");
  const typo = loadConfig({ ...base, STATUS_RATE_LIMIT_PER_WINDOW: "3k", STATUS_GLOBAL_RATE_LIMIT_PER_WINDOW: "-5" });
  assert.equal(typo.statusRateLimit, 3000);
  assert.equal(typo.statusGlobalRateLimit, 30000);
});
