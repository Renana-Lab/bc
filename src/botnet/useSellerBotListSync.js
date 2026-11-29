// Keeps the seller-bot address list (localStorage, see sellerBotList.js) fresh wherever buyer bots run, so the skip does
// not depend on the admin having opened the Seller bots card in this browser. Uses the faucet admin credentials of the
// session (admin wallet proof, or the session password). Without credentials nothing is fetched and the planner keeps
// failing closed (no bids) while a faucet is configured. A 404 (seller bots not deployed) stores an empty, known list.
import { useEffect } from "react";
import { fetchSellerBots } from "../real_ethereum/wallets/sellerBotsClient.mjs";
import { useFaucetSessionPassword } from "../pages/ManageBudget/faucetSessionPassword";
import { writeSellerBotCache } from "./sellerBotList";

export const SELLER_BOT_SYNC_MS = 5 * 60_000;

export const syncSellerBotList = async ({ run, faucetUrl, fetchImpl, fetcher = fetchSellerBots }) => {
  try {
    const body = await run("", (auth) => fetcher({ faucetUrl, ...auth, fetchImpl }));
    writeSellerBotCache({ addresses: body.botAddresses, allowBuyerBotsOnSellerAuctions: body.config?.allowBuyerBotsOnSellerAuctions });
    return "loaded";
  } catch (error) {
    if (error?.code === "not_deployed") { writeSellerBotCache({ addresses: [], allowBuyerBotsOnSellerAuctions: false }); return "not_deployed"; }
    return "failed";
  }
};

export const useSellerBotListSync = ({ faucetUrl = process.env.REACT_APP_FAUCET_URL, intervalMs = SELLER_BOT_SYNC_MS } = {}) => {
  const session = useFaucetSessionPassword();
  const { run, hasCredential } = session;
  useEffect(() => {
    if (!faucetUrl || !hasCredential) return undefined;
    let cancelled = false;
    const tick = () => { if (!cancelled) syncSellerBotList({ run, faucetUrl }); };
    tick();
    const id = window.setInterval(tick, intervalMs);
    return () => { cancelled = true; window.clearInterval(id); };
  }, [faucetUrl, hasCredential, run, intervalMs]);
};
