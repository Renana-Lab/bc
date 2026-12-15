const {
  DatabaseSync
} = require('node:sqlite');
const {
  randomUUID,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
  createHash
} = require('node:crypto');
const {
  promisify
} = require('node:util');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { installSellerBots } = require('./sellerBots');
const derive = promisify(scrypt);
const LIMIT = 1_000_000_000;
class MarketError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
const check = (condition, message, status) => {
  if (!condition) throw new MarketError(message, status);
};
function integer(value, min = 1, max = LIMIT) {
  const num = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
  check(Number.isSafeInteger(num) && num >= min && num <= max, `Expected an integer from ${min} to ${max}`);
  return num;
}
function label(value, max = 200) {
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= max, `Text is required (maximum ${max} characters)`);
  return value.trim();
}
// Keep in sync with DESCRIPTION_WORDS_MESSAGE in src/market/BackendApp.js.
const DESCRIPTION_WORDS_MESSAGE = 'The data description must include words, not only numbers';
function dataDescription(value) {
  const text = label(value, 300);
  check(/\p{L}/u.test(text), DESCRIPTION_WORDS_MESSAGE);
  return text;
}
const digest = token => createHash('sha256').update(token).digest('hex');
function identifier(value) {
  const normalized = label(value, 200).toLowerCase();
  check(/^[a-z0-9][a-z0-9._@+-]*$/.test(normalized), 'Use letters, numbers, dots, underscores, @, + or hyphens for the identifier');
  return normalized;
}
async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  check(typeof password === 'string' && password.length >= 12 && password.length <= 256, 'Password must contain 12-256 characters');
  return `${salt}:${(await derive(password, salt, 64)).toString('hex')}`;
}
async function verifyPassword(password, hash) {
  if (typeof password !== 'string' || password.length > 256) return false;
  const [salt, expected] = hash.split(':');
  const actual = await derive(password, salt, 64);
  return timingSafeEqual(actual, Buffer.from(expected, 'hex'));
}
// Derived auction status (never stored, so it cannot drift). Takes one bound parameter: now.
const statusSql = alias => `CASE WHEN ${alias}.deleted_at IS NOT NULL THEN 'deleted'
  WHEN ${alias}.finalized_at IS NOT NULL AND ${alias}.winner_id IS NOT NULL AND ${alias}.highest>0 THEN 'sold'
  WHEN ${alias}.finalized_at IS NOT NULL THEN 'unsold'
  WHEN ${alias}.end_at<=? THEN 'ended' ELSE 'active' END`;
// deleted_before_finalize is written once when the auction is deleted: 1 = before finalize, 0 = already finalized.
const withDeletionFlag = row => ({ ...row, deleted_before_finalize: row.status === 'deleted' && row.deleted_before_finalize !== null ? Boolean(row.deleted_before_finalize) : null });
class MarketStore {
  constructor(filename = ':memory:', clock = Date.now, random = randomInt, options = {}) {
    this.now = clock;
    // In-process notifications for the HTTP layer (message push, closing streams).
    this.bus = new EventEmitter();
    this.random = random;
    this.filename = filename === ':memory:' ? filename : path.resolve(filename);
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), name TEXT NOT NULL, default_budget INTEGER NOT NULL, auto_finalize INTEGER NOT NULL, allow_post_submit_edit INTEGER NOT NULL DEFAULT 1);
      INSERT OR IGNORE INTO settings(id,name,default_budget,auto_finalize) VALUES(1,'Data Marketplace',2000,1);
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('user','admin','bot')), budget INTEGER NOT NULL CHECK(budget>=0), disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, seen_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auctions (id TEXT PRIMARY KEY, seller_id TEXT NOT NULL REFERENCES users(id), description TEXT NOT NULL, payload TEXT NOT NULL, minimum INTEGER NOT NULL, original_minimum INTEGER, adjusted_minimum INTEGER, end_at INTEGER NOT NULL, highest INTEGER NOT NULL DEFAULT 0, winner_id TEXT REFERENCES users(id), finalized_at INTEGER, end_recorded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS auctions_active ON auctions(finalized_at,end_at);
      CREATE TABLE IF NOT EXISTS bids (id TEXT PRIMARY KEY, auction_id TEXT NOT NULL REFERENCES auctions(id), user_id TEXT NOT NULL REFERENCES users(id), amount INTEGER NOT NULL, cumulative INTEGER NOT NULL, budget_before INTEGER NOT NULL, budget_after INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS bids_actor ON bids(auction_id,user_id,created_at);
      CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), auction_id TEXT REFERENCES auctions(id), delta INTEGER NOT NULL, balance INTEGER NOT NULL, reason TEXT NOT NULL, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, type TEXT NOT NULL, actor_id TEXT NOT NULL, detail TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY, reason TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bots (user_id TEXT PRIMARY KEY REFERENCES users(id), enabled INTEGER NOT NULL DEFAULT 1, running INTEGER NOT NULL DEFAULT 0, interval_seconds INTEGER NOT NULL DEFAULT 60, max_bids INTEGER NOT NULL DEFAULT 1, max_bid INTEGER NOT NULL DEFAULT 2000, bid_increment INTEGER NOT NULL DEFAULT 10, max_above_opening INTEGER, next_at INTEGER NOT NULL DEFAULT 0, cycles INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS rounds (id INTEGER PRIMARY KEY, detail TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY, detail TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS user_messages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), body TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, read_at INTEGER);
      CREATE INDEX IF NOT EXISTS user_messages_unread ON user_messages(user_id,read_at,created_at);
      CREATE TABLE IF NOT EXISTS requests (user_id TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(user_id,key));
      CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'Ledger is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT,'Ledger is immutable'); END;`);
    const sessionColumns = this.db.prepare('PRAGMA table_info(sessions)').all();
    if (!sessionColumns.some(column => column.name === 'admin_unlocked')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN admin_unlocked INTEGER NOT NULL DEFAULT 0');
    }
    const botColumns = this.db.prepare('PRAGMA table_info(bots)').all();
    if (!botColumns.some(column => column.name === 'bid_increment')) {
      this.db.exec('ALTER TABLE bots ADD COLUMN bid_increment INTEGER NOT NULL DEFAULT 10');
    }
    if (!botColumns.some(column => column.name === 'max_above_opening')) {
      this.db.exec('ALTER TABLE bots ADD COLUMN max_above_opening INTEGER');
    }
    const settingColumns = this.db.prepare('PRAGMA table_info(settings)').all();
    if (!settingColumns.some(column => column.name === 'allow_post_submit_edit')) {
      this.db.exec('ALTER TABLE settings ADD COLUMN allow_post_submit_edit INTEGER NOT NULL DEFAULT 1');
    }
    const auctionColumns = this.db.prepare('PRAGMA table_info(auctions)').all();
    if (!auctionColumns.some(column => column.name === 'original_minimum')) {
      this.db.exec('ALTER TABLE auctions ADD COLUMN original_minimum INTEGER');
    }
    if (!auctionColumns.some(column => column.name === 'adjusted_minimum')) {
      this.db.exec('ALTER TABLE auctions ADD COLUMN adjusted_minimum INTEGER');
    }
    for (const [column, type] of [['deleted_at', 'INTEGER'], ['deleted_by', 'TEXT'], ['deleted_note', 'TEXT'], ['deleted_before_finalize', 'INTEGER']]) {
      if (!auctionColumns.some(c => c.name === column)) this.db.exec(`ALTER TABLE auctions ADD COLUMN ${column} ${type}`);
    }
    this.db.exec('UPDATE auctions SET original_minimum=minimum WHERE original_minimum IS NULL');
    // Backfill the flag for auctions deleted before the column existed.
    this.db.exec(`UPDATE auctions SET deleted_before_finalize=COALESCE((SELECT json_extract(e.detail,'$.was_finalized')=0 FROM events e WHERE e.type='auction-deleted-by-admin' AND json_extract(e.detail,'$.id')=auctions.id ORDER BY e.id DESC LIMIT 1),0) WHERE deleted_at IS NOT NULL AND deleted_before_finalize IS NULL`);
    const legacyMarketName = ['Data', 'Market'].join(' ');
    this.run('UPDATE settings SET name=? WHERE id=1 AND name=?', 'Data Marketplace', legacyMarketName);
    const sellerBots = options.sellerBots ?? (process.env.MARKET_SELLER_BOTS === undefined ? 3 : Number(process.env.MARKET_SELLER_BOTS));
    this.initSellerBots(sellerBots);
  }
  one(sql, ...args) {
    return this.db.prepare(sql).get(...args);
  }
  all(sql, ...args) {
    return this.db.prepare(sql).all(...args);
  }
  run(sql, ...args) {
    return this.db.prepare(sql).run(...args);
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  settings() {
    return this.one('SELECT name,default_budget,auto_finalize,allow_post_submit_edit FROM settings WHERE id=1');
  }
  user(id) {
    const user = this.one('SELECT id,name,email,email AS identifier,role,budget,disabled,created_at FROM users WHERE id=?', id);
    check(user && !user.disabled, 'Account unavailable', 401);
    return user;
  }
  admin(id) {
    const user = this.user(id);
    check(user.role === 'admin', 'Administrator access required', 403);
    return user;
  }
  event(type, actor, detail) {
    this.run('INSERT INTO events(type,actor_id,detail,created_at) VALUES(?,?,?,?)', type, actor, JSON.stringify(detail), this.now());
  }
  balance(id, delta, reason, actor, auction = null) {
    const before = this.one('SELECT budget FROM users WHERE id=?', id).budget;
    integer(before + delta, 0, Number.MAX_SAFE_INTEGER);
    this.run('UPDATE users SET budget=? WHERE id=?', before + delta, id);
    this.run('INSERT INTO ledger(user_id,auction_id,delta,balance,reason,actor_id,created_at) VALUES(?,?,?,?,?,?,?)', id, auction, delta, before + delta, reason, actor, this.now());
  }
  async createUser(input, actor = null, bootstrap = false) {
    if (!bootstrap) this.admin(actor);
    const name = label(input.name, 100),
      email = identifier(input.identifier ?? input.email);
    const role = input.role || 'user';
    check(['admin', 'user', 'bot'].includes(role), 'Invalid role');
    const password = await hashPassword(input.password || randomBytes(32).toString('hex'));
    return this.transaction(() => {
      if (bootstrap) check(!this.one("SELECT id FROM users WHERE role='admin'"), 'An administrator already exists');else this.admin(actor);
      check(!this.one('SELECT id FROM users WHERE email=?', email), 'Identifier already registered', 409);
      const id = randomUUID(),
        budget = this.settings().default_budget;
      this.run('INSERT INTO users(id,name,email,password,role,budget,created_at) VALUES(?,?,?,?,?,0,?)', id, name, email, password, role, this.now());
      this.balance(id, budget, 'account-created', actor || id);
      if (role === 'bot') this.run('INSERT INTO bots(user_id) VALUES(?)', id);
      this.event('account-created', actor || id, {
        id,
        name,
        role
      });
      return this.user(id);
    });
  }
  async login(email, password) {
    const user = this.one('SELECT * FROM users WHERE email=?', String(email).toLowerCase().trim());
    // An unknown account still performs a password derivation.
    const valid = await verifyPassword(password, user?.password || `00000000000000000000000000000000:${'00'.repeat(64)}`);
    check(valid && user && !user.disabled && user.role !== 'bot', 'Email or password incorrect', 401);
    this.user(user.id);
    check(this.one('SELECT password FROM users WHERE id=?', user.id).password === user.password, 'Credentials changed. Please sign in again.', 401);
    const token = randomBytes(32).toString('hex');
    this.run('INSERT INTO sessions(token,user_id,expires_at,seen_at,admin_unlocked) VALUES(?,?,?,?,0)', digest(token), user.id, this.now() + 8 * 3600000, this.now());
    this.event('login', user.id, {});
    return {
      token,
      user: this.user(user.id)
    };
  }
  emailLogin(value, developer = false) {
    return this.identifierLogin(value, developer);
  }
  identifierLogin(value, developer = false) {
    return this.identifierSession(value, developer);
  }
  registerIdentifier(value) {
    return this.identifierSession(value, false);
  }
  identifierSession(value, developer) {
    // Keep the legacy unique column so existing accounts, sessions and ledger references survive unchanged.
    const email = identifier(value);
    check(developer || email !== 'dev-admin@market.invalid', 'Use the local development sign-in button for this account', 403);
    return this.transaction(() => {
      let user = this.one('SELECT * FROM users WHERE email=?', email);
      if (!user) {
        const id = randomUUID(), role = developer ? 'admin' : 'user';
        const unusedCredential = `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`;
        this.run('INSERT INTO users(id,name,email,password,role,budget,created_at) VALUES(?,?,?,?,?,0,?)', id, developer ? 'Development admin' : email, email, unusedCredential, role, this.now());
        this.balance(id, this.settings().default_budget, 'account-created', id);
        this.event('account-created', id, { id, role, source: developer ? 'development' : 'identifier-login' });
        user = this.user(id);
      }
      check(!user.disabled && user.role !== 'bot', 'Account unavailable', 403);
      check(!developer || user.role === 'admin', 'Development account already exists without admin access', 409);
      const token = randomBytes(32).toString('hex');
      this.run('INSERT INTO sessions(token,user_id,expires_at,seen_at,admin_unlocked) VALUES(?,?,?,?,0)', digest(token), user.id, this.now() + 8 * 3600000, this.now());
      this.event(developer ? 'development-login' : 'identifier-login', user.id, { ownershipVerified: false });
      return { token, user: this.user(user.id) };
    });
  }
  session(token) {
    const session = this.one('SELECT * FROM sessions WHERE token=? AND expires_at>?', digest(token || ''), this.now());
    check(session, 'Please sign in', 401);
    const user = this.user(session.user_id);
    return user;
  }
  adminAccess(token) {
    const session = this.one('SELECT * FROM sessions WHERE token=? AND expires_at>?', digest(token || ''), this.now());
    check(session, 'Please sign in', 401);
    const user = this.admin(session.user_id);
    return { user, unlocked: true };
  }
  unlockAdminSession(token) {
    const access = this.adminAccess(token);
    this.run('UPDATE sessions SET admin_unlocked=1,seen_at=? WHERE token=?', this.now(), digest(token));
    this.event('admin-zone-unlocked', access.user.id, {});
    return { unlocked: true };
  }
  adminSession(token) {
    return this.adminAccess(token).user;
  }
  heartbeat(token) {
    const user = this.session(token);
    this.run('UPDATE sessions SET seen_at=? WHERE token=?', this.now(), digest(token));
    return { user, messages: this.unreadMessages(user.id) };
  }
  unreadMessages(userId) {
    return this.all('SELECT id,body,created_at FROM user_messages WHERE user_id=? AND read_at IS NULL ORDER BY created_at,rowid', userId);
  }
  sendMessage(userId, body, actor) {
    this.admin(actor);
    const text = label(body, 1000);
    const result = this.transaction(() => {
      const target = this.one('SELECT id,role FROM users WHERE id=?', userId);
      check(target, 'Account not found', 404);
      check(target.role !== 'bot', 'Messages cannot be sent to bot accounts');
      const id = randomUUID(), createdAt = this.now();
      this.run('INSERT INTO user_messages(id,user_id,body,created_by,created_at) VALUES(?,?,?,?,?)', id, userId, text, actor, createdAt);
      this.event('admin-message-sent', actor, { id: userId, message: id, length: text.length });
      return { id, message: { id, body: text, created_at: createdAt } };
    });
    this.bus.emit('message', { userId, message: result.message });
    return { id: result.id };
  }
  markMessageRead(id, userId) {
    const message = this.one('SELECT id,read_at FROM user_messages WHERE id=? AND user_id=?', id, userId);
    check(message, 'Message not found', 404);
    if (message.read_at === null) this.run('UPDATE user_messages SET read_at=? WHERE id=? AND read_at IS NULL', this.now(), id);
    return { id, read: true };
  }
  userMessages(userId, actor) {
    this.admin(actor);
    check(this.one('SELECT id FROM users WHERE id=?', userId), 'Account not found', 404);
    return { messages: this.all('SELECT id,body,created_by,created_at,read_at FROM user_messages WHERE user_id=? ORDER BY created_at DESC,rowid DESC', userId) };
  }
  logout(token) {
    this.run('DELETE FROM sessions WHERE token=?', digest(token || ''));
    this.bus.emit('session-closed', { digest: digest(token || '') });
  }
  // Deleted auctions are always finalized, so they never appear here.
  active() {
    return this.all(`SELECT a.id,a.description,a.seller_id,a.minimum,a.original_minimum,a.adjusted_minimum,a.end_at,a.highest,a.winner_id,${statusSql('a')} status FROM auctions a WHERE a.finalized_at IS NULL AND a.end_at>? AND a.deleted_at IS NULL ORDER BY a.end_at,a.id`, this.now(), this.now());
  }
  snapshot(reason) {
    this.run('INSERT INTO snapshots(reason,state,created_at) VALUES(?,?,?)', reason, JSON.stringify(this.active()), this.now());
  }
  // Non-admin callers (includeDeleted=false) never see soft-deleted auctions.
  auctions(includeDeleted = false) {
    const deletedColumns = includeDeleted ? `,a.deleted_at,a.deleted_by,a.deleted_note,${statusSql('a')} status,a.deleted_before_finalize` : '';
    const rows = this.all(`SELECT a.id,a.description,a.seller_id,u.email seller,u.email seller_identifier,a.minimum,a.original_minimum,a.adjusted_minimum,a.end_at,a.highest,a.winner_id,a.finalized_at,a.created_at${deletedColumns},
      (SELECT COUNT(DISTINCT user_id) FROM bids b WHERE b.auction_id=a.id) bidders FROM auctions a JOIN users u ON u.id=a.seller_id${includeDeleted ? '' : ' WHERE a.deleted_at IS NULL'} ORDER BY a.created_at DESC,a.id`, ...(includeDeleted ? [this.now()] : []));
    return includeDeleted ? rows.map(withDeletionFlag) : rows;
  }
  auctionsFor(actor) {
    return this.auctions(this.user(actor).role === 'admin');
  }
  auction(id, actor) {
    const isAdmin = this.user(actor).role === 'admin';
    const item = this.auctions(isAdmin).find(a => a.id === id);
    check(item, 'Auction not found', 404);
    const canViewHistory = item.seller_id === actor || this.user(actor).role === 'admin';
    const bids = canViewHistory ? this.all(`SELECT b.id,b.amount,b.cumulative,b.created_at,
      CASE WHEN u.role='bot' THEN u.name ELSE u.email END AS bidder
      FROM bids b JOIN users u ON u.id=b.user_id WHERE auction_id=? ORDER BY b.rowid`, id) : [];
    const payload = item.finalized_at && item.winner_id === actor ? this.one('SELECT payload FROM auctions WHERE id=?', id).payload : undefined;
    return {
      ...item,
      bids,
      can_view_history: canViewHistory,
      payload,
      my_bid: this.one('SELECT COALESCE(SUM(amount),0) total FROM bids WHERE auction_id=? AND user_id=?', id, actor).total
    };
  }
  createAuction(input, actor) {
    return this.transaction(() => this.insertAuction(input, actor));
  }
  inspectAuction(id, actor, adminOnly = true) {
    if (adminOnly) this.admin(actor); else this.user(actor);
    const record = this.one('SELECT * FROM auctions WHERE id=?', id);
    check(record && (adminOnly || !record.deleted_at), 'Auction not found', 404);
    check(adminOnly || record.seller_id === actor, 'Only the seller can edit this auction', 403);
    const bids = this.all('SELECT b.*,u.email AS identifier FROM bids b JOIN users u ON u.id=b.user_id WHERE auction_id=? ORDER BY b.rowid', id);
    const derived = adminOnly ? withDeletionFlag(this.one(`SELECT ${statusSql('a')} status,a.deleted_before_finalize FROM auctions a WHERE a.id=?`, this.now(), id)) : {};
    return {
      ...derived,
      record, revision: digest(JSON.stringify(record)), bids: adminOnly ? bids : bids.map(({ budget_before, budget_after, ...bid }) => bid),
      seller_identifier: this.one('SELECT email FROM users WHERE id=?', record.seller_id).email,
      ledger: adminOnly ? this.all('SELECT * FROM ledger WHERE auction_id=? ORDER BY id', id) : [],
      events: adminOnly ? this.all("SELECT * FROM events WHERE json_extract(detail,'$.id')=? ORDER BY id DESC LIMIT 100", id) : [],
      editable: !record.deleted_at && (adminOnly || Boolean(this.settings().allow_post_submit_edit)) && !bids.length && !record.finalized_at && record.end_at > this.now()
    };
  }
  editAuction(id, input, actor, adminOnly = true) {
    if (adminOnly) this.admin(actor); else this.user(actor);
    return this.transaction(() => {
      const current = this.inspectAuction(id, actor, adminOnly);
      check(adminOnly || Boolean(this.settings().allow_post_submit_edit), 'Auction editing is currently disabled by the administrator.', 403);
      check(input.revision === current.revision, 'Auction changed. Reload the record before saving.', 409);
      check(current.editable, 'Only open auctions without bids can be edited. Bid and payment history cannot be rewritten.', 409);
      const allowedFields = ['revision', 'minimum'];
      check(Object.keys(input).every(key => allowedFields.includes(key)), 'You can only change the minimum bid', 403);
      const description = current.record.description;
      const payload = current.record.payload;
      const minimum = integer(input.minimum);
      const end = current.record.end_at;
      const originalMinimum = current.record.original_minimum ?? current.record.minimum;
      const adjustedMinimum = minimum === originalMinimum ? null : minimum;
      this.run('UPDATE auctions SET description=?,payload=?,minimum=?,adjusted_minimum=?,end_at=? WHERE id=?', description, payload, minimum, adjustedMinimum, end, id);
      this.event('auction-edited', actor, {
        id,
        before: { description: current.record.description, minimum: current.record.minimum, original_minimum: originalMinimum, adjusted_minimum: current.record.adjusted_minimum, end_at: current.record.end_at },
        after: { description, minimum, original_minimum: originalMinimum, adjusted_minimum: adjustedMinimum, end_at: end },
        payloadChanged: payload !== current.record.payload
      });
      this.snapshot('auction-edited');
      return this.inspectAuction(id, actor, adminOnly);
    });
  }
  insertAuction(input, actor) {
    this.user(actor);
    const description = dataDescription(input.description ?? input.dataDescription),
      payload = label(input.payload ?? input.dataForSell, 50000);
    const minimum = integer(input.minimum ?? input.minimumContribution),
      minutes = integer(input.minutes ?? input.auctionDuration, 1, 30);
    const id = randomUUID();
    this.run('INSERT INTO auctions(id,seller_id,description,payload,minimum,original_minimum,adjusted_minimum,end_at,created_at) VALUES(?,?,?,?,?,?,NULL,?,?)', id, actor, description, payload, minimum, minimum, this.now() + minutes * 60000, this.now());
    this.event('auction-opened', actor, {
      id,
      description,
      minimum,
      minutes
    });
    this.snapshot('auction-opened');
    return {
      id
    };
  }
  batch(inputs, actor) {
    this.admin(actor);
    check(Array.isArray(inputs) && inputs.length > 0 && inputs.length <= 50, 'Batch must contain 1-50 auctions');
    return this.transaction(() => inputs.map(input => this.insertAuction(input, actor)));
  }
  bid(id, amount, actor, key) {
    integer(amount);
    check(typeof key === 'string' && /^[\w-]{8,100}$/.test(key), 'An idempotency key is required');
    return this.transaction(() => {
      const user = this.user(actor),
        fingerprint = `${id}:${amount}`;
      const previous = this.one('SELECT * FROM requests WHERE user_id=? AND key=?', actor, key);
      if (previous) {
        check(previous.fingerprint === fingerprint, 'Request key reused with different data', 409);
        return JSON.parse(previous.response);
      }
      const a = this.one('SELECT * FROM auctions WHERE id=?', id);
      check(a && !a.deleted_at, 'Auction not found', 404);
      check(!a.finalized_at && a.end_at > this.now(), 'Auction has ended', 409);
      check(a.seller_id !== actor, 'You cannot bid on your own auction', 403);
      const own = this.one('SELECT COALESCE(SUM(amount),0) total FROM bids WHERE auction_id=? AND user_id=?', id, actor).total;
      const target = integer(own + amount);
      check(target >= a.minimum && target > a.highest, 'Bid must meet the minimum and exceed the highest bid', 409);
      const cost = a.winner_id === actor ? amount : target;
      check(user.budget >= cost, 'Insufficient available budget', 409);
      if (a.winner_id && a.winner_id !== actor) this.balance(a.winner_id, a.highest, 'outbid-release', actor, id);
      this.balance(actor, -cost, 'bid-reservation', actor, id);
      const bid = {
        id: randomUUID(),
        auction_id: id,
        user_id: actor,
        amount,
        cumulative: target,
        budget_before: user.budget,
        budget_after: user.budget - cost,
        created_at: this.now()
      };
      this.run('INSERT INTO bids VALUES(?,?,?,?,?,?,?,?)', ...Object.values(bid));
      this.run('UPDATE auctions SET highest=?,winner_id=? WHERE id=?', target, actor, id);
      this.event('bid-accepted', actor, bid);
      this.snapshot('bid-accepted');
      this.run('INSERT INTO requests VALUES(?,?,?,?)', actor, key, fingerprint, JSON.stringify(bid));
      return bid;
    });
  }
  finalize(id, actor) {
    return this.transaction(() => {
      const a = this.one('SELECT * FROM auctions WHERE id=?', id);
      check(a, 'Auction not found', 404);
      if (a.deleted_at) {
        check(actor === 'system' || this.one('SELECT role FROM users WHERE id=?', actor)?.role === 'admin', 'Auction not found', 404);
        return { id, deleted: true };
      }
      check(a.end_at <= this.now(), 'Auction is still open', 409);
      if (a.finalized_at) return {
        id,
        alreadyFinalized: true
      };
      if (a.highest) this.balance(a.seller_id, a.highest, 'seller-payment', actor, id);
      this.run('UPDATE auctions SET finalized_at=? WHERE id=?', this.now(), id);
      this.event('auction-finalized', actor, {
        id,
        amount: a.highest,
        seller: a.seller_id,
        winner: a.winner_id
      });
      this.snapshot('auction-finalized');
      return {
        id,
        amount: a.highest
      };
    });
  }
  // Soft delete: the row, its bids and the ledger are kept. Hidden from non-admins.
  // Not yet finalized: the leader's reserved amount is released and the auction is marked
  // finalized so it leaves every "held" query; the seller is never paid.
  // Already finalized: only hidden; no money moves.
  deleteAuction(id, note, actor) {
    this.admin(actor);
    check(note === undefined || note === null || typeof note === 'string', 'Invalid note');
    const text = (note || '').trim();
    check(text.length <= 500, 'Note is too long (maximum 500 characters)');
    return this.transaction(() => {
      const a = this.one('SELECT * FROM auctions WHERE id=?', id);
      check(a, 'Auction not found', 404);
      check(!a.deleted_at, 'Auction is already deleted', 409);
      const deletedNote = text || 'Deleted by admin';
      const now = this.now();
      const wasFinalized = Boolean(a.finalized_at);
      let released = 0;
      if (wasFinalized) {
        this.run('UPDATE auctions SET deleted_at=?,deleted_by=?,deleted_note=?,deleted_before_finalize=0 WHERE id=?', now, actor, deletedNote, id);
      } else {
        if (a.winner_id && a.highest > 0) {
          released = a.highest;
          this.balance(a.winner_id, released, 'auction-deleted-release', actor, id);
        }
        this.run('UPDATE auctions SET deleted_at=?,deleted_by=?,deleted_note=?,finalized_at=?,deleted_before_finalize=1 WHERE id=?', now, actor, deletedNote, now, id);
      }
      const outcome = wasFinalized ? 'hidden-only-no-money-moved' : released ? 'leader-refunded-seller-not-paid' : 'no-bids-nothing-to-refund';
      this.event('auction-deleted-by-admin', actor, { id, note: deletedNote, outcome, was_finalized: wasFinalized, released, leader: released ? a.winner_id : null });
      this.snapshot('auction-deleted');
      return { id, deleted: true, deleted_note: deletedNote, was_finalized: wasFinalized, money_moved: released > 0, released, leader: released ? a.winner_id : null, outcome };
    });
  }
  closeAuction(id, actor) {
    this.admin(actor);
    return this.transaction(() => {
      check(this.one('SELECT id FROM auctions WHERE id=? AND deleted_at IS NULL', id), 'Auction not found', 404);
      this.run('UPDATE auctions SET end_at=MIN(end_at,?) WHERE id=?', this.now(), id);
      this.event('auction-closed-by-admin', actor, {
        id
      });
      this.snapshot('auction-closed');
      return {
        id
      };
    });
  }
  configure(input, actor) {
    this.admin(actor);
    return this.transaction(() => {
      const current = this.settings();
      const name = label(input.name ?? current.name, 100),
        budget = integer(input.default_budget ?? current.default_budget);
      check(input.auto_finalize === undefined || typeof input.auto_finalize === 'boolean', 'Invalid finalizer setting');
      check(input.allow_post_submit_edit === undefined || typeof input.allow_post_submit_edit === 'boolean', 'Invalid auction editing setting');
      this.run('UPDATE settings SET name=?,default_budget=?,auto_finalize=?,allow_post_submit_edit=? WHERE id=1', name, budget, Number(input.auto_finalize ?? Boolean(current.auto_finalize)), Number(input.allow_post_submit_edit ?? Boolean(current.allow_post_submit_edit)));
      this.event('market-configured', actor, this.settings());
      return this.settings();
    });
  }
  setBudget(id, total, actor) {
    this.admin(actor);
    integer(total, 0);
    return this.transaction(() => {
      const user = this.user(id);
      const held = this.one('SELECT COALESCE(SUM(highest),0) n FROM auctions WHERE winner_id=? AND finalized_at IS NULL', id).n;
      check(total >= held, `Budget cannot be lower than ${held} currently reserved`, 409);
      this.balance(id, total - held - user.budget, 'admin-budget-set', actor);
      this.event('budget-set', actor, {
        id,
        total,
        held
      });
      return this.user(id);
    });
  }
  disable(id, disabled, actor) {
    this.admin(actor);
    check(id !== actor, 'You cannot disable your own account');
    check(typeof disabled === 'boolean', 'Invalid account state');
    check(this.one('SELECT id FROM users WHERE id=?', id), 'Account not found', 404);
    this.run('UPDATE users SET disabled=? WHERE id=?', Number(disabled), id);
    this.run('DELETE FROM sessions WHERE user_id=?', id);
    if (disabled) this.run('UPDATE bots SET running=0 WHERE user_id=?', id);
    this.bus.emit('user-sessions-closed', { userId: id });
    this.event('account-disabled', actor, {
      id,
      disabled
    });
    return {
      id,
      disabled
    };
  }
  resetBudgets(total, actor) {
    this.admin(actor);
    integer(total);
    return this.transaction(() => {
      const users = this.all('SELECT id,budget FROM users');
      for (const user of users) {
        const held = this.one('SELECT COALESCE(SUM(highest),0) n FROM auctions WHERE winner_id=? AND finalized_at IS NULL', user.id).n;
        check(total >= held, 'A user has more reserved funds than this budget. No budgets were changed.', 409);
        this.balance(user.id, total - held - user.budget, 'admin-global-budget-reset', actor);
      }
      this.run('UPDATE settings SET default_budget=? WHERE id=1', total);
      this.event('global-budget-reset', actor, {
        total,
        users: users.length
      });
      return {
        total,
        users: users.length
      };
    });
  }
  async changePassword(id, password, actor, currentPassword) {
    const acting = this.user(actor);
    const target = this.one('SELECT * FROM users WHERE id=?', id);
    check(target && target.role !== 'bot', 'Account not found', 404);
    check(acting.role === 'admin' || actor === id, 'Access denied', 403);
    if (actor === id) check(await verifyPassword(currentPassword, target.password), 'Current password is incorrect', 403);
    const hash = await hashPassword(password);
    return this.transaction(() => {
      this.user(actor);
      check(this.one('SELECT password FROM users WHERE id=?', id).password === target.password, 'Password changed. Please retry.', 409);
      this.run('UPDATE users SET password=? WHERE id=?', hash, id);
      this.run('DELETE FROM sessions WHERE user_id=?', id);
      this.bus.emit('user-sessions-closed', { userId: id });
      this.event('password-changed', actor, {
        id
      });
      return {
        ok: true
      };
    });
  }
  botSettings(id, input, actor) {
    this.admin(actor);
    check(this.one('SELECT user_id FROM bots WHERE user_id=?', id), 'Bot not found', 404);
    const current = this.one('SELECT * FROM bots WHERE user_id=?', id);
    check(Object.keys(input).every(key => ['interval_seconds', 'budget', 'running', 'enabled'].includes(key)), 'Unsupported bot setting');
    const interval = integer(input.interval_seconds ?? current.interval_seconds, 10, 3600);
    const running = input.running ?? Boolean(current.running),
      enabled = input.enabled ?? Boolean(current.enabled);
    check(typeof running === 'boolean' && typeof enabled === 'boolean', 'Invalid bot state');
    return this.transaction(() => {
      const user = this.user(id);
      if (input.budget !== undefined) {
        const total = integer(input.budget, 0);
        const held = this.one('SELECT COALESCE(SUM(highest),0) n FROM auctions WHERE winner_id=? AND finalized_at IS NULL', id).n;
        check(total >= held, `Budget cannot be lower than ${held} currently reserved`, 409);
        this.balance(id, total - held - user.budget, 'bot-budget-set', actor);
      }
      this.run('UPDATE bots SET interval_seconds=?,max_bids=1,bid_increment=10,max_above_opening=NULL,running=?,enabled=?,next_at=? WHERE user_id=?', interval, Number(running && enabled), Number(enabled), this.now(), id);
      this.event('bot-configured', actor, {
        id,
        interval,
        budget: input.budget ?? user.budget,
        strategy: 'cheapest-auction-random-tie',
        running,
        enabled
      });
      return { id };
    });
  }
  removeBot(id, actor) {
    this.admin(actor);
    const bot = this.one('SELECT b.user_id,u.name FROM bots b JOIN users u ON u.id=b.user_id WHERE b.user_id=?', id);
    check(bot, 'Bot not found', 404);
    return this.transaction(() => {
      this.run('UPDATE bots SET running=0,enabled=0,next_at=0 WHERE user_id=?', id);
      this.run('UPDATE users SET disabled=1 WHERE id=?', id);
      this.event('bot-retired', actor, { id, name: bot.name });
      return { id, retired: true };
    });
  }
  runBots(force = false, onlyBot = null) {
    const started = this.now();
    const params = [];
    let conditions = 'u.disabled=0 AND b.enabled=1';
    if (!force) {
      conditions += ' AND b.running=1 AND b.next_at<=?';
      params.push(started);
    }
    if (onlyBot) {
      conditions += ' AND b.user_id=?';
      params.push(onlyBot);
    }
    const bots = this.all(`SELECT b.* FROM bots b JOIN users u ON u.id=b.user_id WHERE ${conditions} ORDER BY b.next_at,b.user_id`, ...params);
    if (!bots.length) return null;
    const excludedSellers = this.buyerBotExcludedSellers();
    const active = this.active().filter(a => !excludedSellers.has(a.seller_id)),
      assigned = new Set(),
      decisions = [];
    // Find the eligible minimum before reservations; never spill into dearer prices.
    const roundNumber = this.one('SELECT COUNT(*) n FROM rounds').n;
    const rotate = items => items.length ? [...items.slice(roundNumber % items.length), ...items.slice(0, roundNumber % items.length)] : [];
    for (const bot of rotate(bots)) {
      let sent = 0;
      const budget = this.user(bot.user_id).budget;
      const price = a => Math.max(a.minimum, a.highest + 10);
      const candidates = active.filter(a => {
        if (a.seller_id === bot.user_id || a.winner_id === bot.user_id || a.end_at - this.now() < 20000) return false;
        return price(a) <= budget;
      });
      const cheapest = candidates.reduce((minimum, a) => Math.min(minimum, price(a)), Infinity);
      const tied = candidates.filter(a => price(a) === cheapest && !assigned.has(a.id));
      const a = tied.length > 1 ? tied[this.random(tied.length)] : tied[0];
      if (a) {
        const target = price(a);
        const own = this.one('SELECT COALESCE(SUM(amount),0) n FROM bids WHERE auction_id=? AND user_id=?', a.id, bot.user_id).n;
        assigned.add(a.id);
        try {
          const result = this.bid(a.id, target - own, bot.user_id, randomUUID());
          decisions.push({
            bot: bot.user_id,
            auction: a.id,
            outcome: 'sent',
            bid: result.id
          });
          sent++;
        } catch (error) {
          decisions.push({
            bot: bot.user_id,
            auction: a.id,
            outcome: 'failed',
            reason: error.message
          });
        }
      }
      if (!sent) decisions.push({
        bot: bot.user_id,
        outcome: 'skipped',
        reason: 'No eligible unassigned auction within this bot budget'
      });
      this.run('UPDATE bots SET next_at=?,last_seen=?,cycles=cycles+1,sent=sent+? WHERE user_id=?', this.now() + bot.interval_seconds * 1000, this.now(), sent, bot.user_id);
    }
    const detail = {
      duration: this.now() - started,
      active: active.length,
      bots: bots.length,
      sent: decisions.filter(d => d.outcome === 'sent').length,
      decisions
    };
    this.run('INSERT INTO rounds(detail,created_at) VALUES(?,?)', JSON.stringify(detail), this.now());
    return detail;
  }
  tick() {
    const ended = this.all('SELECT id FROM auctions WHERE end_at<=? AND end_recorded=0 AND deleted_at IS NULL', this.now());
    if (ended.length) this.transaction(() => {
      for (const a of ended) {
        this.run('UPDATE auctions SET end_recorded=1 WHERE id=?', a.id);
        this.event('auction-ended', 'system', a);
      }
      this.snapshot('auction-ended');
    });
    if (this.settings().auto_finalize) for (const a of this.all('SELECT id FROM auctions WHERE end_at<=? AND finalized_at IS NULL', this.now())) this.finalize(a.id, 'system');
    this.runSellerBots();
    this.runBots();
    this.run('DELETE FROM sessions WHERE expires_at<=?', this.now());
    const last = this.one('SELECT created_at FROM activity ORDER BY id DESC LIMIT 1');
    if (!last || this.now() - last.created_at >= 15000) this.run('INSERT INTO activity(detail,created_at) VALUES(?,?)', JSON.stringify(this.presence()), this.now());
  }
  presence() {
    const rows = this.all('SELECT DISTINCT u.id,u.role FROM sessions s JOIN users u ON s.user_id=u.id WHERE s.seen_at>? AND s.expires_at>? AND u.disabled=0', this.now() - 45000, this.now());
    return {
      users: rows.filter(u => u.role === 'user').length,
      admins: rows.filter(u => u.role === 'admin').length,
      bots: this.one('SELECT COUNT(*) n FROM bots WHERE running=1 AND enabled=1 AND last_seen>0 AND next_at>=?', this.now() - 5000).n,
      auctions: this.active().length
    };
  }
  adminState(actor) {
    this.admin(actor);
    return {
      users: this.all('SELECT id,name,email,email AS identifier,role,budget,disabled FROM users'),
      bots: this.all(`SELECT b.*,u.name,u.budget,
        u.budget + COALESCE((SELECT SUM(a.highest) FROM auctions a WHERE a.winner_id=u.id AND a.finalized_at IS NULL),0) total_budget
        FROM bots b JOIN users u ON u.id=b.user_id WHERE u.disabled=0 ORDER BY u.created_at,b.user_id`),
      rounds: this.all('SELECT * FROM rounds ORDER BY id DESC LIMIT 30').map(r => ({
        ...r,
        detail: JSON.parse(r.detail)
      })),
      events: this.all('SELECT * FROM events ORDER BY id DESC LIMIT 100').map(e => ({
        ...e,
        detail: JSON.parse(e.detail)
      })),
      active: this.active(),
      presence: this.presence(),
      settings: this.settings(),
      system: this.systemState(actor)
    };
  }
  systemState(actor) {
    this.admin(actor);
    const memoryDatabase = this.filename === ':memory:';
    let databaseBytes = null;
    let latestBackup = null;
    if (!memoryDatabase && fs.existsSync(this.filename)) {
      databaseBytes = fs.statSync(this.filename).size;
      const directory = path.dirname(this.filename);
      const backups = fs.readdirSync(directory)
        .filter(name => /^backup-\d+\.sqlite$/.test(name))
        .map(name => {
          const filename = path.join(directory, name);
          return { filename, modified_at: fs.statSync(filename).mtimeMs };
        })
        .sort((a, b) => b.modified_at - a.modified_at);
      latestBackup = backups[0] || null;
    }
    const scalar = (table, where = '') => this.one(`SELECT COUNT(*) n FROM ${table}${where}`).n;
    const latestActivity = this.one('SELECT created_at FROM activity ORDER BY id DESC LIMIT 1')?.created_at || null;
    return {
      checked_at: this.now(),
      runtime: {
        status: 'online',
        node: process.version,
        uptime_seconds: Math.floor(process.uptime()),
        memory_bytes: process.memoryUsage().rss
      },
      database: {
        status: 'online',
        engine: 'SQLite',
        path: this.filename,
        size_bytes: databaseBytes,
        journal_mode: this.one('PRAGMA journal_mode').journal_mode,
        foreign_keys: Boolean(this.one('PRAGMA foreign_keys').foreign_keys),
        latest_backup: latestBackup
      },
      scheduler: {
        status: latestActivity && this.now() - latestActivity <= 30000 ? 'healthy' : 'starting',
        tick_interval_ms: 1000,
        last_activity_at: latestActivity,
        auto_finalize: Boolean(this.settings().auto_finalize)
      },
      counts: {
        users: scalar('users'),
        auctions: scalar('auctions'),
        active_auctions: this.active().length,
        bids: scalar('bids'),
        ledger_entries: scalar('ledger'),
        events: scalar('events'),
        snapshots: scalar('snapshots'),
        bot_rounds: scalar('rounds')
      }
    };
  }
  // Sales figures count only status='sold'; deleted auctions never contribute.
  salesSummary() {
    const rows = this.all(`SELECT ${statusSql('a')} status,COUNT(*) n,COALESCE(SUM(CASE WHEN ${statusSql('a')}='sold' THEN a.highest END),0) sales FROM auctions a GROUP BY 1`, this.now(), this.now());
    const count = status => rows.find(r => r.status === status)?.n || 0;
    return {
      auctions_total: rows.reduce((n, r) => n + r.n, 0),
      sold: count('sold'),
      unsold: count('unsold'),
      ended: count('ended'),
      active: count('active'),
      deleted: count('deleted'),
      sales_total: rows.find(r => r.status === 'sold')?.sales || 0
    };
  }
  // Report-only: admin export rows with the confidential payload.
  // Deliberately separate from auctions() so participant-facing lists never carry payload.
  reportAuctions() {
    const payloads = new Map(this.all('SELECT id,payload FROM auctions').map(r => [r.id, r.payload]));
    return this.auctions(true).map(a => ({ ...a, payload: payloads.get(a.id) ?? null }));
  }
  report(actor) {
    this.admin(actor);
    return this.transaction(() => {
      this.snapshot('report-generated');
      return {
        version: 1,
        mode: 'backend',
        unit: 'budget',
        generatedAt: this.now(),
        settings: this.settings(),
        users: this.all('SELECT id,name,email AS identifier,role,budget,disabled FROM users'),
        auctions: this.reportAuctions(),
        summary: this.salesSummary(),
        bids: this.all('SELECT * FROM bids ORDER BY rowid'),
        ledger: this.all('SELECT * FROM ledger ORDER BY id'),
        events: this.all('SELECT * FROM events ORDER BY id'),
        snapshots: this.all('SELECT * FROM snapshots ORDER BY id').map(s => ({
          ...s,
          state: JSON.parse(s.state)
        })),
        rounds: this.all('SELECT * FROM rounds ORDER BY id').map(r => ({
          ...r,
          detail: JSON.parse(r.detail)
        })),
        activity: this.all('SELECT * FROM activity ORDER BY id').map(r => ({
          ...r,
          detail: JSON.parse(r.detail)
        })),
        presence: this.presence()
      };
    });
  }
  listStateAt(time, actor) {
    this.admin(actor);
    integer(time, 0, Number.MAX_SAFE_INTEGER);
    const state = this.one('SELECT * FROM snapshots WHERE created_at<=? ORDER BY created_at DESC,id DESC LIMIT 1', time);
    return state ? {
      ...state,
      state: JSON.parse(state.state),
      requestedAt: time
    } : {
      state: [],
      requestedAt: time,
      reason: 'No recorded state at this time'
    };
  }
  close() {
    this.db.close();
  }
}
installSellerBots(MarketStore, { MarketError, check });
module.exports = {
  MarketStore,
  MarketError,
  check,
  integer,
  dataDescription
};
