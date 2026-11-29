// Keeps the seller-bot address list (localStorage, see sellerBotList.js) fresh wherever buyer bots run, so the skip does
// not depend on the admin having opened the Seller bots card in this browser.
//   1. A public probe (no credentials) asks the faucet whether seller bots are deployed. Not deployed -> an empty, known
//      list: buyer bots bid normally, with or without admin credentials.
//   2. Deployed -> the addresses are read with the session's admin credentials (wallet proof, or the session password).
//      Without credentials the list stays unknown, the planner fails closed and the panel says why.
import { useCallback, useEffect, useState } from "react";
import { fetchSellerBots, probeSellerBotsDeployed } from "../real_ethereum/wallets/sellerBotsClient.mjs";
import { useFaucetSessionPassword } from "../pages/ManageBudget/faucetSessionPassword";
import { SELLER_BOTS_EVENT, SELLER_BOTS_KEY, clearSellerBotCache, readSellerBotCache, readSellerBotStrategy, writeSellerBotCache } from "./sellerBotList";

export const SELLER_BOT_SYNC_MS = 5 * 60_000;

// Returns "not_deployed" | "loaded" | "needs_credentials" | "failed".
export const syncSellerBotList = async ({ run, hasCredential = true, faucetUrl, fetchImpl, fetcher = fetchSellerBots, probe = probeSellerBotsDeployed }) => {
  let deployed = null; // null: the probe failed (network), so nothing is concluded from it
  try { deployed = await probe({ faucetUrl, fetchImpl }); } catch { deployed = null; }
  if (deployed === false) {
    writeSellerBotCache({ addresses: [], allowBuyerBotsOnSellerAuctions: false, source: "not_deployed" });
    return "not_deployed";
  }
  // Seller bots exist now: an earlier "not deployed" answer no longer holds, so the list is unknown until it is read.
  if (deployed === true && readSellerBotCache().source === "not_deployed") clearSellerBotCache();
  if (!hasCredential) return deployed === true ? "needs_credentials" : "failed";
  try {
    const body = await run("", (auth) => fetcher({ faucetUrl, ...auth, fetchImpl }));
    writeSellerBotCache({ addresses: body.botAddresses, allowBuyerBotsOnSellerAuctions: body.config?.allowBuyerBotsOnSellerAuctions });
    return "loaded";
  } catch (error) {
    if (error?.code === "not_deployed") {
      writeSellerBotCache({ addresses: [], allowBuyerBotsOnSellerAuctions: false, source: "not_deployed" });
      return "not_deployed";
    }
    return error?.code === "unauthorized" || error?.code === "wallet_refused" ? "needs_credentials" : "failed";
  }
};

// { listKnown, status, retry }: listKnown false means buyer bots are not bidding (fail closed); status says why.
export const useSellerBotListSync = ({ faucetUrl = process.env.REACT_APP_FAUCET_URL, intervalMs = SELLER_BOT_SYNC_MS } = {}) => {
  const { run, hasCredential } = useFaucetSessionPassword();
  const [status, setStatus] = useState("idle");
  const [listKnown, setListKnown] = useState(() => readSellerBotStrategy(undefined, { faucetConfigured: Boolean(faucetUrl) }).sellerBotListKnown);
  useEffect(() => {
    const read = () => setListKnown(readSellerBotStrategy(undefined, { faucetConfigured: Boolean(faucetUrl) }).sellerBotListKnown);
    const onStorage = (event) => { if (!event.key || event.key === SELLER_BOTS_KEY) read(); };
    read();
    window.addEventListener(SELLER_BOTS_EVENT, read);
    window.addEventListener("storage", onStorage);
    return () => { window.removeEventListener(SELLER_BOTS_EVENT, read); window.removeEventListener("storage", onStorage); };
  }, [faucetUrl]);
  const sync = useCallback(async () => {
    if (!faucetUrl) return;
    setStatus(await syncSellerBotList({ run, hasCredential, faucetUrl }));
  }, [faucetUrl, run, hasCredential]);
  useEffect(() => {
    if (!faucetUrl) return undefined;
    let cancelled = false;
    const tick = () => { if (!cancelled) sync(); };
    tick();
    const id = window.setInterval(tick, intervalMs);
    return () => { cancelled = true; window.clearInterval(id); };
  }, [faucetUrl, sync, intervalMs]);
  return { listKnown, status, retry: sync };
};
