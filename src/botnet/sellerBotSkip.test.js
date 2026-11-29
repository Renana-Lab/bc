import { allocateCycleCandidates, getBidDecision, isSellerBotAuction } from "./cyclePlanner.mjs";
import { readSellerBotCache, readSellerBotStrategy, writeSellerBotCache, SELLER_BOTS_KEY } from "./sellerBotList";
import { syncSellerBotList } from "./useSellerBotListSync";
import { probeSellerBotsDeployed } from "../real_ethereum/wallets/sellerBotsClient.mjs";

const deployedProbe = async () => true; // seller bots deployed: the list needs the admin read
const SELLER = `0x${"5".repeat(40)}`;
const OTHER = `0x${"6".repeat(40)}`;
const strategy = (extra = {}) => ({ maxBidsPerCycle: 1, maxBidWei: 2000n, outbidByWei: 10n, maxMinContributionWei: 2000n, minTimeRemainingSec: 20, skipIfWinning: true, ...extra });
const auction = (manager, index = 1) => ({
  address: `0x${(1000 + index).toString(16).padStart(40, "0")}`, manager, minimumContribution: "100", approversCount: 0, highestBid: "0", highestBidder: OTHER, endTimeSec: 2000001000, closed: false,
  isActive: true, secondsLeft: 600, isManager: false, isWinner: false, myBid: 0n,
});

describe("buyer bots skip seller-bot auctions", () => {
  test("decision: 'Seller is a bot' by default, case-insensitively", () => {
    const withList = strategy({ sellerBotAddresses: [SELLER.toUpperCase().replace("0X", "0x")] });
    expect(getBidDecision(auction(SELLER), 1000n, withList)).toEqual({ bid: false, reason: "Seller is a bot" });
    expect(getBidDecision(auction(OTHER), 1000n, withList).bid).toBe(true);
  });
  test("allowBuyerBotsOnSellerAuctions: true lifts the skip", () => {
    const allowed = strategy({ sellerBotAddresses: [SELLER], allowBuyerBotsOnSellerAuctions: true });
    expect(getBidDecision(auction(SELLER), 1000n, allowed).bid).toBe(true);
    expect(isSellerBotAuction(auction(SELLER), allowed)).toBe(false);
  });
  test("without a list nothing is skipped (the default for installs without seller bots)", () => {
    expect(getBidDecision(auction(SELLER), 1000n, strategy()).bid).toBe(true);
    expect(isSellerBotAuction(auction(SELLER), strategy({ sellerBotAddresses: [] }))).toBe(false);
  });
  test("allocation never assigns a seller-bot auction unless allowed", () => {
    const bots = (s) => [{ id: "b1", wallet: `0x${"7".repeat(40)}`, strategy: s, budgetWei: 5000n }];
    const auctions = [auction(SELLER, 1), auction(OTHER, 2)];
    const blocked = allocateCycleCandidates({ bots: bots(strategy({ sellerBotAddresses: [SELLER] })), auctions, nowSec: 2000000000 });
    expect(blocked.assignments.b1.primary.map((a) => a.manager)).toEqual([OTHER]);
    const only = allocateCycleCandidates({ bots: bots(strategy({ sellerBotAddresses: [SELLER] })), auctions: [auction(SELLER, 1)], nowSec: 2000000000 });
    expect(only.assignments.b1.primary).toEqual([]);
    const allowed = allocateCycleCandidates({ bots: bots(strategy({ sellerBotAddresses: [SELLER], allowBuyerBotsOnSellerAuctions: true })), auctions: [auction(SELLER, 1)], nowSec: 2000000000 });
    expect(allowed.assignments.b1.primary).toHaveLength(1);
  });
});

describe("seller bot list cache", () => {
  beforeEach(() => window.localStorage.clear());
  test("round trip, lower-casing, bad values ignored, default allow false", () => {
    expect(readSellerBotStrategy(undefined, { faucetConfigured: false })).toEqual({ sellerBotAddresses: [], allowBuyerBotsOnSellerAuctions: false, sellerBotListKnown: true });
    writeSellerBotCache({ addresses: [SELLER.toUpperCase().replace("0X", "0x"), "nope", SELLER], allowBuyerBotsOnSellerAuctions: false });
    expect(readSellerBotStrategy()).toEqual({ sellerBotAddresses: [SELLER], allowBuyerBotsOnSellerAuctions: false, sellerBotListKnown: true });
    writeSellerBotCache({ addresses: [SELLER], allowBuyerBotsOnSellerAuctions: true });
    expect(readSellerBotCache().allowBuyerBotsOnSellerAuctions).toBe(true);
    window.localStorage.setItem(SELLER_BOTS_KEY, "{broken");
    expect(readSellerBotStrategy(undefined, { faucetConfigured: true }).sellerBotListKnown).toBe(false);
  });

  test("fails closed: with a faucet configured and no list yet, buyer bots bid on nothing", () => {
    const s = { ...strategy(), ...readSellerBotStrategy(undefined, { faucetConfigured: true }) };
    expect(s.sellerBotListKnown).toBe(false);
    expect(getBidDecision(auction(OTHER), 1000n, s)).toEqual({ bid: false, reason: "Seller bot list unknown" });
    const bots = [{ id: "b1", wallet: `0x${"7".repeat(40)}`, strategy: s, budgetWei: 5000n }];
    expect(allocateCycleCandidates({ bots, auctions: [auction(OTHER)], nowSec: 2000000000 }).assignments.b1.primary).toEqual([]);
    expect(readSellerBotStrategy(undefined, { faucetConfigured: false }).sellerBotListKnown).toBe(true); // no faucet, no seller bots
    expect(getBidDecision(auction(OTHER), 1000n, { ...s, allowBuyerBotsOnSellerAuctions: true }).bid).toBe(true);
  });

  test("sync: a loaded list is cached, a 404 stores an empty known list, no credentials leaves it unknown", async () => {
    const run = (_typed, action) => action({ password: "pw" });
    expect(await syncSellerBotList({ run, faucetUrl: "https://f", probe: deployedProbe, fetcher: async () => ({ botAddresses: [SELLER], config: { allowBuyerBotsOnSellerAuctions: false } }) })).toBe("loaded");
    expect(readSellerBotStrategy(undefined, { faucetConfigured: true })).toMatchObject({ sellerBotAddresses: [SELLER], sellerBotListKnown: true });
    window.localStorage.clear();
    expect(await syncSellerBotList({ run, faucetUrl: "https://f", probe: deployedProbe, fetcher: async () => { throw Object.assign(new Error("x"), { code: "not_deployed" }); } })).toBe("not_deployed");
    expect(readSellerBotStrategy(undefined, { faucetConfigured: true })).toMatchObject({ sellerBotAddresses: [], sellerBotListKnown: true });
    window.localStorage.clear();
    expect(await syncSellerBotList({ run: async () => { throw new Error("Enter the faucet admin password."); }, faucetUrl: "https://f", probe: deployedProbe })).toBe("failed");
    expect(readSellerBotStrategy(undefined, { faucetConfigured: true }).sellerBotListKnown).toBe(false);
  });

  test("sync without credentials: a faucet with no seller bots gives a known empty list, so buyer bots bid normally", async () => {
    window.localStorage.clear();
    const run = jest.fn();
    const status = await syncSellerBotList({ run, hasCredential: false, faucetUrl: "https://f", probe: async () => false });
    expect(status).toBe("not_deployed");
    expect(run).not.toHaveBeenCalled();
    const s = readSellerBotStrategy(undefined, { faucetConfigured: true });
    expect(s).toMatchObject({ sellerBotAddresses: [], sellerBotListKnown: true });
    expect(getBidDecision(auction(OTHER), 1000n, { ...strategy(), ...s }).bid).toBe(true);
  });

  test("sync: seller bots deployed and no credentials -> unknown, 'needs_credentials', and a cached 'not deployed' is dropped", async () => {
    window.localStorage.clear();
    await syncSellerBotList({ run: jest.fn(), hasCredential: false, faucetUrl: "https://f", probe: async () => false });
    expect(readSellerBotStrategy(undefined, { faucetConfigured: true }).sellerBotListKnown).toBe(true);
    const status = await syncSellerBotList({ run: jest.fn(), hasCredential: false, faucetUrl: "https://f", probe: async () => true });
    expect(status).toBe("needs_credentials");
    expect(readSellerBotStrategy(undefined, { faucetConfigured: true }).sellerBotListKnown).toBe(false);
  });

  test("sync: a probe failure never clears an admin-loaded list", async () => {
    window.localStorage.clear();
    writeSellerBotCache({ addresses: [SELLER], allowBuyerBotsOnSellerAuctions: false });
    const status = await syncSellerBotList({ run: jest.fn(), hasCredential: false, faucetUrl: "https://f", probe: async () => { throw new Error("network"); } });
    expect(status).toBe("failed");
    expect(readSellerBotStrategy(undefined, { faucetConfigured: true })).toMatchObject({ sellerBotAddresses: [SELLER], sellerBotListKnown: true });
  });

  test("probe: no credentials sent; 404 (older faucet) means not deployed; other failures throw", async () => {
    const calls = [];
    const fetchImpl = (status, body) => async (url, init) => { calls.push({ url, init }); return { status, json: async () => body }; };
    expect(await probeSellerBotsDeployed({ faucetUrl: "https://f/", fetchImpl: fetchImpl(200, { deployed: true }) })).toBe(true);
    expect(await probeSellerBotsDeployed({ faucetUrl: "https://f", fetchImpl: fetchImpl(200, { deployed: false }) })).toBe(false);
    expect(await probeSellerBotsDeployed({ faucetUrl: "https://f", fetchImpl: fetchImpl(404, {}) })).toBe(false);
    await expect(probeSellerBotsDeployed({ faucetUrl: "https://f", fetchImpl: fetchImpl(500, {}) })).rejects.toThrow();
    expect(calls[0].url).toBe("https://f/seller-bots/deployed");
    expect(calls.every((call) => !call.init.headers)).toBe(true);
  });
});
