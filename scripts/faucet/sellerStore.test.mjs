// The DynamoDB seller store against a small fake client that understands exactly the expressions sellerStore.js sends.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fakeDynamo } from "./fakeDynamo.mjs";

const require = createRequire(import.meta.url);
const { createDynamoSellerStore } = require("../../infrastructure/faucet/sellerStore.js");

const sweep = (address, lastSeen) => ({ pk: { S: `sweep#${address}` }, lastSeen: { N: String(lastSeen) }, status: { S: "armed" } });

test("presence count: window boundary, bot exclusion, non-sweep items ignored, paginated", async () => {
  const client = fakeDynamo();
  for (const [address, seen] of [["0xaa", 1000], ["0xbb", 999], ["0xcc", 1500], ["0xdd", 2000], ["0xbot", 1800]]) client.items.set(`sweep#${address}`, sweep(address, seen));
  client.items.set("pid#abc", { pk: { S: "pid#abc" }, lastSeen: { N: "5000" } });
  client.items.set("config#faucet", { pk: { S: "config#faucet" }, lastSeen: { N: "5000" } });
  const store = createDynamoSellerStore({ table: "T", client });
  assert.equal(await store.countPresence({ sinceSeconds: 1000, exclude: new Set(["0xbot"]) }), 3, "1000 counts (>=), 999 does not, the bot does not");
  assert.equal(await store.countPresence({ sinceSeconds: 1001 }), 3);
  assert.ok(client.commands.filter((c) => c.name === "ScanCommand").length >= 4, "followed LastEvaluatedKey");
});

test("a scan error propagates (the job reads it as unknown presence)", async () => {
  const store = createDynamoSellerStore({ table: "T", client: { send: async () => { throw new Error("throttled"); } } });
  await assert.rejects(() => store.countPresence({ sinceSeconds: 1 }));
});

test("records: attribute_not_exists guard, conditional status updates", async () => {
  const store = createDynamoSellerStore({ table: "T", client: fakeDynamo() });
  const record = { botId: "bot-1", item: 1, seq: 1, status: "sending", createdAt: 5, sendingAt: 5 };
  assert.equal(await store.createRecord(record), true);
  assert.equal(await store.createRecord(record), false, "the same sequence number cannot be taken twice");
  assert.equal(await store.updateRecord("bot-1", 1, 1, { status: "created" }, "released"), false);
  assert.equal(await store.updateRecord("bot-1", 1, 1, { status: "created", auction: "0x1", endTime: 9 }, "sending"), true);
  assert.deepEqual(await store.getRecord("bot-1", 1, 1), { ...record, status: "created", auction: "0x1", endTime: 9 });
  assert.equal(await store.getRecord("bot-1", 1, 2), null);
});

test("config: optimistic version; lease: one holder until expiry; funding: per-day cap", async () => {
  const store = createDynamoSellerStore({ table: "T", client: fakeDynamo() });
  assert.equal(await store.getConfig(), null);
  assert.equal(await store.putConfig({ a: 1 }, 0), true);
  assert.equal(await store.putConfig({ a: 2 }, 0), false);
  assert.equal(await store.putConfig({ a: 3 }, 1), true);
  assert.deepEqual(await store.getConfig(), { config: { a: 3 }, version: 2 });
  assert.equal(await store.acquireLease("a", 100, 250), true);
  assert.equal(await store.acquireLease("b", 200, 350), false);
  assert.equal(await store.acquireLease("b", 251, 400), true);
  await store.releaseLease("a"); // not the holder: no effect
  assert.equal(await store.acquireLease("c", 300, 450), false);
  await store.releaseLease("b");
  assert.equal(await store.acquireLease("c", 300, 450), true);
  assert.equal(await store.addFunding("2026-01-01", 5n, 10n), true);
  assert.equal(await store.addFunding("2026-01-01", 5n, 10n), true);
  assert.equal(await store.addFunding("2026-01-01", 1n, 10n), false);
  await store.refundFunding("2026-01-01", 5n);
  assert.equal(await store.addFunding("2026-01-01", 5n, 10n), true);
});

test("updateRecord without expectStatus sends no unused #st placeholder (regression: finalized:true was a ValidationException)", async () => {
  const client = fakeDynamo();
  const store = createDynamoSellerStore({ table: "T", client });
  await store.createRecord({ botId: "bot-1", item: 1, seq: 1, status: "created", createdAt: 5 });
  assert.equal(await store.updateRecord("bot-1", 1, 1, { finalized: true }), true);
  assert.equal((await store.getRecord("bot-1", 1, 1)).finalized, true);
  const update = client.commands.filter((c) => c.name === "UpdateItemCommand").at(-1).input;
  assert.equal(update.ConditionExpression, "attribute_exists(pk)");
  assert.equal(Object.values(update.ExpressionAttributeNames).includes("status"), false);
  assert.equal(await store.updateRecord("bot-1", 1, 99, { finalized: true }), false, "a missing record is a lost condition, not an error");
});

test("the fake DynamoDB is as strict as the real one about placeholders", async () => {
  const { UpdateItemCommand } = require("@aws-sdk/client-dynamodb");
  const client = fakeDynamo();
  const base = { TableName: "T", Key: { pk: { S: "x" } }, ConditionExpression: "attribute_exists(pk)", UpdateExpression: "SET #f0 = :v0" };
  const names = { "#f0": "a" };
  const values = { ":v0": { S: "1" } };
  client.items.set("x", { pk: { S: "x" } });
  await client.send(new UpdateItemCommand({ ...base, ExpressionAttributeNames: names, ExpressionAttributeValues: values }));
  await assert.rejects(() => client.send(new UpdateItemCommand({ ...base, ExpressionAttributeNames: { ...names, "#st": "status" }, ExpressionAttributeValues: values })), { name: "ValidationException" });
  await assert.rejects(() => client.send(new UpdateItemCommand({ ...base, ExpressionAttributeNames: names, ExpressionAttributeValues: { ...values, ":unused": { S: "2" } } })), { name: "ValidationException" });
  await assert.rejects(() => client.send(new UpdateItemCommand({ ...base, ExpressionAttributeNames: {}, ExpressionAttributeValues: values })), { name: "ValidationException" });
  await assert.rejects(() => client.send(new UpdateItemCommand({ ...base, ExpressionAttributeNames: undefined, ExpressionAttributeValues: values })), { name: "ValidationException" });
});

test("the fake DynamoDB rejects a reserved word used as a bare attribute name", async () => {
  const { UpdateItemCommand } = require("@aws-sdk/client-dynamodb");
  const client = fakeDynamo();
  client.items.set("x", { pk: { S: "x" } });
  const base = { TableName: "T", Key: { pk: { S: "x" } }, ExpressionAttributeValues: { ":v": { S: "1" } } };
  await assert.rejects(() => client.send(new UpdateItemCommand({ ...base, ConditionExpression: "attribute_exists(pk)", UpdateExpression: "SET status = :v" })), { name: "ValidationException" });
});
