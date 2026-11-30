// Prize draw on the faucet server: admin publish/clear, public status, the winner's signed claim (exactly once), admin auth, no contact in logs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { Wallet } from "ethers";
import { prizeClaimMessage as browserMessage } from "../../src/real_ethereum/wallets/prizeClient.mjs";

const require = createRequire(import.meta.url);
const { createFaucetHandler } = require("../../infrastructure/faucet/handler.js");
const { prizeClaimMessage, parseClaim } = require("../../infrastructure/faucet/prize.js");
const { createMemoryStore } = require("../../infrastructure/faucet/memoryStore.js");
const { createDynamoStore } = require("../../infrastructure/faucet/store.js");
const { hashPassword } = require("../../infrastructure/faucet/adminAuth.js");

const PASSWORD = "correct horse battery staple";
const CONFIG = { chainId: 23293, amountWei: 10n ** 17n, rateLimit: 1000, globalRateLimit: 10000, rateWindowSeconds: 600, leaseSeconds: 60, confirmTimeoutMs: 1000, absentChecks: 1, absentDelayMs: 0 };
const parse = (response) => JSON.parse(response.body);
const NAME = "Dana Example";
const EMAIL = "dana.secret@example.org";

const setup = async ({ config = {} } = {}) => {
  const store = createMemoryStore();
  const clock = { ms: 1_700_000_000_000 };
  const logs = [];
  const record = await hashPassword(PASSWORD);
  const handler = createFaucetHandler({
    store, chain: {}, config: { ...CONFIG, ...config }, getPrivateKey: async () => Wallet.createRandom().privateKey, getRateSalt: async () => "salt",
    getAdminSecret: async () => record, now: () => clock.ms, log: (line) => logs.push(line),
  });
  const send = (path, method, { body, headers, query, ip = "198.51.100.9" } = {}) => handler({
    rawPath: path, body: body === undefined ? undefined : JSON.stringify(body), headers, queryStringParameters: query, requestContext: { http: { method, sourceIp: ip } },
  });
  const auth = (password) => (password === null ? {} : { "x-admin-password": password });
  const admin = {
    set: (body, password = PASSWORD) => send("/admin/prize", "POST", { body, headers: auth(password) }),
    claim: (password = PASSWORD) => send("/admin/prize/claim", "GET", { headers: auth(password) }),
  };
  const status = () => send("/prize", "GET");
  const claim = async ({ signer, drawId, winnerAddress, name = NAME, contact = EMAIL, signature } = {}) => send("/prize/claim", "POST", {
    body: { name, contact, signature: signature ?? await signer.signMessage(prizeClaimMessage(drawId, winnerAddress, name, contact)) },
  });
  return { store, clock, logs, send, admin, status, claim };
};

test("the browser and the faucet build the same claim message", () => {
  const address = Wallet.createRandom().address;
  assert.equal(browserMessage("draw-1", address.toLowerCase(), " Dana  Ex ", "a@b.co"), prizeClaimMessage("draw-1", address, "Dana Ex", " a@b.co"));
  assert.match(prizeClaimMessage("draw-1", address, "Dana", "a@b.co"), /draw draw-1 - winner 0x[0-9a-fA-F]{40} - name Dana - contact a@b\.co$/);
});

test("GET /prize is unpublished until the admin sets a winner, and shows only { published, drawId, winnerAddress }", async () => {
  const t = await setup();
  assert.deepEqual(parse(await t.status()), { published: false, drawId: null, winnerAddress: null });
  const winner = Wallet.createRandom();
  const set = await t.admin.set({ winnerAddress: winner.address.toLowerCase(), drawId: " draw-1 " });
  assert.equal(set.statusCode, 200, set.body);
  assert.deepEqual(parse(await t.status()), { published: true, drawId: "draw-1", winnerAddress: winner.address });
  assert.deepEqual(parse(await t.admin.set({ clear: true })), { published: false, drawId: null, winnerAddress: null });
  assert.deepEqual(parse(await t.status()), { published: false, drawId: null, winnerAddress: null });
});

test("admin routes need the admin password; bad input is refused", async () => {
  const t = await setup();
  const winner = Wallet.createRandom();
  assert.equal((await t.admin.set({ winnerAddress: winner.address, drawId: "d" }, null)).statusCode, 401);
  assert.equal((await t.admin.set({ winnerAddress: winner.address, drawId: "d" }, "wrong")).statusCode, 401);
  assert.equal((await t.admin.claim(null)).statusCode, 401);
  assert.equal((await t.admin.claim("wrong")).statusCode, 401);
  assert.equal(parse(await t.status()).published, false, "a refused admin call changes nothing");
  assert.equal((await t.admin.set({ winnerAddress: "0x123", drawId: "d" })).statusCode, 400);
  assert.equal((await t.admin.set({ winnerAddress: winner.address, drawId: "has space" })).statusCode, 400);
  assert.equal((await t.send("/admin/prize", "GET", { headers: { "x-admin-password": PASSWORD } })).statusCode, 405);
  assert.equal((await t.send("/prize", "POST")).statusCode, 405);
});

test("the winner's signed claim is stored once and the admin can read it", async () => {
  const t = await setup();
  const winner = Wallet.createRandom();
  await t.admin.set({ winnerAddress: winner.address, drawId: "draw-1" });
  assert.deepEqual(parse(await t.admin.claim()).claim, null);

  const first = await t.claim({ signer: winner, drawId: "draw-1", winnerAddress: winner.address, contact: `  ${EMAIL} ` });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(parse(first).status, "claimed");

  const stored = parse(await t.admin.claim());
  assert.equal(stored.published, true);
  assert.deepEqual(stored.claim, { drawId: "draw-1", address: winner.address, name: NAME, contact: EMAIL, claimedAt: Math.floor(t.clock.ms / 1000) });

  // Double claim: refused, and the first details are kept.
  const second = await t.claim({ signer: winner, drawId: "draw-1", winnerAddress: winner.address, name: "Someone Else", contact: "+972 50 000 0000" });
  assert.equal(second.statusCode, 409);
  assert.equal(parse(second).error, "already_claimed");
  assert.equal(parse(await t.admin.claim()).claim.name, NAME);
});

test("a signature from another wallet, or for another draw, is refused and stores nothing", async () => {
  const t = await setup();
  const winner = Wallet.createRandom();
  const other = Wallet.createRandom();
  await t.admin.set({ winnerAddress: winner.address, drawId: "draw-2" });

  const wrongSigner = await t.claim({ signer: other, drawId: "draw-2", winnerAddress: winner.address });
  assert.equal(wrongSigner.statusCode, 403);
  assert.equal(parse(wrongSigner).error, "not_winner");
  const wrongDraw = await t.claim({ signer: winner, drawId: "draw-1", winnerAddress: winner.address });
  assert.equal(wrongDraw.statusCode, 403);
  const ownAddress = await t.claim({ signer: other, drawId: "draw-2", winnerAddress: other.address });
  assert.equal(ownAddress.statusCode, 403, "a non-winner signing their own address is still not the winner");
  assert.equal(t.store.prizeClaims.size, 0);
  assert.equal(parse(await t.admin.claim()).claim, null);
});

test("claims before publication, after clearing, or with bad fields are refused", async () => {
  const t = await setup();
  const winner = Wallet.createRandom();
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address })).statusCode, 404);
  await t.admin.set({ winnerAddress: winner.address, drawId: "d" });
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address, name: "" })).statusCode, 400);
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address, contact: "not a contact" })).statusCode, 400);
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address, name: "a\u0000b" })).statusCode, 400);
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address, signature: "0x1234" })).statusCode, 400);
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address, name: "x".repeat(101) })).statusCode, 400);
  assert.equal((await t.send("/prize/claim", "POST", { body: { name: NAME, contact: EMAIL, signature: "0x".padEnd(3000, "a") } })).statusCode, 413);
  await t.admin.set({ clear: true });
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address })).statusCode, 404);
  assert.equal(t.store.prizeClaims.size, 0);
});

test("a captured signature cannot be replayed with other contact details", async () => {
  const t = await setup();
  const winner = Wallet.createRandom();
  await t.admin.set({ winnerAddress: winner.address, drawId: "d" });
  const sig = await winner.signMessage(prizeClaimMessage("d", winner.address, NAME, EMAIL));
  const replay = await t.claim({ name: "Mallory", contact: "mallory@example.org", signature: sig });
  assert.equal(replay.statusCode, 403);
  assert.equal(t.store.prizeClaims.size, 0, "the replay took no slot");
  assert.equal((await t.claim({ name: `  ${NAME} `, contact: EMAIL, signature: sig })).statusCode, 200, "whitespace is normalised before checking");
});

test("invisible and bidi characters in the details are refused", async () => {
  const t = await setup();
  const winner = Wallet.createRandom();
  await t.admin.set({ winnerAddress: winner.address, drawId: "d" });
  for (const contact of ["\u202Egro.elpmaxe@anad", "dana\u200b@example.org", "dana@example.org\u0085"]) {
    assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address, contact })).statusCode, 400, JSON.stringify(contact));
  }
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address, name: "Da\u2066na" })).statusCode, 400);
});

test("a claim stays readable by draw id and address after the winner is replaced or cleared", async () => {
  const t = await setup();
  const first = Wallet.createRandom();
  const second = Wallet.createRandom();
  await t.admin.set({ winnerAddress: first.address, drawId: "d1" });
  assert.equal((await t.claim({ signer: first, drawId: "d1", winnerAddress: first.address })).statusCode, 200);
  await t.admin.set({ winnerAddress: second.address, drawId: "d2" });
  assert.equal(parse(await t.admin.claim()).claim, null, "the published draw has no claim yet");
  const lookup = (query, password = PASSWORD) => t.send("/admin/prize/claim", "GET", { headers: { "x-admin-password": password } , query });
  assert.equal(parse(await lookup({ drawId: "d1", address: first.address.toLowerCase() })).claim.name, NAME);
  await t.admin.set({ clear: true });
  const afterClear = parse(await lookup({ drawId: "d1", address: first.address }));
  assert.equal(afterClear.published, false);
  assert.equal(afterClear.claim.contact, EMAIL);
  assert.equal(parse(await lookup({ drawId: "d2", address: second.address })).claim, null);
  assert.equal((await lookup({ drawId: "d1" })).statusCode, 400);
  assert.equal((await lookup({ drawId: "d1", address: first.address }, "wrong")).statusCode, 401);
});

test("a phone number is accepted as contact", () => {
  assert.equal(parseClaim({ name: "A", contact: "+972 (50) 123-4567", signature: `0x${"a".repeat(130)}` })?.contact, "+972 (50) 123-4567");
  assert.equal(parseClaim({ name: "A", contact: "12345", signature: `0x${"a".repeat(130)}` }), null);
});

test("claims are rate limited per caller", async () => {
  const t = await setup({ config: { prizeClaimRateLimit: 2 } });
  const winner = Wallet.createRandom();
  const other = Wallet.createRandom();
  await t.admin.set({ winnerAddress: winner.address, drawId: "d" });
  for (let i = 0; i < 2; i += 1) assert.equal((await t.claim({ signer: other, drawId: "d", winnerAddress: winner.address })).statusCode, 403);
  assert.equal((await t.claim({ signer: winner, drawId: "d", winnerAddress: winner.address })).statusCode, 429);
});

test("logs never contain the name, contact or signature", async () => {
  const t = await setup();
  const winner = Wallet.createRandom();
  const other = Wallet.createRandom();
  await t.admin.set({ winnerAddress: winner.address, drawId: "d" });
  await t.claim({ signer: other, drawId: "d", winnerAddress: winner.address });
  const sig = await winner.signMessage(prizeClaimMessage("d", winner.address, NAME, EMAIL));
  assert.equal((await t.claim({ signature: sig })).statusCode, 200);
  assert.equal((await t.claim({ signature: sig })).statusCode, 409);
  const text = t.logs.join("\n");
  assert.ok(text.includes("prize_claimed"));
  for (const secret of [NAME, EMAIL, "dana", sig.slice(2, 20)]) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `log leaked ${secret}`);
});

test("dynamo store: prize item and a claim written once with a TTL", async () => {
  const items = new Map();
  const client = {
    async send(command) {
      const { input } = command;
      const key = input.Key?.pk?.S ?? input.Item?.pk?.S;
      if (command.constructor.name === "GetItemCommand") return { Item: items.get(key) };
      if (command.constructor.name === "PutItemCommand") {
        if (input.ConditionExpression === "attribute_not_exists(pk)" && items.has(key)) throw Object.assign(new Error("x"), { name: "ConditionalCheckFailedException" });
        items.set(key, structuredClone(input.Item));
        return {};
      }
      throw new Error(`unexpected ${command.constructor.name}`);
    },
  };
  const store = createDynamoStore({ table: "codes", rateTable: "rates", client });
  const address = Wallet.createRandom().address;
  assert.equal(await store.getPrize(), null);
  await store.setPrize({ winnerAddress: address, drawId: "d" }, 5);
  assert.deepEqual(await store.getPrize(), { winnerAddress: address, drawId: "d", updatedAt: 5 });
  await store.clearPrize(6);
  assert.equal(await store.getPrize(), null);
  const claim = { drawId: "d", address, name: NAME, contact: EMAIL, signature: "0xsig", claimedAt: 10 };
  assert.equal(await store.putPrizeClaim(claim, 99), true);
  assert.equal(await store.putPrizeClaim({ ...claim, name: "Other" }, 99), false);
  assert.deepEqual(await store.getPrizeClaim("d", address.toLowerCase()), claim);
  assert.equal(items.get(`prize-claim#d#${address.toLowerCase()}`).expiresAt.N, "99");
});
