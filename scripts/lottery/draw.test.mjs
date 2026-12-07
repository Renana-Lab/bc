import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Interface, Wallet, getAddress } from "ethers";
import { encodeLotteryCode, lotteryMessage, recoverLotteryAddress } from "../../src/real_ethereum/wallets/lotteryCode.mjs";
import { evaluateEntries, hashAddresses, normalizePhone, parseAddressList, parseCsv, pickWinner, readEntries, seededIndex } from "./drawCore.mjs";
import { runDraw } from "./draw.mjs";

const FACTORY = getAddress(`0x${"fa".repeat(20)}`);
const CAMPAIGN = getAddress(`0x${"ca".repeat(20)}`);
const context = { drawId: "draw-1", chainId: 23295, factoryAddress: FACTORY };
const wallet = (n) => new Wallet(`0x${String(n).padStart(64, "0")}`);
const codeFor = async (signer, overrides = {}) => encodeLotteryCode(await signer.signMessage(lotteryMessage({ ...context, ...overrides })));
const FAKE_CODE = `L1-${"A1b2C3d4".repeat(11).slice(0, 86)}`;

const entry = (row, code, phone, name = `Person ${row}`) => ({ row, name, phone, code, email: `p${row}@example.org` });
const chainOf = (bidders, staff = []) => ({
  bidders: async () => new Set(bidders.map((w) => w.address.toLowerCase())),
  isStaff: async (address) => staff.some((w) => w.address === address),
});
const evaluate = (entries, chain, extra = {}) => evaluateEntries({ entries, context, countryCode: "972", chain, ...extra });
const reasonsByRow = (results) => Object.fromEntries(results.map((r) => [r.row, r.reasons]));

test("a code is stable, starts with L1- and recovers the signing wallet", async () => {
  const code = await codeFor(wallet(1));
  assert.equal(code, await codeFor(wallet(1)));
  assert.match(code, /^L1-[A-Za-z0-9_-]{86}$/);
  assert.equal(recoverLotteryAddress(` ${code.slice(0, 40)}\n${code.slice(40)} `, context), wallet(1).address);
});

test("a code of another draw, chain or factory does not recover the wallet", async () => {
  const code = await codeFor(wallet(1));
  for (const other of [{ drawId: "draw-2" }, { chainId: 23293 }, { factoryAddress: CAMPAIGN }]) {
    assert.notEqual(recoverLotteryAddress(code, { ...context, ...other }), wallet(1).address);
  }
});

test("a valid entry is eligible; a fake code is not", async () => {
  const results = await evaluate(
    [entry(2, await codeFor(wallet(1)), "050-1111111"), entry(3, FAKE_CODE, "0502222222"), entry(4, "I did bid, honest", "0503333333")],
    chainOf([wallet(1)]),
  );
  const reasons = reasonsByRow(results);
  assert.deepEqual(reasons[2], []);
  assert.equal(reasons[3].length, 1);
  assert.match(reasons[3][0], /invalid_code|no_bid/);
  assert.deepEqual(reasons[4], ["invalid_code"]);
  assert.equal(pickWinner(results).winner.row, 2);
});

test("every copy of a duplicate wallet or phone is disqualified", async () => {
  const shared = await codeFor(wallet(1));
  const results = await evaluate(
    [
      entry(2, shared, "0501111111"),
      entry(3, shared, "0502222222"),
      entry(4, await codeFor(wallet(2)), "050-333 3333"),
      entry(5, await codeFor(wallet(3)), "+972 50 333 3333"),
      entry(6, await codeFor(wallet(4)), "0504444444"),
    ],
    chainOf([wallet(1), wallet(2), wallet(3), wallet(4)]),
  );
  assert.deepEqual(reasonsByRow(results), { 2: ["duplicate_wallet"], 3: ["duplicate_wallet"], 4: ["duplicate_phone"], 5: ["duplicate_phone"], 6: [] });
});

test("wallets that never bid, lab or bot wallets, admins, bad contacts and operator disqualifications are rejected", async () => {
  const results = await evaluate(
    [
      entry(2, await codeFor(wallet(1)), "0501111111"),
      entry(3, await codeFor(wallet(2)), "0502222222"),
      entry(4, await codeFor(wallet(3)), "0503333333"),
      entry(5, await codeFor(wallet(4)), "call me"),
      entry(6, await codeFor(wallet(5)), "0506666666", ""),
      entry(7, await codeFor(wallet(6)), "0507777777"),
    ],
    chainOf([wallet(2), wallet(3), wallet(4), wallet(5), wallet(6)], [wallet(3)]),
    { excluded: [wallet(2).address], disqualifiedRows: [7] },
  );
  assert.deepEqual(reasonsByRow(results), {
    2: ["no_bid"], 3: ["excluded_wallet"], 4: ["excluded_wallet"], 5: ["invalid_phone"], 6: ["missing_name"], 7: ["disqualified_by_operator"],
  });
  assert.equal(pickWinner(results).winner, null);
  await assert.rejects(evaluate([entry(2, FAKE_CODE, "0501111111")], chainOf([]), { disqualifiedRows: [9] }), /no such row/);
});

test("a junk row reusing a valid entrant's phone leaves the entrant eligible", async () => {
  const results = await evaluate(
    [
      entry(2, await codeFor(wallet(1)), "050-1111111"),
      entry(3, FAKE_CODE, "+972 50 111 1111"),
      entry(4, "junk", "0501111111"),
      entry(5, await codeFor(wallet(7)), "0501111111"), // a real code of a wallet that never bid
      entry(6, await codeFor(wallet(2)), "0501111111"), // an excluded wallet
    ],
    chainOf([wallet(1), wallet(2)]),
    { excluded: [wallet(2).address] },
  );
  const reasons = reasonsByRow(results);
  assert.deepEqual(reasons[2], []);
  for (const row of [3, 4, 5, 6]) assert.ok(reasons[row].length && !reasons[row].includes("duplicate_phone"), `row ${row}`);
});

test("two valid wallets sharing a phone are both rejected", async () => {
  const results = await evaluate(
    [entry(2, await codeFor(wallet(1)), "050-1111111"), entry(3, await codeFor(wallet(2)), "+972501111111")],
    chainOf([wallet(1), wallet(2)]),
  );
  assert.deepEqual(reasonsByRow(results), { 2: ["duplicate_phone"], 3: ["duplicate_phone"] });
});

test("a failed chain read stops the draw", async () => {
  const chain = { bidders: async () => { throw new Error("rpc down"); } };
  await assert.rejects(evaluate([entry(2, FAKE_CODE, "0501111111")], chain), /rpc down/);
});

test("the pick is over the eligible entries only, in address order", () => {
  const [low, high] = [wallet(1), wallet(2)].map((w) => w.address).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  const results = [{ row: 2, address: wallet(3).address, reasons: ["no_bid"] }, { row: 3, address: high, reasons: [] }, { row: 4, address: low, reasons: [] }];
  assert.equal(pickWinner(results, { random: () => 0 }).winner.address, low);
  assert.equal(pickWinner(results, { random: (n) => n - 1 }).winner.address, high);
});

test("a seeded pick can be reproduced from the seed and the list alone", () => {
  const results = Array.from({ length: 20 }, (_, i) => ({ row: i + 2, address: wallet(i + 1).address, reasons: [] }));
  const first = pickWinner(results, { seed: "drand-round-value" });
  const shuffled = pickWinner([...results].reverse(), { seed: "drand-round-value" });
  assert.deepEqual([shuffled.winner.address, shuffled.chosenIndex], [first.winner.address, first.chosenIndex]);

  // What an outsider does with the published formula, without this code.
  const sorted = results.map((r) => r.address.toLowerCase()).sort();
  const listHash = createHash("sha256").update(sorted.join("\n")).digest("hex");
  const index = Number(BigInt(`0x${createHash("sha256").update(`drand-round-value${listHash}`).digest("hex")}`) % 20n);
  assert.equal(first.eligibleAddressesSha256, listHash);
  assert.equal(first.chosenIndex, index);
  assert.equal(first.winner.address.toLowerCase(), sorted[index]);
  assert.equal(hashAddresses(sorted), listHash);
  assert.equal(seededIndex("drand-round-value", listHash, 20), index);

  const seen = new Set(Array.from({ length: 40 }, (_, i) => pickWinner(results, { seed: `seed-${i}` }).chosenIndex));
  assert.ok(seen.size > 5, "different seeds must give different picks");
});

test("phone formats of one number match", () => {
  for (const form of ["050-1234567", "+972501234567", "00972 50 123 4567", "972501234567", "501234567", "+972 (0)50 1234567"]) {
    assert.equal(normalizePhone(form, "972"), "972501234567", form);
  }
  assert.equal(normalizePhone("(212) 555-1234", "1"), "12125551234");
  assert.equal(normalizePhone("12345", "972"), null);
  assert.equal(normalizePhone("0501234567 or 0521234567", "972"), null);
});

test("CSV quoting, column matching and the exclusion list", () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n\r\n"x, y","he said ""hi""\nbye"\r\n\r\nc,d\r\n'), [
    { line: 1, cells: ["a", "b"] }, { line: 3, cells: ["x, y", 'he said "hi"\nbye'] }, { line: 6, cells: ["c", "d"] },
  ]);
  const [first] = readEntries('"Timestamp","Username","Full name","Phone","Participation code"\n"t","a@b.co","Dana","050","L1-x"\n');
  assert.deepEqual(first, { row: 2, name: "Dana", phone: "050", code: "L1-x", email: "a@b.co" });
  assert.throws(() => readEntries("Name,Phone\n"), /No "Full name" column/);
  assert.deepEqual(parseAddressList(`# bots\n${FACTORY.toLowerCase()} # seller 1\n\n`), [FACTORY]);
  assert.throws(() => parseAddressList("0x123"), /line 1/);
});

test("rows are numbered by the line of the file, also after blank and multi-line records", () => {
  const entries = readEntries('Full name,Phone,Participation code\n\nA,1,x\n"B\nB",2,y\n\nC,3,z\n');
  assert.deepEqual(entries.map((e) => e.row), [3, 4, 7]);
});

test("the email column is optional, unless it was named", () => {
  const csv = "שם,טלפון,קוד,כתובת אימייל\nדנה,050,L1-x,a@b.co\n";
  const columns = { name: "שם", phone: "טלפון", code: "קוד" };
  assert.equal(readEntries(csv, columns)[0].email, "");
  assert.equal(readEntries(csv, { ...columns, email: "כתובת אימייל" })[0].email, "a@b.co");
  assert.throws(() => readEntries(csv, { ...columns, email: "Mail" }), /No "Mail" column/);
});

// A minimal JSON-RPC node holding one factory. `calls` records the block of every state read and the peak concurrency.
const fakeRpc = async ({ bidders, chainId = 23295, campaigns = [CAMPAIGN], head = 500 }) => {
  const abi = new Interface([
    "function getDeployedCampaigns() view returns (address[])",
    "function isAdmin(address) view returns (bool)",
    "function owner() view returns (address)",
    "function getAddresses() view returns (address[])",
  ]);
  const calls = { blocks: [], inFlight: 0, peak: 0 };
  const call = (data) => {
    const { name } = abi.parseTransaction({ data });
    const value = {
      getDeployedCampaigns: () => [campaigns],
      isAdmin: () => [false],
      owner: () => [wallet(99).address],
      getAddresses: () => [bidders.map((w) => w.address)],
    }[name]();
    return abi.encodeFunctionResult(name, value);
  };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      if (method === "eth_call" || method === "eth_getCode") calls.blocks.push(Number(params[1]));
      const result = method === "eth_chainId" ? `0x${chainId.toString(16)}`
        : method === "eth_blockNumber" ? `0x${head.toString(16)}`
          : method === "eth_getCode" ? "0x60" : call(params[0].data);
      calls.inFlight += 1;
      calls.peak = Math.max(calls.peak, calls.inFlight);
      setTimeout(() => {
        calls.inFlight -= 1;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }, 5);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => server.close() };
};

const setup = async (t, options) => {
  const dir = mkdtempSync(join(tmpdir(), "lottery-"));
  const rpc = await fakeRpc(options);
  t.after(() => { rpc.close(); rmSync(dir, { recursive: true, force: true }); });
  const duplicate = await codeFor(wallet(2));
  const lines = [
    ["Timestamp", "Email Address", "Full name", "Phone", "Participation code"],
    ["t", "dana@example.org", "Dana Winner", "0501111111", await codeFor(wallet(1))],
    ["t", "a@example.org", "Twice One", "0502222222", duplicate],
    ["t", "b@example.org", "Twice Two", "0503333333", duplicate],
    ["t", "c@example.org", "Faker", "0504444444", FAKE_CODE],
  ];
  writeFileSync(join(dir, "entries.csv"), lines.map((line) => line.map((v) => `"${v}"`).join(",")).join("\r\n"));
  writeFileSync(join(dir, "exclude.txt"), "# none\n");
  const argv = [
    "--csv", join(dir, "entries.csv"), "--draw-id", "draw-1", "--factory", FACTORY, "--country-code", "972",
    "--exclude", join(dir, "exclude.txt"), "--rpc-url", rpc.url, "--out", join(dir, "out"),
  ];
  return { dir, argv, calls: rpc.calls };
};

test("end to end: reads the chain, draws the only valid entry and records hash, time and result without personal data", async (t) => {
  const { dir, argv } = await setup(t, { bidders: [wallet(1), wallet(2)] });
  const printed = [];
  const { recordPath } = await runDraw(argv, { log: (line) => printed.push(line), now: () => new Date("2027-01-02T03:04:05.000Z") });
  const text = readFileSync(recordPath, "utf8");
  const record = JSON.parse(text);
  assert.deepEqual(record.winner, { row: 2, address: wallet(1).address });
  assert.equal(record.drawnAt, "2027-01-02T03:04:05.000Z");
  assert.equal(record.exportSha256, createHash("sha256").update(readFileSync(join(dir, "entries.csv"))).digest("hex"));
  assert.deepEqual(record.rejected.slice(0, 2), [{ row: 3, reasons: ["duplicate_wallet"] }, { row: 4, reasons: ["duplicate_wallet"] }]);
  assert.equal(record.rejected[2].row, 5);
  assert.doesNotMatch(text, /Dana|example\.org|0501111111/);
  assert.match(printed.join("\n"), /WINNER: row 2[\s\S]*Dana Winner[\s\S]*0501111111/);

  const again = [];
  const redraw = await runDraw([...argv, "--disqualify-row", "2"], { log: (line) => again.push(line) });
  assert.equal(redraw.record.winner, null);
  assert.match(again.join("\n"), /1 earlier record/);
});

test("end to end: every read is at one block, reads are bounded, and a seeded draw repeats", async (t) => {
  const campaigns = Array.from({ length: 12 }, (_, i) => getAddress(`0x${String(i + 1).padStart(40, "0")}`));
  const { argv, calls } = await setup(t, { bidders: [wallet(1), wallet(2)], campaigns, head: 777 });
  const first = await runDraw([...argv, "--seed", "round-123"], { log: () => {} });
  assert.deepEqual([...new Set(calls.blocks)], [777]);
  assert.ok(calls.peak > 1 && calls.peak <= 4, `peak concurrency ${calls.peak}`);
  const { record } = first;
  assert.equal(record.blockNumber, 777);
  assert.equal(record.seed, "round-123");
  assert.equal(record.eligibleAddressesSha256, hashAddresses([wallet(1).address]));
  assert.equal(record.chosenIndex, 0);

  calls.blocks.length = 0;
  const again = await runDraw([...argv, "--seed", "round-123", "--block", "700"], { log: () => {} });
  assert.deepEqual([...new Set(calls.blocks)], [700]);
  assert.deepEqual(again.record.winner, record.winner);
  assert.equal(again.record.chosenIndex, record.chosenIndex);
  await assert.rejects(runDraw([...argv, "--seed", " "], { log: () => {} }), /--seed must not be empty/);
});

test("end to end: a wrong draw id is warned about loudly; a normal run is not", async (t) => {
  const { argv } = await setup(t, { bidders: [wallet(1), wallet(2)] });
  const normal = [];
  await runDraw(argv, { log: (line) => normal.push(line) });
  assert.doesNotMatch(normal.join("\n"), /WARNING/);
  const wrong = [];
  await runDraw(argv.map((value) => (value === "draw-1" ? "draw-2" : value)), { log: (line) => wrong.push(line) });
  assert.match(wrong.join("\n"), /WARNING: 4 of 4 entries[\s\S]*--draw-id or --factory is probably wrong/);
});

test("end to end: the wrong chain is refused", async (t) => {
  const { argv } = await setup(t, { bidders: [], chainId: 1 });
  await assert.rejects(runDraw(argv, { log: () => {} }), /chain 1, not 23295/);
});
