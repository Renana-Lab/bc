import { hexlify, toUtf8Bytes } from "ethers";
import { getEthereumProvider } from "../ethereumProvider";
import { getActiveFactoryAddress } from "../marketConfig";
import { readOnlyBatchCall, readOnlyCall } from "../readOnly";
import { getTargetNetwork } from "../sapphireNetworks";
import { DRAW_ID_PATTERN, encodeLotteryCode, lotteryMessage, recoverLotteryAddress } from "./lotteryCode.mjs";

// Browser side of the lottery: the two build settings, the "this browser's account has bid" marker and the code itself.
export const FORM_CODE_PLACEHOLDER = /\{code\}|%7Bcode%7D/i;

// null (lottery card hidden) unless both settings are present and usable.
export const getLotteryConfig = () => {
  // Written as `process.env.X` so Vite's `define` and CRA both replace them in the browser build.
  const formUrl = String(process.env.REACT_APP_LOTTERY_FORM_URL || "").trim();
  const drawId = String(process.env.REACT_APP_LOTTERY_DRAW_ID || "").trim();
  if (!/^https:\/\//i.test(formUrl) || !FORM_CODE_PLACEHOLDER.test(formUrl) || !DRAW_ID_PATTERN.test(drawId)) return null;
  return { formUrl, drawId };
};

export const lotteryFormLink = (formUrl, code) => formUrl.replace(FORM_CODE_PLACEHOLDER, encodeURIComponent(code));

// The marker only decides whether the card is offered; the draw checks the bid on chain. It is written even while the
// lottery is not configured, so people who bid earlier still find their code once it is switched on.
export const bidKey = (address) =>
  `data-market:has-bid:${getTargetNetwork().chainId}:${String(getActiveFactoryAddress()).toLowerCase()}:${String(address).toLowerCase()}`;

export const rememberBid = (address) => {
  try { window.localStorage.setItem(bidKey(address), "1"); } catch { /* storage unavailable: never fail a placed bid */ }
};

export const hasBid = (address) => {
  try { return Boolean(address) && window.localStorage.getItem(bidKey(address)) === "1"; } catch { return false; }
};

const CHUNK = 15;
const READ_OPTIONS = { preferInjected: false, allowInjectedFallback: true };

// Asks the chain whether this account bid on any auction of the factory (approvers(address)), newest first. For when the
// marker is missing: a bid made before this build, or cleared site data. true = it did (and the marker is written),
// false = every auction answered no, null = unknown (some read failed). Never throws.
export const checkBidOnChain = async (address) => {
  try {
    const options = { ...READ_OPTIONS, factoryAddress: getActiveFactoryAddress() };
    const campaigns = [...(await readOnlyCall(({ factory }) => factory.methods.getDeployedCampaigns(), undefined, options))].reverse();
    let unknown = false;
    for (let start = 0; start < campaigns.length; start += CHUNK) {
      const slice = campaigns.slice(start, start + CHUNK);
      let results;
      try {
        results = await readOnlyBatchCall(({ campaign }) => slice.map((item) => campaign(item).methods.approvers(address)), undefined, options);
      } catch {
        unknown = true;
        continue;
      }
      if (results.some((result) => result.status === "fulfilled" && result.value === true)) {
        rememberBid(address);
        return true;
      }
      if (results.some((result) => result.status !== "fulfilled")) unknown = true;
    }
    return unknown ? null : false;
  } catch {
    return null;
  }
};

// Pages ask on every visit, so keep the answer until the next reload: a browser that never bid would otherwise re-read
// every auction each time. A bid made here writes the marker, which is read first. Unknown answers are asked again.
const checks = new Map();
export const checkBidOnChainOnce = (address) => {
  const key = bidKey(address);
  if (!checks.has(key)) {
    checks.set(key, checkBidOnChain(address).then((result) => {
      if (result === null) checks.delete(key);
      return result;
    }));
  }
  return checks.get(key);
};
export const forgetBidChecks = () => checks.clear();

export const createLotteryCode = async ({ address, drawId, provider = getEthereumProvider() }) => {
  const context = { drawId, chainId: getTargetNetwork().chainId, factoryAddress: getActiveFactoryAddress() };
  const signature = await provider.request({
    method: "personal_sign",
    params: [hexlify(toUtf8Bytes(lotteryMessage(context))), address],
  });
  const code = encodeLotteryCode(signature);
  // A code signed by another account (switched in the meantime) must not be shown for this one.
  if (String(recoverLotteryAddress(code, context)).toLowerCase() !== String(address).toLowerCase()) {
    throw new Error("The account changed.");
  }
  return code;
};
