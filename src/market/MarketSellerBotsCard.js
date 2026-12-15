// Seller bots (Admin Zone, account-based marketplace): the same card and controls as the Sapphire seller bots
// in the blockchain version, for sellers that run inside the marketplace service (scripts/market/sellerBots.js).
// They create auctions only while participants are on the site. This card only edits the configuration and shows progress.
// Payloads are write-only: the server returns byte lengths, and an empty payload field means "keep the stored one".
// Differences from the blockchain card: no wallet/password step (the admin session is enough), and no gas, so no minimum
// balance; "Balance" is the seller account's marketplace budget (its sales).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Button, Checkbox, Chip, FormControlLabel, MenuItem, Switch, TextField, Typography } from '@mui/material';
import RefreshIcon from '@mui/icons-material/Refresh';
import { auctionTextChars as textChars, cleanTitle, emptyItem, itemTextError, keepStopsMadeElsewhere, presenceLabel, toDraft, toPayload, toSingleLine, utf8Length } from './sellerBotsDraft';
import { marketApi } from './api';

export const DESCRIPTION_MAX_CHARS = 300;
export const PAYLOAD_MAX_BYTES = 2000;
const primaryButtonSx = { backgroundColor: '#103090', borderRadius: '20px', textTransform: 'none', '&:hover': { backgroundColor: '#0c2470' } };
const refreshButtonSx = { borderRadius: '20px', borderColor: '#103090', color: '#103090', textTransform: 'none' };
const PlainCard = ({ title, children }) => <Box><Typography variant="h6">{title}</Typography>{children}</Box>;
const mono = { fontFamily: 'monospace', fontSize: 12, wordBreak: 'break-all' };
const numberField = (value, set, label, width = 120, extra = {}) => (
  <TextField size="small" label={label} value={value} onChange={(e) => set(e.target.value)} inputProps={{ 'aria-label': label }} sx={{ width }} {...extra} />
);

// `AdminCard` is the Admin Zone's collapsible card (passed in by BackendApp).
export default function MarketSellerBotsCard({ api = marketApi, AdminCard = PlainCard, defaultOpen = false, refreshMs = 30_000 }) {
  const [state, setState] = useState(null); // last server answer { version, config, presence, lastRunAt }
  const [draft, setDraft] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState(null); // { version } after a 409: the admin decides whether to discard or overwrite
  const [baseVersion, setBaseVersion] = useState(0);
  const [baseConfig, setBaseConfig] = useState(null);
  const [message, setMessage] = useState('');
  const [notDeployed, setNotDeployed] = useState(false);
  const [busy, setBusy] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const busyRef = useRef(false);

  const adopt = useCallback((body, { keepDraft = false } = {}) => {
    setState(body);
    if (!keepDraft) { setDraft(toDraft(body.config)); setDirty(false); setBaseVersion(body.version); setBaseConfig(body.config); setConflict(null); }
  }, []);
  const run = async (action) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setMessage('');
    try { await action(); }
    catch (error) {
      if (error?.status === 404) { setNotDeployed(true); setMessage(''); } else setMessage(error?.message || 'Request failed.');
    } finally { busyRef.current = false; setBusy(false); }
  };
  const fetchState = () => api('/admin/seller-bots');
  const load = () => run(async () => {
    const body = await fetchState();
    setNotDeployed(false);
    adopt(body, { keepDraft: dirtyRef.current });
    if (dirtyRef.current) setMessage('Showing live progress. Your unsaved edits are kept.');
  });
  const save = () => run(async () => {
    try {
      await api('/admin/seller-bots', { ...toPayload(draft), version: baseVersion });
    } catch (error) {
      if (error?.status !== 409) throw error;
      // Someone else (another admin, or a bot paused after errors) saved first: show the live state next to the edits.
      const fresh = await fetchState();
      adopt(fresh, { keepDraft: true });
      setConflict({ version: fresh.version });
      throw error;
    }
    adopt(await fetchState());
    setMessage('Saved.');
  });
  const discard = () => {
    if (state) { setDraft(toDraft(state.config)); setDirty(false); setBaseVersion(state.version); setBaseConfig(state.config); setConflict(null); setMessage(''); }
  };
  const overwrite = () => {
    if (!conflict) return;
    const live = state?.config;
    const { draft: rebased, kept } = keepStopsMadeElsewhere(draft, baseConfig, live);
    setDraft(rebased);
    setBaseVersion(state?.version ?? conflict.version);
    setBaseConfig(live);
    setConflict(null);
    setMessage(kept.length
      ? `Your edits will replace the stored configuration when you save. Stopped elsewhere and kept off: ${kept.join(', ')}. Switch them on again only if you mean to.`
      : 'Your edits will replace the stored configuration when you save.');
  };
  const stopAll = () => {
    if (!window.confirm('Stop all seller bots now? No new auctions are created until you switch them on again.')) return;
    run(async () => {
      await api('/admin/seller-bots/stop-all', {});
      adopt(await fetchState());
      setMessage('Seller bots are stopped.');
    });
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!state || notDeployed) return undefined;
    const id = window.setInterval(() => { if (!document.hidden && !busyRef.current) load(); }, refreshMs);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, notDeployed, refreshMs]);

  const edit = (mutate) => { setDraft((current) => { const next = JSON.parse(JSON.stringify(current)); mutate(next); return next; }); setDirty(true); };
  const editBot = (index, mutate) => edit((next) => mutate(next.bots[index]));
  const progressOf = (id, slot) => state?.config?.bots?.find((bot) => bot.id === id)?.items?.find((item) => item.slot === slot);
  const botView = (id) => state?.config?.bots?.find((bot) => bot.id === id) || {};
  const presence = state?.presence;
  const textInvalid = Boolean(draft?.bots?.some((bot) => bot.items.some((item) => itemTextError(item, DESCRIPTION_MAX_CHARS, textChars))));
  const canAct = !busy;

  return (
    <div data-testid="seller-bots-card">
      <AdminCard title="Seller bots" defaultOpen={defaultOpen} action={<Button size="small" variant="outlined" startIcon={<RefreshIcon />} onClick={load} disabled={busy} sx={refreshButtonSx}>{busy ? 'Loading...' : 'Refresh'}</Button>}>
        <Typography variant="body2" color="text.secondary">
          Server-side sellers that create auctions only while participants are on the site. They run inside the marketplace service; this tab does not need to stay open.
        </Typography>
        {notDeployed ? <Typography role="status" sx={{ mt: 1 }} data-testid="seller-not-deployed">Seller bots are not deployed yet.</Typography> : null}
        {message ? <Typography role="status" variant="body2" sx={{ mt: 1 }} data-testid="seller-message">{message}</Typography> : null}
        {!state && !notDeployed && !message ? <Typography variant="body2" sx={{ mt: 1 }}>Loading seller bots...</Typography> : null}

        {draft && !notDeployed ? (
          <Box sx={{ mt: 2 }}>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }}>
              <FormControlLabel control={<Switch checked={draft.enabled === true} onChange={(e) => edit((next) => { next.enabled = e.target.checked; })} inputProps={{ 'aria-label': 'Seller bots enabled' }} />} label="Seller bots enabled" />
              <Button size="small" color="error" variant="outlined" onClick={stopAll} disabled={!canAct}>Stop all</Button>
              <Chip size="small" data-testid="presence-chip" color={presence?.state === 'active' ? 'success' : presence?.state === 'idle' ? 'default' : 'warning'} label={presenceLabel(presence)} />
              {state?.lastRunAt ? <Typography variant="caption" color="text.secondary">Last run {new Date(state.lastRunAt).toLocaleTimeString()}</Typography> : <Typography variant="caption" color="text.secondary">No run yet</Typography>}
            </Box>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, alignItems: 'center', mt: 1 }}>
              <TextField select size="small" label="Presence" value={draft.presenceMode} onChange={(e) => edit((next) => { next.presenceMode = e.target.value; })} sx={{ width: 200 }} inputProps={{ 'aria-label': 'Presence mode' }}>
                <MenuItem value="sweep">Only with participants</MenuItem>
                <MenuItem value="always">Always (testing)</MenuItem>
              </TextField>
              {numberField(draft.minActiveParticipants, (v) => edit((next) => { next.minActiveParticipants = v; }), 'Min participants')}
              {numberField(draft.activeWindowMinutes, (v) => edit((next) => { next.activeWindowMinutes = v; }), 'Window (min)')}
              {numberField(draft.idleGraceMinutes, (v) => edit((next) => { next.idleGraceMinutes = v; }), 'Idle grace (min)')}
              <FormControlLabel control={<Checkbox checked={draft.allowBuyerBotsOnSellerAuctions === true} onChange={(e) => edit((next) => { next.allowBuyerBotsOnSellerAuctions = e.target.checked; })} inputProps={{ 'aria-label': 'Allow buyer bots on seller auctions' }} />} label="Allow buyer bots on seller-bot auctions" />
            </Box>

            {draft.bots.map((bot, botIndex) => {
              const view = botView(bot.id);
              return (
                <Box key={bot.id} sx={{ mt: 2, p: 1.5, border: '1px solid #d9deea', borderRadius: 2 }} data-testid={`seller-bot-${bot.id}`}>
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }}>
                    <Typography variant="subtitle2">{bot.id}</Typography>
                    <FormControlLabel control={<Switch size="small" checked={bot.running === true} onChange={(e) => editBot(botIndex, (b) => { b.running = e.target.checked; })} inputProps={{ 'aria-label': `${bot.id} running` }} />} label="Running" />
                    <Typography variant="body2" data-testid={`balance-${bot.id}`}>
                      Balance: <strong>{view.balance === null || view.balance === undefined ? '—' : `${view.balance} budget`}</strong>
                    </Typography>
                    {view.disabled ? <Chip size="small" color="warning" label="Account disabled" data-testid={`disabled-${bot.id}`} /> : null}
                    <Typography variant="body2" color="text.secondary">Open auctions: {view.openAuctions ?? 0}</Typography>
                  </Box>
                  {view.identifier ? <Typography sx={mono}>{view.identifier}</Typography> : null}
                  {view.lastError ? <Typography variant="body2" color="error" data-testid={`last-error-${bot.id}`}>Last error: {view.lastError}{bot.running ? '' : ' (paused)'}</Typography> : null}
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mt: 1 }}>
                    {numberField(bot.spacingSeconds, (v) => editBot(botIndex, (b) => { b.spacingSeconds = v; }), 'Spacing (s)', 110)}
                    {numberField(bot.maxConcurrentOpen, (v) => editBot(botIndex, (b) => { b.maxConcurrentOpen = v; }), 'Max open', 100)}
                  </Box>
                  {bot.items.map((item, itemIndex) => {
                    const progress = item.slot ? progressOf(bot.id, item.slot) : null;
                    const descChars = textChars(item.title, item.details);
                    const typedBytes = utf8Length(item.payload);
                    const storedBytes = item.payloadBytes || 0;
                    return (
                      <Box key={item.slot ?? `new-${itemIndex}`} sx={{ mt: 1.5, pl: 1.5, borderLeft: '3px solid #103090' }} data-testid={`item-${bot.id}-${itemIndex}`}>
                        <TextField size="small" fullWidth label="Title" value={item.title} onChange={(e) => editBot(botIndex, (b) => { b.items[itemIndex].title = toSingleLine(e.target.value); })}
                          inputProps={{ 'aria-label': `Title ${bot.id} ${itemIndex + 1}` }} error={!cleanTitle(item.title) || descChars > DESCRIPTION_MAX_CHARS}
                          helperText={cleanTitle(item.title) ? undefined : 'Required'} />
                        <TextField size="small" fullWidth multiline label="Description (optional)" value={item.details} onChange={(e) => editBot(botIndex, (b) => { b.items[itemIndex].details = e.target.value; })}
                          sx={{ mt: 1 }} inputProps={{ 'aria-label': `Description ${bot.id} ${itemIndex + 1}` }} error={descChars > DESCRIPTION_MAX_CHARS}
                          helperText={<span data-testid={`desc-bytes-${bot.id}-${itemIndex}`}>{descChars} / {DESCRIPTION_MAX_CHARS} characters (title + description)</span>} />
                        <TextField size="small" fullWidth multiline label="Data for sale (write-only)" value={item.payload} onChange={(e) => editBot(botIndex, (b) => { b.items[itemIndex].payload = e.target.value; })}
                          placeholder={storedBytes ? `Stored: ${storedBytes} bytes. Leave empty to keep.` : 'Required for a new item'} sx={{ mt: 1 }}
                          inputProps={{ 'aria-label': `Payload ${bot.id} ${itemIndex + 1}` }} error={typedBytes > PAYLOAD_MAX_BYTES}
                          helperText={<span data-testid={`payload-bytes-${bot.id}-${itemIndex}`}>{typedBytes ? `${typedBytes} / ${PAYLOAD_MAX_BYTES} bytes` : storedBytes ? `Stored: ${storedBytes} bytes. Leave empty to keep.` : `0 / ${PAYLOAD_MAX_BYTES} bytes`}</span>} />
                        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', mt: 1 }}>
                          {numberField(item.minimumBid, (v) => editBot(botIndex, (b) => { b.items[itemIndex].minimumBid = v; }), 'Minimum bid', 120)}
                          {numberField(item.durationMinutes, (v) => editBot(botIndex, (b) => { b.items[itemIndex].durationMinutes = v; }), 'Minutes', 90)}
                          {numberField(item.quantity, (v) => editBot(botIndex, (b) => { b.items[itemIndex].quantity = v; }), 'Quantity', 90)}
                          <Typography variant="body2" data-testid={`progress-${bot.id}-${itemIndex}`}>{progress ? `${progress.created} / ${progress.quantity} created` : 'not saved yet'}</Typography>
                          {item.slot ? <FormControlLabel control={<Checkbox size="small" checked={item.resetProgress === true} onChange={(e) => editBot(botIndex, (b) => { b.items[itemIndex].resetProgress = e.target.checked; })} inputProps={{ 'aria-label': `Reset progress ${bot.id} ${itemIndex + 1}` }} />} label="Reset progress on save" /> : null}
                          <Button size="small" onClick={() => editBot(botIndex, (b) => { b.items.splice(itemIndex, 1); })}>Remove</Button>
                        </Box>
                      </Box>
                    );
                  })}
                  <Button size="small" sx={{ mt: 1 }} onClick={() => editBot(botIndex, (b) => { b.items.push(emptyItem()); })}>Add item</Button>
                </Box>
              );
            })}
            <Box sx={{ display: 'flex', gap: 1, mt: 2, alignItems: 'center' }}>
              <Button variant="contained" sx={primaryButtonSx} onClick={save} disabled={!canAct || !dirty || textInvalid}>Save</Button>
              {dirty ? <Typography variant="caption" color="text.secondary">Unsaved changes</Typography> : null}
              {dirty ? <Button size="small" onClick={discard} disabled={busy}>Discard changes</Button> : null}
            </Box>
            {conflict ? (
              <Box sx={{ mt: 1, p: 1, border: '1px solid #e0b252', borderRadius: 1 }} data-testid="seller-conflict">
                <Typography variant="body2">The configuration was changed elsewhere (another admin, or a bot was paused after errors). The status above is live.</Typography>
                <Box sx={{ display: 'flex', gap: 1, mt: 1 }}>
                  <Button size="small" variant="outlined" onClick={discard} disabled={busy}>Discard my edits</Button>
                  <Button size="small" variant="outlined" color="warning" onClick={overwrite} disabled={busy}>Keep my edits (overwrite on Save)</Button>
                </Box>
              </Box>
            ) : null}
          </Box>
        ) : null}
      </AdminCard>
    </div>
  );
}
