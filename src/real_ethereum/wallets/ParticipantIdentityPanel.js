import React, { useEffect, useState } from "react";
import { buildPersonalLink } from "./participantId.mjs";
import { createOwnershipProof, downloadProofFile, resolveExperimentId } from "./ownershipProof.mjs";
import styles from "./WalletModePanel.module.scss";

// Small participant-facing corner panel for the invisible wallet:
//  * "Copy my personal link": reopens the same participant id (hence the same wallet) on another device.
//  * "Prove this wallet is mine": signs a fixed message and downloads { address, message, signature }.
// Right after the first faucet claim it opens by itself and suggests saving the proof file. Never exports the key.
// Invisible-mode copy rule: no address, balance, gas or funds wording until the participant asks for the proof;
// the only "wallet" wording is the requested "Prove this wallet is mine" label.

const OFFERED_KEY = "data-market:ownership-proof-offered";
const offeredFor = (address) => {
  try { return (window.localStorage.getItem(OFFERED_KEY) || "").toLowerCase() === address.toLowerCase(); } catch { return false; }
};
const markOffered = (address) => { try { window.localStorage.setItem(OFFERED_KEY, address.toLowerCase()); } catch { /* ignore */ } };

const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
};

const ParticipantIdentityPanel = ({ wallet, address, pid, experimentCode = "", offerProof = false }) => {
  const [open, setOpen] = useState(false);
  const [backupOffer, setBackupOffer] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [manualLink, setManualLink] = useState("");
  const [proof, setProof] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (offerProof && address && !offeredFor(address)) {
      setBackupOffer(true);
      setOpen(true);
    }
  }, [offerProof, address]);

  const link = buildPersonalLink({ origin: window.location.origin, pid, experimentCode });

  const copyLink = async () => {
    setError("");
    setManualLink("");
    if (await copyText(link)) setNotice("Your personal link was copied. Keep it private: it opens your wallet.");
    else { setNotice(""); setManualLink(link); } // clipboard blocked: show it for manual copying
  };

  const prove = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await createOwnershipProof({
        signMessage: (message) => wallet.signMessage(message),
        address,
        experimentId: resolveExperimentId(experimentCode),
      });
      setProof(next);
      downloadProofFile(next);
      markOffered(address);
      setBackupOffer(false);
      setNotice("Proof file saved. Keep it: you may need it to claim a prize.");
    } catch (err) {
      setError(err?.message || "Could not create the proof.");
    } finally {
      setBusy(false);
    }
  };

  const dismissOffer = () => { markOffered(address); setBackupOffer(false); };

  if (!open) {
    return (
      <button type="button" className={`${styles.button} ${styles.secondary} ${styles.identityToggle}`}
        onClick={() => setOpen(true)} data-testid="identity-open">
        My study link
      </button>
    );
  }

  return (
    <div className={`${styles.panel} ${styles.identityPanel}`} data-testid="participant-identity">
      <div className={styles.header}>
        <h2 className={styles.title}>Your study identity</h2>
        <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={() => setOpen(false)}>Hide</button>
      </div>
      {backupOffer ? (
        <p className={styles.tip} data-testid="proof-offer">
          Save this file, you may need it to claim a prize.{" "}
          <button type="button" className={styles.linkButton} onClick={dismissOffer}>Not now</button>
        </p>
      ) : null}
      <div className={styles.identityActions}>
        {pid ? <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={copyLink}>Copy my personal link</button> : null}
        <button type="button" className={styles.button} onClick={prove} disabled={busy}>
          {busy ? "Signing..." : backupOffer ? "Save proof file" : "Prove this wallet is mine"}
        </button>
      </div>
      {manualLink ? (
        <input className={styles.input} readOnly value={manualLink} aria-label="Your personal link" onFocus={(event) => event.target.select()} />
      ) : null}
      {proof ? (
        <pre className={styles.proof} data-testid="ownership-proof">{JSON.stringify(proof, null, 2)}</pre>
      ) : null}
      {notice ? <p className={styles.notice} role="status">{notice}</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </div>
  );
};

export default ParticipantIdentityPanel;
