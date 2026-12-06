// Seller job core: memory store + fake chain, no AWS and no network.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { ADDRESS, KEYS, NOW, PAYLOAD, createDynamoEnv, createEnv, makeBot, makeConfig, makeItem } from "./sellerFakes.mjs";

const require = createRequire(import.meta.url);
const { classifyError } = require("../../infrastructure/faucet/sellerJob.js");

test("idle skip (disabled, or nothing left): no scan and no secret read", async () => {
  for (const config of [makeConfig({ enabled: false }), makeConfig({ bots: [makeBot({ running: false })] })]) {
    const env = createEnv({ config });
    const result = await env.run();
    assert.equal(result.status, "idle");
    assert.equal(env.store.state.calls.countPresence, 0);
    assert.equal(env.secretReads.count, 0);
    assert.ok(env.events().some((event) => event.event === "seller_idle_skip"));
  }
  const exhausted = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 1 })] })] }) });
  await exhausted.run();
  exhausted.advance(600);
  await exhausted.run(); // finalizes the auction (secret needed, no scan needed)
  const before = { scans: exhausted.store.state.calls.countPresence, secrets: exhausted.secretReads.count };
  exhausted.advance(600);
  const idle = await exhausted.run();
  assert.equal(idle.status, "idle");
  assert.deepEqual({ scans: exhausted.store.state.calls.countPresence, secrets: exhausted.secretReads.count }, before);
});

test("active: exactly one auction per bot per run, the payload goes only to the signer", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ id: "bot-1", maxConcurrentOpen: 5 }), makeBot({ id: "bot-2", maxConcurrentOpen: 5 })] }) });
  const result = await env.run();
  assert.equal(result.created, 2);
  assert.equal(env.chain.state.created.length, 2);
  assert.deepEqual(env.chain.state.created.map((c) => c.payload), [PAYLOAD, PAYLOAD]);
  assert.deepEqual(env.records().map((r) => r.status), ["created", "created"]);
  assert.ok(env.records().every((r) => r.auction && r.endTime && r.nonce === 0 && /^0x[0-9a-f]{64}$/.test(r.txHash)));
  await env.run(); // same minute: spacing
  assert.equal(env.chain.state.created.length, 2);
  assert.ok(env.events().some((e) => e.event === "seller_skip" && e.reason === "spacing"));
});

test("spacing and maxConcurrentOpen", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ spacingSeconds: 30, maxConcurrentOpen: 2, items: [makeItem({ quantity: 10, durationMinutes: 30 })] })] }) });
  await env.run();
  env.advance(29); await env.run();
  assert.equal(env.chain.state.created.length, 1, "29 s is inside the spacing");
  env.advance(2); await env.run();
  assert.equal(env.chain.state.created.length, 2);
  env.advance(60); await env.run();
  assert.equal(env.chain.state.created.length, 2, "two open auctions is the cap");
  assert.ok(env.events().some((e) => e.reason === "max_open"));
});

test("balance below the minimum creates nothing", async () => {
  const env = createEnv();
  env.chain.state.balances.set(ADDRESS["bot-1"].toLowerCase(), 10n ** 16n);
  await env.run();
  assert.equal(env.chain.state.created.length, 0);
  assert.ok(env.events().some((e) => e.reason === "low_balance"));
});

test("quantity is per item and is never exceeded", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ spacingSeconds: 30, maxConcurrentOpen: 5, items: [makeItem({ slot: 1, quantity: 2 }), makeItem({ slot: 2, quantity: 1, description: "other" })] })] }) });
  for (let i = 0; i < 8; i += 1) { await env.run(); env.advance(31); }
  const bySlot = (slot) => env.records().filter((r) => r.item === slot && r.status === "created").length;
  assert.equal(bySlot(1), 2);
  assert.equal(bySlot(2), 1);
  assert.equal(env.chain.state.created.length, 3);
});

test("crash after the record was written but before signing: released and reused, never duplicated", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 1 })] })] }) });
  await env.store.createRecord({ botId: "bot-1", item: 1, seq: 1, status: "sending", createdAt: 1, sendingAt: 1 }); // a dead run
  await env.run();
  assert.equal(env.records().length, 1);
  assert.equal(env.records()[0].status, "created");
  assert.equal(env.chain.state.created.length, 1);
  env.advance(3600); await env.run(); await env.run();
  assert.equal(env.chain.state.created.length, 1, "quantity 1 holds");
});

test("crash after broadcast (tx mined, record left sending): a re-run settles it without a duplicate", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 1 })] })] }) });
  env.chain.state.sendFailure = { when: "after", error: "socket hang up" }; // the node got it, the answer was lost
  const first = await env.run();
  assert.equal(first.errors, 1);
  assert.equal(env.records()[0].status, "sending");
  assert.equal(env.chain.state.created.length, 1);
  env.advance(120);
  await env.run();
  assert.equal(env.records()[0].status, "created");
  assert.ok(env.records()[0].auction);
  assert.equal(env.chain.state.created.length, 1);
});

test("crash before the broadcast reached the node: after the absent window the slot is released and reused once", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 1 })] })] }) });
  env.chain.state.sendFailure = { when: "before", error: "socket hang up" };
  await env.run();
  assert.equal(env.records()[0].status, "sending");
  env.advance(120); await env.run();
  assert.equal(env.records()[0].status, "sending", "still inside the window: a late broadcast cannot be ruled out");
  assert.equal(env.chain.state.created.length, 0);
  env.advance(400); await env.run();
  assert.equal(env.chain.state.created.length, 1);
  assert.equal(env.records().filter((r) => r.status === "created").length, 1);
  env.advance(3600); await env.run();
  assert.equal(env.chain.state.created.length, 1);
});

test("a transaction that is still pending (not mined) is waited for, not duplicated", async () => {
  const env = createEnv();
  env.chain.state.autoMine = false;
  const first = await env.run({ settings: { receiptWaitMs: 3000 } });
  assert.equal(first.created, 0);
  assert.equal(env.records()[0].status, "sending");
  env.advance(100); await env.run();
  assert.equal(env.chain.state.mempool.size, 1, "no second transaction while one is in flight");
  env.chain.mineAll();
  env.advance(100); await env.run();
  assert.equal(env.records().filter((r) => r.status === "created").length, 1);
  assert.equal(env.chain.state.created.length, 1);
});

test("presence: unknown (scan error) fails closed", async () => {
  const env = createEnv();
  env.store.state.failScan = true;
  await env.run();
  assert.equal(env.chain.state.created.length, 0);
  assert.equal(env.secretReads.count, 0);
  assert.equal(env.store.state.progress.presence.state, "unknown");
});

test("presence: idle only after the grace period, and never active before having been active", async () => {
  const env = createEnv({ participants: 0 });
  await env.run();
  assert.equal(env.store.state.progress.presence.state, "idle", "nobody was ever here: no grace");
  env.seen(2); env.advance(60);
  await env.run();
  assert.equal(env.store.state.progress.presence.state, "active");
  assert.equal(env.chain.state.created.length, 1);
  env.seen(0); env.advance(120);
  await env.run();
  assert.equal(env.store.state.progress.presence.state, "active", "inside the 5 minute grace");
  env.advance(320); // more than the 5 minute grace
  await env.run();
  assert.equal(env.store.state.progress.presence.state, "idle");
  const created = env.chain.state.created.length;
  env.advance(600); await env.run();
  assert.equal(env.chain.state.created.length, created);
});

test("presence mode always skips the check", async () => {
  const env = createEnv({ config: makeConfig({ presenceMode: "always" }), participants: 0 });
  await env.run();
  assert.equal(env.chain.state.created.length, 1);
  assert.equal(env.store.state.calls.countPresence, 0);
});

test("presence threshold: minActiveParticipants", async () => {
  const env = createEnv({ config: makeConfig({ minActiveParticipants: 3 }), participants: 2 });
  await env.run();
  assert.equal(env.chain.state.created.length, 0);
  env.seen(3); env.advance(60); await env.run();
  assert.equal(env.chain.state.created.length, 1);
});

test("finalizes its own ended auctions (cap 3 per run) even when nobody is online", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ spacingSeconds: 30, maxConcurrentOpen: 5, items: [makeItem({ quantity: 5, durationMinutes: 30 })] })] }) });
  for (let i = 0; i < 5; i += 1) { await env.run(); env.advance(31); }
  assert.equal(env.chain.state.created.length, 5);
  env.seen(0); env.advance(3 * 3600);
  const result = await env.run();
  assert.equal(result.finalized, 3);
  const second = await env.run();
  assert.equal(second.finalized, 2);
  assert.ok([...env.chain.state.auctions.values()].every((a) => a.closed));
  assert.ok(env.records().every((r) => r.finalized === true));
});

test("an auction someone else already finalized is only marked", async () => {
  const env = createEnv();
  await env.run();
  const auction = env.chain.state.created[0].auction;
  env.chain.state.auctions.get(auction).closed = true;
  env.advance(3600); env.seen(0);
  const result = await env.run();
  assert.equal(result.finalized, 0);
  assert.equal(env.chain.state.finalizeTxs, 0);
  assert.equal(env.records()[0].finalized, true);
});

test("three consecutive errors pause the bot with lastError; the pause is stored in the config", async () => {
  const env = createEnv();
  env.chain.state.rpcFailure = true;
  for (let i = 0; i < 3; i += 1) await env.run();
  const bot = env.store.state.config.bots[0];
  assert.equal(bot.running, false);
  assert.equal(bot.lastError, "rpc");
  assert.equal(env.store.state.version, 2);
  assert.ok(env.events().some((e) => e.event === "seller_paused" && e.bot === "bot-1"));
  env.chain.state.rpcFailure = false;
  const result = await env.run();
  assert.equal(result.status, "idle", "a paused bot does nothing");
});

test("a success resets the error counter", async () => {
  const env = createEnv();
  env.chain.state.rpcFailure = true;
  await env.run(); await env.run();
  env.chain.state.rpcFailure = false;
  await env.run();
  assert.equal(env.store.state.progress.bots["bot-1"].errors, 0);
});

test("the lease prevents overlapping runs", async () => {
  const env = createEnv();
  assert.equal(await env.store.acquireLease("other", Math.floor(NOW / 1000), Math.floor(NOW / 1000) + 150), true);
  assert.equal((await env.run()).status, "locked");
  assert.equal(env.chain.state.created.length, 0);
  env.advance(151);
  assert.equal((await env.run()).status, "ran");
  const [a, b] = await Promise.all([createEnv().run(), createEnv().run()]); // separate envs: both run
  assert.equal(a.status === "ran" && b.status === "ran", true);
  const shared = createEnv();
  const results = await Promise.all([shared.run({ holder: "a" }), shared.run({ holder: "b" })]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["locked", "ran"]);
  assert.equal(shared.chain.state.created.length, 1);
});

test("calldata that is not enveloped is refused (plaintext path throws) and nothing is broadcast", async () => {
  const env = createEnv();
  env.chain.state.plaintext = true;
  const result = await env.run();
  assert.equal(result.created, 0);
  assert.equal(env.chain.state.mempool.size + env.chain.state.mined.size, 0);
  assert.ok(env.events().some((e) => e.event === "seller_error" && e.code === "not_enveloped"));
  assert.equal(env.records()[0].status, "released");
});

test("logs contain no payload, key, description, participant address or raw error text", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ description: "visible-description-xyz" })] })] }) });
  await env.run();
  env.chain.state.rpcFailure = true;
  env.chain.getBalance = async () => { throw new Error(`boom with ${PAYLOAD} and ${KEYS["bot-1"]}`); };
  env.advance(100); await env.run();
  const text = env.logs.join("\n");
  for (const secret of [PAYLOAD, "visible-description-xyz", ...Object.values(KEYS), ...Object.values(KEYS).map((key) => key.slice(2))]) assert.equal(text.includes(secret), false);
  for (const address of env.store.state.sweepSeen.keys()) assert.equal(text.includes(address), false);
  assert.equal(text.includes(ADDRESS["bot-1"]), false);
  for (const line of env.logs) assert.ok(JSON.parse(line).event);
  assert.ok(env.events().some((e) => e.event === "seller_created" && e.auction && e.txHash));
});

test("bot addresses are written to the progress item and excluded from the presence count", async () => {
  const env = createEnv({ participants: 0 });
  env.store.state.progress = { addresses: { "bot-1": ADDRESS["bot-1"] } };
  env.store.state.sweepSeen.set(ADDRESS["bot-1"], Math.floor(NOW / 1000));
  await env.run();
  assert.equal(env.store.state.progress.presence.count, 0, "the bot itself is not a participant");
  assert.equal(env.chain.state.created.length, 0);
  env.seen(1); env.store.state.sweepSeen.set(ADDRESS["bot-1"], Math.floor(NOW / 1000));
  await env.run();
  assert.equal(env.store.state.progress.addresses["bot-1"], ADDRESS["bot-1"]);
});

test("progress reset: raising seqBase starts a fresh quantity", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ spacingSeconds: 30, items: [makeItem({ quantity: 1, durationMinutes: 1 })] })] }) });
  await env.run();
  env.advance(200); await env.run(); // finalizes
  env.advance(100); await env.run();
  assert.equal(env.chain.state.created.length, 1);
  const config = structuredClone(env.store.state.config);
  config.bots[0].items[0].seqBase = 1; // what resetProgress does
  env.setConfig(config);
  env.advance(100); await env.run();
  assert.equal(env.chain.state.created.length, 2);
});

test("error codes are short classes, never the message", () => {
  assert.equal(classifyError(new Error("insufficient funds for gas * price + value")), "insufficient_funds");
  assert.equal(classifyError(new Error("nonce too low")), "nonce");
  assert.equal(classifyError(new Error("execution reverted: secret text")), "revert");
  assert.equal(classifyError(new Error("something else with secret")), "unknown");
});

// ---- review follow-ups ----
test("finalize waits for the CHAIN clock: a lagging chain gets no reverting transaction", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 1, durationMinutes: 1 })] })] }) });
  await env.run();
  env.chain.state.chainLagSeconds = 120;
  env.advance(90); env.seen(0);
  const lagging = await env.run();
  assert.equal(lagging.finalized, 0);
  assert.equal(env.chain.state.finalizeReverts || 0, 0, "no transaction was sent while the chain is behind");
  assert.equal(env.store.state.progress.bots["bot-1"].errors, 0);
  env.chain.state.chainLagSeconds = 0;
  const caughtUp = await env.run();
  assert.equal(caughtUp.finalized, 1);
});

test("stop-all and a paused bot stop creating but still finalize open auctions", async () => {
  for (const stop of [(config) => { config.enabled = false; }, (config) => { config.bots[0].running = false; }]) {
    const env = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 5, durationMinutes: 1 })] })] }) });
    await env.run();
    const config = structuredClone(env.store.state.config);
    stop(config);
    env.setConfig(config);
    env.advance(120);
    const result = await env.run();
    assert.equal(result.finalized, 1);
    assert.equal(result.created, 0, "nothing new while stopped");
    assert.equal(env.chain.state.created.length, 1);
    const idle = await env.run();
    assert.equal(idle.status, "idle");
    assert.equal(idle.reason, config.enabled === false ? "disabled" : "nothing_to_do");
  }
});

test("a bot switched back on after a pause gets three fresh attempts", async () => {
  const env = createEnv();
  env.chain.state.rpcFailure = true;
  for (let i = 0; i < 3; i += 1) await env.run();
  assert.equal(env.store.state.config.bots[0].running, false);
  assert.equal(env.store.state.progress.bots["bot-1"].errors, 0, "reset when the pause was stored");
  const resumed = structuredClone(env.store.state.config);
  resumed.bots[0].running = true;
  delete resumed.bots[0].lastError;
  env.setConfig(resumed);
  await env.run();
  assert.equal(env.store.state.config.bots[0].running, true, "one error does not pause it again");
  await env.run(); await env.run();
  assert.equal(env.store.state.config.bots[0].running, false);
});

test("pause() reports a pause only when the config write succeeded", async () => {
  const env = createEnv();
  env.chain.state.rpcFailure = true;
  env.store.putConfig = async () => false;
  for (let i = 0; i < 3; i += 1) await env.run();
  assert.equal(env.events().some((e) => e.event === "seller_paused"), false);
  assert.ok(env.events().some((e) => e.event === "seller_pause_failed"));
  assert.equal(env.store.state.config.bots[0].running, true);
});

test("the progress item is read again under the lease (no stale overwrite of another run)", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ maxConcurrentOpen: 5, items: [makeItem({ quantity: 5 })] })] }) });
  const acquire = env.store.acquireLease;
  env.store.acquireLease = async (...args) => {
    // Another run finished between our first read and our lease: it created an auction a moment ago.
    env.store.state.progress = { bots: { "bot-1": { errors: 0, hints: {}, open: [], lastCreateAt: Math.floor(env.clock.ms / 1000) - 5 } }, addresses: {} };
    return acquire(...args);
  };
  await env.run();
  assert.equal(env.chain.state.created.length, 0, "the other run's lastCreateAt (spacing) was respected");
  assert.ok(env.events().some((e) => e.reason === "spacing"));
  assert.equal(env.store.state.progress.bots["bot-1"].lastCreateAt, Math.floor(env.clock.ms / 1000) - 5);
});

test("a finalize-only bot that cannot read its balance backs off (doubling, capped) instead of retrying every run", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 5, durationMinutes: 1 })] })] }) });
  await env.run();
  const stopped = structuredClone(env.store.state.config);
  stopped.bots[0].running = false;
  env.setConfig(stopped);
  env.chain.state.rpcFailure = true;
  let reads = 0;
  const getBalance = env.chain.getBalance;
  env.chain.getBalance = async (...args) => { reads += 1; return getBalance(...args); };
  env.advance(120);
  for (let i = 0; i < 3; i += 1) { await env.run(); env.advance(1); }
  assert.equal(reads, 3);
  const backoff = env.events().filter((e) => e.event === "seller_finalize_backoff");
  assert.equal(backoff.length, 1);
  assert.equal(backoff[0].waitSeconds, 60);
  const held = await env.run();
  assert.equal(held.status, "idle", "held: no lease, no work");
  assert.equal(reads, 3);
  env.advance(60);
  await env.run();
  assert.equal(reads, 4);
  assert.equal(env.events().filter((e) => e.event === "seller_finalize_backoff").at(-1).waitSeconds, 120, "the wait doubles");
  env.chain.state.rpcFailure = false;
  env.advance(120);
  const recovered = await env.run();
  assert.equal(recovered.finalized, 1);
  assert.equal(env.store.state.progress.bots["bot-1"].errors, 0);
  assert.equal(env.store.state.progress.bots["bot-1"].finalizeRetryAt, undefined);
});

// ---- finalize failures never stop creating, never pause the bot, never affect other auctions ----
const busyBot = (over = {}) => makeBot({ maxConcurrentOpen: 5, spacingSeconds: 30, items: [makeItem({ quantity: 5, durationMinutes: 1 })], ...over });
const botState = (env) => env.store.state.progress.bots["bot-1"];

test("DynamoDB: an auction the chain already closed is removed, its record marked finalized, and create still runs in the same run", async () => {
  const env = createDynamoEnv();
  await env.run();
  const [first] = [...env.chain.state.auctions.keys()];
  env.chain.state.auctions.get(first).closed = true;
  env.advance(3600); env.seen(2);
  const result = await env.run();
  assert.equal(result.errors, 0);
  assert.equal(result.created, 1, "creation was not skipped");
  assert.equal(env.chain.state.finalizeTxs, 0);
  assert.equal(env.progress().bots["bot-1"].open.some((entry) => entry.address === first), false);
  assert.equal(env.records().filter((r) => r.finalized?.BOOL === true).length, 1);
  assert.equal(env.events().some((e) => e.event === "seller_error"), false);
});

test("chain-closed auction whose record update fails: removed from open anyway, a new auction is created, the mark is retried later", async () => {
  const env = createDynamoEnv();
  await env.run();
  const [first] = [...env.chain.state.auctions.keys()];
  env.chain.state.auctions.get(first).closed = true;
  env.flags.failRecordUpdates = Object.assign(new Error("SECRET-AWS-MESSAGE with the payload"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } });
  env.advance(3600); env.seen(2);
  const result = await env.run();
  assert.equal(result.created, 1, "a new auction was created in the same run");
  assert.equal(result.errors, 0, "a store failure is not counted");
  const state = env.progress().bots["bot-1"];
  assert.equal(state.open.some((entry) => entry.address === first), false, "the chain says closed: never kept in open");
  assert.equal(state.errors, 0);
  assert.deepEqual(state.unmarked.map(({ item, seq, fails }) => ({ item, seq, fails })), [{ item: 1, seq: 1, fails: 1 }]);
  const failure = env.events().find((e) => e.stage === "mark_done");
  assert.deepEqual([failure.code, failure.errorName, failure.httpStatus], ["store_validation", "ValidationException", 400]);
  assert.equal(env.logs.join("\n").includes("SECRET-AWS-MESSAGE"), false, "the error message is never logged");
  assert.equal(env.events().some((e) => e.event === "seller_paused"), false);
  env.flags.failRecordUpdates = null;
  env.advance(61); env.seen(2);
  await env.run();
  assert.equal(env.progress().bots["bot-1"].unmarked, undefined, "the late best-effort step marked it");
  assert.equal(env.records().find((r) => r.seq.N === "1").finalized.BOOL, true);
});

test("one failing auction does not block the others: the rest is finalized and create still runs", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run(); env.advance(31); await env.run();
  const [bad, good] = [...env.chain.state.auctions.keys()];
  const getAuction = env.chain.getAuction;
  env.chain.getAuction = async (address) => { if (address === bad) throw new Error("ECONNRESET secret"); return getAuction(address); };
  env.advance(300); env.seen(2);
  const result = await env.run();
  assert.equal(result.finalized, 1);
  assert.equal(env.chain.state.auctions.get(good).closed, true);
  assert.equal(result.created, 1, "create was not skipped");
  assert.equal(result.errors, 0, "not counted");
  const st = botState(env);
  const entry = st.open.find((open) => open.address === bad);
  assert.equal(entry.fails, 1);
  assert.ok(entry.retryAt > Math.floor(env.clock.ms / 1000));
  assert.equal(st.errors, 0);
  assert.equal(env.store.state.config.bots[0].running, true);
  const error = env.events().find((e) => e.event === "seller_error" && e.stage === "finalize");
  assert.deepEqual([error.auction, error.code, error.errorName], [bad, "rpc", "Error"]);
});

test("ended but not closed: retried with doubling backoff, create still runs, stuck event after N failures, never dropped or paused", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  const [first] = [...env.chain.state.auctions.keys()];
  env.chain.state.finalizeRevert = true;
  env.advance(120); env.seen(2);
  const run1 = await env.run();
  assert.equal(run1.created, 1, "create ran although finalize reverted");
  assert.equal(run1.errors, 0);
  const reverts = () => env.chain.state.finalizeReverts;
  assert.equal(reverts(), 1);
  env.advance(30); env.seen(2);
  await env.run();
  assert.equal(reverts(), 1, "inside its backoff the entry is not retried");
  const waits = [];
  for (let i = 2; i <= 5; i += 1) {
    const entry = botState(env).open.find((open) => open.address === first);
    waits.push(entry.retryAt - Math.floor(env.clock.ms / 1000));
    env.advance(1000); env.seen(2);
    const before = reverts();
    await env.run();
    assert.ok(reverts() > before, `attempt ${i} was made once the backoff passed`);
    assert.equal(botState(env).open.find((open) => open.address === first).fails, i);
  }
  assert.ok(waits[0] > 0 && waits.every((wait, index) => index === 0 || wait > waits[index - 1]), "the wait grows");
  const stuck = env.events().filter((e) => e.event === "seller_finalize_stuck" && e.auction === first);
  assert.equal(stuck.length, 1, "emitted once the threshold (5) is reached");
  assert.deepEqual([stuck[0].bot, stuck[0].errorName], ["bot-1", "Error"]);
  assert.equal(env.store.state.config.bots[0].running, true, "never paused");
  assert.equal(botState(env).errors, 0);
  assert.equal(env.events().some((e) => e.event === "seller_paused"), false);
  env.chain.state.finalizeRevert = false;
  env.advance(1000); env.seen(2);
  await env.run();
  assert.equal(env.chain.state.auctions.get(first).closed, true, "finally finalized: it was never dropped");
  assert.equal(botState(env).open.some((open) => open.address === first), false);
});

test("insufficient funds while finalizing still counts and skips create (the bot cannot transact)", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  env.advance(120); env.seen(2);
  env.chain.state.sendFailure = { when: "before", error: "insufficient funds for gas * price + value" };
  const result = await env.run();
  assert.equal(result.errors, 1);
  assert.equal(result.created, 0);
  assert.equal(botState(env).lastError, "insufficient_funds");
  const error = env.events().find((e) => e.event === "seller_error");
  assert.equal(error.stage, "finalize");
});

test('a revert "Auction already finalized" (someone else was faster) counts as done', async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  const [first] = [...env.chain.state.auctions.keys()];
  env.advance(120); env.seen(2);
  const sendRaw = env.chain.sendRaw;
  env.chain.sendRaw = async (raw) => { env.chain.sendRaw = sendRaw; env.chain.state.auctions.get(first).closed = true; throw new Error("execution reverted: Auction already finalized"); };
  const result = await env.run();
  assert.equal(result.errors, 0);
  assert.equal(result.created, 1);
  assert.equal(botState(env).open.some((open) => open.address === first), false);
  assert.equal(env.records().find((r) => r.seq === 1).finalized, true);
  assert.equal(env.events().some((e) => e.event === "seller_error"), false);
});

test("error classes: AWS SDK errors are named, messages never decide for them", () => {
  const aws = (name, message) => Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });
  assert.equal(classifyError(aws("ValidationException", "nonce insufficient funds revert")), "store_validation");
  assert.equal(classifyError(aws("ProvisionedThroughputExceededException", "slow")), "store");
  assert.equal(classifyError(aws("ConditionalCheckFailedException", "x")), "store");
  assert.equal(classifyError(Object.assign(new Error("TimeoutException in my code"), { name: "TimeoutException" })), "rpc", "without $metadata it is not an SDK error");
});

// ---- review fixes ----
test("a closed auction whose record could not be marked is not tracked again by a later run, and its mark is retried with a backoff", async () => {
  const env = createDynamoEnv();
  await env.run();
  const [first] = [...env.chain.state.auctions.keys()];
  env.chain.state.auctions.get(first).closed = true;
  env.flags.failRecordUpdates = Object.assign(new Error("x"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } });
  env.advance(3600); env.seen(2);
  await env.run();
  const markErrors = () => env.events().filter((e) => e.stage === "mark_done").length;
  assert.equal(markErrors(), 1);
  // the hint is lost (as after a crash): the record is created and not finalized, so takeSlot meets it again
  const item = env.client.items.get("progress#sellerbots");
  const lost = JSON.parse(item.data.S);
  lost.bots["bot-1"].hints = {};
  item.data.S = JSON.stringify(lost);
  env.advance(1); env.seen(2);
  await env.run();
  assert.equal(env.progress().bots["bot-1"].open.some((entry) => entry.address === first), false, "not re-added by trackOpen");
  assert.equal(markErrors(), 1, "inside its backoff the mark is not retried");
  const [mark] = env.progress().bots["bot-1"].unmarked;
  assert.equal(mark.fails, 1);
  assert.ok(mark.retryAt > Math.floor(env.clock.ms / 1000));
  env.advance(120); env.seen(2);
  await env.run();
  assert.equal(markErrors(), 2);
  assert.equal(env.progress().bots["bot-1"].unmarked[0].fails, 2);
});

test("idle skip: an auction that is still running does not wake the job (no lease, no scan, no secret)", async () => {
  const env = createEnv({ config: makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 1, durationMinutes: 60 })] })] }) });
  await env.run();
  assert.equal(env.store.state.progress.bots["bot-1"].open.length, 1);
  env.advance(60);
  const result = await env.run();
  assert.equal(result.status, "idle");
  env.advance(3600);
  const later = await env.run();
  assert.equal(later.finalized, 1, "once it has ended the job runs and finalizes it");
});

// ---- in-flight finalize: never a second transaction while the first may still be mined, never nonce+1 over an unconfirmed nonce ----
const oneAuctionBot = () => makeConfig({ bots: [makeBot({ items: [makeItem({ quantity: 1, durationMinutes: 1 })] })] });
const finalizeTxs = (env) => [...env.chain.state.signed.values()].filter((tx) => tx.kind === "finalize");
// Creates the auction, lets it end, and runs once with a mempool that does not mine: the finalize is sent but has no receipt.
const sentButNotMined = async (env) => {
  await env.run();
  env.chain.state.autoMine = false;
  env.advance(120); env.seen(0);
  await env.run();
};

test("A(a): no receipt within the wait, mined before the next run: exactly one finalize transaction, the entry is closed", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const entry = botState(env).open[0];
  assert.ok(entry.finalizeTx, "the in-flight transaction is remembered");
  assert.equal(finalizeTxs(env).length, 1);
  env.chain.mineAll();
  env.advance(10);
  const result = await env.run();
  assert.equal(result.finalized, 1);
  assert.equal(finalizeTxs(env).length, 1, "no second transaction");
  assert.equal(botState(env).open.length, 0);
  assert.equal(env.records()[0].finalized, true);
});

test("A(b): the first transaction was dropped: after the timeout it is replaced with the SAME nonce and a strictly higher gas price, never nonce+1", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const [first] = finalizeTxs(env);
  env.chain.state.mempool.clear(); // dropped
  env.advance(100);
  await env.run();
  assert.equal(finalizeTxs(env).length, 1, "inside the timeout it only waits");
  env.chain.state.autoMine = true;
  env.advance(250);
  const result = await env.run();
  const txs = finalizeTxs(env);
  assert.equal(txs.length, 2);
  assert.equal(txs[1].nonce, first.nonce, "same nonce");
  assert.equal(txs[1].gasPrice, first.gasPrice + 10n ** 9n, "the quote did not rise: only the small fixed step, but always strictly higher");
  assert.ok([...env.chain.state.signed.values()].every((tx) => tx.nonce <= first.nonce || tx.kind === "create"), "no nonce+1 over the unconfirmed one");
  assert.equal(result.finalized, 1);
  assert.equal(env.chain.state.auctions.values().next().value.closed, true);
  assert.equal(result.errors, 0);
});

test("A(b2): a stuck (still pending) transaction is replaced in the mempool, the earlier hash is still honoured", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const [first] = finalizeTxs(env);
  env.chain.state.autoMine = true;
  env.advance(400);
  await env.run();
  const txs = finalizeTxs(env);
  assert.equal(txs.length, 2);
  assert.equal(env.chain.state.mempool.has(first.txHash), false, "replaced, not duplicated");
  assert.equal(botState(env).open.length, 0);
});

test("A(c): receipt status 0 with the auction still open: the in-flight record is cleared and the entry retries with backoff", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  env.chain.state.finalizeRevert = true;
  env.chain.mineAll();
  env.chain.state.finalizeRevert = false;
  env.advance(10);
  const run2 = await env.run();
  assert.equal(finalizeTxs(env).length, 1, "no new transaction in the same run");
  const entry = botState(env).open[0];
  assert.equal(entry.finalizeTx, undefined);
  assert.equal(entry.fails, 1);
  assert.ok(entry.retryAt > Math.floor(env.clock.ms / 1000));
  assert.equal(run2.errors, 0);
  const reverted = env.events().find((e) => e.event === "seller_finalize_reverted");
  assert.deepEqual([reverted.status, reverted.nonce, /^0x[0-9a-f]{64}$/.test(reverted.txHash)], [0, 1, true]);
  env.advance(10);
  assert.equal((await env.run()).status, "idle", "inside the backoff nothing is sent");
  env.advance(60);
  env.chain.state.autoMine = true;
  const retried = await env.run();
  assert.equal(retried.finalized, 1);
  assert.equal(finalizeTxs(env).at(-1).nonce, 2, "a fresh nonce: the reverted one was used");
});

test("A(d): somebody else closed the auction while our transaction is pending: closed, no new transaction", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  env.chain.state.auctions.values().next().value.closed = true;
  env.advance(10);
  const result = await env.run();
  assert.equal(finalizeTxs(env).length, 1);
  assert.equal(result.finalized, 0);
  assert.equal(botState(env).open.length, 0);
  assert.equal(env.records()[0].finalized, true);
});

test("A(e): a create after a dropped finalize waits for the nonce, then goes through without a gap", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  env.chain.state.autoMine = false;
  env.advance(120); env.seen(2);
  await env.run(); // finalize A (nonce 1) is sent and not mined; on Sapphire pending == latest == 1, so create must not take it
  assert.equal(finalizeTxs(env).length, 1);
  assert.equal(env.chain.state.created.length, 1, "B was not created on the nonce the finalize owns");
  assert.ok(env.events().some((e) => e.event === "seller_skip" && e.reason === "finalize_in_flight"));
  env.chain.state.mempool.clear(); // dropped
  const signedBefore = env.chain.state.signed.size;
  env.advance(60); env.seen(2);
  await env.run();
  assert.equal(env.chain.state.signed.size, signedBefore, "nothing is signed on the nonce the finalize still owns");
  assert.ok(env.events().some((e) => e.event === "seller_skip" && e.reason === "finalize_in_flight"));
  env.chain.state.autoMine = true;
  env.advance(300); env.seen(2);
  const result = await env.run();
  assert.equal(result.errors, 0);
  assert.equal(result.finalized, 1);
  assert.equal(result.created, 1, "the create is not stuck");
  assert.deepEqual(env.chain.state.created.map((tx) => tx.nonce), [0, 2]);
  assert.equal(env.chain.state.nonces.get(ADDRESS["bot-1"].toLowerCase()), 3, "no gap");
  assert.equal(env.store.state.config.bots[0].running, true);
});

test("A(f): the in-flight record survives putProgress and a re-read (strict fake DynamoDB)", async () => {
  const env = createDynamoEnv({ config: oneAuctionBot() });
  await env.run();
  env.chain.state.autoMine = false;
  env.advance(120); env.seen(0);
  await env.run();
  const [entry] = env.progress().bots["bot-1"].open;
  assert.match(entry.finalizeTx.hash, /^0x[0-9a-f]{64}$/);
  assert.deepEqual([entry.finalizeTx.nonce, typeof entry.finalizeTx.sentAt, typeof entry.finalizeTx.gasPrice], [1, "number", "string"]);
  env.chain.mineAll();
  env.advance(10);
  const result = await env.run();
  assert.equal(result.finalized, 1);
  assert.equal([...env.chain.state.signed.values()].filter((tx) => tx.kind === "finalize").length, 1);
  assert.equal(env.progress().bots["bot-1"].open.length, 0);
  assert.equal(env.records()[0].finalized.BOOL, true);
});

test("a replacement that cannot be strictly higher because of the cap is refused (counted as stuck, never an error, never above the cap)", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const [first] = finalizeTxs(env);
  env.chain.state.autoMine = true;
  env.advance(400);
  const result = await env.run({ settings: { finalizeMaxGasPriceWei: first.gasPrice } });
  assert.equal(finalizeTxs(env).length, 1, "nothing was sent above the cap");
  assert.equal(result.errors, 0);
  const error = env.events().find((e) => e.event === "seller_error" && e.stage === "finalize");
  assert.equal(error.code, "gas_cap");
  assert.equal(botState(env).finalizeStuck, 1, "the pending transaction is past its timeout");
  assert.equal(env.store.state.config.bots[0].running, true);
  assert.equal((await env.run()).status, "idle", "inside the entry's backoff");
  env.advance(100);
  assert.equal((await env.run()).finalized, 1, "cap lifted (default): replaced and finalized");
  assert.equal(botState(env).finalizeStuck, 0);
});

test("gas escalation: when the quote rose the replacement follows it (at least the usual bump); otherwise a +1 gwei step", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const [first] = finalizeTxs(env);
  env.chain.getGasPrice = async () => 3n * 10n ** 11n;
  env.advance(400);
  await env.run(); // replaced at quote*1.2, autoMine still off
  assert.equal(finalizeTxs(env)[1].gasPrice, 36n * 10n ** 10n);
  env.chain.getGasPrice = async () => 10n ** 11n; // the quote fell back
  env.advance(400);
  await env.run();
  assert.equal(finalizeTxs(env)[2].gasPrice, 36n * 10n ** 10n + 10n ** 9n, "never lower, always strictly higher");
  assert.ok(finalizeTxs(env)[1].gasPrice > first.gasPrice);
});

test("Sapphire mode of the fake chain: pending == latest, getTransaction knows only mined transactions, equal-price replacements are refused", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const [tx] = finalizeTxs(env);
  assert.equal(await env.chain.getNonce(tx.from, "pending"), await env.chain.getNonce(tx.from, "latest"));
  assert.equal(await env.chain.getTransaction(tx.txHash), null, "unmined: unknown by hash");
  const equal = await env.chain.signFinalize({ key: KEYS["bot-1"], auction: tx.auction, nonce: tx.nonce, gasPrice: tx.gasPrice, gasLimit: 1n });
  const cheap = await env.chain.signFinalize({ key: KEYS["bot-1"], auction: tx.auction, nonce: tx.nonce + 1, gasPrice: 1n, gasLimit: 1n });
  await assert.rejects(() => env.chain.sendRaw(equal.rawTx), /underpriced/);
  await assert.rejects(() => env.chain.sendRaw(cheap.rawTx), /gas price too low/);
  env.chain.mineAll();
  assert.ok(await env.chain.getTransaction(tx.txHash));
});

// ---- early alert ----
test("seller_finalize_stuck after the third replacement, once per hour per entry (Sapphire mode: unmined == unknown)", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const [first] = finalizeTxs(env);
  for (let i = 0; i < 3; i += 1) { env.advance(310); await env.run(); }
  assert.equal(finalizeTxs(env).length, 4, "three replacements");
  const stuck = () => env.events().filter((e) => e.event === "seller_finalize_stuck");
  assert.equal(stuck().length, 1, "raised in the run that sent the third replacement");
  assert.deepEqual([stuck()[0].bot, stuck()[0].auction, stuck()[0].nonce, stuck()[0].replacements, stuck()[0].reason], ["bot-1", first.auction, first.nonce, 3, "replaced"]);
  env.advance(310); await env.run(); // a fourth replacement
  assert.equal(finalizeTxs(env).length, 5);
  assert.equal(stuck().length, 1, "not again within the hour");
  env.advance(3600);
  await env.run();
  assert.equal(stuck().length, 2, "again after an hour");
  assert.equal(botState(env).errors, 0);
  assert.equal(env.events().some((e) => e.event === "seller_paused"), false);
  assert.equal(env.logs.join("\n").includes("raw-"), false, "no raw transaction in the logs");
});

test("seller_finalize_stuck also fires on age (20 minutes unmined) even when nothing could be replaced", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const [first] = finalizeTxs(env);
  env.advance(1300);
  await env.run({ settings: { finalizeMaxGasPriceWei: first.gasPrice } }); // the cap blocks any replacement
  const stuck = env.events().filter((e) => e.event === "seller_finalize_stuck");
  assert.equal(stuck.length, 1);
  assert.deepEqual([stuck[0].reason, stuck[0].replacements, stuck[0].nonce], ["age", 0, first.nonce]);
});

// ---- rejections ----
test("a replacement the node refuses (Oasis texts) leaves the previous in-flight record in place; a refused first send deletes it", async () => {
  for (const text of ["replacement transaction underpriced", "gas price too low", "transaction expired", "invalid nonce"]) {
    const env = createEnv({ config: oneAuctionBot() });
    await sentButNotMined(env);
    const before = structuredClone(botState(env).open[0].finalizeTx);
    env.advance(400);
    const sendRaw = env.chain.sendRaw;
    env.chain.sendRaw = async () => { env.chain.sendRaw = sendRaw; throw new Error(`${text} secret`); };
    await env.run();
    const after = botState(env).open[0].finalizeTx;
    assert.deepEqual(after, before, `restored after "${text}"`);
    assert.equal(env.logs.join("\n").includes("secret"), false);
  }
  const fresh = createEnv({ config: oneAuctionBot() });
  await fresh.run();
  fresh.advance(120); fresh.seen(0);
  const sendRaw = fresh.chain.sendRaw;
  fresh.chain.sendRaw = async () => { fresh.chain.sendRaw = sendRaw; throw new Error("gas price too low"); };
  await fresh.run();
  assert.equal(botState(fresh).open[0].finalizeTx, undefined, "never existed on the node");
  assert.equal(botState(fresh).open[0].fails, 1);
});

test("if remembering the in-flight record fails before the broadcast, the record goes back and nothing is broadcast", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await env.run();
  env.advance(120); env.seen(0);
  const putProgress = env.store.putProgress;
  env.store.putProgress = async (value) => { env.store.putProgress = putProgress; throw Object.assign(new Error("ValidationException secret"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } }); };
  await env.run();
  assert.equal(botState(env).open[0].finalizeTx, undefined);
  assert.equal(env.chain.state.mempool.size, 0, "nothing was broadcast");
  assert.equal(finalizeTxs(env).length, 1, "it was signed but never sent");
  assert.equal(botState(env).open[0].fails, 1);
});

// ---- visibility: finalizeStuck and the whole-step backoff ----
test("finalizeStuck counts failing entries and unmarked records, is never an error, and clears when everything is finalized", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  env.chain.state.finalizeRevert = true;
  env.advance(120); env.seen(2);
  const result = await env.run();
  assert.equal(result.errors, 0);
  assert.equal(botState(env).finalizeStuck, 1);
  assert.equal(botState(env).errors, 0);
  env.chain.state.finalizeRevert = false;
  env.advance(100); env.seen(2);
  await env.run();
  assert.equal(botState(env).finalizeStuck, 0, "retried successfully: the count follows");
});

test("if finalizeEnded fails as a whole (e.g. the block clock), it backs off with doubling waits, raises a stuck event, never pauses and never blocks create", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  let calls = 0;
  env.chain.getBlockTimestamp = async () => { calls += 1; throw new Error("ECONNRESET secret text"); };
  env.advance(120); env.seen(2);
  const first = await env.run();
  assert.equal(calls, 1);
  assert.equal(first.created, 1, "create still runs");
  assert.equal(first.errors, 0);
  env.advance(30); env.seen(2);
  await env.run();
  assert.equal(calls, 1, "inside the backoff it is not tried (and not logged) again");
  const waits = [];
  for (let i = 2; i <= 5; i += 1) {
    waits.push(botState(env).finalizeErrorRetryAt - Math.floor(env.clock.ms / 1000));
    env.advance(4000); env.seen(2);
    await env.run();
    assert.equal(calls, i);
  }
  assert.ok(waits.every((wait, index) => index === 0 || wait >= waits[index - 1]));
  const errors = env.events().filter((e) => e.event === "seller_error" && e.stage === "finalize");
  assert.equal(errors.length, 5);
  assert.deepEqual([errors[0].code, errors[0].consecutive, errors[4].consecutive], ["rpc", 1, 5]);
  const stuck = env.events().filter((e) => e.event === "seller_finalize_stuck" && e.scope === "bot");
  assert.equal(stuck.length, 1);
  assert.equal(env.logs.join("\n").includes("secret text"), false);
  assert.equal(env.store.state.config.bots[0].running, true);
  assert.equal(botState(env).errors, 0);
  assert.ok(botState(env).finalizeStuck >= 1);
  env.chain.getBlockTimestamp = async () => Math.floor(env.clock.ms / 1000);
  env.advance(4000); env.seen(2);
  await env.run();
  assert.equal(botState(env).finalizeErrors, undefined, "a good run clears it");
});

// ---- review follow-ups (PR 36) ----
const stuckEvents = (env) => env.events().filter((e) => e.event === "seller_finalize_stuck");

test("a finalize never replaces an unmined create on the same nonce (create then finalize)", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run(); // A, nonce 0, mined
  env.chain.state.autoMine = false;
  env.advance(31); env.seen(2);
  await env.run(); // B is sent (nonce 1) and not mined; A ends while we wait for B's receipt
  assert.equal(env.chain.state.created.length, 1);
  env.advance(5); env.seen(2);
  await env.run();
  assert.equal(finalizeTxs(env).length, 0, "pending == latest == 1 is B's nonce: no finalize on it");
  env.chain.state.autoMine = true;
  env.chain.mineAll(); // B is mined
  env.advance(10); env.seen(2);
  const result = await env.run();
  assert.deepEqual(env.chain.state.created.map((tx) => tx.nonce).slice(0, 2), [0, 1]);
  assert.equal(finalizeTxs(env)[0].nonce, 2, "the finalize takes the next free nonce");
  assert.ok(result.finalized >= 1);
  assert.equal(result.errors, 0);
});

test("a create whose receipt never came back does not block a finalize forever (the reservation expires)", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  env.chain.state.autoMine = false;
  env.advance(31); env.seen(2);
  await env.run(); // B unmined
  env.chain.state.mempool.clear(); // and gone
  env.advance(400); env.seen(0);
  env.chain.state.autoMine = true;
  const result = await env.run();
  assert.equal(finalizeTxs(env)[0].nonce, 1, "the nonce is free again");
  assert.ok(result.finalized >= 1);
});

test("a PR 35 entry (no firstSentAt, no replacements) keeps its real age when it is replaced", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  const entry = botState(env).open[0];
  const longAgo = Math.floor(env.clock.ms / 1000) - 900;
  entry.finalizeTx.sentAt = longAgo;
  delete entry.finalizeTx.firstSentAt; delete entry.finalizeTx.replacements;
  env.advance(1);
  await env.run();
  assert.equal(botState(env).open[0].finalizeTx.firstSentAt, longAgo);
  assert.equal(stuckEvents(env).length, 0, "15 minutes: not yet");
  env.advance(310);
  await env.run();
  const [alert] = stuckEvents(env);
  assert.equal(alert.reason, "age", "900 s + 310 s >= 20 minutes");
});

test("no stuck alert for a finalize that was mined just before the check (the chain is asked first)", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  env.advance(1250);
  env.chain.mineAll();
  const result = await env.run();
  assert.equal(result.finalized, 1);
  assert.equal(stuckEvents(env).length, 0);
});

test("the early alert is still raised while the entry waits in a backoff, as long as the bot is processed", async () => {
  for (const hold of ["entry", "step"]) {
    const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
    await env.run();
    env.chain.state.autoMine = false;
    env.advance(120); env.seen(2);
    await env.run();
    const st = botState(env);
    const until = Math.floor(env.clock.ms / 1000) + 4000;
    if (hold === "entry") st.open[0].retryAt = until; else st.finalizeErrorRetryAt = until;
    env.advance(1300); env.seen(2);
    await env.run();
    assert.equal(stuckEvents(env).length, 1, `held by ${hold}`);
    assert.equal(stuckEvents(env)[0].reason, "age");
  }
});

test("a first finalize above the gas cap is not sent (gas_cap) instead of starting a transaction that could never be replaced", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await env.run();
  env.advance(120); env.seen(0);
  await env.run({ settings: { finalizeMaxGasPriceWei: 10n ** 11n } }); // quote*1.2 = 1.2e11 > cap
  assert.equal(finalizeTxs(env).length, 0);
  assert.equal(botState(env).open[0].finalizeTx, undefined);
  assert.equal(botState(env).open[0].fails, 1);
  assert.equal(env.events().find((e) => e.event === "seller_error" && e.stage === "finalize").code, "gas_cap");
});

test("the alert of a forgotten in-flight transaction does not silence the next one", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  for (let i = 0; i < 3; i += 1) { env.advance(310); await env.run(); }
  assert.equal(stuckEvents(env).length, 1);
  assert.ok(botState(env).open[0].stuckAlertAt);
  env.chain.state.finalizeRevert = true;
  env.chain.mineAll();
  env.chain.state.finalizeRevert = false;
  env.advance(10);
  await env.run(); // status 0: the in-flight record and its alert marker are dropped
  assert.equal(botState(env).open[0].finalizeTx, undefined);
  assert.equal(botState(env).open[0].stuckAlertAt, undefined);
});

test("finalizeStuck also counts an in-flight finalize that was replaced 3 times or is older than 20 minutes", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  assert.equal(botState(env).finalizeStuck, 0);
  for (let i = 0; i < 3; i += 1) { env.advance(310); await env.run(); }
  assert.equal(botState(env).open[0].finalizeTx.replacements, 3);
  assert.equal(botState(env).finalizeStuck, 1);
});

test("all replaced hashes stay known (up to 20), so any of them mining is recognised", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  await sentButNotMined(env);
  for (let i = 0; i < 8; i += 1) { env.advance(310); await env.run(); }
  const ft = botState(env).open[0].finalizeTx;
  assert.equal(ft.replacements, 8);
  assert.equal(ft.earlier.length, 8);
  assert.equal(new Set([ft.hash, ...ft.earlier]).size, 9);
});

test("the node's wording ('invalid nonce', 'nonce too low') is one entry's refusal: it never pauses the bot or reads as a bot-wide nonce error", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  env.advance(120); env.seen(2);
  for (const text of ["invalid nonce", "nonce too low", "invalid nonce"]) {
    const sendRaw = env.chain.sendRaw;
    env.chain.sendRaw = async (raw) => { env.chain.sendRaw = sendRaw; throw new Error(text); };
    const result = await env.run();
    assert.equal(result.errors, 0, text);
    env.advance(4000); env.seen(2);
  }
  assert.equal(env.store.state.config.bots[0].running, true);
  assert.equal(botState(env).errors, 0);
  assert.ok(env.events().filter((e) => e.event === "seller_error" && e.stage === "finalize" && e.code === "rejected").length >= 1);
  assert.equal(env.events().some((e) => e.code === "nonce"), false);
});

test("insufficient funds in a node refusal of a finalize is still bot-wide", async () => {
  const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
  await env.run();
  env.advance(120); env.seen(2);
  env.chain.state.sendFailure = { when: "before", error: "insufficient funds for gas * price + value" };
  const result = await env.run();
  assert.equal(result.errors, 1);
  assert.equal(botState(env).lastError, "insufficient_funds");
});

test("gas boundary: a quote*1.2 exactly equal to the previous price is only the step; one wei more follows the quote with the usual bump", async () => {
  for (const [quote, expected] of [[10n ** 11n, 120_000_000_000n + 10n ** 9n], [100_000_000_001n, 135_000_000_000n]]) {
    const env = createEnv({ config: oneAuctionBot() });
    await sentButNotMined(env);
    env.chain.getGasPrice = async () => quote;
    env.advance(310);
    await env.run();
    assert.equal(finalizeTxs(env)[1].gasPrice, expected);
  }
});

test("the geth-like mode of the fake chain still exists: pending counts the mempool, getTransaction sees it", async () => {
  const env = createEnv({ config: oneAuctionBot() });
  const { createFakeChain } = await import("./sellerFakes.mjs");
  const chain = createFakeChain({ sapphire: false });
  assert.equal(chain.state.sapphire, false);
  const signed = await chain.signFinalize({ key: KEYS["bot-1"], auction: "0x1", nonce: 0, gasPrice: 1n, gasLimit: 1n });
  chain.state.auctions.set("0x1", { closed: false, endTime: 0 });
  chain.state.autoMine = false;
  await chain.sendRaw(signed.rawTx);
  assert.equal(await chain.getNonce(ADDRESS["bot-1"], "pending"), 1);
  assert.equal(await chain.getNonce(ADDRESS["bot-1"], "latest"), 0);
  assert.ok(await chain.getTransaction(signed.txHash));
  assert.ok(env);
});

test("a create the node refused outright releases its nonce reservation; an ambiguous failure keeps it", async () => {
  for (const [error, kept] of [["intrinsic gas too low", false], ["ECONNRESET", true]]) {
    const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
    await env.run();
    env.advance(31); env.seen(2);
    env.chain.state.sendFailure = { when: "before", error };
    await env.run();
    assert.equal(botState(env).pendingCreate !== undefined, kept, error);
  }
});

test("a transaction mined while the entry waits in a backoff closes it instead of raising a false stuck alert", async () => {
  for (const hold of ["entry", "step"]) {
    const env = createEnv({ config: makeConfig({ bots: [busyBot()] }) });
    await env.run();
    env.chain.state.autoMine = false;
    env.advance(120); env.seen(2);
    await env.run();
    const st = botState(env);
    const until = Math.floor(env.clock.ms / 1000) + 4000;
    if (hold === "entry") st.open[0].retryAt = until; else st.finalizeErrorRetryAt = until;
    env.chain.mineAll(); // mined just before the alert would fire
    env.advance(1300); env.seen(2);
    const result = await env.run();
    assert.equal(stuckEvents(env).length, 0, `held by ${hold}`);
    assert.equal(result.finalized, 1);
    assert.equal(botState(env).open.some((entry) => entry.finalizeTx), false);
  }
});
