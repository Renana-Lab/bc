import { getAddress, isAddress } from "ethers";
import { adminAuthFailure, adminAuthHeaders, adminBodyAuth } from "./adminAuthHeaders.mjs";
import { faucetReadUrl, fetchWithRetry, isRetryableStatus } from "./faucetFetch.mjs";

// Browser client for the faucet's prize-draw endpoints (infrastructure/faucet/prize.js).
// The claim message must stay byte-identical to the faucet's prizeClaimMessage (scripts/faucet/prize.test.mjs checks it).
// The name and contact are signed too (normalised: trimmed, inner whitespace collapsed), exactly as the faucet rebuilds them.
export const normalizeText = (value) => String(value ?? "").trim().replace(/\s+/g, " ");
export const prizeClaimMessage = (drawId, winnerAddress, name, contact) =>
  `Renana Lab auction experiment - prize claim - draw ${drawId} - winner ${getAddress(winnerAddress)} - name ${normalizeText(name)} - contact ${normalizeText(contact)}`;

export const MAX_NAME_CHARS = 100;
export const MAX_CONTACT_CHARS = 200;
const NOT_PUBLISHED = Object.freeze({ published: false, drawId: null, winnerAddress: null });
// published: null = unknown (throttled, unreachable or a server error): show nothing yet and ask again later.
export const PRIZE_UNKNOWN = Object.freeze({ published: null, drawId: null, winnerAddress: null });
const baseUrl = (faucetUrl) => String(faucetUrl || "").replace(/\/+$/, "");
const readJson = async (response) => (await response.json().catch(() => null)) ?? {};
const defaultFetch = (...args) => fetch(...args);

// GET /prize. Never throws.
//  * { published: true, ... }  a well-formed published draw.
//  * NOT_PUBLISHED             the faucet says so, or answers 404 (a faucet deployed before this feature), or a malformed body.
//  * PRIZE_UNKNOWN             429 (the signing Lambda's concurrency limit), network errors and 5xx after the retries in
//                              faucetFetch.mjs: nothing is known, so nothing may be shown as a result.
export const fetchPrize = async ({ faucetUrl, fetchImpl = defaultFetch, retry }) => {
  if (!faucetUrl) return NOT_PUBLISHED;
  try {
    const response = await fetchWithRetry(fetchImpl, `${faucetReadUrl(faucetUrl)}/prize`, { method: "GET" }, retry);
    if (response.status === 404) return NOT_PUBLISHED;
    if (isRetryableStatus(response.status) || response.status >= 500) return PRIZE_UNKNOWN;
    if (!response.ok) return NOT_PUBLISHED;
    const body = await readJson(response);
    if (body.published !== true || typeof body.drawId !== "string" || !body.drawId || !isAddress(String(body.winnerAddress || ""))) return NOT_PUBLISHED;
    return { published: true, drawId: body.drawId, winnerAddress: getAddress(body.winnerAddress) };
  } catch {
    return PRIZE_UNKNOWN;
  }
};

export const isPrizeWinner = (prize, address) => {
  if (!prize?.published || !isAddress(String(address || ""))) return false;
  return getAddress(address) === getAddress(prize.winnerAddress);
};

const CLAIM_ERRORS = {
  bad_request: "Check your name and enter a valid email address or phone number (no special invisible characters).",
  not_winner: "This browser's wallet is not the winning wallet.",
  not_published: "The draw result is no longer published. Please contact the lab.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
};

// POST /prize/claim. Signs the fixed message with `signMessage` (the embedded wallet, no prompt) and sends it with the
// details. Resolves "claimed", or "already_claimed" when the claim was recorded before; otherwise throws a user-ready Error.
export const submitPrizeClaim = async ({ faucetUrl, prize, name: rawName, contact: rawContact, signMessage, fetchImpl = defaultFetch }) => {
  const name = normalizeText(rawName);
  const contact = normalizeText(rawContact);
  const signature = await signMessage(prizeClaimMessage(prize.drawId, prize.winnerAddress, name, contact));
  let response;
  try {
    response = await fetchImpl(`${baseUrl(faucetUrl)}/prize/claim`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, contact, signature }),
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection and try again.");
  }
  const body = await readJson(response);
  if (response.status === 200 && body.status === "claimed") return "claimed";
  if (response.status === 409) return "already_claimed";
  throw new Error(CLAIM_ERRORS[body.error] || "The claim could not be sent. Try again, or contact the lab.");
};

// ---- admin ----
const adminError = (response, fallback, proof) => {
  const denied = adminAuthFailure(response, { proof });
  if (denied) return Object.assign(new Error(denied.message), { code: denied.code });
  if (response.status === 404) return Object.assign(new Error("This faucet does not support the prize draw yet. Redeploy it."), { code: "not_supported" });
  if (response.status === 400) return Object.assign(new Error("Enter a valid winner address (0x...) and a draw id (letters, digits, . _ ~ -, up to 64)."), { code: "bad_request" });
  return Object.assign(new Error(fallback), { code: "failed" });
};

// POST /admin/prize { winnerAddress, drawId } or { clear: true } -> { published, drawId, winnerAddress }
export const setAdminPrize = async ({ faucetUrl, password, proof, winnerAddress, drawId, clear = false, fetchImpl = defaultFetch }) => {
  const payload = clear ? { clear: true } : { winnerAddress, drawId };
  const response = await fetchImpl(`${baseUrl(faucetUrl)}/admin/prize`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(proof ? adminAuthHeaders({ proof }) : {}) },
    body: JSON.stringify({ ...payload, ...adminBodyAuth({ proof, password }) }),
  });
  const body = await readJson(response);
  if (response.status === 200 && typeof body.published === "boolean") return body;
  throw adminError(response, "The prize could not be saved. Try again.", proof);
};

// GET /admin/prize/claim[?drawId&address] -> { published, drawId, winnerAddress, claim: { name, contact, claimedAt, address, drawId } | null }
// Without drawId/address: the claim of the published draw. With both: that draw's claim, also after a clear or replace.
export const fetchAdminPrizeClaim = async ({ faucetUrl, password, proof, drawId, address, fetchImpl = defaultFetch }) => {
  const query = drawId || address ? `?${new URLSearchParams({ drawId: drawId || "", address: address || "" })}` : "";
  const response = await fetchImpl(`${baseUrl(faucetUrl)}/admin/prize/claim${query}`, { method: "GET", headers: adminAuthHeaders({ proof, password }) });
  const body = await readJson(response);
  if (response.status === 200 && typeof body.published === "boolean") return body;
  throw adminError(response, "The prize claim could not be read.", proof);
};
