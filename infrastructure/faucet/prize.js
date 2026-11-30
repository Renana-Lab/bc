"use strict";
// Prize draw: the admin publishes { winnerAddress, drawId }; the participant whose embedded wallet IS that address signs a fixed
// EIP-191 message and sends { name, contact, signature } once. No contract involved.
// The message format must stay byte-identical to src/real_ethereum/wallets/prizeClient.mjs (a faucet test checks both).
const { getAddress, isAddress, verifyMessage } = require("ethers");

const DRAW_ID_PATTERN = /^[A-Za-z0-9_.~-]{1,64}$/;
const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]{130}$/;
const MAX_NAME_CHARS = 100;
const MAX_CONTACT_CHARS = 200;
// Kept long enough for the lab to reach the winner, then removed by DynamoDB TTL.
const CLAIM_TTL_SECONDS = 180 * 24 * 3600;

const prizeClaimMessage = (drawId, winnerAddress) =>
  `Renana Lab auction experiment - prize claim - draw ${drawId} - winner ${getAddress(winnerAddress)}`;

// Returns { winnerAddress, drawId } (checksummed address) or null.
const parsePrize = ({ winnerAddress, drawId } = {}) => {
  if (typeof winnerAddress !== "string" || !isAddress(winnerAddress.trim())) return null;
  if (typeof drawId !== "string" || !DRAW_ID_PATTERN.test(drawId.trim())) return null;
  return { winnerAddress: getAddress(winnerAddress.trim()), drawId: drawId.trim() };
};

// Printable text without control characters (line breaks, tabs, NUL ...).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const cleanText = (value, max) => {
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/\s+/g, " ");
  return text && text.length <= max && !CONTROL.test(text) ? text : null;
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ()./-]{6,30}$/;
const isContact = (text) => EMAIL.test(text) || (PHONE.test(text) && text.replace(/\D/g, "").length >= 6);

// Returns { name, contact, signature } or null.
const parseClaim = ({ name, contact, signature } = {}) => {
  const cleanName = cleanText(name, MAX_NAME_CHARS);
  const cleanContact = cleanText(contact, MAX_CONTACT_CHARS);
  if (!cleanName || !cleanContact || !isContact(cleanContact)) return null;
  if (typeof signature !== "string" || !SIGNATURE_PATTERN.test(signature.trim())) return null;
  return { name: cleanName, contact: cleanContact, signature: signature.trim() };
};

// True only when the signature over the fixed message recovers to the published winner.
const isWinnerSignature = (prize, signature) => {
  try {
    return verifyMessage(prizeClaimMessage(prize.drawId, prize.winnerAddress), signature) === getAddress(prize.winnerAddress);
  } catch {
    return false;
  }
};

module.exports = { prizeClaimMessage, parsePrize, parseClaim, isWinnerSignature, DRAW_ID_PATTERN, MAX_NAME_CHARS, MAX_CONTACT_CHARS, CLAIM_TTL_SECONDS };
