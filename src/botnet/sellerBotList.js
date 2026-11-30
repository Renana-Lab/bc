// The addresses of the server-side seller bots, cached in localStorage by the admin panel (SellerBotsCard) so that the
// buyer-bot runtime, which runs without the card, can skip their auctions. Public addresses only; never shown to participants.
export const SELLER_BOTS_KEY = "bc:seller-bots:v1";
export const SELLER_BOTS_EVENT = "bc:seller-bots-changed";

const lower = (list) => [...new Set((Array.isArray(list) ? list : []).map((entry) => String(entry || "").trim().toLowerCase()).filter((entry) => /^0x[0-9a-f]{40}$/.test(entry)))];

const notify = () => { if (typeof window !== "undefined") window.dispatchEvent?.(new Event(SELLER_BOTS_EVENT)); };

// source: "admin" (the list read with admin credentials) or "not_deployed" (the faucet has no seller bots).
export const writeSellerBotCache = ({ addresses, allowBuyerBotsOnSellerAuctions, source = "admin" }, storage = typeof window !== "undefined" ? window.localStorage : null) => {
  try {
    storage?.setItem(SELLER_BOTS_KEY, JSON.stringify({ addresses: lower(addresses), allow: allowBuyerBotsOnSellerAuctions === true, at: Date.now(), source }));
    notify();
    return true;
  } catch {
    return false;
  }
};

// Forgets the list (back to unknown), e.g. when a cached "not deployed" stops being true.
export const clearSellerBotCache = (storage = typeof window !== "undefined" ? window.localStorage : null) => {
  try { storage?.removeItem(SELLER_BOTS_KEY); } catch { /* storage unavailable */ }
  notify();
};

export const readSellerBotCache = (storage = typeof window !== "undefined" ? window.localStorage : null) => {
  try {
    const parsed = JSON.parse(storage?.getItem(SELLER_BOTS_KEY) || "null");
    return { addresses: lower(parsed?.addresses), allowBuyerBotsOnSellerAuctions: parsed?.allow === true, known: Boolean(parsed && parsed.at), source: parsed?.source || "admin" };
  } catch {
    return { addresses: [], allowBuyerBotsOnSellerAuctions: false, known: false, source: null };
  }
};

// Fields merged into a buyer bot's strategy. Fails CLOSED: with a faucet configured and no list in this browser yet,
// sellerBotListKnown is false and the planner bids on nothing. useSellerBotListSync first asks the faucet (public,
// no credentials) whether seller bots are deployed at all: when they are not, it stores an empty, known list, so buyer
// bots bid normally. Only when they ARE deployed does loading the addresses need the admin credentials, and the
// Botnet panel then shows why buyer bots are waiting.
export const readSellerBotStrategy = (storage, { faucetConfigured = Boolean(process.env.REACT_APP_FAUCET_URL) } = {}) => {
  const { addresses, allowBuyerBotsOnSellerAuctions, known } = readSellerBotCache(storage);
  return { sellerBotAddresses: addresses, allowBuyerBotsOnSellerAuctions, sellerBotListKnown: known || !faucetConfigured };
};
