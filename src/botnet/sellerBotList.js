// The addresses of the server-side seller bots, cached in localStorage by the admin panel (SellerBotsCard) so that the
// buyer-bot runtime, which runs without the card, can skip their auctions. Public addresses only; never shown to participants.
export const SELLER_BOTS_KEY = "bc:seller-bots:v1";
export const SELLER_BOTS_EVENT = "bc:seller-bots-changed";

const lower = (list) => [...new Set((Array.isArray(list) ? list : []).map((entry) => String(entry || "").trim().toLowerCase()).filter((entry) => /^0x[0-9a-f]{40}$/.test(entry)))];

export const writeSellerBotCache = ({ addresses, allowBuyerBotsOnSellerAuctions }, storage = typeof window !== "undefined" ? window.localStorage : null) => {
  try {
    storage?.setItem(SELLER_BOTS_KEY, JSON.stringify({ addresses: lower(addresses), allow: allowBuyerBotsOnSellerAuctions === true, at: Date.now() }));
    if (typeof window !== "undefined") window.dispatchEvent?.(new Event(SELLER_BOTS_EVENT));
    return true;
  } catch {
    return false;
  }
};

export const readSellerBotCache = (storage = typeof window !== "undefined" ? window.localStorage : null) => {
  try {
    const parsed = JSON.parse(storage?.getItem(SELLER_BOTS_KEY) || "null");
    return { addresses: lower(parsed?.addresses), allowBuyerBotsOnSellerAuctions: parsed?.allow === true, known: Boolean(parsed && parsed.at) };
  } catch {
    return { addresses: [], allowBuyerBotsOnSellerAuctions: false, known: false };
  }
};

// Fields merged into a buyer bot's strategy. Fails CLOSED: with a faucet configured (seller bots may exist) and no list
// read yet in this browser, sellerBotListKnown is false and the planner bids on nothing until the list is loaded
// (useSellerBotListSync fetches it with the admin credentials; a 404 "not deployed" stores an empty, known list).
export const readSellerBotStrategy = (storage, { faucetConfigured = Boolean(process.env.REACT_APP_FAUCET_URL) } = {}) => {
  const { addresses, allowBuyerBotsOnSellerAuctions, known } = readSellerBotCache(storage);
  return { sellerBotAddresses: addresses, allowBuyerBotsOnSellerAuctions, sellerBotListKnown: known || !faucetConfigured };
};
