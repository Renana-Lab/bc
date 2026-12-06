import assert from "node:assert/strict";

// Like the real service: a name/value placeholder that no expression uses, an undefined one, or an empty map is a ValidationException.
const validationError = (text) => Object.assign(new Error(text), { name: "ValidationException", $metadata: { httpStatusCode: 400 } });
const RESERVED = new Set(["STATUS", "TOTAL", "DATA", "NAME", "COUNT", "TIMESTAMP", "HASH", "SIZE", "TYPE", "VALUE", "VALUES", "KEY"]);
const assertPlaceholders = (input) => {
  const text = [input.ConditionExpression, input.UpdateExpression, input.FilterExpression, input.ProjectionExpression, input.KeyConditionExpression].filter(Boolean).join(" ");
  for (const [map, prefix] of [[input.ExpressionAttributeNames, "#"], [input.ExpressionAttributeValues, ":"]]) {
    if (map === undefined) continue;
    if (Object.keys(map).length === 0) throw validationError("ExpressionAttribute map must not be empty");
    for (const placeholder of Object.keys(map)) {
      if (!(text.match(/[#:][A-Za-z0-9_]+/g) || []).includes(placeholder)) throw validationError(`Value provided in ExpressionAttribute${prefix === "#" ? "Names" : "Values"} unused in expressions: keys: {${placeholder}}`);
    }
  }
  // A reserved word used as a bare attribute name (it must go through a #placeholder) is a ValidationException too.
  const bare = text.replace(/[#:][A-Za-z0-9_]+/g, " ").match(/(?<![\w.])[A-Za-z_][A-Za-z0-9_]*(?![\w(])/g) || [];
  for (const word of bare) if (RESERVED.has(word.toUpperCase())) throw validationError(`Attribute name is a reserved keyword; reserved keyword: ${word}`);
  const defined = new Set([...Object.keys(input.ExpressionAttributeNames || {}), ...Object.keys(input.ExpressionAttributeValues || {})]);
  for (const used of text.match(/[#:][A-Za-z0-9_]+/g) || []) if (!defined.has(used)) throw validationError(`An expression attribute placeholder is not defined: ${used}`);
};
const conditionFailed = () => Object.assign(new Error("conditional"), { name: "ConditionalCheckFailedException" });
export const fakeDynamo = ({ pageSize = 2 } = {}) => {
  const items = new Map();
  const commands = [];
  return {
    items, commands,
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;
      commands.push({ name, input });
      assertPlaceholders(input);
      const key = input.Key?.pk?.S ?? input.Item?.pk?.S;
      const values = input.ExpressionAttributeValues || {};
      if (name === "GetItemCommand") return { Item: items.get(key) };
      if (name === "PutItemCommand") {
        const condition = input.ConditionExpression || "";
        const old = items.get(key);
        if (condition === "attribute_not_exists(pk)" && old) throw conditionFailed();
        if (condition === "version = :v" && Number(old?.version?.N) !== Number(values[":v"].N)) throw conditionFailed();
        if (condition.startsWith("attribute_not_exists(pk) OR leaseUntil") && old && !(Number(old.leaseUntil.N) < Number(values[":now"].N))) throw conditionFailed();
        items.set(key, structuredClone(input.Item));
        return {};
      }
      if (name === "UpdateItemCommand") {
        const old = items.get(key);
        const condition = input.ConditionExpression || "";
        if (condition === "holder = :h") { if (old?.holder?.S !== values[":h"].S) throw conditionFailed(); old.leaseUntil = values[":zero"]; return {}; }
        if (condition === "#st = :expect") { if (old?.status?.S !== values[":expect"].S) throw conditionFailed(); }
        else if (condition === "attribute_exists(pk)") { if (!old) throw conditionFailed(); }
        else if (condition.includes("#t <= :room")) {
          if (old && !(Number(old.total.N) <= Number(values[":room"].N))) throw conditionFailed();
          const total = BigInt(old?.total?.N || 0) + BigInt(values[":amount"].N);
          items.set(key, { ...(old || { pk: { S: key } }), total: { N: total.toString() } });
          return {};
        } else if (input.UpdateExpression.startsWith("ADD")) {
          old.total = { N: (BigInt(old.total.N) + BigInt(values[":minus"].N)).toString() };
          return {};
        }
        for (const match of input.UpdateExpression.replace(/^SET /, "").split(", ")) {
          const [n, v] = match.split(" = ");
          old[input.ExpressionAttributeNames[n]] = values[v];
        }
        return {};
      }
      if (name === "ScanCommand") {
        assert.equal(input.FilterExpression, "begins_with(pk, :prefix) AND lastSeen >= :since");
        assert.equal(input.ProjectionExpression, "pk, lastSeen");
        const all = [...items.values()].filter((item) => item.pk.S.startsWith("sweep#") && Number(item.lastSeen?.N) >= Number(values[":since"].N));
        const start = Number(input.ExclusiveStartKey?.i || 0);
        const page = all.slice(start, start + pageSize);
        return { Items: page.map((item) => ({ pk: item.pk, lastSeen: item.lastSeen })), LastEvaluatedKey: start + pageSize < all.length ? { i: start + pageSize } : undefined };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
};
