const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MarketStore } = require('./store');

async function fixture(t, sellerBots = 2) {
  const clock = { now: 1_000_000 };
  const s = new MarketStore(':memory:', () => clock.now, undefined, { sellerBots });
  t.after(() => s.close());
  const admin = await s.createUser({ name: 'Admin', email: 'admin@example.com', role: 'admin' }, null, true);
  const advance = ms => { clock.now += ms; };
  return { s, admin, clock, advance };
}
const item = (extra = {}) => ({ description: 'Weather data\nHourly readings', payload: 'secret rows', minimumBid: 5, durationMinutes: 1, quantity: 2, ...extra });
const configFor = (bots, extra = {}) => ({ enabled: true, presenceMode: 'always', minActiveParticipants: 1, activeWindowMinutes: 5, idleGraceMinutes: 5, allowBuyerBotsOnSellerAuctions: false, bots, ...extra });
const sellerAuctions = s => s.all("SELECT a.* FROM auctions a JOIN users u ON u.id=a.seller_id WHERE u.email LIKE 'seller-bot-%'");

test('state lists every seller bot with its account and hides payloads', async t => {
  const { s, admin } = await fixture(t);
  const state = s.sellerBotsState(admin.id);
  assert.equal(state.version, 0);
  assert.deepEqual(state.config.bots.map(b => b.id), ['bot-1', 'bot-2']);
  assert.equal(state.config.bots[0].identifier, 'seller-bot-1@bots.invalid');
  s.saveSellerBots({ version: 0, ...configFor([{ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 30, items: [item()] }]) }, admin.id);
  const saved = s.sellerBotsState(admin.id);
  assert.equal(saved.version, 1);
  const stored = saved.config.bots.find(b => b.id === 'bot-1').items[0];
  assert.equal(stored.payload, undefined);
  assert.equal(stored.payloadBytes, 11);
  assert.equal(stored.created, 0);
  // A seller-bot account cannot sign in.
  assert.throws(() => s.identifierLogin('seller-bot-1@bots.invalid'), /unavailable/);
});

test('saving from an old version is refused, and an empty payload keeps the stored one', async t => {
  const { s, admin } = await fixture(t);
  s.saveSellerBots({ version: 0, ...configFor([{ id: 'bot-1', running: false, items: [item()] }]) }, admin.id);
  assert.throws(() => s.saveSellerBots({ version: 0, ...configFor([]) }, admin.id), err => err.status === 409);
  const slot = s.sellerBotsState(admin.id).config.bots[0].items[0].slot;
  s.saveSellerBots({ version: 1, ...configFor([{ id: 'bot-1', running: false, items: [item({ slot, payload: '' })] }]) }, admin.id);
  assert.equal(s.sellerConfig().config.bots[0].items[0].payload, 'secret rows');
  assert.throws(() => s.saveSellerBots({ version: 2, ...configFor([{ id: 'bot-9', items: [] }]) }, admin.id), /unknown bot/);
  assert.throws(() => s.saveSellerBots({ version: 2, ...configFor([{ id: 'bot-1', items: [item({ description: '12345' })] }]) }, admin.id), /description/);
});

test('bots create up to quantity, respect spacing and max open, and finalize their auctions', async t => {
  const { s, admin, advance } = await fixture(t);
  s.saveSellerBots({ version: 0, ...configFor([{ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 30, items: [item()] }]) }, admin.id);
  assert.equal(s.runSellerBots(true).created, 1);
  assert.equal(s.runSellerBots(true).created, 0, 'max open');
  advance(61_000); // auction ended; spacing passed
  assert.equal(s.runSellerBots(true).created, 1);
  assert.equal(sellerAuctions(s).filter(a => a.finalized_at).length, 1, 'ended auction finalized');
  advance(61_000);
  assert.equal(s.runSellerBots(true).reason, 'nothing_to_do');
  assert.equal(sellerAuctions(s).length, 2);
  assert.equal(s.sellerBotsState(admin.id).config.bots[0].items[0].created, 2);
  // Reset progress starts counting again.
  const slot = s.sellerBotsState(admin.id).config.bots[0].items[0].slot;
  s.saveSellerBots({ version: 1, ...configFor([{ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 30, items: [item({ slot, payload: '', resetProgress: true })] }]) }, admin.id);
  assert.equal(s.sellerBotsState(admin.id).config.bots[0].items[0].created, 0);
  assert.equal(s.runSellerBots(true).created, 1);
});

test('presence: only with participants, and stop all stops creating', async t => {
  const { s, admin, advance } = await fixture(t);
  s.saveSellerBots({ version: 0, ...configFor([{ id: 'bot-1', running: true, maxConcurrentOpen: 5, spacingSeconds: 30, items: [item({ quantity: 5 })] }], { presenceMode: 'sweep' }) }, admin.id);
  let run = s.runSellerBots(true);
  assert.equal(run.presence, 'idle');
  assert.equal(run.created, 0);
  s.identifierLogin('participant-1');
  run = s.runSellerBots(true);
  assert.equal(run.presence, 'active');
  assert.equal(run.created, 1);
  assert.equal(s.sellerBotsState(admin.id).presence.count, 1);
  s.stopAllSellerBots(admin.id);
  advance(31_000);
  assert.equal(s.runSellerBots(true).reason, 'disabled');
  assert.equal(s.sellerConfig().config.enabled, false);
});

test('buyer bots skip seller-bot auctions unless allowed', async t => {
  const { s, admin } = await fixture(t);
  const buyer = await s.createUser({ name: 'Buyer', email: 'buyer@bots.invalid', role: 'bot' }, admin.id);
  s.botSettings(buyer.id, { running: true, enabled: true }, admin.id);
  s.saveSellerBots({ version: 0, ...configFor([{ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 30, items: [item()] }]) }, admin.id);
  s.runSellerBots(true);
  assert.equal(s.runBots(true).sent, 0);
  const current = s.sellerConfig();
  s.saveSellerBots({ version: current.version, ...configFor([{ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 30, items: [item({ slot: 1, payload: '' })] }], { allowBuyerBotsOnSellerAuctions: true }) }, admin.id);
  assert.equal(s.runBots(true).sent, 1);
});

test('a bot whose account is disabled is paused after three failures', async t => {
  const { s, admin } = await fixture(t);
  s.saveSellerBots({ version: 0, ...configFor([{ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 30, items: [item()] }]) }, admin.id);
  const account = s.one("SELECT id FROM users WHERE email='seller-bot-1@bots.invalid'");
  s.disable(account.id, true, admin.id);
  for (let i = 0; i < 3; i += 1) s.runSellerBots(true);
  const bot = s.sellerBotsState(admin.id).config.bots[0];
  assert.equal(bot.running, false);
  assert.equal(bot.lastError, 'account_disabled');
});

test('no seller bots configured: routes report not deployed', async t => {
  const { s, admin } = await fixture(t, 0);
  assert.throws(() => s.sellerBotsState(admin.id), err => err.status === 404);
  assert.equal(s.runSellerBots(true), null);
});

test('a soft-deleted seller-bot auction no longer counts as open', async t => {
  const { s, admin, advance } = await fixture(t);
  s.saveSellerBots({ version: 0, ...configFor([{ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 30, items: [item({ durationMinutes: 30 })] }]) }, admin.id);
  assert.equal(s.runSellerBots(true).created, 1);
  advance(31_000);
  assert.equal(s.runSellerBots(true).created, 0, 'max open');
  s.deleteAuction(sellerAuctions(s)[0].id, 'test', admin.id);
  assert.equal(s.sellerBotsState(admin.id).config.bots[0].openAuctions, 0);
  assert.equal(s.runSellerBots(true).created, 1);
  assert.equal(s.sellerBotsState(admin.id).config.bots[0].items[0].created, 2);
});
