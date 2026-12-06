"use strict";
// Protected faucet Lambda: pays a fixed amount ONCE to a participant code (pid) on the allowlist.
//
// Guarantees
//  * Only pids whose SHA-256 digest is in the table can claim; raw pids are never stored or logged.
//  * Exactly-once per pid, also under parallel requests: a conditional DynamoDB update (a lease)
//    lets one request win; the signed transaction is stored BEFORE it is broadcast, so a retry
//    after a crash re-broadcasts the same transaction (same nonce) instead of paying twice.
//  * Rate limit per caller and globally, evaluated BEFORE the pid lookup so guessing codes is throttled too.
//    Caller records are keyed by an HMAC of (IP, time window) with a secret salt: they cannot be reversed
//    to an IP without the salt, cannot be linked across windows, live in a SEPARATE table with a short TTL,
//    and never contain or reference a participant code (the code table never contains an IP).
//  * The faucet key is read from AWS Secrets Manager only, held in memory, never logged.
//  * Three pid modes. allowlist (default): only pre-inserted hashes can claim. prolific: any 24-hex id can claim once;
//    open: ANY pid of 1-128 printable ASCII characters (no whitespace inside, trimmed, case-sensitive) can claim once.
//    Open mode does NOT verify identity: anyone who can reach the faucet can invent pids. Its only protections are
//    FAUCET_MAX_PAYOUTS (required), the rate limits, the admin open/closed switch and the optional study/experiment checks.
//    the first claim inserts its hash, and FAUCET_MAX_PAYOUTS caps the number of payments with an atomic counter.
//  * An admin-controlled open/closed switch (DynamoDB item, closed by default) gates /claim. The admin password is
//    only ever compared against a scrypt hash from Secrets Manager and is never logged.
//  * Logs contain only event names, an 8-char pid digest prefix and scrubbed error text.
const crypto = require("crypto");
const { verifyPassword, safeEqual } = require("./adminAuth");
const { Wallet, Transaction, getAddress, isAddress } = require("ethers");
const { createAdminWalletAuth } = require("./adminWalletAuth");
const sweep = require("./sweep");
const inbox = require("./inbox");
const prize = require("./prize");
const sellerConfig = require("./sellerConfig");

const PID_PATTERN = /^(?=.*[A-Za-z])[A-Za-z0-9]{8,24}$/; // same rule as src/real_ethereum/wallets/participantId.mjs
const PROLIFIC_PID_PATTERN = /^[a-fA-F0-9]{24}$/; // Prolific participant id
const OPEN_PID_PATTERN = /^[!-~]{1,128}$/; // open mode: printable ASCII, no whitespace or control characters
const PID_MODES = ["allowlist", "prolific", "open"];
const SAPPHIRE_CHAIN_IDS = new Set([23293, 23295]); // localnet, testnet. Mainnet (23294) is deliberately refused.
const MAX_BODY_BYTES = 2000;
// Sapphire needs a little more than the 21000 of a plain transfer (measured: 22132 used, 21000 reverts).
const TRANSFER_GAS = 60000n;

// IPv6 callers are keyed on their /64 prefix (one subscriber can rotate through the whole /64 at will);
// IPv4-mapped IPv6 addresses count as the IPv4 address.
const normalizeIp = (ip) => {
  const text = String(ip || "unknown").toLowerCase().split("%")[0];
  if (!text.includes(":")) return text;
  const mapped = text.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  const [head, tail] = text.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = text.includes("::") ? [...front, ...Array(Math.max(8 - front.length - back.length, 0)).fill("0"), ...back] : front;
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return text;
  return `${groups.slice(0, 4).map((group) => group.padStart(4, "0")).join(":")}::/64`;
};

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

const json = (statusCode, body, extraHeaders = {}) => ({
  statusCode,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders },
  body: JSON.stringify(body),
});

// Removes anything that could be key material or raw transactions from text before it is logged.
const scrub = (value) =>
  String(value ?? "")
    .replace(/0x[0-9a-fA-F]{40,}/g, "[hex]")
    .replace(/\b[0-9a-fA-F]{64}\b/g, "[hex]")
    .slice(0, 200);

const limitOr = (value, fallback) => {
  const text = String(value ?? "").trim();
  const number = Number(text);
  return text !== "" && Number.isFinite(number) && number >= 0 ? number : fallback;
};
const loadConfig = (env = process.env) => {
  const chainId = Number(env.CHAIN_ID || 23295);
  if (!SAPPHIRE_CHAIN_IDS.has(chainId)) throw new Error("CHAIN_ID must be a Sapphire testnet or localnet id");
  const amountWei = BigInt(env.FAUCET_AMOUNT_WEI || "0");
  if (amountWei <= 0n) throw new Error("FAUCET_AMOUNT_WEI must be set to a positive amount");
  const pidMode = String(env.FAUCET_PID_MODE || "allowlist").toLowerCase();
  if (!PID_MODES.includes(pidMode)) throw new Error("FAUCET_PID_MODE must be allowlist, prolific or open");
  let maxPayouts = null;
  if (pidMode === "prolific" || pidMode === "open") {
    // Fail closed: without an explicit cap the faucet must not start in prolific or open mode.
    if (!/^[1-9][0-9]{0,9}$/.test(String(env.FAUCET_MAX_PAYOUTS ?? ""))) throw new Error("FAUCET_MAX_PAYOUTS must be a positive integer in prolific and open mode");
    maxPayouts = Number(env.FAUCET_MAX_PAYOUTS);
  }
  return {
    chainId,
    amountWei,
    pidMode,
    maxPayouts,
    requiredStudyId: env.FAUCET_REQUIRED_STUDY_ID || "",
    experimentCode: env.FAUCET_EXPERIMENT_CODE || "",
    adminRateLimit: Number(env.ADMIN_RATE_LIMIT_PER_WINDOW || 5),
    adminGlobalRateLimit: Number(env.ADMIN_GLOBAL_RATE_LIMIT_PER_WINDOW || 300),
    adminSecretTtlMs: Number(env.ADMIN_SECRET_TTL_SECONDS || 60) * 1000,
    rateLimit: Number(env.RATE_LIMIT_PER_WINDOW || 20),
    globalRateLimit: Number(env.GLOBAL_RATE_LIMIT_PER_WINDOW || 600),
    // GET /status is read on every page load and a whole lab shares one NAT address, so it has its own generous counters
    // (the small rateLimit above is for /claim, where it throttles code guessing).
    // A value that is not a number (a typo like "3k") falls back to the default instead of turning the limit off (NaN).
    statusRateLimit: limitOr(env.STATUS_RATE_LIMIT_PER_WINDOW, 3000),
    statusGlobalRateLimit: limitOr(env.STATUS_GLOBAL_RATE_LIMIT_PER_WINDOW, 30000),
    rateWindowSeconds: Number(env.RATE_WINDOW_SECONDS || 600),
    rateTtlGraceSeconds: Number(env.RATE_TTL_GRACE_SECONDS || 60),
    leaseSeconds: Number(env.LEASE_SECONDS || 60),
    confirmTimeoutMs: Number(env.CONFIRM_TIMEOUT_MS || 20000),
    absentChecks: 3,
    absentDelayMs: 700,
    // Auto-return of leftover TEST (see sweep.js). The sweep address defaults to the faucet wallet.
    // Admin wallet auth (adminWalletAuth.js): empty factory address = disabled, password only.
    factoryAddress: env.FACTORY_ADDRESS && isAddress(env.FACTORY_ADDRESS) ? getAddress(env.FACTORY_ADDRESS) : "",
    allowedOrigins: String(env.ALLOWED_ORIGINS || "").split(",").map((entry) => entry.trim()).filter(Boolean),
    sweepAddress: env.SWEEP_ADDRESS && isAddress(env.SWEEP_ADDRESS) ? getAddress(env.SWEEP_ADDRESS) : "",
    sweepIdleMinutes: Number(env.SWEEP_IDLE_MINUTES || 30),
    sweepRateLimit: Number(env.SWEEP_RATE_LIMIT_PER_WINDOW || 600),
    sweepGlobalRateLimit: Number(env.SWEEP_GLOBAL_RATE_LIMIT_PER_WINDOW || 6000),
    // Participant inbox polling (every 30 s per open tab; a whole lab may share one address).
    inboxRateLimit: Number(env.INBOX_RATE_LIMIT_PER_WINDOW || 3000),
    inboxGlobalRateLimit: Number(env.INBOX_GLOBAL_RATE_LIMIT_PER_WINDOW || 30000),
    // Seller bots (public addresses only; the keys live in a secret the faucet role cannot read). Empty = not deployed (routes answer 404).
    // Positional: entry i is bot-(i+1). An invalid entry stays as null (that bot has no known address) instead of being
    // dropped, which would shift every later bot onto the wrong address (and the fund route would pay the wrong wallet).
    sellerBotAddresses: String(env.SELLER_BOT_ADDRESSES || "").trim() ? String(env.SELLER_BOT_ADDRESSES).split(",").map((entry) => (isAddress(entry.trim()) ? getAddress(entry.trim()) : null)) : [],
    sellerFundingMaxWei: /^[0-9]{1,30}$/.test(String(env.SELLER_FUNDING_MAX_WEI || "")) ? BigInt(env.SELLER_FUNDING_MAX_WEI) : 0n,
    sellerFundingDailyMaxWei: /^[0-9]{1,30}$/.test(String(env.SELLER_FUNDING_DAILY_MAX_WEI || "")) ? BigInt(env.SELLER_FUNDING_DAILY_MAX_WEI) : null,
  };
};

// Public routes the read-only function serves (see README "Read-only function"). They never sign, never touch the faucet key and
// write nothing except the rate-limit counters (RATE table). Everything else answers 404 there.
const READ_ONLY_ROUTES = Object.freeze({ "/status": "GET", "/sweep/config": "GET", "/prize": "GET", "/inbox": "GET" });

// readOnly: serve READ_ONLY_ROUTES only (the read-only Lambda; it is given no key and no admin secret).
const createFaucetHandler = ({ store, getPrivateKey, getRateSalt, getAdminSecret, chain, config, sellerStore = null, now = () => Date.now(), log = console.log, readOnly = false }) => {
  if (!SAPPHIRE_CHAIN_IDS.has(config.chainId)) throw new Error("Unsupported chain id");
  const openMode = config.pidMode === "open";
  // prolific and open both accept ids that are not pre-inserted: the first claim inserts the hash and takes a payout slot.
  const prolific = config.pidMode === "prolific" || openMode;
  if (config.pidMode !== undefined && !PID_MODES.includes(config.pidMode)) throw new Error("Unsupported pid mode");
  if (prolific && !(Number.isInteger(config.maxPayouts) && config.maxPayouts > 0)) throw new Error("FAUCET_MAX_PAYOUTS must be a positive integer in prolific and open mode");
  const adminRateLimit = config.adminRateLimit ?? 5;
  const adminGlobalRateLimit = config.adminGlobalRateLimit ?? 300;
  const adminSecretTtlMs = config.adminSecretTtlMs ?? 60_000;
  const walletAuth = createAdminWalletAuth({ chain, factoryAddress: config.factoryAddress, chainId: config.chainId, allowedOrigins: config.allowedOrigins, now });
  // One signer per process: signing/nonce selection must not interleave (the stack also sets
  // reserved concurrency 1 so there is a single container).
  let queue = Promise.resolve();
  const exclusive = (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };
  const event = (name, fields = {}) => log(JSON.stringify({ event: name, ...fields }));
  // A configured factory address with no way to call the chain would silently leave wallet auth off: say so once.
  if (config.factoryAddress && !walletAuth.enabled) event("admin_wallet_auth_disabled", { reason: "no_chain_call" });
  // Secret salt (Secrets Manager); a random per-process salt if none is available. Never logged.
  let salt = null;
  const callerKey = async (ip, windowId) => {
    if (!salt) {
      try { salt = (await getRateSalt?.()) || null; } catch { salt = null; }
      if (!salt) salt = crypto.randomBytes(32).toString("hex");
    }
    return crypto.createHmac("sha256", salt).update(`ip:${normalizeIp(ip)}:${windowId}`).digest("hex").slice(0, 32);
  };
  let cachedWallet = null;
  const getWallet = async () => {
    if (!cachedWallet) {
      let key;
      try {
        key = await getPrivateKey();
        cachedWallet = new Wallet(key);
      } catch {
        // Never include the underlying error: it could echo the secret value.
        throw Object.assign(new Error("faucet key unavailable"), { code: "KEY_UNAVAILABLE" });
      }
    }
    return cachedWallet;
  };

  const confirm = async (txHash) => {
    const deadline = now() + config.confirmTimeoutMs;
    for (;;) {
      const receipt = await chain.getReceipt(txHash);
      if (receipt) return receipt.status === 1;
      if (now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  // True only if the transaction stays unknown over several checks (RPC nodes can lag).
  const confirmAbsent = async (txHash) => {
    for (let i = 0; i < config.absentChecks; i += 1) {
      if ((await chain.getTransaction(txHash)) || (await chain.getReceipt(txHash))) return false;
      if (config.absentDelayMs > 0 && i < config.absentChecks - 1) await new Promise((resolve) => setTimeout(resolve, config.absentDelayMs));
    }
    return true;
  };

  // Pays (or finishes paying) for a reserved pid. Returns { txHash } or throws.
  const pay = (pidHash, address, previous) =>
    exclusive(async () => {
      if (previous?.rawTx) {
        // A previous attempt signed (and maybe broadcast) a transaction: never sign a second one
        // while the first could still be mined.
        const known = await chain.getTransaction(previous.txHash);
        if (!known) {
          try {
            await chain.sendRaw(previous.rawTx);
          } catch (error) {
            if (/nonce too low/i.test(String(error?.message)) && (await confirmAbsent(previous.txHash))) {
              // Its nonce was taken by another transaction and it stayed absent over several checks
              // (an RPC that lags behind must not make us pay twice): safe to start over.
              await store.release(pidHash);
              previous = null;
            } else if (/nonce too low/i.test(String(error?.message))) {
              throw Object.assign(new Error("previous transaction state unclear"), { code: "PENDING" });
            } else if (!/already known|known transaction|already imported/i.test(String(error?.message))) {
              throw error;
            }
          }
        }
        if (previous) {
          const ok = await confirm(previous.txHash);
          if (ok === true) {
            await store.markPaid(pidHash, { txHash: previous.txHash, amountWei: config.amountWei.toString(), paidAt: Math.floor(now() / 1000) });
            return { txHash: previous.txHash };
          }
          if (ok === false) {
            await store.release(pidHash); // mined but failed (e.g. the target contract reverted): the pid may try again
            throw Object.assign(new Error("transaction reverted"), { code: "REVERTED" });
          }
          throw Object.assign(new Error("transaction not confirmed yet"), { code: "PENDING" });
        }
        // fell through: released, re-reserve below
        const again = await store.reserve(pidHash, address, Math.floor(now() / 1000), Math.floor(now() / 1000) + config.leaseSeconds);
        if (again.outcome !== "reserved") throw Object.assign(new Error("lost reservation"), { code: "PENDING" });
        if (prolific && !(await store.takeSlot(pidHash, await effectiveMax()))) {
          await store.release(pidHash);
          throw Object.assign(new Error("payout cap reached"), { code: "BUDGET" });
        }
      }

      const wallet = await getWallet();
      const [balance, quotedGasPrice, nonce] = await Promise.all([
        chain.getBalance(wallet.address),
        chain.getGasPrice(),
        chain.getNonce(wallet.address),
      ]);
      const gasPrice = (quotedGasPrice * 12n) / 10n; // 20% headroom so a small price rise does not strand the transaction
      if (balance < config.amountWei + gasPrice * TRANSFER_GAS) {
        await store.release(pidHash); // nothing was broadcast
        throw Object.assign(new Error("faucet balance too low"), { code: "FAUCET_EMPTY" });
      }
      const rawTx = await wallet.signTransaction({
        type: 0, chainId: config.chainId, to: address, value: config.amountWei, nonce, gasPrice, gasLimit: TRANSFER_GAS,
      });
      const txHash = Transaction.from(rawTx).hash;
      await store.savePending(pidHash, { rawTx, txHash }); // persisted before broadcasting
      await chain.sendRaw(rawTx);
      const ok = await confirm(txHash);
      if (ok === false) {
        await store.release(pidHash); // consumed gas but paid nobody: let the code be used again (rate limits bound abuse)
        throw Object.assign(new Error("transaction reverted"), { code: "REVERTED" });
      }
      if (ok !== true) throw Object.assign(new Error("transaction not confirmed yet"), { code: "PENDING" });
      await store.markPaid(pidHash, { txHash, amountWei: config.amountWei.toString(), paidAt: Math.floor(now() / 1000) });
      return { txHash };
    });

  // Open/closed switch. Missing or unreadable state is closed.
  const readState = async () => {
    try {
      const state = await store.getState();
      if (state?.open === true) return { open: true, updatedAt: state.updatedAt ?? null };
      return { open: false, updatedAt: state?.updatedAt ?? null };
    } catch {
      return { open: false, updatedAt: null };
    }
  };
  const publicState = (state) => ({ open: state.open, updatedAt: state.updatedAt ? new Date(state.updatedAt * 1000).toISOString() : null, pidMode: config.pidMode || "allowlist" });

  // The payout cap in force: the admin-managed value (DynamoDB) when present, else the deploy-time value.
  // The last value read is remembered in this container (the faucet runs with reserved concurrency 1), so an unreadable
  // store keeps the cap the admin last set. Only a cold start during an outage falls back to the deploy-time value.
  let lastEffectiveMax = null;
  const effectiveMax = async () => {
    try {
      const stored = await store.getMaxPayouts?.();
      if (Number.isInteger(stored) && stored > 0) { lastEffectiveMax = stored; return stored; }
      lastEffectiveMax = config.maxPayouts; // item missing: the deploy-time value is the cap
      return config.maxPayouts;
    } catch {
      return lastEffectiveMax ?? config.maxPayouts;
    }
  };

  // Counter scopes for one request: the current window, its TTL and the (salted, /64-normalised) caller key.
  const counters = async (request, callerScope, globalScope) => {
    const nowSeconds = Math.floor(now() / 1000);
    const windowId = Math.floor(nowSeconds / config.rateWindowSeconds);
    // The record is only needed until the end of its window (plus a short grace): short TTL.
    const expiresAt = (windowId + 1) * config.rateWindowSeconds + (config.rateTtlGraceSeconds ?? 60);
    const caller = await callerKey(request.requestContext?.http?.sourceIp, windowId);
    const bump = (by) => Promise.all([
      store.hit(`${callerScope}${caller}`, windowId, expiresAt, by),
      store.hit(globalScope, windowId, expiresAt, by),
    ]);
    // hitCaller / hitGlobal bump one counter each, so a caller can be checked before the global counter is touched.
    const hitCaller = (by) => store.hit(`${callerScope}${caller}`, windowId, expiresAt, by);
    const hitGlobal = (by) => store.hit(globalScope, windowId, expiresAt, by);
    return { bump, hitCaller, hitGlobal };
  };
  // Counts this request against a per-caller and a global counter. Returns true when over the limit.
  const overLimit = async (request, callerScope, globalScope, callerMax, globalMax) => {
    const [callerCount, globalCount] = await (await counters(request, callerScope, globalScope)).bump(1);
    return callerCount > callerMax || globalCount > globalMax;
  };
  const rateLimited = () => json(429, { error: "rate_limited" }, { "retry-after": String(config.rateWindowSeconds) });

  // Admin password hash from Secrets Manager, cached briefly so a changed password takes effect soon.
  let adminCache = { record: null, at: 0 };
  const adminRecord = async () => {
    if (adminCache.record && now() - adminCache.at < adminSecretTtlMs) return adminCache.record; // expires: a changed password takes effect within the TTL
    const record = (await getAdminSecret?.()) || null;
    adminCache = { record, at: now() };
    return record;
  };

  const readBody = (request) => {
    let raw = request.body || "";
    if (request.isBase64Encoded) raw = Buffer.from(raw, "base64").toString("utf8");
    return raw;
  };

  // GET /status: public, exposes only { open, updatedAt, pidMode } (pidMode lets the browser decide which ids to send).
  const status = async (request) => {
    if (await overLimit(request, "st:", "st-global", config.statusRateLimit ?? 3000, config.statusGlobalRateLimit ?? 30000)) return rateLimited();
    return json(200, publicState(await readState()));
  };

  // Shared admin gate for every /admin/* route: rate limit + credential check. Returns { denied: null, method, address? }
  // when authorised, else { denied: <response> }. A wallet proof (x-admin-proof, see adminWalletAuth.js) is used when sent and
  // wallet auth is enabled; otherwise the password is the break-glass fallback.
  // Only FAILED verifications count. Each attempt is counted up front (so parallel guesses cannot slip past the
  // limit) and refunded when the credential is right: an attacker burning failures from other IPs cannot block the
  // admin, except by exhausting the modest global failure budget. An RPC outage (503) is not the caller's failure and is refunded.
  // The caller counter goes first; the global counter is only touched by callers still within their own limit,
  // so a single address hammering the endpoint adds nothing to the global budget beyond its own limit.
  const adminAuth = async (request, password) => {
    const { hitCaller, hitGlobal } = await counters(request, "admf:", "admf-global");
    const refund = () => Promise.all([hitCaller(-1), hitGlobal(-1)]).catch(() => {});
    const failures = await hitCaller(1);
    if (failures > adminRateLimit) { event("admin_rate_limited"); return { denied: rateLimited() }; }
    const globalFailures = await hitGlobal(1);
    if (globalFailures > adminGlobalRateLimit) { event("admin_rate_limited"); return { denied: rateLimited() }; }
    const proof = headerValue(request, "x-admin-proof");
    if (proof !== undefined && walletAuth.enabled) {
      const result = await walletAuth.verify(proof);
      if (result.ok) {
        await refund();
        event("admin_auth", { method: "wallet", address: result.address });
        return { denied: null, method: "wallet", address: result.address };
      }
      if (result.reason === "rpc") {
        await refund();
        event("admin_auth_unavailable", { method: "wallet" });
        return { denied: json(503, { error: "unavailable" }) };
      }
      event("admin_denied", { method: "wallet", reason: result.reason });
      return { denied: json(401, { error: "unauthorized" }) };
    }
    let record = null;
    try { record = await adminRecord(); } catch { record = null; }
    const ok = await verifyPassword(password, record);
    if (!ok) { event("admin_denied", { method: "password" }); return { denied: json(401, { error: "unauthorized" }) }; }
    await refund(); // a correct password is not a failure
    event("admin_auth", { method: "password" });
    return { denied: null, method: "password" };
  };
  const adminField = (auth) => (auth.address ? { admin: auth.address } : {});
  const parseBody = (raw) => { try { return JSON.parse(raw || "{}") || {}; } catch { return {}; } };
  const headerValue = (request, name) => {
    const headers = request.headers || {};
    const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
    return key ? headers[key] : undefined;
  };

  // POST /admin/state { open, password }. Never logs the password or the body; 401 without detail on failure.
  const adminState = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });
      const body = parseBody(raw);
      const auth = await adminAuth(request, body.password);
      if (auth.denied) return auth.denied;
      if (typeof body.open !== "boolean") return json(400, { error: "bad_request" });
      const updatedAt = Math.floor(now() / 1000);
      await store.setState(body.open, updatedAt);
      event("admin_state_changed", { open: body.open, ...adminField(auth) });
      return json(200, publicState({ open: body.open, updatedAt }));
    } catch {
      event("error", { code: "admin" });
      return json(500, { error: "internal" });
    }
  };

  const ADMIN_MAX_PAYOUTS_LIMIT = 1000;
  // GET /admin/status (password in the x-admin-password header, never the URL): payout figures for the admin card.
  // maxPayouts is null in allowlist mode (there is no counter cap there).
  const adminStatus = async (request) => {
    try {
      const auth = await adminAuth(request, headerValue(request, "x-admin-password"));
      if (auth.denied) return auth.denied;
      const state = await readState();
      const payoutsUsed = prolific ? await store.getPayoutCount() : 0;
      return json(200, {
        payoutsUsed,
        maxPayouts: prolific ? await effectiveMax() : null,
        faucetAddress: (await getWallet()).address,
        payoutAmount: config.amountWei.toString(),
        open: state.open,
      });
    } catch (error) {
      event("error", { code: "admin_status", message: scrub(error?.code) });
      return json(500, { error: "internal" });
    }
  };

  // POST /admin/max-payouts { value, password }: integer, >= payoutsUsed, <= 1000. Audited in the existing log.
  const adminSetMaxPayouts = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });
      const body = parseBody(raw);
      const auth = await adminAuth(request, body.password);
      if (auth.denied) return auth.denied;
      if (!prolific) return json(400, { error: "not_applicable" });
      const { value } = body;
      if (!Number.isInteger(value) || value < 1 || value > ADMIN_MAX_PAYOUTS_LIMIT) return json(400, { error: "bad_request" });
      const payoutsUsed = await store.getPayoutCount();
      if (value < payoutsUsed) return json(400, { error: "below_used", payoutsUsed });
      const previous = await effectiveMax();
      // The store re-checks the counter atomically, so a claim racing this request cannot leave used > cap.
      if ((await store.setMaxPayouts(value, Math.floor(now() / 1000))) === false) return json(400, { error: "below_used", payoutsUsed: await store.getPayoutCount() });
      lastEffectiveMax = value;
      event("admin_max_payouts_changed", { from: previous, to: value, payoutsUsed, ...adminField(auth) });
      return json(200, { payoutsUsed, maxPayouts: value });
    } catch {
      event("error", { code: "admin" });
      return json(500, { error: "internal" });
    }
  };

  // ---- auto-return (sweep): see sweep.js ----
  const sweepAddressOf = async () => (config.sweepAddress ? getAddress(config.sweepAddress) : getAddress((await getWallet()).address));
  const sweepLimited = (request) => overLimit(request, "sw:", "sw-global", config.sweepRateLimit ?? 600, config.sweepGlobalRateLimit ?? 6000);
  const sweepIdle = async () => sweep.parseIdleMinutes((await store.getSweepSettings().catch(() => null))?.idleMinutes) ?? sweep.parseIdleMinutes(config.sweepIdleMinutes) ?? sweep.DEFAULT_IDLE_MINUTES;

  // GET /sweep/config: public. The server time, the address the browser signs its leftover transfer to, and the pid mode (to hash the id).
  const sweepConfig = async (request) => {
    try {
      if (await sweepLimited(request)) return rateLimited();
      let sweepAddress = null;
      try { sweepAddress = await sweepAddressOf(); } catch { sweepAddress = null; }
      // serverTime (ms) lets browsers with a wrong clock sign timestamps the server accepts (signatures are valid for 5 minutes).
      return json(200, { sweepAddress, chainId: config.chainId, pidMode: config.pidMode || "allowlist", serverTime: now() });
    } catch {
      event("error", { code: "sweep_config" });
      return json(500, { error: "internal" });
    }
  };

  // POST /sweep/arm { pidHash, address, rawTx, signedAt? } stores (replaces) the signed transaction;
  // { pidHash, address, cancel: true } disarms. Every rejection is a plain 4xx with a short reason, no state change.
  const sweepArm = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });
      if (await sweepLimited(request)) return rateLimited();
      const body = parseBody(raw);
      const { pidHash, address, rawTx, cancel } = body;
      if (typeof pidHash !== "string" || !sweep.PID_HASH_PATTERN.test(pidHash) || typeof address !== "string" || !isAddress(address)) return json(400, { error: "bad_request" });
      const owner = getAddress(address).toLowerCase();
      // Only a pid that was paid out to this very address (or reserved for it) may arm: strangers cannot create records.
      const pid = await store.get(pidHash);
      if (!pid || pid.address !== owner || !(pid.status === "paid" || pid.status === "pending")) return json(403, { error: "not_eligible" });
      const nowSeconds = Math.floor(now() / 1000);
      const existing = await store.getSweep(owner);
      if (existing && existing.pidHash !== pidHash) return json(403, { error: "not_eligible" });
      const signedAtRaw = Number.isFinite(body.signedAt) ? Math.floor(body.signedAt) : nowSeconds * 1000;
      const signedAt = Math.min(signedAtRaw, now() + 5 * 60_000); // a client clock far ahead cannot pin the record
      const base = { pidHash, lastSeen: nowSeconds, signedAt, returnedWei: existing?.returnedWei, txHash: existing?.txHash };
      if (cancel === true) {
        const signedBy = sweep.verifySweepSignature({ action: "cancel", address: owner, pidHash, ts: body.signedAt, sig: body.sig, nowMs: now() });
        if (!signedBy) { event("sweep_rejected", { reason: "signature" }); return json(403, { error: "bad_signature" }); }
        const saved = await store.putSweep(owner, { ...base, status: "none", value: "0" });
        return json(saved ? 200 : 409, saved ? { status: "none" } : { error: "older" });
      }
      if (typeof rawTx !== "string" || !sweep.RAW_TX_PATTERN.test(rawTx)) return json(400, { error: "bad_request" });
      const checked = sweep.validateSweepTx({ rawTx, address: owner, sweepAddress: await sweepAddressOf(), chainId: config.chainId });
      if (!checked.ok) { event("sweep_rejected", { reason: checked.reason }); return json(422, { error: "invalid_tx", reason: checked.reason }); }
      const [balance, nonce] = await Promise.all([chain.getBalance(owner), chain.getNonce(owner)]);
      if (balance < checked.maxCost) { event("sweep_rejected", { reason: "balance" }); return json(422, { error: "invalid_tx", reason: "balance" }); }
      if (BigInt(nonce) !== BigInt(checked.tx.nonce)) { event("sweep_rejected", { reason: "nonce" }); return json(409, { error: "nonce_mismatch" }); }
      const saved = await store.putSweep(owner, { ...base, rawTx, nonce: Number(checked.tx.nonce), value: checked.tx.value.toString(), status: "armed" });
      if (!saved) return json(409, { error: "older" });
      event("sweep_armed", { pid: pidHash.slice(0, 8) });
      return json(200, { status: "armed" });
    } catch {
      event("error", { code: "sweep_arm" });
      return json(500, { error: "internal" });
    }
  };

  // POST /sweep/heartbeat { pidHash, address, ts, sig } (sig: wallet signature of the heartbeat message): the participant is still here. Answers the stored status.
  const sweepHeartbeat = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });
      if (await sweepLimited(request)) return rateLimited();
      const { pidHash, address, ts, sig } = parseBody(raw);
      if (typeof pidHash !== "string" || !sweep.PID_HASH_PATTERN.test(pidHash) || typeof address !== "string" || !isAddress(address)) return json(400, { error: "bad_request" });
      if (!sweep.verifySweepSignature({ action: "heartbeat", address, pidHash, ts, sig, nowMs: now() })) return json(403, { error: "bad_signature" });
      const status = await store.touchSweep(getAddress(address).toLowerCase(), pidHash, Math.floor(now() / 1000));
      return json(200, { status: status || "none" });
    } catch {
      event("error", { code: "sweep_heartbeat" });
      return json(500, { error: "internal" });
    }
  };

  // GET /admin/sweeps (x-admin-password): every record, for the participants gas card.
  const adminSweeps = async (request) => {
    try {
      const auth = await adminAuth(request, headerValue(request, "x-admin-password"));
      if (auth.denied) return auth.denied;
      const entries = await store.listSweeps();
      return json(200, { idleMinutes: await sweepIdle(), sweeps: entries.map(sweep.publicSweep) });
    } catch {
      event("error", { code: "admin_sweeps" });
      return json(500, { error: "internal" });
    }
  };

  // POST /admin/sweep-settings { idleMinutes, password }: 5..1440 whole minutes.
  const adminSweepSettings = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });
      const body = parseBody(raw);
      const auth = await adminAuth(request, headerValue(request, "x-admin-password") ?? body.password);
      if (auth.denied) return auth.denied;
      const idleMinutes = sweep.parseIdleMinutes(body.idleMinutes);
      if (idleMinutes === null) return json(400, { error: "bad_request" });
      await store.setSweepSettings(idleMinutes, Math.floor(now() / 1000));
      event("admin_sweep_settings_changed", { idleMinutes });
      return json(200, { idleMinutes });
    } catch {
      event("error", { code: "admin" });
      return json(500, { error: "internal" });
    }
  };

  // ---- admin messages to participants: see inbox.js ----
  const MAX_MESSAGE_REQUEST_BYTES = 8000; // 1000 characters can take 6 bytes each once JSON-escaped
  const inboxLimited = (request) => overLimit(request, "ib:", "ib-global", config.inboxRateLimit ?? 3000, config.inboxGlobalRateLimit ?? 30000);
  const queryOf = (request) => {
    if (request.queryStringParameters && typeof request.queryStringParameters === "object") return request.queryStringParameters;
    try { return Object.fromEntries(new URLSearchParams(request.rawQueryString || "")); } catch { return {}; }
  };
  const inboxExpiry = () => Math.floor(now() / 1000) + inbox.TTL_SECONDS;
  // Optimistic read-modify-write: `change(current)` returns the next value, or null for "nothing to write".
  const modifyInbox = async (read, write, change) => {
    for (let attempt = 0; attempt < inbox.MAX_WRITE_ATTEMPTS; attempt += 1) {
      const current = await read();
      const next = change(current);
      if (next === null) return null;
      if (await write(next, current?.v || 0)) return next;
    }
    throw Object.assign(new Error("inbox busy"), { code: "INBOX_BUSY" });
  };
  const readPidHash = (value) => (typeof value === "string" && sweep.PID_HASH_PATTERN.test(value) ? value : null);

  // The participant proves it owns the wallet the pid was paid to (same EIP-191 scheme as the heartbeat, action "inbox" / "ack").
  // Returns { pidHash, pid } or { denied: response }.
  const inboxParticipant = async (action, { pidHash, address, ts, sig }) => {
    if (!readPidHash(pidHash) || typeof address !== "string" || !isAddress(address)) return { denied: json(400, { error: "bad_request" }) };
    if (!sweep.verifySweepSignature({ action, address, pidHash, ts, sig, nowMs: now() })) return { denied: json(403, { error: "bad_signature" }) };
    const pid = await store.get(pidHash);
    if (!pid || pid.address !== getAddress(address).toLowerCase() || !(pid.status === "paid" || pid.status === "pending")) return { denied: json(403, { error: "not_eligible" }) };
    return { pidHash, pid };
  };

  // GET /inbox?pidHash&address&ts&sig: what this participant has not read yet. No secret in the URL: the signature is good for 5 minutes.
  const inboxList = async (request) => {
    try {
      if (await inboxLimited(request)) return rateLimited();
      const query = queryOf(request);
      const who = await inboxParticipant("inbox", { ...query, ts: Number(query.ts) });
      if (who.denied) return who.denied;
      const [record, broadcast] = await Promise.all([store.getInbox(who.pidHash), store.getBroadcast()]);
      const since = who.pid.paidAt ? who.pid.paidAt * 1000 : 0;
      return json(200, { messages: inbox.unreadFor({ inbox: record, broadcast, since, nowMs: now() }), serverTime: now() });
    } catch {
      event("error", { code: "inbox" });
      return json(500, { error: "internal" });
    }
  };

  // POST /inbox/ack { pidHash, address, ts, sig, ids }: marks messages as read (idempotent). Broadcast ids are remembered per participant.
  const inboxAck = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });
      if (await inboxLimited(request)) return rateLimited();
      const body = parseBody(raw);
      const { ids } = body;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > inbox.MAX_ACK_IDS || !ids.every((id) => typeof id === "string" && inbox.ID_PATTERN.test(id))) return json(400, { error: "bad_request" });
      const who = await inboxParticipant("ack", body);
      if (who.denied) return who.denied;
      const wanted = new Set(ids);
      const broadcastIds = new Set(((await store.getBroadcast())?.messages || []).map((message) => message.id));
      const readAt = now();
      let matched = 0;
      await modifyInbox(() => store.getInbox(who.pidHash), (next, version) => store.putInbox(who.pidHash, next, version, inboxExpiry()), (current) => {
        const record = current || { messages: [], acked: [] };
        let changed = false;
        matched = 0;
        const messages = record.messages.map((message) => {
          if (!wanted.has(message.id)) return message;
          matched += 1;
          if (message.readAt) return message;
          changed = true;
          return { ...message, readAt };
        });
        const known = new Set(record.acked);
        const added = ids.filter((id) => broadcastIds.has(id) && !known.has(id));
        matched += ids.filter((id) => broadcastIds.has(id)).length;
        if (!changed && !added.length) return null;
        // Forget broadcast ids that no longer exist, so the list cannot grow without bound.
        return { messages, acked: [...record.acked, ...added].filter((id) => broadcastIds.has(id)).slice(-inbox.MAX_ACKED) };
      });
      return json(200, { acked: matched });
    } catch {
      event("error", { code: "inbox_ack" });
      return json(500, { error: "internal" });
    }
  };

  // POST /admin/messages { pidHash | all: true, body } (x-admin-password header or body.password). Never logs the text.
  const adminSendMessage = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_MESSAGE_REQUEST_BYTES) return json(413, { error: "too_large" });
      const body = parseBody(raw);
      const auth = await adminAuth(request, headerValue(request, "x-admin-password") ?? body.password);
      if (auth.denied) return auth.denied;
      const text = inbox.cleanBody(body.body);
      const toAll = body.all === true;
      if (!text || text.length > inbox.MAX_BODY_CHARS || toAll === (body.pidHash !== undefined)) return json(400, { error: "bad_request" });
      const message = { id: crypto.randomUUID(), body: text, createdAt: now() };
      if (toAll) {
        await modifyInbox(() => store.getBroadcast(), (next, version) => store.putBroadcast(next, version, inboxExpiry()),
          (current) => ({ messages: [...(current?.messages || []), message].slice(-inbox.MAX_BROADCASTS) }));
      } else {
        const pidHash = readPidHash(body.pidHash);
        if (!pidHash) return json(400, { error: "bad_request" });
        if (!(await store.get(pidHash))) return json(404, { error: "unknown_participant" }); // no inbox for an id that never existed
        await modifyInbox(() => store.getInbox(pidHash), (next, version) => store.putInbox(pidHash, next, version, inboxExpiry()),
          (current) => ({ messages: [...(current?.messages || []), message].slice(-inbox.MAX_DIRECT_MESSAGES), acked: current?.acked || [] }));
      }
      event("admin_message_sent", { to: toAll ? "all" : body.pidHash.slice(0, 8), length: text.length });
      return json(200, { id: message.id, createdAt: new Date(message.createdAt).toISOString() });
    } catch (error) {
      event("error", { code: "admin_message", message: scrub(error?.code) });
      return json(500, { error: "internal" });
    }
  };

  // GET /admin/messages[?pidHash=...] (x-admin-password): history with read status. Without pidHash: broadcasts (with the number of
  // participants that acknowledged each) and every participant's messages. With pidHash: that participant only.
  const adminListMessages = async (request) => {
    try {
      const auth = await adminAuth(request, headerValue(request, "x-admin-password"));
      if (auth.denied) return auth.denied;
      const { pidHash: asked } = queryOf(request);
      const pidHash = asked === undefined ? null : readPidHash(asked);
      if (asked !== undefined && !pidHash) return json(400, { error: "bad_request" });
      const [broadcast, records] = await Promise.all([store.getBroadcast(), pidHash ? store.getInbox(pidHash).then((record) => (record ? [record] : [])) : store.listInboxes()]);
      const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
      return json(200, {
        broadcasts: (broadcast?.messages || []).map((message) => ({
          id: message.id, body: message.body, createdAt: iso(message.createdAt),
          ...(pidHash ? { read: Boolean(records[0]?.acked.includes(message.id)) } : { readCount: records.filter((record) => record.acked.includes(message.id)).length }),
        })),
        participants: records.map((record) => ({
          pidHash: record.pidHash,
          messages: record.messages.map((message) => ({ id: message.id, body: message.body, createdAt: iso(message.createdAt), readAt: iso(message.readAt) })),
        })),
      });
    } catch {
      event("error", { code: "admin_messages" });
      return json(500, { error: "internal" });
    }
  };

  // ---- prize draw: see prize.js. Contact details are never logged (events carry the draw id only). ----
  // Public reads share the generous inbox-style limits (a whole lab behind one NAT loads the page at once); claims get their own small budget.
  const prizeReadLimited = (request) => overLimit(request, "pz:", "pz-global", config.inboxRateLimit ?? 3000, config.inboxGlobalRateLimit ?? 30000);
  const prizeClaimLimited = (request) => overLimit(request, "pzc:", "pzc-global", config.prizeClaimRateLimit ?? 30, config.prizeClaimGlobalRateLimit ?? 300);
  const publicPrize = (stored) => (stored ? { published: true, drawId: stored.drawId, winnerAddress: stored.winnerAddress } : { published: false, drawId: null, winnerAddress: null });

  // GET /prize: public, only { published, drawId, winnerAddress }.
  const prizeStatus = async (request) => {
    try {
      if (await prizeReadLimited(request)) return rateLimited();
      return json(200, publicPrize(await store.getPrize()));
    } catch {
      event("error", { code: "prize_status" });
      return json(500, { error: "internal" });
    }
  };

  // POST /prize/claim { name, contact, signature }: signature = EIP-191 over prizeClaimMessage(drawId, winnerAddress).
  // Stored once per (draw, winner) with a conditional put; everything else is refused without detail about the body.
  const prizeClaimRoute = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });
      if (await prizeClaimLimited(request)) return rateLimited();
      const claim = prize.parseClaim(parseBody(raw));
      if (!claim) return json(400, { error: "bad_request" });
      const current = await store.getPrize();
      if (!current) return json(404, { error: "not_published" });
      if (!prize.isWinnerSignature(current, claim)) {
        event("prize_claim_rejected", { drawId: current.drawId, reason: "signer" });
        return json(403, { error: "not_winner" });
      }
      const claimedAt = Math.floor(now() / 1000);
      const stored = await store.putPrizeClaim({ drawId: current.drawId, address: current.winnerAddress, ...claim, claimedAt }, claimedAt + prize.CLAIM_TTL_SECONDS);
      if (!stored) {
        event("prize_claim_rejected", { drawId: current.drawId, reason: "duplicate" });
        return json(409, { error: "already_claimed" });
      }
      event("prize_claimed", { drawId: current.drawId });
      return json(200, { status: "claimed", claimedAt });
    } catch {
      event("error", { code: "prize_claim" });
      return json(500, { error: "internal" });
    }
  };

  // POST /admin/prize { winnerAddress, drawId } publishes (or replaces) the winner; { clear: true } unpublishes.
  const adminPrizeSet = async (request) => {
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });
      const body = parseBody(raw);
      const auth = await adminAuth(request, headerValue(request, "x-admin-password") ?? body.password);
      if (auth.denied) return auth.denied;
      const updatedAt = Math.floor(now() / 1000);
      if (body.clear === true) {
        await store.clearPrize(updatedAt);
        event("admin_prize_cleared", adminField(auth));
        return json(200, publicPrize(null));
      }
      const next = prize.parsePrize(body);
      if (!next) return json(400, { error: "bad_request" });
      await store.setPrize(next, updatedAt);
      event("admin_prize_set", { drawId: next.drawId, ...adminField(auth) });
      return json(200, publicPrize(next));
    } catch {
      event("error", { code: "admin_prize" });
      return json(500, { error: "internal" });
    }
  };

  // GET /admin/prize/claim[?drawId=&address=]: the stored claim for the published draw and winner, or for the draw and address
  // asked for (so a claim stays readable after the winner was cleared or replaced). { claim: null } when there is none.
  const adminPrizeClaim = async (request) => {
    try {
      const auth = await adminAuth(request, headerValue(request, "x-admin-password"));
      if (auth.denied) return auth.denied;
      const query = queryOf(request);
      let target = null;
      if (query.drawId !== undefined || query.address !== undefined) {
        target = prize.parsePrize({ drawId: query.drawId, winnerAddress: query.address });
        if (!target) return json(400, { error: "bad_request" });
      }
      const current = await store.getPrize();
      const lookup = target || current;
      const stored = lookup ? await store.getPrizeClaim(lookup.drawId, lookup.winnerAddress) : null;
      return json(200, {
        ...publicPrize(current),
        claim: stored ? { drawId: stored.drawId, address: stored.address, name: stored.name, contact: stored.contact, claimedAt: stored.claimedAt } : null,
      });
    } catch {
      event("error", { code: "admin_prize_claim" });
      return json(500, { error: "internal" });
    }
  };

  // ---- seller bots (admin only): see sellerJob.js and sellerConfig.js. 404 until the seller stack part is deployed. ----
  const MAX_SELLER_BODY_BYTES = 300_000; // up to 10 bots x 20 items x (2000 B payload + 1200 B description)
  const sellerBotIds = () => (config.sellerBotAddresses || []).map((_, index) => `bot-${index + 1}`);
  const sellerDeployed = () => Boolean(sellerStore) && (config.sellerBotAddresses || []).some(Boolean);
  const sellerAddresses = (progress) => ({
    ...Object.fromEntries((config.sellerBotAddresses || []).map((address, index) => [`bot-${index + 1}`, address]).filter(([, address]) => address)),
    ...(progress?.addresses || {}),
  });
  const emptyBot = (id) => ({ id, running: false, maxConcurrentOpen: 1, spacingSeconds: 60, minNativeBalance: 0.1, items: [] });
  // Reads and authenticates a seller-bots request. Returns { denied } or { auth, body }.
  const sellerGate = async (request, { withBody }) => {
    let body = {};
    if (withBody) {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_SELLER_BODY_BYTES) return { denied: json(413, { error: "too_large" }) };
      body = parseBody(raw);
    }
    const auth = await adminAuth(request, headerValue(request, "x-admin-password") ?? body.password);
    return auth.denied ? { denied: auth.denied } : { auth, body };
  };

  // GET /admin/seller-bots: config (payloads as byte lengths only), job progress, public addresses and live native balances.
  const adminSellerGet = async (request) => {
    try {
      const gate = await sellerGate(request, { withBody: false });
      if (gate.denied) return gate.denied;
      const [stored, progress] = await Promise.all([sellerStore.getConfig(), sellerStore.getProgress()]);
      const current = stored?.config || sellerConfig.defaultConfig();
      const bots = [...current.bots];
      for (const id of sellerBotIds()) if (!bots.some((bot) => bot.id === id)) bots.push(emptyBot(id));
      const addresses = sellerAddresses(progress);
      const balances = await Promise.all(bots.map((bot) => (addresses[bot.id] ? Promise.resolve(chain.getBalance(addresses[bot.id])).then((value) => value.toString(), () => null) : null)));
      const view = sellerConfig.publicConfig({ ...current, bots });
      const state = (id) => progress.bots?.[id] || {};
      return json(200, {
        version: stored?.version || 0,
        config: { ...view, bots: view.bots.map((bot, index) => ({
          ...bot, address: addresses[bot.id] || null, balanceWei: balances[index], openAuctions: (state(bot.id).open || []).length,
          lastError: bot.lastError || null, consecutiveErrors: state(bot.id).errors || 0, finalizeStuck: Number(state(bot.id).finalizeStuck) || 0,
          items: bot.items.map((item) => ({ ...item, created: state(bot.id).hints?.[`${item.slot}.${item.seqBase}`] || 0 })),
        })) },
        presence: progress.presence || null,
        lastRunAt: progress.lastRunAt ? new Date(progress.lastRunAt * 1000).toISOString() : null,
        botAddresses: Object.values(addresses),
        fundingEnabled: config.sellerFundingMaxWei > 0n,
        limits: sellerConfig.LIMITS,
      });
    } catch {
      event("error", { code: "admin_seller_get" });
      return json(500, { error: "internal" });
    }
  };

  // POST /admin/seller-bots { version, ...full config }. Optimistic concurrency: 409 when the stored version moved on.
  const adminSellerSave = async (request) => {
    try {
      const gate = await sellerGate(request, { withBody: true });
      if (gate.denied) return gate.denied;
      const { body, auth } = gate;
      if (!Number.isInteger(body.version) || body.version < 0) return json(400, { error: "bad_request", field: "version" });
      const stored = await sellerStore.getConfig();
      if ((stored?.version || 0) !== body.version) return json(409, { error: "version_conflict", version: stored?.version || 0 });
      let next;
      try { next = sellerConfig.validateConfig(body, stored?.config, { knownBotIds: sellerBotIds() }); } catch (error) {
        return json(400, { error: "invalid", field: scrub(error?.message) });
      }
      if (!(await sellerStore.putConfig(next, body.version))) return json(409, { error: "version_conflict", version: (await sellerStore.getConfig())?.version || 0 });
      event("admin_seller_bots_saved", { enabled: next.enabled, bots: next.bots.length, ...adminField(auth) });
      return json(200, { version: body.version + 1, config: sellerConfig.publicConfig(next) });
    } catch {
      event("error", { code: "admin_seller_save" });
      return json(500, { error: "internal" });
    }
  };

  // POST /admin/seller-bots/stop-all: kill switch. Sets enabled=false; the next scheduled run does nothing.
  const adminSellerStopAll = async (request) => {
    try {
      const gate = await sellerGate(request, { withBody: true });
      if (gate.denied) return gate.denied;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const stored = await sellerStore.getConfig();
        if (!stored?.config) return json(200, { enabled: false, version: 0 });
        if (await sellerStore.putConfig({ ...stored.config, enabled: false }, stored.version)) {
          event("admin_seller_bots_stopped", adminField(gate.auth));
          return json(200, { enabled: false, version: stored.version + 1 });
        }
      }
      return json(409, { error: "version_conflict" });
    } catch {
      event("error", { code: "admin_seller_stop" });
      return json(500, { error: "internal" });
    }
  };

  // POST /admin/seller-bots/fund { botId, amountWei }: sends native TEST from the faucet wallet to a seller bot address.
  // Off unless SELLER_FUNDING_MAX_WEI > 0 (404). Capped per call and per UTC day; signs inside exclusive() like every payout.
  const adminSellerFund = async (request) => {
    let reserved = null;
    try {
      const gate = await sellerGate(request, { withBody: true });
      if (gate.denied) return gate.denied;
      const { botId, amountWei } = gate.body;
      const perCall = config.sellerFundingMaxWei;
      const perDay = config.sellerFundingDailyMaxWei ?? perCall * 5n;
      const known = sellerAddresses(await sellerStore.getProgress());
      const address = typeof botId === "string" && Object.prototype.hasOwnProperty.call(known, botId) ? known[botId] : null;
      if (!address || typeof amountWei !== "string" || !/^[1-9][0-9]{0,29}$/.test(amountWei)) return json(400, { error: "bad_request" });
      const amount = BigInt(amountWei);
      if (amount > perCall) return json(400, { error: "over_cap" });
      const day = sellerConfig.FUND_DAY_KEY(now());
      if (!(await sellerStore.addFunding(day, amount, perDay))) return json(429, { error: "daily_cap" });
      reserved = { day, amount };
      const { txHash } = await exclusive(async () => {
        const wallet = await getWallet();
        const [balance, quoted, nonce] = await Promise.all([chain.getBalance(wallet.address), chain.getGasPrice(), chain.getNonce(wallet.address)]);
        const gasPrice = (quoted * 12n) / 10n;
        if (balance < amount + gasPrice * TRANSFER_GAS) throw Object.assign(new Error("faucet balance too low"), { code: "FAUCET_EMPTY" });
        const rawTx = await wallet.signTransaction({ type: 0, chainId: config.chainId, to: address, value: amount, nonce, gasPrice, gasLimit: TRANSFER_GAS });
        const hash = Transaction.from(rawTx).hash;
        await chain.sendRaw(rawTx);
        reserved = null; // broadcast: the amount counts against the day from here on, even if confirmation is slow
        const ok = await confirm(hash);
        if (ok === false) throw Object.assign(new Error("transaction reverted"), { code: "REVERTED" });
        return { txHash: hash, ok };
      });
      event("admin_seller_bot_funded", { bot: botId, txHash, ...adminField(gate.auth) });
      return json(200, { txHash, botId, amountWei });
    } catch (error) {
      if (reserved) await sellerStore.refundFunding(reserved.day, reserved.amount).catch(() => {});
      event("error", { code: "admin_seller_fund", message: scrub(error?.code) });
      return json(error?.code === "FAUCET_EMPTY" ? 503 : 500, { error: error?.code === "FAUCET_EMPTY" ? "faucet_empty" : "internal" });
    }
  };

  // Returns the route function for an /admin/seller-bots* request, or null (404 when not deployed, 405 for a wrong method).
  const sellerRoute = (path, method) => {
    if (!sellerDeployed()) return null;
    if (path === "/admin/seller-bots") return method === "GET" ? adminSellerGet : method === "POST" ? adminSellerSave : null;
    if (path === "/admin/seller-bots/stop-all") return method === "POST" ? adminSellerStopAll : null;
    if (path === "/admin/seller-bots/fund") return method === "POST" && config.sellerFundingMaxWei > 0n ? adminSellerFund : null;
    return null;
  };

  const claimFunds = async (request) => {
    const started = now();
    let pidHash = "";
    try {
      const raw = readBody(request);
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "too_large" });

      // 1. Rate limit first (also throttles pid guessing).
      const nowSeconds = Math.floor(now() / 1000);
      if (await overLimit(request, "ip:", "global", config.rateLimit, config.globalRateLimit)) {
        event("rate_limited");
        return rateLimited();
      }

      // 2. The admin switch. Closed (or unreadable) means no NEW reservation: see step 4b.
      const isOpen = (await readState()).open;

      // 3. Validate input.
      let body;
      try { body = JSON.parse(raw || "{}"); } catch { return json(400, { error: "bad_request" }); }
      const { pid, address, studyId, experimentCode } = body || {};
      // open mode: surrounding whitespace is trimmed, everything else is used exactly as sent (case-sensitive).
      const pidValue = typeof pid === "string" ? (openMode ? pid.trim() : pid) : "";
      const pidOk = typeof pid === "string" && (openMode ? OPEN_PID_PATTERN.test(pidValue) : prolific ? PROLIFIC_PID_PATTERN.test(pidValue) : PID_PATTERN.test(pidValue));
      if (!pidOk || typeof address !== "string" || !isAddress(address)) return json(400, { error: "bad_request" });
      if ((studyId !== undefined && typeof studyId !== "string") || (experimentCode !== undefined && typeof experimentCode !== "string")) return json(400, { error: "bad_request" });
      const to = getAddress(address);
      // Prolific ids are hex: fold the case so "ABC.." and "abc.." cannot be paid as two participants.
      // Open pids are opaque strings: never fold them ("Abc" and "abc" are different payout keys).
      pidHash = sha256(prolific && !openMode ? pidValue.toLowerCase() : pidValue);

      // 4. Optional study / experiment checks (prolific mode), fail closed, before anything is reserved.
      if (prolific) {
        if (config.requiredStudyId && !safeEqual(studyId ?? "", config.requiredStudyId)) { event("claim_rejected", { pid: pidHash.slice(0, 8), reason: "study" }); return json(403, { error: "not_eligible" }); }
        if (config.experimentCode && !safeEqual(experimentCode ?? "", config.experimentCode)) { event("claim_rejected", { pid: pidHash.slice(0, 8), reason: "experiment" }); return json(403, { error: "not_eligible" }); }
      }

      // 4b. Closed: nothing is written and no slot is taken. Only a pid that is already paid (same address) is answered,
      // and only a pending reservation that already signed a transaction may resume; anything new is refused.
      if (!isOpen) {
        const existing = await store.get(pidHash);
        if (existing?.status === "paid" && existing.address === to.toLowerCase()) return json(200, { status: "already_paid", txHash: existing.txHash });
        if (!(existing?.status === "pending" && existing.rawTx && existing.address === to.toLowerCase())) {
          event("claim_rejected", { reason: "closed" });
          return json(403, { error: "faucet_closed" });
        }
      }

      // 5. Reserve (exactly-once gate). In prolific mode the first claim of a new id inserts it.
      let reservation = await store.reserve(pidHash, to, nowSeconds, nowSeconds + config.leaseSeconds);
      if (reservation.outcome === "unknown" && prolific) {
        await store.putPid(pidHash, nowSeconds); // a parallel first claim may win this insert: that is fine
        reservation = await store.reserve(pidHash, to, nowSeconds, nowSeconds + config.leaseSeconds);
      }
      if (reservation.outcome === "unknown") { event("claim_rejected", { pid: pidHash.slice(0, 8), reason: "unknown" }); return json(403, { error: "not_eligible" }); }
      if (reservation.outcome === "paid") {
        if (reservation.record.address === to.toLowerCase()) return json(200, { status: "already_paid", txHash: reservation.record.txHash });
        event("claim_rejected", { pid: pidHash.slice(0, 8), reason: "used" });
        return json(403, { error: "not_eligible" });
      }
      if (reservation.outcome === "mismatch") return json(403, { error: "not_eligible" });
      if (reservation.outcome === "busy") return json(409, { error: "in_progress" }, { "retry-after": String(config.leaseSeconds) });
      if (reservation.previous?.address && reservation.previous.address !== to.toLowerCase()) {
        return json(403, { error: "not_eligible" });
      }

      if (!isOpen && !reservation.previous?.rawTx) { // state changed between the check and the reserve: undo, never start a new payment
        await store.release(pidHash);
        event("claim_rejected", { reason: "closed" });
        return json(403, { error: "faucet_closed" });
      }

      // 6. Payout cap (prolific): take one slot atomically before paying; a released reservation gives it back.
      if (prolific && !reservation.previous?.slot) {
        let granted = false;
        try { granted = await store.takeSlot(pidHash, await effectiveMax()); } catch (error) { await store.release(pidHash).catch(() => {}); throw error; }
        if (!granted) {
          await store.release(pidHash);
          event("claim_rejected", { pid: pidHash.slice(0, 8), reason: "budget" });
          return json(403, { error: "budget_exhausted" });
        }
      }

      // 7. Pay.
      const { txHash } = await pay(pidHash, to, reservation.previous);
      event("claim_paid", { pid: pidHash.slice(0, 8), ms: now() - started });
      return json(200, { status: "paid", txHash, amountWei: config.amountWei.toString() });
    } catch (error) {
      const code = error?.code === "FAUCET_EMPTY" ? "faucet_empty" : error?.code === "PENDING" ? "pending" : error?.code === "REVERTED" ? "reverted" : error?.code === "BUDGET" ? "budget" : "internal";
      event("error", { pid: pidHash ? pidHash.slice(0, 8) : undefined, code: scrub(error?.code), message: scrub(error?.message) });
      if (code === "faucet_empty") return json(503, { error: "faucet_empty" });
      if (code === "budget") return json(403, { error: "budget_exhausted" });
      if (code === "reverted") return json(422, { error: "transfer_failed" });
      if (code === "pending") return json(202, { status: "pending" }, { "retry-after": "5" });
      return json(500, { error: "internal" });
    }
  };

  return async (request) => {
    try {
      const method = request.requestContext?.http?.method || "POST";
      const path = String(request.rawPath || request.requestContext?.http?.path || "/claim").replace(/\/+$/, "") || "/claim";
      if (readOnly) {
        if (!Object.prototype.hasOwnProperty.call(READ_ONLY_ROUTES, path)) return json(404, { error: "not_found" });
        if (method !== READ_ONLY_ROUTES[path]) return json(405, { error: "method_not_allowed" });
      }
      if (path === "/status") return method === "GET" ? await status(request) : json(405, { error: "method_not_allowed" });
      if (path === "/admin/state") return method === "POST" ? await adminState(request) : json(405, { error: "method_not_allowed" });
      if (path === "/admin/status") return method === "GET" ? await adminStatus(request) : json(405, { error: "method_not_allowed" });
      if (path === "/admin/max-payouts") return method === "POST" ? await adminSetMaxPayouts(request) : json(405, { error: "method_not_allowed" });
      const methodOnly = (wanted, run) => (method === wanted ? run(request) : json(405, { error: "method_not_allowed" }));
      if (path === "/sweep/config") return await methodOnly("GET", sweepConfig);
      if (path === "/sweep/arm") return await methodOnly("POST", sweepArm);
      if (path === "/sweep/heartbeat") return await methodOnly("POST", sweepHeartbeat);
      if (path === "/admin/sweeps") return await methodOnly("GET", adminSweeps);
      if (path === "/admin/sweep-settings") return await methodOnly("POST", adminSweepSettings);
      if (path === "/inbox") return await methodOnly("GET", inboxList);
      if (path === "/inbox/ack") return await methodOnly("POST", inboxAck);
      // Public and unauthenticated (so it never counts as a failed admin login): only WHETHER seller bots are deployed,
      // never their addresses. Buyer bots use it to tell "no seller bots" (bid normally) from "list not loaded" (wait).
      if (path === "/seller-bots/deployed") return await methodOnly("GET", async () => json(200, { deployed: sellerDeployed() }));
      if (path.startsWith("/admin/seller-bots")) {
        const route = sellerRoute(path, method);
        if (route) return await route(request);
        const known = path === "/admin/seller-bots" || path === "/admin/seller-bots/stop-all" || (path === "/admin/seller-bots/fund" && config.sellerFundingMaxWei > 0n);
        return sellerDeployed() && known ? json(405, { error: "method_not_allowed" }) : json(404, { error: "not_found" });
      }
      if (path === "/admin/messages") return method === "GET" ? await adminListMessages(request) : method === "POST" ? await adminSendMessage(request) : json(405, { error: "method_not_allowed" });
      if (path === "/prize") return await methodOnly("GET", prizeStatus);
      if (path === "/prize/claim") return await methodOnly("POST", prizeClaimRoute);
      if (path === "/admin/prize") return await methodOnly("POST", adminPrizeSet);
      if (path === "/admin/prize/claim") return await methodOnly("GET", adminPrizeClaim);
      if (path !== "/claim") return json(404, { error: "not_found" });
      if (method !== "POST") return json(405, { error: "method_not_allowed" });
      return await claimFunds(request);
    } catch {
      event("error", { code: "route" });
      return json(500, { error: "internal" });
    }
  };
};

const createEthersChain = (provider) => ({
  getBalance: (address) => provider.getBalance(address),
  getNonce: (address) => provider.getTransactionCount(address, "pending"),
  getGasPrice: async () => (await provider.getFeeData()).gasPrice,
  sendRaw: (raw) => provider.broadcastTransaction(raw),
  getReceipt: (hash) => provider.getTransactionReceipt(hash),
  getTransaction: (hash) => provider.getTransaction(hash),
  // eth_call (read-only): used by admin wallet auth for factory.isAdmin(address).
  call: ({ to, data }) => provider.call({ to, data }),
});

// ---- Lambda entry point (real AWS clients, created lazily so tests never load the SDK) ----
let cachedHandler = null;
const handler = async (request) => {
  if (!cachedHandler) {
    const { JsonRpcProvider } = require("ethers");
    const config = loadConfig();
    const provider = new JsonRpcProvider(process.env.RPC_URL, config.chainId, { staticNetwork: true, batchMaxCount: 1 });
    const chain = createEthersChain(provider);
    const { createDynamoStore } = require("./store");
    const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
    const secrets = new SecretsManagerClient({});
    let secretPromise = null;
    const readSecret = () => {
      if (!secretPromise) {
        secretPromise = secrets.send(new GetSecretValueCommand({ SecretId: process.env.FAUCET_SECRET_ID })).then((result) => {
          const value = result.SecretString || "";
          try { return JSON.parse(value); } catch { return { privateKey: value.trim() }; }
        });
        secretPromise.catch(() => { secretPromise = null; });
      }
      return secretPromise;
    };
    const getPrivateKey = async () => (await readSecret()).privateKey;
    // The rate-limit salt comes from its own generated secret (shared with the read-only function, so both compute the
    // same caller keys); a stack deployed before it existed falls back to the salt stored next to the key.
    const sharedSalt = rateSaltReader(secrets, GetSecretValueCommand);
    const getRateSalt = async () => (process.env.RATE_SALT_SECRET_ID ? sharedSalt() : (await readSecret()).rateLimitSalt);
    // Admin password hash (scrypt + salt) lives in its own secret; the password itself is never stored.
    // Not cached here: createFaucetHandler caches the record for adminSecretTtlMs (default 60 s), then reads it again.
    const getAdminSecret = async () => {
      if (!process.env.FAUCET_ADMIN_SECRET_ID) return null;
      const result = await secrets.send(new GetSecretValueCommand({ SecretId: process.env.FAUCET_ADMIN_SECRET_ID }));
      return JSON.parse(result.SecretString || "{}");
    };
    const { createDynamoSellerStore } = require("./sellerStore");
    cachedHandler = createFaucetHandler({
      store: createDynamoStore({ table: process.env.FAUCET_TABLE, rateTable: process.env.RATE_TABLE }), sellerStore: createDynamoSellerStore({ table: process.env.FAUCET_TABLE }), getPrivateKey, getRateSalt, getAdminSecret, chain, config,
    });
  }
  return cachedHandler(request);
};

// Reads RATE_SALT_SECRET_ID (a plain generated string). null when unset or unreadable (callers then fall back).
function rateSaltReader(secrets, GetSecretValueCommand) {
  let promise = null;
  return () => {
    if (!process.env.RATE_SALT_SECRET_ID) return Promise.resolve(null);
    if (!promise) {
      promise = secrets.send(new GetSecretValueCommand({ SecretId: process.env.RATE_SALT_SECRET_ID })).then((result) => String(result.SecretString || "").trim() || null);
      promise.catch(() => { promise = null; });
    }
    return promise.catch(() => null);
  };
}

// Read-only entry point (FaucetReadFunction): the public GETs in READ_ONLY_ROUTES, without the reserved concurrency of 1.
// It has no access to the faucet key or the admin secret (its role cannot read them, and nothing here asks); its only
// secret is the shared rate-limit salt. Rate limits and CORS are the same as on the signing function.
let cachedReadHandler = null;
const readHandler = async (request) => {
  if (!cachedReadHandler) {
    const config = loadConfig({ ...process.env, FACTORY_ADDRESS: "" }); // no admin routes here, so no wallet auth
    const { createDynamoStore } = require("./store");
    const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
    const getRateSalt = rateSaltReader(new SecretsManagerClient({}), GetSecretValueCommand);
    cachedReadHandler = createFaucetHandler({
      store: createDynamoStore({ table: process.env.FAUCET_TABLE, rateTable: process.env.RATE_TABLE }), chain: {}, config, readOnly: true,
      getRateSalt, getPrivateKey: async () => { throw new Error("read-only"); }, getAdminSecret: async () => null,
    });
  }
  return cachedReadHandler(request);
};

// Scheduled job entry point (EventBridge, every 5 minutes): broadcasts due sweep transactions. No secrets needed.
let cachedJob = null;
const sweepJob = async () => {
  if (!cachedJob) {
    const { JsonRpcProvider } = require("ethers");
    const config = loadConfig({ ...process.env, FAUCET_AMOUNT_WEI: process.env.FAUCET_AMOUNT_WEI || "1" });
    const provider = new JsonRpcProvider(process.env.RPC_URL, config.chainId, { staticNetwork: true, batchMaxCount: 1 });
    const { createDynamoStore } = require("./store");
    cachedJob = { config, chain: createEthersChain(provider), store: createDynamoStore({ table: process.env.FAUCET_TABLE }) };
  }
  const result = await sweep.runSweepJob({ ...cachedJob, log: (entry) => console.log(JSON.stringify(entry)) });
  console.log(JSON.stringify({ event: "sweep_job", ...result }));
  return result;
};

module.exports = { READ_ONLY_ROUTES, readHandler, sweepJob, createFaucetHandler, createEthersChain, handler, loadConfig, scrub, sha256, PID_PATTERN, PROLIFIC_PID_PATTERN, OPEN_PID_PATTERN, normalizeIp };
