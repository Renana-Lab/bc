import React from "react";
import { Link } from "react-router-dom";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { getLotteryConfig, lotteryFormLink } from "../real_ethereum/wallets/lotteryEntry";
import { useHasBid, useLotteryCode } from "./LotteryCard";

const Banner = ({ address }) => {
  const { formUrl, drawId } = getLotteryConfig();
  const { code, failed, generate } = useLotteryCode(address, drawId);

  return (
    <Box data-testid="lottery-banner" component="section" aria-label="Prize lottery"
      sx={{ width: "100%", boxSizing: "border-box", mb: 2, p: 1.5, border: "2px solid #002884", borderRadius: "1rem", backgroundColor: "#fff",
        display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: 1.5, textAlign: "center" }}>
      <Typography sx={{ color: "#002884", fontWeight: 600 }}>You placed a bid, so you can enter the prize lottery</Typography>
      {code ? (
        <Button variant="contained" href={lotteryFormLink(formUrl, code)} target="_blank" rel="noopener noreferrer">
          Open the lottery form
        </Button>
      ) : failed ? (
        <Button type="button" variant="outlined" onClick={generate}>Try again</Button>
      ) : (
        <Button type="button" variant="contained" disabled>Preparing your code...</Button>
      )}
      <Link to="/account">See your code on the Account page</Link>
    </Box>
  );
};

// A reminder for participants who already bid (same check as the Account page). Draws nothing for anyone else, or while
// the lottery is off; the page never waits for it.
const LotteryBanner = ({ address, canCheckChain }) => {
  const eligible = useHasBid(address, { canCheckChain, cached: true });
  return eligible ? <Banner address={address} /> : null;
};

export default LotteryBanner;
