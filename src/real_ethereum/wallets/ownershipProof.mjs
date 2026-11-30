import { getAddress, isAddress, verifyMessage } from "ethers";

// Prize-claim proof: the participant signs a fixed EIP-191 (personal_sign) message with the embedded wallet and keeps
// { address, message, signature } as a small JSON file. The lab later checks it against the winning address.
// Only a signature leaves the wallet; the private key is never exported.

const PREFIX = "Renana Lab auction experiment - I own wallet ";
const MESSAGE_PATTERN = /^Renana Lab auction experiment - I own wallet (0x[0-9a-fA-F]{40}) - ([^\r\n]{1,64})$/;
export const DEFAULT_EXPERIMENT_ID = "default";
// Same format as ?exp= (participantId.mjs), so every signed message also passes MESSAGE_PATTERN.
const EXPERIMENT_ID_PATTERN = /^[A-Za-z0-9_.~-]{1,64}$/;
const cleanExperimentId = (value) => {
  const id = String(value ?? "").trim();
  return EXPERIMENT_ID_PATTERN.test(id) ? id : "";
};

// ?exp= when the link had one, otherwise the build's REACT_APP_EXPERIMENT_ID, otherwise "default".
// An invalid value (too long, spaces, line breaks) is ignored instead of producing proofs nobody can verify.
export const resolveExperimentId = (experimentCode, env = process.env) =>
  cleanExperimentId(experimentCode) || cleanExperimentId(env.REACT_APP_EXPERIMENT_ID) || DEFAULT_EXPERIMENT_ID;

export const buildOwnershipMessage = (address, experimentId) => {
  const id = cleanExperimentId(experimentId) || DEFAULT_EXPERIMENT_ID;
  return `${PREFIX}${getAddress(address)} - ${id}`;
};

// `signMessage(message)` is the wallet's EIP-191 signer (the local wallet's signMessage, or personal_sign).
export const createOwnershipProof = async ({ signMessage, address, experimentId }) => {
  if (typeof signMessage !== "function") throw new Error("The wallet cannot sign right now.");
  if (!address) throw new Error("The wallet is not ready yet.");
  const message = buildOwnershipMessage(address, experimentId);
  const signature = await signMessage(message);
  return { address: getAddress(address), message, signature };
};

export const proofFileName = (address) => `wallet-proof-${getAddress(address).slice(2, 10).toLowerCase()}.json`;

// Saves the proof as a JSON file in the browser (Blob + temporary <a download>).
export const downloadProofFile = (proof, { doc = globalThis.document, urlApi = globalThis.URL } = {}) => {
  const blob = new Blob([`${JSON.stringify(proof, null, 2)}\n`], { type: "application/json" });
  const href = urlApi.createObjectURL(blob);
  const link = doc.createElement("a");
  link.href = href;
  link.download = proofFileName(proof.address);
  doc.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => urlApi.revokeObjectURL(href), 0);
};

// Accepts the pasted JSON file, or the pieces typed in by hand. Returns { address, message, signature } or throws.
// Without a message, it is rebuilt from the address and the experiment id (`rebuilt: true`).
export const parseProofInput = ({ json = "", address = "", signature = "", experimentId = "" } = {}) => {
  if (String(json).trim()) {
    let data;
    try { data = JSON.parse(json); } catch { throw new Error("The pasted text is not valid JSON."); }
    if (!data || typeof data !== "object") throw new Error("The pasted JSON is not a proof file.");
    if (typeof data.signature !== "string" || typeof data.message !== "string") throw new Error("The proof needs a message and a signature.");
    return { address: typeof data.address === "string" ? data.address.trim() : "", message: data.message, signature: data.signature.trim() };
  }
  if (!isAddress(String(address).trim())) throw new Error("Enter the participant's wallet address (0x...).");
  if (!String(signature).trim()) throw new Error("Enter the signature.");
  return { address: String(address).trim(), message: buildOwnershipMessage(String(address).trim(), experimentId), signature: String(signature).trim(), rebuilt: true };
};

// Result: { match, reason, recovered, experimentId }. `match` is true only when the signature is valid for the fixed
// message, the message names the winning address, and the signer IS that address. With `expectedExperimentId`,
// a proof signed for another experiment (the pid and wallet persist in the browser) is refused too.
// Note: the file is a bearer proof (fixed message, no nonce): whoever holds it gets a match. Treat it as evidence
// that the holder once had the wallet, and pair it with a fresh signature when the stakes require it.
export const verifyOwnershipProof = ({ proof, winningAddress, expectedExperimentId = "" }) => {
  const fail = (reason, extra = {}) => ({ match: false, reason, recovered: "", experimentId: "", ...extra });
  if (!isAddress(String(winningAddress || "").trim())) return fail("Enter a valid winning address (0x...).");
  const winner = getAddress(String(winningAddress).trim());
  const parsed = MESSAGE_PATTERN.exec(String(proof?.message || ""));
  if (!parsed) return fail("The message is not the experiment's ownership message.");
  const experimentId = parsed[2];
  const expected = String(expectedExperimentId || "").trim();
  if (expected && experimentId !== expected) return fail(`Signed for experiment "${experimentId}", not "${expected}".`, { experimentId });
  let recovered;
  try {
    recovered = verifyMessage(proof.message, proof.signature);
  } catch {
    return fail("The signature is malformed.", { experimentId });
  }
  if (getAddress(parsed[1]) !== recovered) {
    // Typed-in proofs: the message was rebuilt here, so the usual cause is a different experiment id, not a forgery.
    if (proof.rebuilt) return fail(`The signature does not verify for experiment id "${experimentId}". Try the id from the participant's link, or "${DEFAULT_EXPERIMENT_ID}".`, { experimentId });
    return fail("The signature was not made by the wallet named in the message.", { recovered, experimentId });
  }
  if (proof.address && (!isAddress(proof.address) || getAddress(proof.address) !== recovered)) {
    return fail("The address in the file does not match the signer.", { recovered, experimentId });
  }
  if (recovered !== winner) return fail("Signed by a different wallet than the winning address.", { recovered, experimentId });
  return { match: true, reason: "The signature proves control of the winning wallet.", recovered, experimentId };
};
