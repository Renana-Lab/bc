import React, { useCallback, useEffect, useRef, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { bidKey, checkBidOnChain, checkBidOnChainOnce, createLotteryCode, getLotteryConfig, hasBid, lotteryFormLink } from "../real_ethereum/wallets/lotteryEntry";
import { isInvisibleWalletMode } from "../real_ethereum/wallets/walletMode.mjs";

// Whether to offer the lottery to this account: the browser's marker, or failing that the chain itself. Reads nothing
// while the lottery is off. An unknown answer offers nothing. `canCheckChain={false}` holds the chain reads back;
// `cached` reuses an earlier answer of this page load instead of reading every auction again.
export const useHasBid = (address, { canCheckChain = true, cached = false } = {}) => {
  const enabled = Boolean(getLotteryConfig()) && isInvisibleWalletMode();
  const scope = bidKey(address); // chain, factory and account: an answer for one says nothing about another
  const marked = hasBid(address);
  const [confirmed, setConfirmed] = useState("");
  useEffect(() => {
    if (!enabled || !address || marked || !canCheckChain) return undefined;
    let active = true;
    const check = cached ? checkBidOnChainOnce : checkBidOnChain;
    check(address).then((result) => { if (active && result === true) setConfirmed(scope); });
    return () => { active = false; };
  }, [enabled, address, scope, marked, canCheckChain, cached]);
  return enabled && Boolean(address) && (marked || confirmed === scope);
};

// Signs this account's code for the draw. Empty `drawId` or `address` signs nothing.
export const useLotteryCode = (address, drawId) => {
  const [result, setResult] = useState({ key: "", code: "", failed: false });
  const key = `${drawId}:${bidKey(address)}`; // the signed message depends on the factory too
  const { code, failed } = result.key === key ? result : { code: "", failed: false };

  const generate = useCallback(async () => {
    setResult({ key, code: "", failed: false });
    // A slower, older request must not replace the one asked for since.
    const finish = (next) => setResult((current) => (current.key === key ? { key, ...next } : current));
    try {
      finish({ code: await createLotteryCode({ address, drawId }), failed: false });
    } catch {
      finish({ code: "", failed: true });
    }
  }, [address, drawId, key]);

  useEffect(() => {
    if (drawId && address) generate();
  }, [drawId, address, generate]);

  return { code, failed, generate };
};

// The participant's lottery code with a pre-filled form link and a Copy button. Draws nothing unless the lottery build
// settings are set, and only with the built-in (invisible) account, which signs without a prompt. Right after a bid
// (`afterBid`) the form button leads; on the Account page the code does. `bidNumber` changes with each confirmed bid.
// Never place this inside the bid <form>: its buttons are not part of bidding.
const LotteryCard = ({ address, afterBid = false, bidNumber = 0 }) => {
  const config = getLotteryConfig();
  const drawId = config && isInvisibleWalletMode() ? config.drawId : "";
  const { code, failed, generate } = useLotteryCode(address, drawId);
  const [copied, setCopied] = useState(false);
  const cardRef = useRef(null);
  const visible = Boolean(drawId && address);

  useEffect(() => { setCopied(false); }, [drawId, address]);

  // After a bid the card is added below the bid button, off screen on a phone: bring it into view, again once the code
  // has made it taller, and again on the next bid.
  useEffect(() => {
    if (afterBid && visible) cardRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [afterBid, visible, code, bidNumber]);

  if (!visible) return null;

  const copy = async (event) => {
    const field = event.currentTarget.closest("[data-testid='lottery-card']")?.querySelector("textarea");
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      field?.select(); // no clipboard access: leave the code selected for a manual copy
    }
  };

  const formButton = code && (
    <Button type="button" variant="contained" size={afterBid ? "large" : "medium"} fullWidth={afterBid}
      href={lotteryFormLink(config.formUrl, code)} target="_blank" rel="noopener noreferrer">
      Open the lottery form
    </Button>
  );
  const codeField = code && (
    <TextField multiline fullWidth size="small" value={code} inputProps={{ readOnly: true, "aria-label": "Lottery code", style: { fontFamily: "monospace", wordBreak: "break-all" } }} />
  );
  const copyButton = code && (
    <Button type="button" variant={afterBid ? "text" : "outlined"} onClick={copy}>{copied ? "Copied" : "Copy code"}</Button>
  );

  return (
    <Box ref={cardRef} data-testid="lottery-card" sx={{ mt: 2, p: 2, backgroundColor: "#fff", border: afterBid ? "2px solid #002884" : "1px solid #002884", borderRadius: "1rem", display: "grid", gap: 1.5, textAlign: "left" }}>
      <Typography component="h2" sx={{ color: "#002884", fontSize: afterBid ? "1.4rem" : "1.2rem", fontWeight: 600 }}>
        {afterBid ? "Enter the lottery now" : "Prize lottery"}
      </Typography>
      <Typography variant="body2">
        {afterBid
          ? "Your bid qualifies you for the prize lottery. The form opens with your code already filled in."
          : "You placed a bid, so you can enter the prize lottery. Open the entry form, or copy this code into it."}
        {" "}One entry per person. Do not share your code.
      </Typography>
      {code ? (
        afterBid ? (
          <>
            {formButton}
            <Typography variant="body2" color="text.secondary">Or copy the code into the form yourself:</Typography>
            {codeField}
            <Box>{copyButton}</Box>
          </>
        ) : (
          <>
            {codeField}
            <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap" }}>{formButton}{copyButton}</Box>
          </>
        )
      ) : failed ? (
        <Box sx={{ display: "flex", gap: 1, alignItems: "center", flexWrap: "wrap" }}>
          <Typography variant="body2" color="error" role="alert">The code could not be created.</Typography>
          <Button type="button" variant="outlined" onClick={generate}>Try again</Button>
        </Box>
      ) : (
        <Typography variant="body2" role="status">Preparing your code...</Typography>
      )}
    </Box>
  );
};

export default LotteryCard;
