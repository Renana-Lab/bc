// Test doubles for the seller job: an in-memory chain with a mempool, receipts and nonces, plus config helpers.
import { createRequire } from "node:module";
import { Wallet, keccak256, toUtf8Bytes } from "ethers";
import { fakeDynamo } from "./fakeDynamo.mjs";

const require = createRequire(import.meta.url);
const { createMemorySellerStore, createDynamoSellerStore } = require("../../infrastructure/faucet/sellerStore.js");

export const NOW = 1_700_000_000_000;
export const PAYLOAD = "TOP-SECRET-PAYLOAD-7f3a91c2-do-not-leak";
export const KEYS = { "bot-1": Wallet.createRandom().privateKey, "bot-2": Wallet.createRandom().privateKey, "bot-3": Wallet.createRandom().privateKey };
export const ADDRESS = Object.fromEntries(Object.entries(KEYS).map(([id, key]) => [id, new Wallet(key).address]));

// Sapphire mode (the default, like the real chain): the web3 gateway answers eth_getTransactionCount "pending" like "latest",
// eth_getTransactionByHash only knows MINED transactions, a same-nonce replacement needs a STRICTLY higher gas price
// ("replacement transaction underpriced"), and gas prices below the minimum are refused ("gas price too low").
// `sapphire: false` gives the older geth-like behaviour (pending counts the mempool, replacements need +10%).
export const createFakeChain = ({ sapphire = true } = {}) => {
  const state = {
    mined: new Map(), mempool: new Map(), balances: new Map(), nonces: new Map(), auctions: new Map(), signed: new Map(),
    sapphire, minGasPrice: sapphire ? 10n ** 11n : 0n, plaintext: false, autoMine: true, chainLagSeconds: 0, sendFailure: null, created: [], finalizeTxs: 0, counter: 0, rpcFailure: false, chainNow: () => NOW,
  };
  const nonceOf = (address) => state.nonces.get(address.toLowerCase()) || 0;
  const mine = (raw) => {
    const tx = state.signed.get(raw);
    state.mempool.delete(tx.txHash);
    state.nonces.set(tx.from.toLowerCase(), tx.nonce + 1);
    let receipt = { status: 1, logs: [] };
    if (tx.kind === "create") {
      const auction = `0x${(1000 + state.created.length).toString(16).padStart(40, "0")}`;
      const endTime = Math.floor(state.chainNow() / 1000) + tx.duration * 60;
      state.auctions.set(auction, { closed: false, endTime });
      state.created.push({ ...tx, auction });
      receipt = { status: 1, logs: [], created: { auction, endTime } };
    } else {
      const auction = state.auctions.get(tx.auction);
      // The contract's onlyAfterEnd: finalizing before block.timestamp passed the end reverts (and burns gas).
      if (state.finalizeRevert || Math.floor(state.chainNow() / 1000) - state.chainLagSeconds < auction.endTime) { state.mined.set(tx.txHash, { status: 0, logs: [] }); state.finalizeReverts = (state.finalizeReverts || 0) + 1; return; }
      auction.closed = true;
      state.finalizeTxs += 1;
    }
    state.mined.set(tx.txHash, receipt);
  };
  const chain = {
    state,
    addressOf: (key) => new Wallet(key).address,
    getBalance: async (address) => { if (state.rpcFailure) throw new Error("ECONNRESET"); return state.balances.get(address.toLowerCase()) ?? 5n * 10n ** 18n; },
    getNonce: async (address, tag = "pending") => nonceOf(address) + (tag === "pending" && !state.sapphire ? [...state.mempool.values()].filter((tx) => tx.from.toLowerCase() === address.toLowerCase()).length : 0),
    getGasPrice: async () => 10n ** 11n,
    getBlockTimestamp: async () => Math.floor(state.chainNow() / 1000) - state.chainLagSeconds,
    getReceipt: async (hash) => state.mined.get(hash) || null,
    getTransaction: async (hash) => (state.sapphire ? null : state.mempool.get(hash)) || (state.mined.has(hash) ? { hash } : null),
    sendRaw: async (raw) => {
      if (state.sendFailure) { const { when, error } = state.sendFailure; state.sendFailure = null; if (when === "before") throw new Error(error); state.pendingError = error; }
      const tx = state.signed.get(raw);
      // Like a node: a used nonce is refused, and a transaction with the same nonce replaces the pending one only for a strictly higher gas price (Sapphire) or >= 10% more (geth-like).
      if (tx.nonce < nonceOf(tx.from)) throw new Error("nonce too low");
      if (tx.gasPrice < state.minGasPrice) throw new Error("gas price too low");
      for (const other of [...state.mempool.values()]) {
        if (other.from.toLowerCase() !== tx.from.toLowerCase() || other.nonce !== tx.nonce) continue;
        if (state.sapphire ? tx.gasPrice <= other.gasPrice : tx.gasPrice * 10n < other.gasPrice * 11n) throw new Error("replacement transaction underpriced");
        state.mempool.delete(other.txHash);
      }
      state.mempool.set(tx.txHash, tx);
      if (state.autoMine) mine(raw);
      if (state.pendingError) { const error = state.pendingError; state.pendingError = null; throw new Error(error); }
    },
    mineAll: () => { for (const tx of [...state.mempool.values()]) mine(tx.raw); },
    async signCreate(request) {
      state.counter += 1;
      const txHash = keccak256(toUtf8Bytes(`create-${state.counter}`));
      const raw = `raw-${state.counter}`;
      state.signed.set(raw, { raw, txHash, kind: "create", from: new Wallet(request.key).address, nonce: request.nonce, gasPrice: request.gasPrice, duration: request.duration, minimum: request.minimum, payload: request.dataSell, description: request.dataDesc });
      return { rawTx: raw, txHash, enveloped: !state.plaintext };
    },
    async signFinalize(request) {
      state.counter += 1;
      const txHash = keccak256(toUtf8Bytes(`finalize-${state.counter}`));
      const raw = `raw-${state.counter}`;
      state.signed.set(raw, { raw, txHash, kind: "finalize", from: new Wallet(request.key).address, nonce: request.nonce, gasPrice: request.gasPrice, auction: request.auction });
      return { rawTx: raw, txHash };
    },
    parseCreated: (receipt) => receipt.created || null,
    getAuction: async (address) => ({ closed: state.auctions.get(address)?.closed === true }),
  };
  return chain;
};

export const makeItem = (over = {}) => ({ slot: 1, description: "public description", payload: PAYLOAD, minimumBid: 5, durationMinutes: 2, quantity: 3, seqBase: 0, ...over });
export const makeBot = (over = {}) => ({ id: "bot-1", running: true, maxConcurrentOpen: 1, spacingSeconds: 60, minNativeBalance: 0.1, items: [makeItem()], ...over });
export const makeConfig = (over = {}) => ({
  enabled: true, presenceMode: "sweep", minActiveParticipants: 1, activeWindowMinutes: 5, idleGraceMinutes: 5,
  allowBuyerBotsOnSellerAuctions: false, nextSlot: 2, bots: [makeBot()], ...over,
});

// A job environment: store, chain, clock, captured logs, and run().
export const createEnv = ({ config = makeConfig(), participants = 2 } = {}) => {
  const { runSellerJob } = require("../../infrastructure/faucet/sellerJob.js");
  const store = createMemorySellerStore();
  const chain = createFakeChain();
  const clock = { ms: NOW };
  chain.state.chainNow = () => clock.ms;
  const logs = [];
  const secretReads = { count: 0 };
  store.state.config = structuredClone(config);
  store.state.version = 1;
  const seen = (n) => { store.state.sweepSeen.clear(); for (let i = 0; i < n; i += 1) store.state.sweepSeen.set(`0x${(i + 1).toString(16).padStart(40, "0")}`, Math.floor(clock.ms / 1000) - 30); };
  seen(participants);
  const env = {
    store, chain, clock, logs, secretReads, seen,
    events: () => logs.map((line) => JSON.parse(line)),
    run: (extra = {}) => runSellerJob({
      store, chain, now: () => clock.ms, log: (line) => logs.push(line),
      getSecret: async () => { secretReads.count += 1; return { bots: Object.entries(KEYS).map(([id, privateKey]) => ({ id, privateKey })) }; },
      settings: { sleep: async () => { clock.ms += 1000; }, ...extra.settings }, holder: extra.holder,
    }),
    advance: (seconds) => { clock.ms += seconds * 1000; },
    records: () => [...store.state.records.values()],
    setConfig: (next) => { store.state.config = structuredClone(next); store.state.version += 1; },
  };
  return env;
};

// The same job against the REAL DynamoDB store code on the strict fake client (rejects unused/undefined placeholders).
// `failRecordUpdates` makes the UpdateItem that sets `finalized` on a seller record fail (the rest of the table keeps working).
export const createDynamoEnv = ({ config = makeConfig(), participants = 2 } = {}) => {
  const { runSellerJob } = require("../../infrastructure/faucet/sellerJob.js");
  const client = fakeDynamo({ pageSize: 50 });
  const flags = { failRecordUpdates: null };
  const send = client.send.bind(client);
  client.send = async (command) => {
    if (flags.failRecordUpdates && command.constructor.name === "UpdateItemCommand" && String(command.input.Key.pk.S).startsWith("sellerbot#") && Object.values(command.input.ExpressionAttributeNames || {}).includes("finalized")) throw flags.failRecordUpdates;
    return send(command);
  };
  const store = createDynamoSellerStore({ table: "T", client });
  const chain = createFakeChain();
  const clock = { ms: NOW };
  chain.state.chainNow = () => clock.ms;
  const logs = [];
  client.items.set("config#sellerbots", { pk: { S: "config#sellerbots" }, data: { S: JSON.stringify(config) }, version: { N: "1" } });
  const seen = (n) => {
    for (const key of [...client.items.keys()]) if (key.startsWith("sweep#")) client.items.delete(key);
    for (let i = 0; i < n; i += 1) { const address = `0x${(i + 1).toString(16).padStart(40, "0")}`; client.items.set(`sweep#${address}`, { pk: { S: `sweep#${address}` }, lastSeen: { N: String(Math.floor(clock.ms / 1000) - 30) } }); }
  };
  seen(participants);
  return {
    store, client, chain, clock, logs, flags, seen,
    events: () => logs.map((line) => JSON.parse(line)),
    run: () => runSellerJob({
      store, chain, now: () => clock.ms, log: (line) => logs.push(line),
      getSecret: async () => ({ bots: Object.entries(KEYS).map(([id, privateKey]) => ({ id, privateKey })) }),
      settings: { sleep: async () => { clock.ms += 1000; } },
    }),
    advance: (seconds) => { clock.ms += seconds * 1000; },
    progress: () => JSON.parse(client.items.get("progress#sellerbots").data.S),
    records: () => [...client.items.entries()].filter(([key]) => key.startsWith("sellerbot#")).map(([, item]) => item),
  };
};
