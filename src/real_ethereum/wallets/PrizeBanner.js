import React, { useEffect, useRef, useState } from "react";
import { fetchPrize, isPrizeWinner, MAX_CONTACT_CHARS, MAX_NAME_CHARS, submitPrizeClaim } from "./prizeClient.mjs";
import { jitteredDelay } from "./faucetFetch.mjs";
import styles from "./PrizeBanner.module.scss";

// Prize-draw result for the participant. Reads GET /prize on load; nothing is drawn while the draw is not published
// (including an older faucet that answers 404). A throttled (429) or unreachable faucet is "unknown", never "not published":
// fetchPrize retries it with backoff, and if it is still unknown this asks again every PRIZE_RECHECK_MS (a few times).
//  * This browser's embedded wallet is the winner: "You won!" and a short form. Sending it signs the fixed claim message
//    silently with the embedded wallet and posts the claim, which the faucet verifies and shows in the admin's prize draw
//    card; then "Thanks, we will contact you". Until it is sent the form can be minimized to a small "You won! Claim
//    prize" button that reopens it (the typed values are kept), so it never has to cover a phone screen.
//  * Otherwise: "you did not win this time".
// Dismissing hides the banner for this draw. The banner never grows past the viewport: it scrolls inside instead.

export const PRIZE_RECHECK_MS = 60_000;
export const PRIZE_RECHECKS = 5;
const DISMISSED_KEY = "data-market:prize-dismissed";
const CLAIMED_KEY = "data-market:prize-claimed";
const marker = (prize, address) => `${prize.drawId}:${String(address).toLowerCase()}`;
const readFlag = (key, value) => { try { return window.localStorage.getItem(key) === value; } catch { return false; } };
const writeFlag = (key, value) => { try { window.localStorage.setItem(key, value); } catch { /* ignore */ } };

const PrizeBanner = ({ wallet, address, faucetUrl, fetchImpl, retry, recheckMs = PRIZE_RECHECK_MS, random = Math.random }) => {
  const [prize, setPrize] = useState(null);
  const [dismissed, setDismissed] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  const [state, setState] = useState("form"); // form | sending | done
  const [error, setError] = useState("");
  const toggled = useRef(false); // move focus only after the participant minimized/reopened, never on first render
  const reopenRef = useRef(null);
  const regionRef = useRef(null);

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

  useEffect(() => {
    if (!toggled.current) return;
    toggled.current = false;
    (minimized ? reopenRef : regionRef).current?.focus();
  }, [minimized]);

  if (!prize?.published || !address || dismissed) return null;
  const key = marker(prize, address);
  if (readFlag(DISMISSED_KEY, key)) return null;
  const winner = isPrizeWinner(prize, address);
  const claimed = state === "done" || readFlag(CLAIMED_KEY, key);
  const dismiss = () => {
    writeFlag(DISMISSED_KEY, key);
    setDismissed(true);
  };
  const close = <button type="button" className={styles.iconButton} onClick={dismiss} aria-label="Dismiss">&times;</button>;

  if (!winner) {
    return (
      <div className={styles.banner} role="status" data-testid="prize-banner" data-result="lost">
        <div className={styles.row}>
          <span>The draw is done, you did not win this time, thanks for taking part.</span>
          {close}
        </div>
      </div>
    );
  }

  if (claimed) {
    return (
      <div className={`${styles.banner} ${styles.win}`} role="status" data-testid="prize-banner" data-result="claimed">
        <div className={styles.row}><strong>Thanks, we will contact you.</strong>{close}</div>
      </div>
    );
  }

  const setMinimizedByUser = (value) => { toggled.current = true; setMinimized(value); };

  if (minimized) {
    return (
      <button type="button" ref={reopenRef} className={styles.reopen} onClick={() => setMinimizedByUser(false)}
        aria-expanded="false" data-testid="prize-reopen" data-error={error ? "true" : undefined}>
        {error ? "You won! Claim prize (not sent yet)" : "You won! Claim prize"}
      </button>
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
    <div className={`${styles.banner} ${styles.win}`} role="region" aria-label="Prize" data-testid="prize-banner" data-result="won"
      ref={regionRef} tabIndex={-1}>
      <div className={styles.row}>
        <strong className={styles.title}>You won!</strong>
        <button type="button" className={styles.iconButton} onClick={() => setMinimizedByUser(true)}
          disabled={state === "sending"} aria-label="Minimize" data-testid="prize-minimize">
          &minus;
        </button>
      </div>
      <p className={styles.intro}>Leave your name and an email or phone number so the lab can reach you.</p>
      <form onSubmit={submit}>
        <label className={styles.label}>Name
          <input className={styles.input} value={name} onChange={(e) => setName(e.target.value)} maxLength={MAX_NAME_CHARS} required autoComplete="name" data-testid="prize-name" />
        </label>
        <label className={styles.label}>Email or phone
          <input className={styles.input} value={contact} onChange={(e) => setContact(e.target.value)} maxLength={MAX_CONTACT_CHARS} required autoComplete="email" data-testid="prize-contact" />
        </label>
        <button type="submit" className={styles.submit} disabled={state === "sending" || !name.trim() || !contact.trim()}>
          {state === "sending" ? "Sending..." : "Send"}
        </button>
        {error ? <p role="alert" className={styles.error}>{error}</p> : null}
      </form>
    </div>
  );
};

export default PrizeBanner;
