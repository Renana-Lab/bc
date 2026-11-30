import React, { useEffect, useState } from "react";
import { fetchPrize, isPrizeWinner, MAX_CONTACT_CHARS, MAX_NAME_CHARS, submitPrizeClaim } from "./prizeClient.mjs";
import { jitteredDelay } from "./faucetFetch.mjs";
import { verifyOwnershipProof } from "./ownershipProof.mjs";

// Prize-draw result for the participant. Reads GET /prize on load; nothing is drawn while the draw is not published
// (including an older faucet that answers 404). A throttled (429) or unreachable faucet is "unknown", never "not published":
// fetchPrize retries it with backoff, and if it is still unknown this asks again every PRIZE_RECHECK_MS (a few times).
//  * This browser's embedded wallet is the winner: "You won!" and a short form. Sending it signs the fixed claim message
//    silently with the embedded wallet and posts the claim; then "Thanks, we will contact you".
//  * Otherwise: "you did not win this time". A saved proof file (from "Prove this wallet is mine", for example made in another
//    browser) can be checked here as a fallback. It only shows the result and asks the winner to contact the lab: the
//    file is a bearer proof, so it never submits a claim.
// Dismissing hides the banner for this draw (a winner's unsent form only until the page is reloaded).

export const PRIZE_RECHECK_MS = 60_000;
export const PRIZE_RECHECKS = 5;
const DISMISSED_KEY = "data-market:prize-dismissed";
const CLAIMED_KEY = "data-market:prize-claimed";
const marker = (prize, address) => `${prize.drawId}:${String(address).toLowerCase()}`;
const readFlag = (key, value) => { try { return window.localStorage.getItem(key) === value; } catch { return false; } };
const writeFlag = (key, value) => { try { window.localStorage.setItem(key, value); } catch { /* ignore */ } };

const bannerStyle = {
  position: "fixed", left: "50%", bottom: 16, transform: "translateX(-50%)", zIndex: 2900, width: "min(520px, calc(100vw - 24px))",
  boxSizing: "border-box", padding: "14px 16px", borderRadius: 10, boxShadow: "0 6px 24px rgba(0,0,0,0.18)",
  background: "#ffffff", color: "#1c2340", font: "0.95rem system-ui, sans-serif", border: "1px solid #c9cfe8",
};
const winStyle = { ...bannerStyle, background: "#f1fbf3", borderColor: "#7cc58b" };
const rowStyle = { display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 };
const closeStyle = { border: "none", background: "transparent", fontSize: "1.2rem", lineHeight: 1, cursor: "pointer", color: "inherit", padding: 0 };
const inputStyle = { width: "100%", boxSizing: "border-box", padding: "7px 9px", margin: "4px 0 8px", border: "1px solid #b8bfd9", borderRadius: 6, font: "inherit" };
const buttonStyle = { padding: "8px 14px", border: "none", borderRadius: 6, background: "#2f6f3e", color: "#fff", font: "inherit", cursor: "pointer" };
const linkStyle = { border: "none", background: "transparent", padding: 0, color: "#3b4aa0", textDecoration: "underline", cursor: "pointer", font: "inherit" };
const smallStyle = { fontSize: "0.85rem", margin: "8px 0 0" };

const MAX_PROOF_BYTES = 20_000; // a proof file is a few hundred bytes
const readFileText = (file) => new Promise((resolve, reject) => {
  if (file.size > MAX_PROOF_BYTES) { reject(new Error("too large")); return; }
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result || ""));
  reader.onerror = () => reject(reader.error || new Error("unreadable"));
  reader.readAsText(file);
});

const ProofFileCheck =({ prize }) => {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState(null); // { match, text }
  const onFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const proof = JSON.parse(await readFileText(file));
      const verdict = verifyOwnershipProof({ proof, winningAddress: prize.winnerAddress });
      setResult(verdict.match
        ? { match: true, text: "This proof file belongs to the winning wallet. Please contact the lab to claim your prize, and keep the file." }
        : { match: false, text: "This proof file does not belong to the winning wallet." });
    } catch {
      setResult({ match: false, text: "This is not a proof file." });
    }
  };
  if (!open) {
    return (
      <p style={smallStyle}>
        <button type="button" style={linkStyle} onClick={() => setOpen(true)} data-testid="prize-proof-open">
          Took part in another browser? Check your saved proof file
        </button>
      </p>
    );
  }
  return (
    <div style={smallStyle}>
      <label>
        Proof file (.json){" "}
        <input type="file" accept="application/json,.json" onChange={onFile} data-testid="prize-proof-file" />
      </label>
      {result ? <p role="status" style={{ margin: "6px 0 0", fontWeight: result.match ? 600 : 400 }} data-testid="prize-proof-result">{result.text}</p> : null}
    </div>
  );
};

const PrizeBanner = ({ wallet, address, faucetUrl, fetchImpl, retry, recheckMs = PRIZE_RECHECK_MS, random = Math.random }) => {
  const [prize, setPrize] = useState(null);
  const [dismissed, setDismissed] = useState(false);
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  const [state, setState] = useState("form"); // form | sending | done
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    let timer = null;
    let rechecks = 0;
    const check = async () => {
      const next = await fetchPrize({ faucetUrl, ...(fetchImpl ? { fetchImpl } : {}), ...(retry ? { retry } : {}) });
      if (cancelled) return;
      if (next.published === null) { // unknown: keep showing nothing, ask again later
        if (rechecks < PRIZE_RECHECKS) {
          rechecks += 1;
          timer = setTimeout(check, jitteredDelay(recheckMs, random));
        }
        return;
      }
      setPrize(next);
    };
    check();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [faucetUrl, fetchImpl, retry, recheckMs, random]);

  if (!prize?.published || !address || dismissed) return null;
  const key = marker(prize, address);
  if (readFlag(DISMISSED_KEY, key)) return null;
  const winner = isPrizeWinner(prize, address);
  const claimed = state === "done" || readFlag(CLAIMED_KEY, key);
  const dismiss = () => {
    if (!winner || claimed) writeFlag(DISMISSED_KEY, key);
    setDismissed(true);
  };
  const close = <button type="button" style={closeStyle} onClick={dismiss} aria-label="Dismiss">&times;</button>;

  if (!winner) {
    return (
      <div style={bannerStyle} role="status" data-testid="prize-banner" data-result="lost">
        <div style={rowStyle}>
          <span>The draw is done, you did not win this time, thanks for taking part.</span>
          {close}
        </div>
        <ProofFileCheck prize={prize} />
      </div>
    );
  }

  if (claimed) {
    return (
      <div style={winStyle} role="status" data-testid="prize-banner" data-result="claimed">
        <div style={rowStyle}><strong>Thanks, we will contact you.</strong>{close}</div>
      </div>
    );
  }

  const submit = async (event) => {
    event.preventDefault();
    if (state === "sending") return;
    setState("sending");
    setError("");
    try {
      await submitPrizeClaim({
        faucetUrl, prize, name: name.trim(), contact: contact.trim(),
        signMessage: (message) => wallet.signMessage(message), ...(fetchImpl ? { fetchImpl } : {}),
      });
      writeFlag(CLAIMED_KEY, key);
      setState("done");
    } catch (err) {
      setError(err?.message || "The claim could not be sent.");
      setState("form");
    }
  };

  return (
    <div style={winStyle} role="region" aria-label="Prize" data-testid="prize-banner" data-result="won">
      <div style={rowStyle}><strong style={{ fontSize: "1.1rem" }}>You won!</strong>{close}</div>
      <p style={{ margin: "6px 0 10px" }}>Leave your name and an email or phone number so the lab can reach you.</p>
      <form onSubmit={submit}>
        <label>Name
          <input style={inputStyle} value={name} onChange={(e) => setName(e.target.value)} maxLength={MAX_NAME_CHARS} required autoComplete="name" data-testid="prize-name" />
        </label>
        <label>Email or phone
          <input style={inputStyle} value={contact} onChange={(e) => setContact(e.target.value)} maxLength={MAX_CONTACT_CHARS} required autoComplete="email" data-testid="prize-contact" />
        </label>
        <button type="submit" style={buttonStyle} disabled={state === "sending" || !name.trim() || !contact.trim()}>
          {state === "sending" ? "Sending..." : "Send"}
        </button>
        {error ? <p role="alert" style={{ ...smallStyle, color: "#a12828" }}>{error}</p> : null}
      </form>
    </div>
  );
};

export default PrizeBanner;
