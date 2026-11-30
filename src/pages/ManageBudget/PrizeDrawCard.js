// Prize draw: publish (or clear) the winning wallet address and draw id on the faucet, see whether it is published, and
// see the winner's claim (name, contact, time) once it arrives. The signed-in admin wallet authorises the calls; only
// without a usable wallet proof is the faucet admin password asked for (once per session, faucetSessionPassword.js).
// The contact details are shown here only; they are never logged or kept in the browser.
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Box, Button, Chip, TextField, Typography } from "@mui/material";
import AdminCard, { AdminRefreshButton, adminPrimaryButtonSx } from "./AdminCard";
import { useFaucetSessionPassword } from "./faucetSessionPassword";
import { fetchAdminPrizeClaim, fetchPrize, setAdminPrize } from "../../real_ethereum/wallets/prizeClient.mjs";

export const CLAIM_POLL_MS = 30_000;
const defaultApi = { fetchPrize, fetchAdminPrizeClaim, setAdminPrize };
const when = (seconds) => { try { return new Date(seconds * 1000).toLocaleString(); } catch { return ""; } };
const mono = { fontFamily: "monospace", fontSize: 13, wordBreak: "break-all" };

export const PrizeDrawCardBody = ({ faucetUrl = process.env.REACT_APP_FAUCET_URL, api: apiOverride, pollMs = CLAIM_POLL_MS }) => {
  const apiRef = useRef({ ...defaultApi, ...apiOverride });
  const api = apiRef.current;
  const session = useFaucetSessionPassword();
  const [prize, setPrize] = useState(null); // public { published, drawId, winnerAddress }
  const [claimData, setClaimData] = useState(null); // admin answer, null until loaded
  const [winnerAddress, setWinnerAddress] = useState("");
  const [drawId, setDrawId] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState({ text: "", error: false });

  const loadPublic = useCallback(async () => setPrize(await api.fetchPrize({ faucetUrl })), [api, faucetUrl]);
  useEffect(() => { loadPublic(); }, [loadPublic]);

  const run = async (typed, action, success = "") => {
    if (busy) return;
    setBusy(true);
    setNotice({ text: "", error: false });
    try {
      await session.run(typed, action);
      setPassword("");
      if (success) setNotice({ text: success, error: false });
    } catch (error) {
      setNotice({ text: error?.message || "Request failed.", error: true });
    } finally {
      setBusy(false);
    }
  };
  const applyAdmin = (result) => {
    setClaimData(result);
    setPrize({ published: result.published, drawId: result.drawId, winnerAddress: result.winnerAddress });
  };
  const loadClaim = (typed = password) => run(typed, async (auth) => applyAdmin(await api.fetchAdminPrizeClaim({ faucetUrl, ...auth })));
  const publish = (event) => {
    event.preventDefault();
    run(password, async (auth) => {
      const next = await api.setAdminPrize({ faucetUrl, ...auth, winnerAddress: winnerAddress.trim(), drawId: drawId.trim() });
      setPrize(next);
      setWinnerAddress("");
      setDrawId("");
      applyAdmin(await api.fetchAdminPrizeClaim({ faucetUrl, ...auth }));
    }, "Winner published.");
  };
  const clear = () => run(password, async (auth) => {
    setPrize(await api.setAdminPrize({ faucetUrl, ...auth, clear: true }));
    setClaimData(null);
  }, "Winner cleared.");

  // With a credential, the claim loads by itself and is checked again every pollMs until it arrives. These background
  // checks are silent: they never clear a notice or show an error (the "Check claim" button does).
  const pollRef = useRef(null);
  pollRef.current = () => session.run("", (auth) => api.fetchAdminPrizeClaim({ faucetUrl, ...auth })).then(applyAdmin, () => {});
  const waiting = session.hasCredential && Boolean(prize?.published) && !claimData?.claim;
  useEffect(() => {
    if (!waiting) return undefined;
    pollRef.current();
    const id = window.setInterval(() => { if (!document.hidden) pollRef.current(); }, pollMs);
    return () => window.clearInterval(id);
  }, [waiting, pollMs]);

  if (!faucetUrl) return <Typography variant="body2" color="text.secondary">REACT_APP_FAUCET_URL is not set.</Typography>;
  const claim = claimData?.claim;
  return (
    <Box sx={{ display: "grid", gap: 1.5, mt: 1 }} data-testid="prize-draw-card">
      <Box sx={{ display: "flex", gap: 1, alignItems: "center", flexWrap: "wrap" }}>
        <Chip size="small" color={prize?.published ? "success" : "default"} label={prize?.published ? "Published" : "Not published"} data-testid="prize-status" />
        {prize?.published ? <Typography variant="body2">Draw <strong>{prize.drawId}</strong>, winner <span style={mono}>{prize.winnerAddress}</span></Typography> : null}
      </Box>
      <Typography variant="body2" color="text.secondary">
        Participants see the result the next time they load the page. The winner signs a claim with their browser wallet and leaves a name and an email or phone number.
        A faucet deployed before this feature answers 404, which participants treat as &quot;not published&quot;.
      </Typography>
      {session.hasCredential ? null : (
        <TextField size="small" type="password" autoComplete="new-password" label="Faucet admin password" value={password}
          onChange={(e) => setPassword(e.target.value)} inputProps={{ "aria-label": "Prize admin password" }} />
      )}
      <Box component="form" onSubmit={publish} sx={{ display: "grid", gap: 1.5 }}>
        <TextField size="small" label="Winner address (0x...)" value={winnerAddress} onChange={(e) => setWinnerAddress(e.target.value)}
          inputProps={{ "data-testid": "prize-winner-input", spellCheck: false }} />
        <TextField size="small" label="Draw id" value={drawId} onChange={(e) => setDrawId(e.target.value)}
          inputProps={{ "data-testid": "prize-draw-input", maxLength: 64 }} helperText="Letters, digits, . _ ~ - (up to 64). Use a new id for each draw." />
        <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap" }}>
          <Button type="submit" variant="contained" sx={adminPrimaryButtonSx} disabled={busy || !winnerAddress.trim() || !drawId.trim() || (!session.hasCredential && !password)}>
            {prize?.published ? "Replace winner" : "Publish winner"}
          </Button>
          <Button variant="outlined" color="error" onClick={clear} disabled={busy || !prize?.published || (!session.hasCredential && !password)}>Clear winner</Button>
          <AdminRefreshButton label="Check claim" loading={busy} onClick={() => { loadPublic(); loadClaim(); }} />
        </Box>
      </Box>
      {notice.text ? <Alert severity={notice.error ? "error" : "success"} role={notice.error ? "alert" : "status"}>{notice.text}</Alert> : null}
      {claim ? (
        <Alert severity="success" data-testid="prize-claim">
          <strong>Claim received</strong>
          <br />Name: {claim.name}
          <br />Contact: {claim.contact}
          <br />Time: {when(claim.claimedAt)}
        </Alert>
      ) : prize?.published && claimData ? (
        <Typography variant="body2" color="text.secondary" data-testid="prize-no-claim">No claim yet.</Typography>
      ) : null}
    </Box>
  );
};

const PrizeDrawCard = (props) => (
  <AdminCard title="Prize draw" unmountOnExit>
    <PrizeDrawCardBody {...props} />
  </AdminCard>
);

export default PrizeDrawCard;
