// Seller bots for the account-based marketplace: the server-side counterpart of the Sapphire seller bots
// (infrastructure/faucet/sellerConfig.js + sellerJob.js), with the same configuration, admin controls and rules:
//  * Bots create auctions only while participants are on the site (presence "sweep"), or always (testing).
//  * Per bot: running switch, spacing between creations, maximum open auctions, a list of items (title/description,
//    write-only data for sale, minimum bid, minutes, quantity). Items are used round-robin; each item creates at most
//    `quantity` auctions until its progress is reset.
//  * "Seller bots enabled" and "Stop all" stop CREATING only. Ended auctions of seller bots are always finalized.
//  * After three failed creations in a row a bot is switched off with its last error (the admin switches it on again).
//  * Buyer bots skip seller-bot auctions unless "Allow buyer bots on seller-bot auctions" is set.
// Everything runs inside the marketplace service (SQLite transactions), so there is no lease, no key and no gas.
// The configuration is versioned: a save made from an older version is refused (409), like the Sapphire card.

const LIMITS = {
  descriptionChars: 300, payloadBytes: 2000, minimumBid: 1_000_000_000, durationMinutes: 30, quantity: 50,
  minSpacingSeconds: 30, maxConcurrentOpen: 5, maxBots: 10, maxItemsPerBot: 20,
};
const BOT_ID = /^bot-[0-9]{1,2}$/;
const PRESENCE_MODES = ['sweep', 'always'];
const MAX_ERRORS = 3;
const RUN_EVERY_MS = 5000;

const defaultConfig = () => ({
  enabled: false, presenceMode: 'sweep', minActiveParticipants: 1, activeWindowMinutes: 5, idleGraceMinutes: 5,
  allowBuyerBotsOnSellerAuctions: false, nextSlot: 1, bots: [],
});
const emptyBot = id => ({ id, running: false, maxConcurrentOpen: 1, spacingSeconds: 60, items: [] });
const bytes = text => Buffer.byteLength(String(text ?? ''), 'utf8');
const isInt = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
let MarketError = Error;
let check = () => {};
const invalid = field => new MarketError(`Invalid seller bot setting: ${field}`, 400);
const parse = (text, fallback) => { try { const value = JSON.parse(text); return value && typeof value === 'object' ? value : fallback; } catch { return fallback; } };
const botEmail = id => `seller-${id}@bots.invalid`;
const botName = id => `Seller bot ${id.slice(4)}`;

// Validates the admin's full configuration against the stored one and returns the configuration to store.
// Payloads are write-only: an empty payload on an existing item keeps the stored one.
function validateConfig(input, stored, knownBotIds) {
  if (!input || typeof input !== 'object') throw invalid('config');
  const base = stored || defaultConfig();
  const out = {
    enabled: input.enabled === true,
    presenceMode: input.presenceMode ?? base.presenceMode,
    minActiveParticipants: input.minActiveParticipants ?? base.minActiveParticipants,
    activeWindowMinutes: input.activeWindowMinutes ?? base.activeWindowMinutes,
    idleGraceMinutes: input.idleGraceMinutes ?? base.idleGraceMinutes,
    allowBuyerBotsOnSellerAuctions: input.allowBuyerBotsOnSellerAuctions === true,
    nextSlot: base.nextSlot || 1,
    bots: [],
  };
  if (!PRESENCE_MODES.includes(out.presenceMode)) throw invalid('presenceMode');
  if (!isInt(out.minActiveParticipants, 1, 1000)) throw invalid('minActiveParticipants');
  if (!isInt(out.activeWindowMinutes, 1, 60)) throw invalid('activeWindowMinutes');
  if (!isInt(out.idleGraceMinutes, 0, 120)) throw invalid('idleGraceMinutes');
  if (!Array.isArray(input.bots) || input.bots.length > LIMITS.maxBots) throw invalid('bots');
  const storedBots = new Map((base.bots || []).map(bot => [bot.id, bot]));
  const seen = new Set();
  for (const bot of input.bots) {
    if (!bot || typeof bot.id !== 'string' || !BOT_ID.test(bot.id) || seen.has(bot.id)) throw invalid('bot id');
    if (!knownBotIds.includes(bot.id)) throw invalid('unknown bot');
    seen.add(bot.id);
    const before = storedBots.get(bot.id);
    const running = bot.running === true;
    const next = { id: bot.id, running, maxConcurrentOpen: bot.maxConcurrentOpen ?? 1, spacingSeconds: bot.spacingSeconds ?? 60, items: [] };
    if (!isInt(next.maxConcurrentOpen, 1, LIMITS.maxConcurrentOpen)) throw invalid('maxConcurrentOpen');
    if (!isInt(next.spacingSeconds, LIMITS.minSpacingSeconds, 86400)) throw invalid('spacingSeconds');
    // A paused bot stays paused (with its error) until the admin switches it on again.
    if (!running && before?.lastError) next.lastError = before.lastError;
    if (!Array.isArray(bot.items) || bot.items.length > LIMITS.maxItemsPerBot) throw invalid('items');
    const storedItems = new Map((before?.items || []).map(item => [item.slot, item]));
    const usedSlots = new Set();
    for (const item of bot.items) {
      if (!item || typeof item !== 'object') throw invalid('item');
      const old = Number.isInteger(item.slot) ? storedItems.get(item.slot) : undefined;
      if (Number.isInteger(item.slot) && !old) throw invalid('unknown slot');
      if (old && usedSlots.has(old.slot)) throw invalid('duplicate slot');
      const description = typeof item.description === 'string' ? item.description.trim() : '';
      const payload = typeof item.payload === 'string' && item.payload !== '' ? item.payload : old?.payload;
      // The public text is "title\ndescription": the title must not be empty and, as for every auction, the text needs words.
      if (!description || !description.split('\n')[0].trim() || description.length > LIMITS.descriptionChars || !/\p{L}/u.test(description)) throw invalid('description');
      if (typeof payload !== 'string' || !payload.trim() || bytes(payload) > LIMITS.payloadBytes) throw invalid('payload');
      if (!isInt(item.minimumBid, 1, LIMITS.minimumBid)) throw invalid('minimumBid');
      if (!isInt(item.durationMinutes, 1, LIMITS.durationMinutes)) throw invalid('durationMinutes');
      if (!isInt(item.quantity, 1, LIMITS.quantity)) throw invalid('quantity');
      let slot = old?.slot;
      // seqBase is the item's progress generation: "Reset progress" starts a new one, so `created` counts from zero again.
      let seqBase = old?.seqBase || 0;
      if (!old) { slot = out.nextSlot; out.nextSlot += 1; } else if (item.resetProgress === true) seqBase += 1;
      usedSlots.add(slot);
      next.items.push({ slot, description, payload, minimumBid: item.minimumBid, durationMinutes: item.durationMinutes, quantity: item.quantity, seqBase });
    }
    out.bots.push(next);
  }
  return out;
}

// Adds the seller-bot tables and methods to MarketStore.
function installSellerBots(Store, errors) {
  ({ MarketError, check } = errors);
  Object.assign(Store.prototype, {
    initSellerBots(count) {
      this.sellerBotCount = Math.max(0, Math.min(LIMITS.maxBots, Number.isInteger(count) ? count : 3));
      this.sellerLastRunAt = 0;
      this.db.exec(`CREATE TABLE IF NOT EXISTS seller_bot_config (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS seller_bot_progress (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS seller_bot_auctions (auction_id TEXT PRIMARY KEY REFERENCES auctions(id), bot_id TEXT NOT NULL, slot INTEGER NOT NULL, seq_base INTEGER NOT NULL, seq INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(bot_id,slot,seq_base,seq));`);
    },
    sellerBotIds() {
      return Array.from({ length: this.sellerBotCount }, (_, index) => `bot-${index + 1}`);
    },
    sellerBotsDeployed() {
      return this.sellerBotCount > 0;
    },
    sellerConfig() {
      const row = this.one('SELECT data,version FROM seller_bot_config WHERE id=1');
      return row ? { config: parse(row.data, defaultConfig()), version: row.version } : { config: defaultConfig(), version: 0 };
    },
    putSellerConfig(config, expectedVersion) {
      const current = this.sellerConfig().version;
      if (current !== expectedVersion) return false;
      this.run('INSERT INTO seller_bot_config(id,data,version) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,version=excluded.version', JSON.stringify(config), expectedVersion + 1);
      return true;
    },
    sellerProgress() {
      const row = this.one('SELECT data FROM seller_bot_progress WHERE id=1');
      const progress = row ? parse(row.data, {}) : {};
      progress.bots = progress.bots || {};
      return progress;
    },
    putSellerProgress(progress) {
      this.run('INSERT INTO seller_bot_progress(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data', JSON.stringify(progress));
    },
    // One marketplace account per seller bot (role "bot", no sign-in, not a buyer bot). Created on first use.
    sellerBotAccounts() {
      const accounts = {};
      for (const id of this.sellerBotIds()) {
        let user = this.one('SELECT id,email,budget,disabled FROM users WHERE email=?', botEmail(id));
        if (!user) {
          const { randomUUID, randomBytes } = require('node:crypto');
          const userId = randomUUID();
          this.run('INSERT INTO users(id,name,email,password,role,budget,created_at) VALUES(?,?,?,?,?,0,?)', userId, botName(id), botEmail(id), `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`, 'bot', this.now());
          this.event('account-created', 'system', { id: userId, name: botName(id), role: 'bot', source: 'seller-bot' });
          user = this.one('SELECT id,email,budget,disabled FROM users WHERE id=?', userId);
        }
        accounts[id] = user;
      }
      return accounts;
    },
    // User ids of all seller-bot accounts that exist (read-only: never creates accounts).
    sellerBotUserIds() {
      if (!this.sellerBotsDeployed()) return [];
      return this.all("SELECT id FROM users WHERE email LIKE 'seller-bot-%@bots.invalid'").map(row => row.id);
    },
    sellerOpenAuctions(userId) {
      return this.one('SELECT COUNT(*) n FROM auctions WHERE seller_id=? AND finalized_at IS NULL AND end_at>?', userId, this.now()).n;
    },
    sellerCreated(botId, item) {
      return this.one('SELECT COUNT(*) n FROM seller_bot_auctions WHERE bot_id=? AND slot=? AND seq_base=?', botId, item.slot, item.seqBase || 0).n;
    },

    // GET /admin/seller-bots
    sellerBotsState(actor) {
      this.admin(actor);
      check(this.sellerBotsDeployed(), 'Seller bots are not deployed', 404);
      const accounts = this.transaction(() => this.sellerBotAccounts());
      const { config, version } = this.sellerConfig();
      const progress = this.sellerProgress();
      const bots = [...(config.bots || [])];
      for (const id of this.sellerBotIds()) if (!bots.some(bot => bot.id === id)) bots.push(emptyBot(id));
      return {
        version,
        config: {
          ...config,
          bots: bots.map(bot => {
            const account = accounts[bot.id];
            return {
              ...bot,
              name: botName(bot.id),
              identifier: account?.email || null,
              balance: account ? account.budget : null,
              disabled: Boolean(account?.disabled),
              openAuctions: account ? this.sellerOpenAuctions(account.id) : 0,
              lastError: bot.lastError || null,
              consecutiveErrors: progress.bots[bot.id]?.errors || 0,
              items: bot.items.map(({ payload, ...item }) => ({ ...item, payloadBytes: bytes(payload), created: this.sellerCreated(bot.id, item) })),
            };
          }),
        },
        presence: progress.presence || null,
        lastRunAt: progress.lastRunAt ? new Date(progress.lastRunAt).toISOString() : null,
        limits: LIMITS,
      };
    },
    // POST /admin/seller-bots { version, ...full config }
    saveSellerBots(input, actor) {
      this.admin(actor);
      check(this.sellerBotsDeployed(), 'Seller bots are not deployed', 404);
      check(Number.isInteger(input?.version) && input.version >= 0, 'Invalid seller bot setting: version');
      return this.transaction(() => {
        const stored = this.sellerConfig();
        if (stored.version !== input.version) throw Object.assign(new MarketError('The seller bot configuration was changed elsewhere. Reload it before saving.', 409), { code: 'version_conflict', version: stored.version });
        const next = validateConfig(input, stored.version ? stored.config : null, this.sellerBotIds());
        this.sellerBotAccounts();
        this.putSellerConfig(next, stored.version);
        this.event('seller-bots-configured', actor, { enabled: next.enabled, bots: next.bots.map(bot => ({ id: bot.id, running: bot.running, items: bot.items.length })) });
        this.sellerLastRunAt = 0; // apply at the next scheduler tick
        return { version: stored.version + 1 };
      });
    },
    // POST /admin/seller-bots/stop-all: kill switch. Creation stops at once; open auctions still close and are finalized.
    stopAllSellerBots(actor) {
      this.admin(actor);
      check(this.sellerBotsDeployed(), 'Seller bots are not deployed', 404);
      return this.transaction(() => {
        const stored = this.sellerConfig();
        if (!stored.version) return { enabled: false, version: 0 };
        this.putSellerConfig({ ...stored.config, enabled: false }, stored.version);
        this.event('seller-bots-stopped', actor, {});
        return { enabled: false, version: stored.version + 1 };
      });
    },

    // Scheduler step (called from tick). Returns a summary, or null when it did not run.
    runSellerBots(force = false) {
      if (!this.sellerBotsDeployed()) return null;
      const started = this.now();
      if (!force && started - this.sellerLastRunAt < RUN_EVERY_MS) return null;
      this.sellerLastRunAt = started;
      const userIds = this.sellerBotUserIds();
      // Finalize ended seller-bot auctions even when creation is stopped, so winners and sellers are never left waiting.
      if (userIds.length) {
        const ended = this.all(`SELECT id FROM auctions WHERE end_at<=? AND finalized_at IS NULL AND seller_id IN (${userIds.map(() => '?').join(',')})`, started, ...userIds);
        for (const a of ended) { try { this.finalize(a.id, 'system'); } catch { /* retried at the next run */ } }
      }
      const { config, version } = this.sellerConfig();
      if (!version || config.enabled !== true) return { status: 'idle', reason: 'disabled' };
      const creators = (config.bots || []).filter(bot => bot.running === true && bot.items.some(item => this.sellerCreated(bot.id, item) < item.quantity));
      if (!creators.length) return { status: 'idle', reason: 'nothing_to_do' };
      const progress = this.sellerProgress();
      const presence = this.sellerPresence(config, progress);
      progress.lastRunAt = started;
      const result = { status: 'ran', created: 0, errors: 0, paused: 0, presence: presence.state };
      if (presence.state === 'active') {
        const accounts = this.sellerBotAccounts();
        for (const bot of creators) this.sellerCreate(bot, accounts[bot.id], progress, result);
      }
      this.putSellerProgress(progress);
      return result;
    },
    // Participants (role "user") with a heartbeat inside the window. Within the grace period after being active, a short
    // gap still counts as active.
    sellerPresence(config, progress) {
      const record = (state, count) => { progress.presence = { mode: config.presenceMode, state, count, checkedAt: new Date(this.now()).toISOString() }; return progress.presence; };
      const previous = progress.presence?.state;
      if (config.presenceMode === 'always') return record('active', null);
      const count = this.one("SELECT COUNT(DISTINCT u.id) n FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.role='user' AND u.disabled=0 AND s.seen_at>=? AND s.expires_at>?", this.now() - config.activeWindowMinutes * 60000, this.now()).n;
      if (count >= config.minActiveParticipants) { progress.zeroSince = null; return record('active', count); }
      if (progress.zeroSince == null) progress.zeroSince = this.now();
      const withinGrace = previous === 'active' && this.now() - progress.zeroSince < config.idleGraceMinutes * 60000;
      return record(withinGrace ? 'active' : 'idle', count);
    },
    sellerCreate(bot, account, progress, result) {
      const st = progress.bots[bot.id] = progress.bots[bot.id] || { errors: 0 };
      if (!account || account.disabled) return this.sellerError(bot, st, 'account_disabled', result);
      if (this.sellerOpenAuctions(account.id) >= bot.maxConcurrentOpen) return;
      if (this.now() - (st.lastCreateAt || 0) < bot.spacingSeconds * 1000) return;
      const order = bot.items.map((_, index) => (index + (st.nextItem || 0)) % bot.items.length);
      for (const index of order) {
        const item = bot.items[index];
        try {
          const created = this.transaction(() => {
            const done = this.sellerCreated(bot.id, item);
            if (done >= item.quantity) return null;
            const { id } = this.insertAuction({ description: item.description, payload: item.payload, minimum: item.minimumBid, minutes: item.durationMinutes }, account.id);
            this.run('INSERT INTO seller_bot_auctions(auction_id,bot_id,slot,seq_base,seq,created_at) VALUES(?,?,?,?,?,?)', id, bot.id, item.slot, item.seqBase || 0, done + 1, this.now());
            this.event('seller-bot-auction-created', 'system', { id, bot: bot.id, item: item.slot, seq: done + 1, quantity: item.quantity });
            return id;
          });
          if (!created) continue;
          st.lastCreateAt = this.now();
          st.nextItem = (index + 1) % bot.items.length;
          st.errors = 0;
          result.created += 1;
          return;
        } catch (error) {
          return this.sellerError(bot, st, error instanceof MarketError ? 'invalid_item' : 'store', result);
        }
      }
    },
    // Counts a failed creation; after MAX_ERRORS in a row the bot is switched off with its error (a new config version).
    sellerError(bot, st, code, result) {
      st.errors = (st.errors || 0) + 1;
      result.errors += 1;
      if (st.errors < MAX_ERRORS) return;
      const stored = this.sellerConfig();
      const next = structuredClone(stored.config);
      const target = next.bots.find(entry => entry.id === bot.id);
      if (!target || target.running !== true) return;
      target.running = false;
      target.lastError = code;
      if (this.putSellerConfig(next, stored.version)) {
        st.errors = 0;
        result.paused += 1;
        this.event('seller-bot-paused', 'system', { bot: bot.id, reason: code });
      }
    },
    // Buyer bots skip seller-bot auctions unless the admin allows them.
    buyerBotExcludedSellers() {
      if (!this.sellerBotsDeployed()) return new Set();
      const { config } = this.sellerConfig();
      return config.allowBuyerBotsOnSellerAuctions === true ? new Set() : new Set(this.sellerBotUserIds());
    },
  });
}

module.exports = { LIMITS, defaultConfig, validateConfig, installSellerBots };
