import React, { useCallback, useEffect, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { createLotteryCode, getLotteryConfig, lotteryFormLink } from "../real_ethereum/wallets/lotteryEntry";
import { isInvisibleWalletMode } from "../real_ethereum/wallets/walletMode.mjs";

// The participant's lottery code with a pre-filled form link and a Copy button. Draws nothing unless the lottery build
// settings are set. With the built-in (invisible) account the code appears by itself; an external wallet would show a
// signing prompt, so there it waits for a click.
// Never place this inside the bid <form>: its buttons are not part of bidding.
const LotteryCard = ({ address }) => {
  const config = getLotteryConfig();
  const drawId = config?.drawId;
  const [result, setResult] = useState({ key: "", code: "", failed: false });
  const [copied, setCopied] = useState(false);
  const key = `${drawId}:${address}`;
  const { code, failed } = result.key === key ? result : { code: "", failed: false };

  const generate = useCallback(async () => {
    setResult({ key, code: "", failed: false });
    try {
      setResult({ key, code: await createLotteryCode({ address, drawId }), failed: false });
    } catch {
      setResult({ key, code: "", failed: true });
    }
  }, [address, drawId, key]);

  const automatic = isInvisibleWalletMode();
  useEffect(() => {
    setCopied(false);
    if (drawId && address && automatic) generate();
  }, [drawId, address, automatic, generate]);

  if (!config || !address) return null;

  const copy = async (event) => {
    const field = event.currentTarget.closest("[data-testid='lottery-card']")?.querySelector("textarea");
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      field?.select(); // no clipboard access: leave the code selected for a manual copy
    }
  };

  return (
    <Box data-testid="lottery-card" sx={{ mt: 2, p: 2, border: "1px solid #002884", borderRadius: "1rem", display: "grid", gap: 1.5, textAlign: "left" }}>
      <Typography component="h2" sx={{ color: "#002884", fontSize: "1.2rem", fontWeight: 600 }}>Prize lottery</Typography>
      <Typography variant="body2">
        You placed a bid, so you can enter the prize lottery. Open the entry form, or copy this code into it.
        One entry per person. Do not share your code.
      </Typography>
      {code ? (
        <>
          <TextField multiline fullWidth size="small" value={code} inputProps={{ readOnly: true, "aria-label": "Lottery code", style: { fontFamily: "monospace", wordBreak: "break-all" } }} />
          <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap" }}>
            <Button type="button" variant="contained" href={lotteryFormLink(config.formUrl, code)} target="_blank" rel="noopener noreferrer">Open the lottery form</Button>
            <Button type="button" variant="outlined" onClick={copy}>{copied ? "Copied" : "Copy code"}</Button>
          </Box>
        </>
      ) : failed ? (
        <Box sx={{ display: "flex", gap: 1, alignItems: "center", flexWrap: "wrap" }}>
          <Typography variant="body2" color="error" role="alert">The code could not be created.</Typography>
          <Button type="button" variant="outlined" onClick={generate}>Try again</Button>
        </Box>
      ) : automatic || result.key === key ? (
        <Typography variant="body2" role="status">Preparing your code...</Typography>
      ) : (
        <Box><Button type="button" variant="outlined" onClick={generate}>Show my lottery code</Button></Box>
      )}
    </Box>
  );
};

export default LotteryCard;
