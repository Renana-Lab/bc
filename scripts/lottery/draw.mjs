// Runs the lottery draw on the operator's computer. Read-only on chain; no AWS, no private key.
//   npm run lottery:draw -- --csv entries.csv --draw-id spring-2027 --factory 0x... --country-code 972 --exclude lab-wallets.txt
// See "Prize lottery" in README.md.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Contract, FetchRequest, JsonRpcProvider, getAddress, isAddress } from "ethers";
import { DRAW_ID_PATTERN } from "../../src/real_ethereum/wallets/lotteryCode.mjs";
import { evaluateEntries, parseAddressList, pickWinner, readEntries } from "./drawCore.mjs";

// Mirrors src/real_ethereum/sapphireNetworks.js.
const NETWORKS = {
  "sapphire-testnet": { chainId: 23295, rpcUrl: "https://testnet.sapphire.oasis.io" },
  "sapphire-localnet": { chainId: 23293, rpcUrl: "http://localhost:8545" },
};
const FACTORY_ABI = [
  "function getDeployedCampaigns() view returns (address[])",
  "function isAdmin(address) view returns (bool)",
  "function owner() view returns (address)",
];
const CAMPAIGN_ABI = ["function approversCount() view returns (uint256)", "function addresses(uint256) view returns (address)"];
const ATTEMPTS = 4;

const retry = async (read, delayMs) => {
  for (let attempt = 1; ; attempt += 1) {
    try { return await read(); } catch (error) {
      if (attempt >= ATTEMPTS) throw new Error(`Chain read failed after ${ATTEMPTS} attempts, nothing was drawn: ${error.shortMessage || error.message}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
};

// All bidders of every auction of the factory. Auctions on an earlier factory are not included.
export const createChainReader = ({ provider, factoryAddress, delayMs = 1000, log = () => {} }) => {
  const factory = new Contract(factoryAddress, FACTORY_ABI, provider);
  return {
    async bidders() {
      const campaigns = await retry(() => factory.getDeployedCampaigns(), delayMs);
      const bidders = new Set();
      for (const [index, address] of campaigns.entries()) {
        const campaign = new Contract(address, CAMPAIGN_ABI, provider);
        const count = Number(await retry(() => campaign.approversCount(), delayMs));
        for (let i = 0; i < count; i += 1) bidders.add((await retry(() => campaign.addresses(i), delayMs)).toLowerCase());
        if ((index + 1) % 25 === 0) log(`Read ${index + 1} of ${campaigns.length} auctions...`);
      }
      log(`Read ${campaigns.length} auctions, ${bidders.size} distinct bidders.`);
      return bidders;
    },
    async isStaff(address) {
      const owner = await retry(() => factory.owner(), delayMs);
      return owner.toLowerCase() === address.toLowerCase() || retry(() => factory.isAdmin(address), delayMs);
    },
  };
};

const OPTIONS = {
  csv: { type: "string" },
  "draw-id": { type: "string" },
  factory: { type: "string" },
  "country-code": { type: "string" },
  exclude: { type: "string" },
  network: { type: "string", default: "sapphire-testnet" },
  "rpc-url": { type: "string" },
  out: { type: "string", default: "lottery-results" },
  "disqualify-row": { type: "string", multiple: true, default: [] },
  "name-column": { type: "string" },
  "phone-column": { type: "string" },
  "code-column": { type: "string" },
  "email-column": { type: "string" },
};

export const runDraw = async (argv, { log = console.log, now = () => new Date() } = {}) => {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  for (const name of ["csv", "draw-id", "factory", "country-code", "exclude"]) {
    if (!values[name]) throw new Error(`--${name} is required (see "Prize lottery" in README.md).`);
  }
  const network = NETWORKS[values.network];
  if (!network) throw new Error(`--network must be one of: ${Object.keys(NETWORKS).join(", ")}.`);
  if (!isAddress(values.factory)) throw new Error("--factory is not an address.");
  const drawId = values["draw-id"];
  if (!DRAW_ID_PATTERN.test(drawId)) throw new Error("--draw-id may use letters, digits, . _ ~ - (up to 64).");
  const disqualifiedRows = values["disqualify-row"].map((value) => {
    if (!/^[0-9]+$/.test(value)) throw new Error("--disqualify-row takes a row number.");
    return Number(value);
  });

  const csvBytes = readFileSync(values.csv);
  const excludeBytes = readFileSync(values.exclude);
  const excluded = parseAddressList(excludeBytes.toString("utf8"));
  const entries = readEntries(csvBytes.toString("utf8"), {
    name: values["name-column"], phone: values["phone-column"], code: values["code-column"], email: values["email-column"],
  });
  const factoryAddress = getAddress(values.factory);

  const request = new FetchRequest(values["rpc-url"] || network.rpcUrl);
  request.timeout = 20_000;
  const provider = new JsonRpcProvider(request, network.chainId, { staticNetwork: true, batchMaxCount: 1 });
  let results;
  try {
    const chainId = Number(await retry(() => provider.send("eth_chainId", []), 1000));
    if (chainId !== network.chainId) throw new Error(`The RPC is on chain ${chainId}, not ${network.chainId} (${values.network}).`);
    if ((await provider.getCode(factoryAddress)) === "0x") throw new Error("There is no contract at --factory on this network.");
    results = await evaluateEntries({
      entries, context: { drawId, chainId, factoryAddress }, countryCode: values["country-code"], excluded, disqualifiedRows,
      chain: createChainReader({ provider, factoryAddress, log }),
    });
  } finally {
    provider.destroy();
  }

  const winner = pickWinner(results);
  const eligible = results.filter((entry) => entry.reasons.length === 0);
  const rejected = results.filter((entry) => entry.reasons.length > 0);
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  // The record holds row numbers and the winning address only: no names, phones or emails, so it can be kept after the
  // entries are deleted.
  const record = {
    drawId,
    drawnAt: now().toISOString(),
    chainId: network.chainId,
    factoryAddress,
    exportSha256: sha256(csvBytes),
    exclusionListSha256: sha256(excludeBytes),
    entries: results.length,
    eligibleRows: eligible.map((entry) => entry.row),
    rejected: rejected.map((entry) => ({ row: entry.row, reasons: entry.reasons })),
    disqualifiedByOperator: disqualifiedRows,
    winner: winner ? { row: winner.row, address: winner.address } : null,
  };
  mkdirSync(values.out, { recursive: true });
  const earlier = readdirSync(values.out).filter((file) => file.startsWith(`lottery-${drawId}-2`));
  const recordPath = join(values.out, `lottery-${drawId}-${record.drawnAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" }); // never overwrite a record

  log(`Entries: ${results.length}, eligible: ${eligible.length}, rejected: ${rejected.length}.`);
  for (const entry of rejected) log(`  row ${entry.row}: ${entry.reasons.join(", ")}`);
  const names = new Map();
  for (const entry of eligible) {
    const key = entry.name.toLowerCase().replace(/\s+/g, " ");
    names.set(key, [...(names.get(key) || []), entry.row]);
  }
  for (const rows of names.values()) if (rows.length > 1) log(`Check by hand: rows ${rows.join(", ")} have the same name (still eligible).`);
  if (earlier.length) log(`Note: ${earlier.length} earlier record(s) for this draw id are in ${values.out}.`);
  if (winner) log(`\nWINNER: row ${winner.row}\n  name:  ${winner.name}\n  phone: ${winner.phone}\n  email: ${winner.email}`);
  else log("\nNo eligible entry: nobody was drawn.");
  log(`\nRecord: ${recordPath}`);
  return { record, recordPath, winner };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDraw(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
