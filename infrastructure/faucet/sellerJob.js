"use strict";
// Scheduled seller bots for the Sapphire marketplace. A pure core (runSellerJob: injected store / chain / secret / clock)
// plus the Lambda entry point (sellerJob). Bots create auctions only while real participants are on the site.
//
// Guarantees
//  * Idle runs (disabled, or nothing to create or finalize) read one config item and one progress item: no scan, no secret.
//  * One run at a time (DynamoDB lease). Each bot works sequentially with its own nonce.
//  * Never more auctions than `quantity` per item, even across crashes: every attempt is a record created with
//    attribute_not_exists (sellerbot#<bot>#item#<slot>#seq#<n>) BEFORE anything is signed. A record left in "sending" is settled by
//    receipt or nonce on a later run; only a record that provably never reached the chain is released for reuse.
//  * Calldata of createCampaign must be Sapphire-enveloped (the chain adapter reports it; the core refuses anything else).
//  * Logs are JSON events with bot ids, item slots, auction addresses, tx hashes, reasons and counts. Never payloads, keys,
//    proofs, passwords, pid hashes, participant addresses or raw error text (errors are reduced to a short code).
const { minBalanceWei } = require("./sellerConfig");

const DEFAULTS = {
  budgetMs: 100_000, leaseSeconds: 150, maxFinalizePerRun: 3, receiptWaitMs: 40_000, pollMs: 1500, maxErrors: 3, maxFinalizeBackoffSeconds: 3600, finalizeStuckAfter: 5,
  // In-flight finalize: wait this long for a receipt before replacing the transaction (same nonce, strictly higher gas price: the
  // new quote or at least finalizeGasBumpBps more when the quote rose, otherwise + finalizeGasStepWei; never above finalizeMaxGasPriceWei).
  finalizeTxTimeoutSeconds: 300, finalizeGasBumpBps: 1250, finalizeGasStepWei: 10n ** 9n, finalizeMaxGasPriceWei: 10n ** 12n,
  // Alert early on an in-flight finalize: replaced this many times, or still unmined this long after it was first sent.
  finalizeStuckReplacements: 3, finalizeStuckAgeSeconds: 1200, finalizeStuckRealertSeconds: 3600,
  createGas: 3_000_000n, finalizeGas: 600_000n, absentSeconds: 300, finalizeMarginSeconds: 5,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const classifyError = (error) => {
  if (typeof error?.sellerCode === "string") return error.sellerCode;
  // AWS SDK errors are classified by name BEFORE the message is looked at (a validation message can mention anything).
  if (error?.name === "ValidationException") return "store_validation";
  if (typeof error?.name === "string" && error.name.endsWith("Exception") && error.$metadata) return "store";
  const text = `${error?.code || ""} ${error?.message || ""}`;
  if (/insufficient funds|insufficient balance/i.test(text)) return "insufficient_funds";
  if (/nonce/i.test(text)) return "nonce";
  if (/revert|CALL_EXCEPTION/i.test(text)) return "revert";
  if (/timeout|ETIMEDOUT|ECONN|ENOTFOUND|network|SERVER_ERROR|fetch|socket/i.test(text)) return "rpc";
  return "unknown";
};
// Safe diagnostics for seller_error events: the error class name and the AWS HTTP status. Never the message or any payload.
const describeError = (error) => {
  const out = {};
  if (typeof error?.name === "string" && /^[A-Za-z0-9_.]{1,64}$/.test(error.name)) out.errorName = error.name;
  if (Number.isInteger(error?.$metadata?.httpStatusCode)) out.httpStatus = error.$metadata.httpStatusCode;
  return out;
};
// Only these finalize errors say the bot cannot transact at all, so they (and only they) still count toward pausing it.
const BOT_WIDE = new Set(["insufficient_funds", "nonce"]);
const coded = (code) => Object.assign(new Error(code), { sellerCode: code });
const DEFINITE_REJECTION = /insufficient funds|nonce too low|underpriced|exceeds block gas|invalid sender|intrinsic gas/i;
// What a node says when it refused a FINALIZE transaction outright (it never existed there), including the Oasis web3 gateway and
// txpool texts. Only then does the remembered in-flight state go back to what it was.
const FINALIZE_REJECTION = new RegExp(`${DEFINITE_REJECTION.source}|gas price too low|transaction expired|invalid nonce`, "i");
const ALREADY_FINALIZED = /auction already finalized/i;
const ALREADY_KNOWN = /already known|known transaction|already imported/i;
const HASH = /^0x[0-9a-fA-F]{64}$/;

const runSellerJob = async ({ store, chain, getSecret, now = () => Date.now(), log = console.log, settings = {}, holder = `run-${Math.random().toString(36).slice(2)}` }) => {
  const cfg = { ...DEFAULTS, ...settings };
  const event = (name, fields = {}) => log(JSON.stringify({ event: name, ...fields }));
  const startedMs = now();
  const nowSec = () => Math.floor(now() / 1000);
  const remainingMs = () => cfg.budgetMs - (now() - startedMs);

  let stored;
  let progress;
  try {
    stored = await store.getConfig();
    progress = (await store.getProgress()) || {};
  } catch (error) {
    event("seller_error", { stage: "read_config", code: "store", ...describeError(error) });
    return { status: "error" };
  }
  const config = stored?.config;
  const normalize = (value) => { const next = value || {}; next.bots = next.bots || {}; next.addresses = next.addresses || {}; return next; };
  progress = normalize(progress);
  const hintKey = (item) => `${item.slot}.${item.seqBase}`;
  const stateOf = (id) => (progress.bots[id] = progress.bots[id] || { errors: 0, hints: {}, open: [] });
  // A bot that only finalizes (stopped or paused) cannot be paused further: after maxErrors failures in a row it waits
  // (1 min, doubling, at most maxFinalizeBackoffSeconds) instead of retrying, and burning gas on a revert, every run.
  const finalizeHeld = (bot) => (stateOf(bot.id).finalizeRetryAt || 0) > nowSec();
  // Open auctions that have ended (by this clock) and whose own retry time has come, plus finished auctions whose record
  // still has to be marked and whose retry time has come. An auction that is still running is not "due": no run just for it.
  const finalizeDue = (bot) => {
    const st = stateOf(bot.id);
    if ((st.finalizeErrorRetryAt || 0) > nowSec()) return false; // finalizeEnded as a whole failed recently: it is backing off
    return (st.unmarked || []).some((mark) => (mark.retryAt || 0) <= nowSec())
      || st.open.some((entry) => (entry.retryAt || 0) <= nowSec() && nowSec() >= Number(entry.endTime) + cfg.finalizeMarginSeconds);
  };
  const reservedNonces = (st) => st.open.filter((entry) => entry.finalizeTx).map((entry) => Number(entry.finalizeTx.nonce));
  // What the admin card shows as "stuck finalizing": auctions that failed at least once or whose transaction is past its timeout
  // without a receipt, records that could not be marked, and a failing finalize step as a whole. Never counted as an error.
  // Why an in-flight finalize deserves an alert: replaced several times, or unmined for too long since it was FIRST sent.
  const inflightReason = (ft) => {
    if ((Number(ft.replacements) || 0) >= cfg.finalizeStuckReplacements) return "replaced";
    return nowSec() - Number(ft.firstSentAt ?? ft.sentAt) >= cfg.finalizeStuckAgeSeconds ? "age" : null;
  };
  const stuckCount = (st) => st.open.filter((entry) => (entry.fails || 0) > 0
    || (entry.finalizeTx && (nowSec() >= Number(entry.finalizeTx.sentAt) + cfg.finalizeTxTimeoutSeconds || inflightReason(entry.finalizeTx)))).length
    + (st.unmarked || []).length + (st.finalizeErrors > 0 ? 1 : 0);
  const backoffSeconds = (fails) => Math.min(cfg.maxFinalizeBackoffSeconds, 60 * 2 ** (fails - 1));
  const hasLeft = (bot) => bot.items.some((item) => (stateOf(bot.id).hints[hintKey(item)] || 0) < item.quantity);

  // a. Idle skip: one config and one progress read, no scan, no secret.
  // Stop-all and a paused bot stop CREATING only: auctions that are already open are still finalized, so the winner's
  // and the seller's funds are never left locked. Creating needs enabled + running; finalizing needs neither.
  let creators = [];
  let needCreate = false;
  let needFinalize = false;
  const plan = () => {
    creators = config?.enabled === true ? (config.bots || []).filter((bot) => bot.running === true) : [];
    needCreate = creators.some(hasLeft);
    needFinalize = (config?.bots || []).some((bot) => finalizeDue(bot) && (creators.includes(bot) || !finalizeHeld(bot)));
  };
  plan();
  if (!needCreate && !needFinalize) {
    const reason = config?.enabled === true ? "nothing_to_do" : "disabled";
    event("seller_idle_skip", { reason });
    return { status: "idle", reason };
  }

  // b. Lease: one run at a time. The progress item is read AGAIN under the lease: the copy read above may predate
  // another run's write (with reserved concurrency 0 two runs can overlap), and writing it back would undo that run's work.
  if (!(await store.acquireLease(holder, nowSec(), nowSec() + cfg.leaseSeconds))) { event("seller_lease_held"); return { status: "locked" }; }
  const result = { status: "ran", created: 0, finalized: 0, errors: 0, paused: 0 };
  try {
    try {
      progress = normalize(await store.getProgress());
    } catch (error) {
      event("seller_error", { stage: "read_progress", code: "store", ...describeError(error) });
      return { status: "error" };
    }
    plan();
    if (!needCreate && !needFinalize) { event("seller_idle_skip", { reason: "nothing_to_do" }); return { status: "idle", reason: "nothing_to_do" }; }
    // c. Presence (only when something could be created).
    let active = false;
    if (needCreate) {
      const presence = await evaluatePresence();
      active = presence.state === "active";
      event("seller_presence", { state: presence.state, count: presence.count, mode: config.presenceMode });
    }
    if (!active && !needFinalize) { await store.putProgress(progress); event("seller_idle_skip", { reason: "no_participants" }); return { status: "idle", reason: "no_participants" }; }

    // d. Secret, once per container (the entry point caches it).
    const secret = await getSecret();
    const keys = Object.fromEntries((secret?.bots || []).filter((bot) => bot && typeof bot.id === "string" && typeof bot.privateKey === "string").map((bot) => [bot.id, bot.privateKey]));
    const addresses = {};
    for (const [id, key] of Object.entries(keys)) addresses[id] = chain.addressOf(key);
    if (JSON.stringify(progress.addresses) !== JSON.stringify(addresses)) progress.addresses = addresses;

    // e. Bots, one after the other: creators, plus stopped/paused bots that still have open auctions (finalize only).
    for (const bot of config.bots || []) {
      const creates = creators.includes(bot);
      if (!creates && (!finalizeDue(bot) || finalizeHeld(bot))) continue;
      if (remainingMs() < 5000) { event("seller_time_budget"); break; }
      await processBot(bot, keys[bot.id], addresses[bot.id], active && creates, creates, result);
    }
    progress.lastRunAt = nowSec();
    await store.putProgress(progress);
    event("seller_run", { created: result.created, finalized: result.finalized, errors: result.errors, active });
    return result;
  } finally {
    await store.releaseLease(holder).catch(() => {});
  }

  async function evaluatePresence() {
    const previous = progress.presence?.state;
    const record = (state, count) => { progress.presence = { mode: config.presenceMode, state, count, checkedAt: nowSec() }; return progress.presence; };
    if (config.presenceMode === "always") return record("active", null);
    const exclude = new Set(Object.values(progress.addresses || {}).map((address) => String(address).toLowerCase()));
    let count;
    try {
      count = await store.countPresence({ sinceSeconds: nowSec() - config.activeWindowMinutes * 60, exclude });
    } catch (error) {
      event("seller_error", { stage: "presence", code: "scan", ...describeError(error) });
      return record("unknown", null); // fail closed: an unknown presence never sells
    }
    if (count >= config.minActiveParticipants) { progress.zeroSince = null; return record("active", count); }
    if (progress.zeroSince == null) progress.zeroSince = nowSec();
    // Within the grace period after having been active the market still counts as active (a short gap is not "idle").
    const withinGrace = previous === "active" && nowSec() - progress.zeroSince < config.idleGraceMinutes * 60;
    return record(withinGrace ? "active" : "idle", count);
  }

  async function waitReceipt(hash, maxMs) {
    const deadline = now() + Math.max(0, Math.min(maxMs, remainingMs() - 2000));
    for (;;) {
      const receipt = await chain.getReceipt(hash);
      if (receipt) return receipt;
      if (now() >= deadline) return null;
      await cfg.sleep(cfg.pollMs);
    }
  }

  // Switches the bot off in the config (running=false, lastError). Returns true only when that write succeeded.
  async function pause(bot, code) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await store.getConfig().catch(() => null);
      if (!current?.config) break;
      const next = structuredClone(current.config);
      const target = next.bots.find((entry) => entry.id === bot.id);
      if (!target) break;
      if (target.running !== true) return false; // the admin switched it off meanwhile
      target.running = false;
      target.lastError = code;
      if (await store.putConfig(next, current.version).catch(() => false)) {
        result.paused += 1;
        event("seller_paused", { bot: bot.id, reason: code });
        return true;
      }
    }
    event("seller_pause_failed", { bot: bot.id, reason: code });
    return false;
  }

  // Decides what a record left in "sending" by an earlier run turned into. Returns "created" | "released" | "reverted" | "pending".
  async function settle(bot, record, address) {
    const mark = (fields, expect = "sending") => store.updateRecord(bot.id, record.item, record.seq, fields, expect);
    if (!HASH.test(record.txHash || "")) { await mark({ status: "released" }); return "released"; } // never signed to the end: nothing can reach the chain
    const finish = async (receipt) => {
      if (receipt.status !== 1) { await mark({ status: "released" }); return "reverted"; }
      const created = chain.parseCreated(receipt);
      await mark({ status: "created", ...(created?.auction ? { auction: created.auction, endTime: created.endTime } : {}) });
      return "created";
    };
    const receipt = await chain.getReceipt(record.txHash);
    if (receipt) return finish(receipt);
    if (await chain.getTransaction(record.txHash)) return "pending";
    const latestNonce = await chain.getNonce(address, "latest");
    const lateReceipt = await chain.getReceipt(record.txHash); // mined between the two reads?
    if (lateReceipt) return finish(lateReceipt);
    // The raw transaction is never stored, so a transaction that is absent AND whose nonce was used by another one (or that
    // stayed absent past the Lambda timeout) can never be mined any more: the slot is free again.
    if (latestNonce > Number(record.nonce) || nowSec() - Number(record.sendingAt || 0) > cfg.absentSeconds) { await mark({ status: "released" }); return "released"; }
    return "pending";
  }

  async function trackOpen(st, record) {
    // (an auction the chain closed whose record is still waiting to be marked must not come back)
    if (record.status === "created" && record.auction && !record.finalized && !(st.unmarked || []).some((mark) => mark.item === record.item && mark.seq === record.seq) && !st.open.some((entry) => entry.address === record.auction)) {
      st.open.push({ item: record.item, seq: record.seq, address: record.auction, endTime: record.endTime });
    }
  }

  // The chain is the source of truth: an auction the chain reports as closed leaves st.open at once, whatever happens to its
  // DynamoDB record. A record that could not be marked is retried later (best effort) from st.unmarked.
  async function closeEntry(bot, st, entry) {
    st.open = st.open.filter((open) => open.address !== entry.address);
    try {
      await store.updateRecord(bot.id, entry.item, entry.seq, { finalized: true });
    } catch (error) {
      event("seller_error", { bot: bot.id, stage: "mark_done", code: classifyError(error), auction: entry.address, ...describeError(error) });
      st.unmarked = st.unmarked || [];
      if (!st.unmarked.some((mark) => mark.item === entry.item && mark.seq === entry.seq) && st.unmarked.length < 100) st.unmarked.push({ item: entry.item, seq: entry.seq, fails: 1, retryAt: nowSec() + backoffSeconds(1) });
    }
  }

  async function retryUnmarked(bot, st) {
    if (!st.unmarked?.length) return;
    const left = [];
    for (const mark of st.unmarked) {
      if ((mark.retryAt || 0) > nowSec()) { left.push(mark); continue; }
      try { await store.updateRecord(bot.id, mark.item, mark.seq, { finalized: true }); } catch (error) {
        mark.fails = (mark.fails || 0) + 1;
        mark.retryAt = nowSec() + backoffSeconds(mark.fails);
        left.push(mark);
        event("seller_error", { bot: bot.id, stage: "mark_done", code: classifyError(error), ...describeError(error) });
      }
    }
    if (left.length) st.unmarked = left; else delete st.unmarked;
  }

  // Forgetting an in-flight transaction also forgets its alert, so the next one is not silenced by the old one.
  function dropInFlight(entry) { delete entry.finalizeTx; delete entry.stuckAlertAt; }

  async function receiptOf(hashes) {
    for (const hash of hashes) { const receipt = await chain.getReceipt(hash); if (receipt) return { hash, receipt }; }
    return null;
  }

  // A finalize transaction was sent by an earlier run and has not been seen mined. Returns "closed" | "wait" | "resign".
  // The chain decides: closed -> done; a receipt -> done (status 1) or a revert (status 0, throws so the entry backs off);
  // no receipt -> wait until finalizeTxTimeoutSeconds, then replace it with the SAME nonce. Never nonce+1 while an
  // earlier nonce is unconfirmed.
  async function resumeInFlight(bot, st, address, entry, result) {
    const ft = entry.finalizeTx;
    const hashes = [ft.hash, ...(ft.earlier || [])];
    const settled = async (found) => {
      if (found.receipt.status === 1) {
        await closeEntry(bot, st, entry);
        result.finalized += 1;
        event("seller_finalized", { bot: bot.id, item: entry.item, auction: entry.address, txHash: found.hash });
        return "closed";
      }
      dropInFlight(entry);
      event("seller_finalize_reverted", { bot: bot.id, item: entry.item, seq: entry.seq, auction: entry.address, txHash: found.hash, nonce: ft.nonce, status: 0 });
      throw coded("revert");
    };
    const first = await receiptOf(hashes);
    if (first) return settled(first);
    const latest = await chain.getNonce(address, "latest");
    if (latest > Number(ft.nonce)) {
      // The nonce is used: by our transaction (a receipt shows up now), by someone else's finalize (the chain says closed), or by
      // another transaction altogether. Nothing is re-signed here.
      if ((await chain.getAuction(entry.address)).closed) { await closeEntry(bot, st, entry); return "closed"; }
      const late = await receiptOf(hashes);
      if (late) return settled(late);
      dropInFlight(entry);
      entry.retryAt = nowSec() + backoffSeconds(1);
      event("seller_finalize_inflight_lost", { bot: bot.id, item: entry.item, seq: entry.seq, auction: entry.address, nonce: ft.nonce, latestNonce: latest });
      return "wait";
    }
    // Sapphire: the pending nonce equals the latest one and only MINED transactions can be looked up by hash, so an unmined
    // finalize cannot be told from a dropped one. The only signal is time: after the timeout it is replaced (same nonce, strictly
    // higher gas price). There is no "nonce gap" on this chain, and none is detected.
    if (nowSec() < Number(ft.sentAt) + cfg.finalizeTxTimeoutSeconds) return "wait";
    return "resign";
  }

  // Signs, REMEMBERS (progress item), then broadcasts: a crash after the broadcast still knows the hash and nonce.
  async function sendFinalize(bot, st, key, entry, { nonce, gasPrice, replacing, result }) {
    const signed = await chain.signFinalize({ key, auction: entry.address, nonce, gasPrice, gasLimit: cfg.finalizeGas });
    const previous = entry.finalizeTx;
    const earlier = previous ? [previous.hash, ...(previous.earlier || [])].slice(0, 20) : [];
    const restore = () => { if (previous) entry.finalizeTx = previous; else dropInFlight(entry); };
    entry.finalizeTx = {
      hash: signed.txHash, nonce, sentAt: nowSec(), firstSentAt: previous?.firstSentAt ?? previous?.sentAt ?? nowSec(), replacements: previous ? (previous.replacements || 0) + 1 : 0,
      gasPrice: gasPrice.toString(), ...(earlier.length ? { earlier } : {}),
    };
    try {
      await store.putProgress(progress);
    } catch (error) {
      restore(); // nothing was broadcast, so the record must not claim it was
      throw error;
    }
    event("seller_finalize_sent", { bot: bot.id, item: entry.item, seq: entry.seq, auction: entry.address, txHash: signed.txHash, nonce, replacing });
    try {
      await chain.sendRaw(signed.rawTx).catch((error) => { if (!ALREADY_KNOWN.test(String(error?.message))) throw error; });
    } catch (error) {
      // The node refused it outright: it never existed, so go back to what was remembered before.
      const text = String(error?.message);
      if (FINALIZE_REJECTION.test(text)) {
        restore();
        // The node's wording ("invalid nonce", "nonce too low") must not read as a bot-wide nonce problem: this is one entry's
        // refusal. Only an empty wallet stops the whole bot.
        throw coded(/insufficient funds/i.test(text) ? "insufficient_funds" : "rejected");
      }
      throw error;
    }
    const receipt = await waitReceipt(signed.txHash, 30_000);
    if (receipt?.status === 1 || (await chain.getAuction(entry.address)).closed) {
      await closeEntry(bot, st, entry);
      result.finalized += 1;
      event("seller_finalized", { bot: bot.id, item: entry.item, auction: entry.address, txHash: signed.txHash });
    } else if (receipt) {
      dropInFlight(entry);
      throw coded("revert");
    }
    // else: no receipt yet. entry.finalizeTx stays; a later run waits for it instead of signing a second transaction.
  }

  // One open auction. Returns "sent" | "closed" | "wait". Throws only per entry, except errors that stop the whole bot.
  async function finalizeOne(bot, st, key, address, entry, result) {
    if ((await chain.getAuction(entry.address)).closed) {
      // The chain says closed. If one of OUR transactions did it, count it; if somebody else was faster, it is only marked.
      const ours = entry.finalizeTx ? await receiptOf([entry.finalizeTx.hash, ...(entry.finalizeTx.earlier || [])]) : null;
      await closeEntry(bot, st, entry);
      if (ours?.receipt.status === 1) {
        result.finalized += 1;
        event("seller_finalized", { bot: bot.id, item: entry.item, auction: entry.address, txHash: ours.hash });
      }
      return "closed";
    }
    if (entry.finalizeTx) {
      const outcome = await resumeInFlight(bot, st, address, entry, result);
      if (outcome !== "resign") return outcome === "closed" ? "closed" : "wait";
      const ft = entry.finalizeTx;
      const previous = BigInt(ft.gasPrice || 0);
      // A replacement needs a strictly higher gas price. When the quoted price rose, follow it (at least the usual bump);
      // otherwise only a small fixed step, so a stuck transaction is not paid for twice at a much higher price.
      const target = ((await chain.getGasPrice()) * 12n) / 10n;
      let gasPrice = previous + cfg.finalizeGasStepWei;
      if (target > previous) { gasPrice = (previous * BigInt(10_000 + cfg.finalizeGasBumpBps) + 9_999n) / 10_000n; if (target > gasPrice) gasPrice = target; }
      if (gasPrice > cfg.finalizeMaxGasPriceWei) gasPrice = cfg.finalizeMaxGasPriceWei;
      if (gasPrice <= previous) throw coded("gas_cap"); // cannot outbid the stuck transaction
      await sendFinalize(bot, st, key, entry, { nonce: Number(ft.nonce), gasPrice, replacing: true, result });
      return "sent";
    }
    const [nonce, gasPrice] = await Promise.all([chain.getNonce(address, "pending"), chain.getGasPrice()]);
    // Another auction's finalize is still waiting for this very nonce (its transaction was dropped): never share it.
    if (st.open.some((other) => other !== entry && other.finalizeTx && Number(other.finalizeTx.nonce) === nonce)) return "wait";
    // A pending create of this wallet owns this nonce (unmined creates are invisible on Sapphire): do not replace it.
    if (st.pendingCreate && Number(st.pendingCreate.nonce) === nonce && nowSec() - Number(st.pendingCreate.sentAt) <= cfg.absentSeconds) return "wait";
    const first = (gasPrice * 12n) / 10n;
    if (first > cfg.finalizeMaxGasPriceWei) throw coded("gas_cap"); // never start above the cap: no replacement could follow
    await sendFinalize(bot, st, key, entry, { nonce, gasPrice: first, replacing: false, result });
    return "sent";
  }

  // An in-flight finalize that has been replaced several times, or has been unmined for too long, needs an admin even when no
  // error was ever raised. At most once per hour per entry.
  function alertIfStuck(bot, entry) {
    const reason = stuckReason(entry);
    if (reason) emitStuck(bot, entry, reason);
  }
  // The reason to alert now, or null (nothing wrong yet, or already alerted within the hour).
  function stuckReason(entry) {
    const ft = entry.finalizeTx;
    if (!ft) return null;
    const reason = inflightReason(ft);
    return reason && nowSec() - (entry.stuckAlertAt || 0) >= cfg.finalizeStuckRealertSeconds ? reason : null;
  }
  function emitStuck(bot, entry, reason) {
    const ft = entry.finalizeTx;
    entry.stuckAlertAt = nowSec();
    event("seller_finalize_stuck", { bot: bot.id, auction: entry.address, nonce: Number(ft.nonce), replacements: Number(ft.replacements) || 0, reason });
  }
  // For entries that are NOT attempted in this run (backoff): ask the chain first, exactly like the main path does, so a
  // transaction that was mined a moment ago closes the entry instead of raising a false alert. A chain read that fails
  // raises nothing now; the next run asks again.
  async function alertIfStuckChecked(bot, st, entry, result) {
    const reason = stuckReason(entry);
    if (!reason) return;
    try {
      const ft = entry.finalizeTx;
      if ((await chain.getAuction(entry.address)).closed) {
        const ours = await receiptOf([ft.hash, ...(ft.earlier || [])]);
        await closeEntry(bot, st, entry);
        if (ours?.receipt.status === 1) {
          result.finalized += 1;
          event("seller_finalized", { bot: bot.id, item: entry.item, auction: entry.address, txHash: ours.hash });
        }
        return;
      }
      const found = await receiptOf([ft.hash, ...(ft.earlier || [])]);
      if (found) return; // mined (a revert is handled by the next attempt): not "stuck in flight"
    } catch { return; }
    emitStuck(bot, entry, reason);
  }

  // "Ended" is decided by the chain's clock (the contract checks block.timestamp), never by the Lambda's: a lagging chain
  // would otherwise revert the call, burn gas and count as an error. Each open auction has its own try/catch and its own
  // retry backoff, so one bad auction never blocks the others (or the creation of new ones).
  async function finalizeEnded(bot, st, key, address, result) {
    await retryUnmarked(bot, st);
    let done = 0;
    if (!st.open.length) return;
    const chainNow = Number(await chain.getBlockTimestamp());
    for (const entry of [...st.open]) {
      if (done >= cfg.maxFinalizePerRun || remainingMs() < 15_000) break;
      if (!(chainNow >= Number(entry.endTime) + cfg.finalizeMarginSeconds)) continue;
      if ((entry.retryAt || 0) > nowSec()) { await alertIfStuckChecked(bot, st, entry, result); continue; } // not attempted now, but still stuck
      try {
        const outcome = await finalizeOne(bot, st, key, address, entry, result);
        if (outcome === "sent") done += 1;
        if (outcome !== "wait") { delete entry.fails; delete entry.retryAt; }
        if (st.open.includes(entry)) alertIfStuck(bot, entry);
      } catch (error) {
        const code = classifyError(error);
        if (BOT_WIDE.has(code)) throw error;
        // Someone else finalized it between our read and our transaction: the chain says closed, so it is done.
        if (ALREADY_FINALIZED.test(String(error?.message)) && (await chain.getAuction(entry.address).catch(() => ({}))).closed === true) { await closeEntry(bot, st, entry); continue; }
        done += 1; // an attempt was made: it counts toward the per-run cap
        entry.fails = (entry.fails || 0) + 1;
        entry.retryAt = nowSec() + backoffSeconds(entry.fails);
        event("seller_error", { bot: bot.id, stage: "finalize", code, auction: entry.address, consecutive: entry.fails, ...describeError(error) });
        // Never dropped: the funds of an ended auction stay locked until somebody finalizes it, so an admin has to look.
        if (entry.fails >= cfg.finalizeStuckAfter) event("seller_finalize_stuck", { bot: bot.id, auction: entry.address, failures: entry.fails, code, ...describeError(error) });
        alertIfStuck(bot, entry);
      }
    }
  }

  // Finds (and takes) the next free sequence number of an item. Returns { seq, n } | { blocked } | { exhausted }.
  async function takeSlot(bot, st, item, address) {
    const hk = hintKey(item);
    let n = (st.hints[hk] || 0) + 1;
    while (n <= item.quantity) {
      const seq = item.seqBase + n;
      let record = await store.getRecord(bot.id, item.slot, seq);
      if (!record) {
        const fresh = { botId: bot.id, item: item.slot, seq, status: "sending", createdAt: nowSec(), sendingAt: nowSec() };
        if (await store.createRecord(fresh)) return { seq, n };
        continue; // lost a race: read it again
      }
      if (record.status === "sending") {
        const outcome = await settle(bot, record, address);
        if (outcome === "pending") return { blocked: true };
        delete st.pendingCreate; // settled one way or the other: the nonce is no longer reserved
        if (outcome === "reverted") throw coded("revert");
        record = { ...record, status: outcome };
      }
      if (record.status === "released") {
        if (await store.updateRecord(bot.id, item.slot, seq, { status: "sending", sendingAt: nowSec(), txHash: "none", nonce: 0 }, "released")) return { seq, n };
        continue;
      }
      await trackOpen(st, record); // consumed (created): remember it for finalization if an earlier run lost track
      st.hints[hk] = n; // every slot up to n is consumed (the loop returns at the first one that is not)
      n += 1;
    }
    return { exhausted: true };
  }

  async function create(bot, st, key, address, balance, result) {
    const order = bot.items.map((_, index) => (index + (st.nextItem || 0)) % bot.items.length);
    for (const index of order) {
      const item = bot.items[index];
      if ((st.hints[hintKey(item)] || 0) >= item.quantity) continue;
      const slot = await takeSlot(bot, st, item, address);
      if (slot.blocked) return "in_flight";
      if (slot.exhausted) { st.hints[hintKey(item)] = item.quantity; continue; }
      const mark = (fields, expect = "sending") => store.updateRecord(bot.id, item.slot, slot.seq, fields, expect);
      const release = () => mark({ status: "released" }).catch(() => {});
      let signed;
      try {
        const [nonce, quoted] = await Promise.all([chain.getNonce(address, "pending"), chain.getGasPrice()]);
        const gasPrice = (quoted * 12n) / 10n;
        if (balance < gasPrice * cfg.createGas) { await release(); return "low_balance"; }
        signed = await chain.signCreate({ key, minimum: item.minimumBid, dataSell: item.payload, dataDesc: item.description, duration: item.durationMinutes, nonce, gasPrice, gasLimit: cfg.createGas });
        if (signed.enveloped !== true) throw coded("not_enveloped");
        if (!(await mark({ nonce, txHash: signed.txHash, sendingAt: nowSec() }))) throw coded("record_lost");
        st.pendingCreate = { nonce, sentAt: nowSec() }; // until its receipt (or settle) is known, no finalize may take this nonce
      } catch (error) {
        await release();
        throw error;
      }
      st.nextItem = (index + 1) % bot.items.length;
      try {
        await chain.sendRaw(signed.rawTx);
      } catch (error) {
        if (!ALREADY_KNOWN.test(String(error?.message))) {
          if (DEFINITE_REJECTION.test(String(error?.message))) { await release(); delete st.pendingCreate; } // the node refused it: nothing was broadcast, the nonce was never taken
          throw error; // anything else is ambiguous: the record stays "sending" and is settled by receipt or nonce
        }
      }
      st.lastCreateAt = nowSec();
      const receipt = await waitReceipt(signed.txHash, cfg.receiptWaitMs);
      if (!receipt) { event("seller_pending", { bot: bot.id, item: item.slot, txHash: signed.txHash }); return "pending"; }
      delete st.pendingCreate;
      if (receipt.status !== 1) { await release(); throw coded("revert"); }
      const created = chain.parseCreated(receipt);
      await mark({ status: "created", ...(created?.auction ? { auction: created.auction, endTime: created.endTime } : {}) });
      if (created?.auction) st.open.push({ item: item.slot, seq: slot.seq, address: created.auction, endTime: created.endTime });
      if (slot.n === (st.hints[hintKey(item)] || 0) + 1) st.hints[hintKey(item)] = slot.n;
      result.created += 1;
      event("seller_created", { bot: bot.id, item: item.slot, auction: created?.auction, txHash: signed.txHash });
      return "created";
    }
    return "no_items_left";
  }

  // A paused bot's counter starts again at 0, so a bot the admin switches back on gets three fresh attempts.
  async function countError(bot, st, code, stage, creates, error) {
    st.errors += 1;
    st.lastError = code;
    result.errors += 1;
    event("seller_error", { bot: bot.id, stage, code, consecutive: st.errors, ...describeError(error) });
    if (creates && st.errors >= cfg.maxErrors && (await pause(bot, code))) st.errors = 0;
    else if (!creates && st.errors >= cfg.maxErrors) {
      const waitSeconds = Math.min(cfg.maxFinalizeBackoffSeconds, 60 * 2 ** (st.errors - cfg.maxErrors));
      st.finalizeRetryAt = nowSec() + waitSeconds;
      event("seller_finalize_backoff", { bot: bot.id, code, waitSeconds });
    }
  }

  async function processBot(bot, key, address, active, creates, result) {
    const st = stateOf(bot.id);
    if (!key) { await countError(bot, st, "no_key", "key", creates, null); await store.putProgress(progress); return; }
    let stage = "start";
    try {
      stage = "balance";
      const balance = await chain.getBalance(address);
      st.balanceWei = balance.toString();
      stage = "finalize";
      if ((st.finalizeErrorRetryAt || 0) > nowSec()) for (const entry of [...st.open]) await alertIfStuckChecked(bot, st, entry, result);
      if ((st.finalizeErrorRetryAt || 0) <= nowSec()) {
        try {
          await finalizeEnded(bot, st, key, address, result);
          delete st.finalizeErrors; delete st.finalizeErrorRetryAt;
        } catch (error) {
          // A finalize problem (store, rpc, revert) is logged but never skips creating and never counts toward pausing the bot;
          // only an error that says the bot cannot transact at all (insufficient funds, nonce) ends the run here like any other.
          // finalizeEnded as a whole then backs off (doubling), so the same error is not logged every minute.
          const code = classifyError(error);
          if (BOT_WIDE.has(code)) throw error;
          st.finalizeErrors = (st.finalizeErrors || 0) + 1;
          st.finalizeErrorRetryAt = nowSec() + backoffSeconds(st.finalizeErrors);
          event("seller_error", { bot: bot.id, stage: "finalize", code, consecutive: st.finalizeErrors, ...describeError(error) });
          if (st.finalizeErrors >= cfg.finalizeStuckAfter) event("seller_finalize_stuck", { bot: bot.id, scope: "bot", failures: st.finalizeErrors, code, ...describeError(error) });
        }
      }
      if (active) {
        stage = "create";
        const open = st.open.filter((entry) => Number(entry.endTime) > nowSec()).length;
        let skip = null;
        if (open >= bot.maxConcurrentOpen) skip = "max_open";
        else if (nowSec() - (st.lastCreateAt || 0) < bot.spacingSeconds) skip = "spacing";
        else if (balance < minBalanceWei(bot)) skip = "low_balance";
        // A finalize transaction of this wallet is waiting for the next free nonce (it was dropped): taking that nonce for a
        // create would collide with its replacement. Wait for the replacement instead.
        else if (reservedNonces(st).length && reservedNonces(st).includes(await chain.getNonce(address, "pending"))) skip = "finalize_in_flight";
        else if (!bot.items.some((item) => (st.hints[hintKey(item)] || 0) < item.quantity)) skip = "no_items_left";
        if (skip) event("seller_skip", { bot: bot.id, reason: skip });
        else {
          const outcome = await create(bot, st, key, address, balance, result);
          if (outcome !== "created") event("seller_skip", { bot: bot.id, reason: outcome });
        }
      }
      st.errors = 0;
      st.lastError = null;
      delete st.finalizeRetryAt;
    } catch (error) {
      await countError(bot, st, classifyError(error), stage, creates, error);
    }
    st.finalizeStuck = stuckCount(st); // recomputed every run, never reset by a successful one while something is stuck
    await store.putProgress(progress);
  }
};

// ---- Lambda entry (real AWS clients, created lazily so tests never load the SDK) ----
let cached = null;
const sellerJob = async () => {
  if (!cached) {
    const { JsonRpcProvider } = require("ethers");
    const { createDynamoSellerStore } = require("./sellerStore");
    const { createSellerChain } = require("./sellerChain");
    const chainId = Number(process.env.CHAIN_ID || 23295);
    if (chainId !== 23295 && chainId !== 23293) throw new Error("CHAIN_ID must be a Sapphire testnet or localnet id");
    const provider = new JsonRpcProvider(process.env.RPC_URL, chainId, { staticNetwork: true, batchMaxCount: 1 });
    const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
    const secrets = new SecretsManagerClient({});
    let secretPromise = null;
    const getSecret = () => {
      if (!secretPromise) {
        secretPromise = secrets.send(new GetSecretValueCommand({ SecretId: process.env.SELLER_SECRET_ID })).then((out) => JSON.parse(out.SecretString || "{}"));
        secretPromise.catch(() => { secretPromise = null; });
      }
      return secretPromise;
    };
    cached = {
      store: createDynamoSellerStore({ table: process.env.FAUCET_TABLE }), chain: createSellerChain({ provider, factoryAddress: process.env.FACTORY_ADDRESS, chainId }), getSecret,
      settings: {
        ...(process.env.SELLER_CREATE_GAS ? { createGas: BigInt(process.env.SELLER_CREATE_GAS) } : {}),
        ...(Number(process.env.SELLER_FINALIZE_TX_TIMEOUT_SECONDS) > 0 ? { finalizeTxTimeoutSeconds: Number(process.env.SELLER_FINALIZE_TX_TIMEOUT_SECONDS) } : {}),
        ...(/^\d+$/.test(process.env.SELLER_FINALIZE_MAX_GAS_PRICE_WEI || "") ? { finalizeMaxGasPriceWei: BigInt(process.env.SELLER_FINALIZE_MAX_GAS_PRICE_WEI) } : {}),
      },
    };
  }
  return runSellerJob(cached);
};

module.exports = { runSellerJob, sellerJob, classifyError, DEFAULTS };
