import { useState } from "react";
import { Alert, Box, Button, TextField, Typography } from "@mui/material";
import AdminCard, { adminPrimaryButtonSx } from "./AdminCard";
import { parseProofInput, verifyOwnershipProof } from "../../real_ethereum/wallets/ownershipProof.mjs";

// Checks a participant's "Prove this wallet is mine" file (or address + signature) against the winning address.
// Runs entirely in the browser with ethers.verifyMessage: nothing is sent anywhere.
const VerifyPrizeClaimCard = () => {
  const [json, setJson] = useState("");
  const [address, setAddress] = useState("");
  const [signature, setSignature] = useState("");
  const [experimentId, setExperimentId] = useState("");
  const [winningAddress, setWinningAddress] = useState("");
  const [expectedExperimentId, setExpectedExperimentId] = useState("");
  const [result, setResult] = useState(null);

  const usingJson = Boolean(json.trim());
  const verify = (event) => {
    event.preventDefault();
    try {
      const proof = parseProofInput({ json, address, signature, experimentId });
      setResult(verifyOwnershipProof({ proof, winningAddress, expectedExperimentId: usingJson ? expectedExperimentId : "" }));
    } catch (error) {
      setResult({ match: false, reason: error.message, recovered: "" });
    }
  };

  return (
    <AdminCard title="Verify prize claim">
      <Box component="form" onSubmit={verify} sx={{ display: "grid", gap: 1.5, mt: 1 }} data-testid="verify-prize-claim">
        <Typography variant="body2" color="text.secondary">
          Paste the participant&apos;s proof file (JSON), or enter their address and signature. Checked locally; nothing is sent.
        </Typography>
        <Typography variant="body2" color="text.secondary">
          The file is a bearer proof: anyone holding a copy gets a match. Confirm the claimant another way too (for example,
          ask them to sign again from the same browser) before paying out.
        </Typography>
        <TextField label="Proof file (JSON)" multiline minRows={3} value={json} onChange={(e) => setJson(e.target.value)}
          inputProps={{ "data-testid": "proof-json", spellCheck: false }} size="small" />
        <Typography variant="caption" color="text.secondary">or</Typography>
        <TextField label="Participant address" value={address} inputProps={{ "data-testid": "manual-address" }} onChange={(e) => setAddress(e.target.value)} size="small" disabled={usingJson} />
        <TextField label="Signature" value={signature} inputProps={{ "data-testid": "manual-signature" }} onChange={(e) => setSignature(e.target.value)} size="small" disabled={usingJson} />
        <TextField label="Experiment id (blank = default)" value={experimentId} inputProps={{ "data-testid": "manual-experiment" }} onChange={(e) => setExperimentId(e.target.value)} size="small" disabled={usingJson} />
        <TextField label="Expected experiment id (optional, JSON only)" value={expectedExperimentId} onChange={(e) => setExpectedExperimentId(e.target.value)}
          size="small" disabled={!usingJson} inputProps={{ "data-testid": "expected-experiment" }} />
        <TextField label="Winning address" required value={winningAddress} onChange={(e) => setWinningAddress(e.target.value)} size="small"
          inputProps={{ "data-testid": "winning-address" }} />
        <Box>
          <Button type="submit" variant="contained" sx={adminPrimaryButtonSx}>Verify</Button>
        </Box>
        {result ? (
          <Alert severity={result.match ? "success" : "error"} data-testid="verify-result">
            <strong>{result.match ? "Match" : "No match"}</strong>: {result.reason}
            {result.recovered ? <><br />Signer: {result.recovered}</> : null}
            {result.experimentId ? <><br />Experiment: {result.experimentId}</> : null}
          </Alert>
        ) : null}
      </Box>
    </AdminCard>
  );
};

export default VerifyPrizeClaimCard;
