import { Signature, getAddress, getBytes, hexlify, verifyMessage } from "ethers";

// The lottery participation code: a wallet's signature over a fixed message, in compact (EIP-2098) form and base64url.
// Nothing is stored anywhere: the draw script (scripts/lottery) recovers the address from the code and checks on chain
// that it placed a bid. Shared by the browser and the script, so both always build the same message.
// The prefix keeps a code from ever starting with "-", which a spreadsheet would read as a formula.
export const LOTTERY_CODE_PREFIX = "L1-";
export const DRAW_ID_PATTERN = /^[A-Za-z0-9_.~-]{1,64}$/;
const CODE_PATTERN = /^L1-[A-Za-z0-9_-]{86}$/; // 64 signature bytes

export const lotteryMessage = ({ drawId, chainId, factoryAddress }) =>
  `Renana Lab auction experiment - lottery entry - draw ${drawId} - chain ${Number(chainId)} - factory ${getAddress(factoryAddress)}`;

export const encodeLotteryCode = (signature) => {
  const compact = getBytes(Signature.from(signature).compactSerialized);
  return `${LOTTERY_CODE_PREFIX}${btoa(String.fromCharCode(...compact)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
};

// The address that signed `code` for this draw, or null when the text is not a code at all. A made-up code of the right
// shape either gives null or an unrelated address, which then fails the "placed a bid" check.
export const recoverLotteryAddress = (code, context) => {
  const text = String(code ?? "").replace(/\s+/g, "");
  if (!CODE_PATTERN.test(text)) return null;
  try {
    const base64 = `${text.slice(LOTTERY_CODE_PREFIX.length).replace(/-/g, "+").replace(/_/g, "/")}==`;
    const compact = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    return verifyMessage(lotteryMessage(context), Signature.from(hexlify(compact)));
  } catch {
    return null;
  }
};
