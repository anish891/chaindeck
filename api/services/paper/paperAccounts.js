// Paper trading accounts: storage, locking, market data and the per-minute tick around the pure engine (paperEngine.js).
//
//   pt:index          hash    id -> { id, name, kind, symbol, createdAt, active } (active = has positions or live orders)
//   pt:acct:{id}      string  the whole account state as JSON (small: capped order and trade history)
//   pt:lock:{id}      string  short-lived lock so a page request and the cron tick never write over each other
//
// An account may carry an optional daily loss limit (state.risk.maxDailyLoss, rupees). Once the day's loss reaches it,
// orders that open or add to a position are refused (DAILY_LOSS_LIMIT) until the next session; orders that only reduce a
// position always go through. Accounts without one behave exactly as before.
//   pt:settle:{expiry} string NIFTY settlement price used for that expiry (so every account settles at the same price)
//   pt:settle:SENSEX:{expiry}  the same for SENSEX
//
// Each account trades one index, NIFTY or SENSEX (state.symbol; accounts made before SENSEX have none and are NIFTY).
//   pt:keys           hash    keyId -> agent API key record (only a SHA-256 of the key is stored, never the key)
//   pt:keys:used      hash    keyId -> when the key was last used (apart from the record, so it can never undo a revoke)
//   pt:q:{keyId}:...  string  order counters per key per minute and per day (fixed windows)
//   pt:idem:{keyId}:{k} string the result of an agent request sent with an Idempotency-Key, kept a day
//
// Upstash cost: a write is lock + get + set + hset + del (5 commands). The tick only opens accounts that are active.

const crypto = require('crypto');
const engine = require('./paperEngine');
const calendar = require('../market/calendar');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const LOCK_TTL_SEC = 10;
const LOCK_TRIES = 20;
const LOCK_WAIT_MS = 150;
const SETTLE_AFTER_MS = 15 * 60000; // settle 15 minutes after the expiry close, once the official close is published
const MAX_ACCOUNTS = 20;
const AGENT = { ordersPerMinute: 10, ordersPerDay: 300, keysPerAccount: 5, backtestsPerMinute: 5 };
const KEY_RE = /^cdp_([0-9a-f]{8})_([0-9a-f]{48})$/;
const IDEM_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SCOPES = new Set(['read', 'trade']);
const RISK = { minDailyLoss: 100, maxDailyLoss: 1e8 };
const sha256hex = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const IST_OFFSET_MS = 330 * 60 * 1000;
const istYmd = ms => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

const IDEM_MISMATCH = 'This Idempotency-Key was already used for a different request. Use a new key for a new order.';
const checkIdemKey = k => { if (!IDEM_RE.test(k)) throw codedError('BAD_IDEMPOTENCY_KEY', 'Idempotency-Key: 1 to 64 letters, digits or _ . : -'); };
/** JSON with the keys in a fixed order, so the same request always hashes the same. */
const stableJson = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
/** What placeOrder and idempotent need to recognise a repeated request, or null without an Idempotency-Key. `who` keeps callers apart. */
function idemFor(who, idemKey, body) {
  if (idemKey === undefined || idemKey === null || idemKey === '') return null;
  checkIdemKey(idemKey);
  return { key: sha256hex(`${who}|${idemKey}`).slice(0, 32), hash: sha256hex(stableJson(body || {})).slice(0, 32) };
}

const safeParse = s => { try { return JSON.parse(s); } catch (e) { return null; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * deps:
 *   store        storage.js-compatible (get, set, setNx, del, hset, hgetall, hdel)
 *   loadRaw      (expiry | null, symbol) => { raw, allExpiries, targetExpiry, stale }   (optionChain.fetchRawOptionChain)
 *   loadSettle   (expiry, symbol) => settlement spot or null                     (the index's daily close on the expiry date)
 *   lotSizeFor   (symbol) => lot size for an index other than NIFTY (NIFTY always uses cfg.lotSize)
 *   now          () => epoch ms
 *   isMarketOpen (ms) => boolean
 */
function createService({ store, loadRaw, loadSettle, now = Date.now, isMarketOpen = ms => calendar.isMarketOpenAt(ms), cfg = engine.DEFAULTS, lotSizeFor = () => null }) {
  const acctKey = id => `pt:acct:${id}`;
  const symbolOf = s => engine.accountSymbol(s);
  const normSymbol = sym => {
    const s = String(sym === undefined || sym === null ? 'NIFTY' : sym).toUpperCase();
    if (!engine.PAPER_SYMBOLS.includes(s)) throw codedError('BAD_SYMBOL', `index must be one of ${engine.PAPER_SYMBOLS.join(', ')}.`);
    return s;
  };
  /** Engine config for an index; NIFTY is `cfg` itself, so NIFTY accounts behave exactly as before. */
  const cfgFor = sym => (sym === 'NIFTY' ? cfg : engine.configFor(sym, cfg, lotSizeFor(sym)));
  const lockKey = id => `pt:lock:${id}`;

  // ── storage ──

  async function listAccounts() {
    const all = await store.hgetall('pt:index');
    return Object.values(all).map(safeParse).filter(Boolean).sort((a, b) => a.createdAt - b.createdAt);
  }

  async function load(id) {
    const state = safeParse(await store.get(acctKey(id)));
    if (!state) throw codedError('NOT_FOUND', 'No such paper account.');
    return state;
  }

  /** Save an account. With `token`, only while that token still holds the account's lock. */
  async function save(state, token = null) {
    const active = Object.keys(state.positions).length > 0 || state.orders.some(engine.isLive);
    const json = JSON.stringify(state);
    if (token && store.setIfLocked) {
      if (!(await store.setIfLocked(lockKey(state.id), token, acctKey(state.id), json))) throw codedError('BUSY', 'The account was changed by something else meanwhile. Try again.');
    } else await store.set(acctKey(state.id), json);
    await store.hset('pt:index', state.id, JSON.stringify({ id: state.id, name: state.name, kind: state.kind, symbol: symbolOf(state), createdAt: state.createdAt, active }));
  }

  /** Run `fn(token)` while holding the lock of account `id` (which need not exist yet). */
  async function locked(id, fn) {
    const token = crypto.randomBytes(8).toString('hex');
    let got = false;
    for (let i = 0; i < LOCK_TRIES && !got; i++) {
      got = await store.setNx(lockKey(id), token, LOCK_TTL_SEC);
      if (!got) await sleep(LOCK_WAIT_MS);
    }
    if (!got) throw codedError('BUSY', 'The account is busy. Try again.');
    try {
      return await fn(token);
    } finally {
      // never release a lock that expired and now belongs to someone else
      if (store.delIf) await store.delIf(lockKey(id), token);
      else if ((await store.get(lockKey(id))) === token) await store.del(lockKey(id));
    }
  }

  /** Run `fn(state)` under the account lock; save whatever state it returns (or nothing when it returns null). */
  async function withAccount(id, fn) {
    return locked(id, async token => {
      const state = await load(id);
      const out = await fn(state);
      if (out && out.state && out.state !== state) await save(out.state, token);
      return out;
    });
  }

  // ── market data ──

  /** Books of one index for the given expiries plus the tradable list. Unknown or expired expiries are skipped, not fetched. */
  async function loadBook(expiries = [], symbol = 'NIFTY') {
    const first = await loadRaw(null, symbol);
    const t = now();
    const allowed = engine.tradableExpiries(first.allExpiries, t, cfg.maxExpiries);
    const wanted = [...new Set(expiries)].filter(e => allowed.includes(e) && e !== first.targetExpiry);
    const rest = await Promise.all(wanted.map(e => loadRaw(e, symbol).then(r => engine.buildBook(r.raw, e, { stale: r.stale, symbol })).catch(() => null)));
    const book = engine.mergeBooks([engine.buildBook(first.raw, first.targetExpiry, { stale: first.stale, symbol }), ...rest]);
    // a requested expiry that failed to load must not look like "no orders to fill": mark the whole book stale
    if (rest.some(b => b === null)) book.stale = true;
    return { book, allowed, allExpiries: first.allExpiries };
  }

  const heldExpiries = state => [...new Set([...Object.values(state.positions).map(p => p.expiry), ...state.orders.filter(engine.isLive).map(o => o.expiry)])];

  // ── account actions ──

  async function createAccount({ id, name, startingCapital = cfg.startingCapital, kind = 'human', symbol }) {
    const sym = normSymbol(symbol);
    if (!ID_RE.test(String(id || ''))) throw codedError('BAD_ID', 'Account id: lowercase letters, digits and dashes, up to 24 characters.');
    if (!Number.isFinite(startingCapital) || startingCapital < 10000 || startingCapital > 1e8) throw codedError('BAD_CAPITAL', 'Starting capital must be between 10,000 and 10,00,00,000.');
    if (name !== undefined && (typeof name !== 'string' || name.length > 40)) throw codedError('BAD_NAME', 'Name must be at most 40 characters.');
    // one creation at a time (whatever the id), so two requests at once cannot both pass the "is it taken" and limit checks
    return locked('~create', async () => {
      const existing = await listAccounts();
      if (existing.some(a => a.id === id)) throw codedError('EXISTS', 'That account id is taken.');
      if (existing.length >= MAX_ACCOUNTS) throw codedError('TOO_MANY_ACCOUNTS', `At most ${MAX_ACCOUNTS} paper accounts.`);
      const state = engine.newAccount({ id, name, nowMs: now(), startingCapital: Math.round(startingCapital), kind, symbol: sym });
      await save(state);
      return state;
    });
  }

  async function resetAccount(id) {
    const out = await withAccount(id, state => ({
      state: {
        ...engine.newAccount({ id: state.id, name: state.name, nowMs: now(), startingCapital: state.startingCapital, kind: state.kind, symbol: symbolOf(state) }),
        agentsPaused: !!state.agentsPaused,
        ...(state.risk && { risk: state.risk })
      }
    }));
    return out.state;
  }

  async function deleteAccount(id) {
    await locked(id, async () => {
      await load(id);
      // keys first: a key must never outlive its account, even if a later step fails
      for (const k of await listKeys(id)) {
        if (!k.revokedAt) await revokeKey(id, k.keyId);
        await store.hdel('pt:keys:used', k.keyId);
      }
      await store.hdel('pt:index', id);
      await store.del(acctKey(id));
    });
  }

  /** Account summary at current prices (read only; no lock). */
  async function getSummary(id) {
    const state = await load(id);
    const sym = symbolOf(state);
    let book = null;
    try { book = (await loadBook(heldExpiries(state), sym)).book; } catch (e) { book = null; }
    return { summary: engine.summarize(state, book, cfgFor(sym)), state, risk: riskStatus(state, book, cfgFor(sym), now()) };
  }

  /** Which index an account trades. */
  async function accountSymbol(id) {
    return symbolOf(await load(id));
  }

  // ── daily loss limit ──

  /** Equity the day started with: the last recorded close before today, or the starting capital on a new account. */
  function dayStartEquity(state, t) {
    const today = istYmd(t);
    const prior = (state.curve || []).filter(p => p.ymd < today);
    return prior.length ? prior[prior.length - 1].equity : state.startingCapital;
  }

  /** Where the account stands against its daily loss limit, or null when it has none. */
  function riskStatus(state, book, acfg, t) {
    const limit = state.risk && state.risk.maxDailyLoss;
    if (!(limit > 0)) return null;
    const dayPnl = Math.round((engine.summarize(state, book, acfg).equity - dayStartEquity(state, t)) * 100) / 100;
    return { maxDailyLoss: limit, dayPnl, breached: dayPnl <= -limit };
  }

  /** Can this order only shrink a position? One that rests must also fit beside the orders already resting on that side. */
  function onlyReduces(before, { order, trade, state }) {
    if (!engine.onlyReduces(before, order)) return false;
    return !!trade || !engine.cancelRiskAdding(state, 0, '').cancelled.includes(order.id);
  }

  /** The refusal for an order (as the engine placed it) the daily loss limit stops, or null when it may go ahead. */
  function lossLimitRefusal(before, placed, book, acfg, t) {
    const risk = riskStatus(before, book, acfg, t);
    if (!risk || !risk.breached || onlyReduces(before, placed)) return null;
    return {
      code: 'DAILY_LOSS_LIMIT',
      message: `Daily loss limit reached: this account is down ${Math.abs(risk.dayPnl).toFixed(2)} today against a limit of ${risk.maxDailyLoss}. Orders that reduce a position still go through; new ones are accepted again next session.`
    };
  }

  /** Set (a number of rupees) or clear (null) the account's daily loss limit. */
  async function setRiskLimits(id, { maxDailyLoss } = {}) {
    const clear = maxDailyLoss === null || maxDailyLoss === undefined || maxDailyLoss === 0;
    if (!clear && !(Number.isFinite(maxDailyLoss) && maxDailyLoss >= RISK.minDailyLoss && maxDailyLoss <= RISK.maxDailyLoss)) {
      throw codedError('BAD_LIMIT', `The daily loss limit must be between ${RISK.minDailyLoss} and ${RISK.maxDailyLoss} rupees, or empty for none.`);
    }
    const out = await withAccount(id, state => {
      const next = { ...state };
      if (clear) delete next.risk; else next.risk = { maxDailyLoss: Math.round(maxDailyLoss) };
      return { state: next };
    });
    return out.state.risk || null;
  }

  /**
   * Place an order. `agent` ({ keyId, label }) marks it as an agent's: it needs a reason and respects the pause switch.
   * `strategy` ({ deploymentId, name }) marks it as a live strategy's.
   * `idem` ({ key, hash }, from idemFor) is remembered on the order itself, in the same write that places it: sending the
   * same request again returns that order (`replayed`), however the first attempt ended.
   */
  async function placeOrder(id, input, { agent = null, strategy = null, idem = null } = {}) {
    const inst = engine.parseInstrument(input && input.instrument);
    // the instrument names the index; an order for another index than the account's is refused by the engine (WRONG_INDEX)
    const { book, allowed } = await loadBook(inst ? [inst.expiry] : [], inst ? inst.symbol : 'NIFTY');
    return withAccount(id, state => {
      const twin = idem && state.orders.find(o => o.idem && o.idem.key === idem.key);
      if (twin) {
        if (twin.idem.hash !== idem.hash) throw codedError('IDEMPOTENCY_MISMATCH', IDEM_MISMATCH);
        return { ok: true, order: twin, trade: state.trades.find(x => x.orderId === twin.id) || null, replayed: true };
      }
      if (agent && state.agentsPaused) return { ok: false, error: { code: 'AGENTS_PAUSED', message: 'The owner has paused agent trading on this account.' }, state };
      const t = now();
      const acfg = cfgFor(symbolOf(state));
      const out = engine.placeOrder({ ...input, source: agent ? 'agent' : input && input.source }, state, { book, nowMs: t, marketOpen: isMarketOpen(t), allowedExpiries: allowed, cfg: acfg });
      if (!out.ok) return out;
      const stopped = lossLimitRefusal(state, out, book, acfg, t);
      if (stopped) return { ok: false, error: stopped, state };
      let next = engine.recordMarks(out.state, book);
      // past the limit, an order that closes a position may leave another one resting that would now open a new one
      const risk = riskStatus(state, book, acfg, t);
      if (risk && risk.breached) next = engine.cancelRiskAdding(next, t, 'DAILY_LOSS_LIMIT').state;
      if (idem) for (const o of next.orders) if (o.id === out.order.id) o.idem = { key: idem.key, hash: idem.hash };
      if (agent) {
        // the order and any bracket exits it spawned remember which key placed them
        for (const o of next.orders) if (o.id === out.order.id || o.parentId === out.order.id) o.agent = { keyId: agent.keyId, label: agent.label };
      }
      if (strategy) {
        for (const o of next.orders) if (o.id === out.order.id) o.strategy = { deploymentId: strategy.deploymentId, name: strategy.name };
      }
      return { ...out, state: next, order: next.orders.find(o => o.id === out.order.id) || out.order };
    });
  }

  async function setAgentsPaused(id, paused) {
    return withAccount(id, state => ({ ok: true, state: { ...state, agentsPaused: !!paused } }));
  }

  // ── agent API keys ──

  const publicKey = k => ({ keyId: k.keyId, accountId: k.accountId, label: k.label, scope: k.scope, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null, revokedAt: k.revokedAt || null });

  const lastUsed = new Map(); // keyId -> when this instance last wrote it down

  async function allKeys() {
    return Object.values(await store.hgetall('pt:keys')).map(safeParse).filter(Boolean);
  }

  async function listKeys(accountId) {
    const [keys, used] = await Promise.all([allKeys(), store.hgetall('pt:keys:used')]);
    return keys.filter(k => k.accountId === accountId).sort((a, b) => a.createdAt - b.createdAt)
      .map(k => publicKey({ ...k, lastUsedAt: Math.max(Number(used[k.keyId]) || 0, k.lastUsedAt || 0) }));
  }

  /** New key for an account. The key itself is returned once and only its hash is kept. */
  async function createKey(accountId, { label, scope = 'trade' } = {}) {
    if (typeof label !== 'string' || !label.trim() || label.length > 40) throw codedError('BAD_LABEL', 'Give the key a name of up to 40 characters, for example Claude.');
    if (!SCOPES.has(scope)) throw codedError('BAD_SCOPE', 'scope must be read or trade.');
    // under the account's lock: the limit holds for simultaneous requests, and the account cannot be deleted meanwhile
    return locked(accountId, async () => {
      await load(accountId);
      const live = (await allKeys()).filter(k => k.accountId === accountId && !k.revokedAt);
      if (live.length >= AGENT.keysPerAccount) throw codedError('TOO_MANY_KEYS', `At most ${AGENT.keysPerAccount} active keys per account. Revoke one first.`);
      const keyId = crypto.randomBytes(4).toString('hex');
      const token = `cdp_${keyId}_${crypto.randomBytes(24).toString('hex')}`;
      const record = { keyId, accountId, label: label.trim(), scope, createdAt: now(), lastUsedAt: null, revokedAt: null, hash: sha256hex(token) };
      await store.hset('pt:keys', keyId, JSON.stringify(record));
      return { token, key: publicKey(record) };
    });
  }

  async function revokeKey(accountId, keyId) {
    const record = (await allKeys()).find(k => k.keyId === keyId && k.accountId === accountId);
    if (!record) throw codedError('NOT_FOUND', 'No such key.');
    if (!record.revokedAt) {
      record.revokedAt = now();
      await store.hset('pt:keys', keyId, JSON.stringify(record));
    }
    return publicKey(record);
  }

  /** The key's record for a valid, unrevoked key; null otherwise. Constant-time on the secret part. */
  async function authenticate(token) {
    const m = KEY_RE.exec(String(token || ''));
    if (!m) return null;
    const record = (await allKeys()).find(k => k.keyId === m[1]);
    if (!record || record.revokedAt) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sha256hex(token), 'hex'), Buffer.from(record.hash, 'hex'))) return null;
    const t = now();
    // At most one write per key every 5 minutes, and never to the key's own record: this copy of it may already be out of
    // date, and writing it back would undo a revoke made in the meantime.
    if (t - (lastUsed.get(record.keyId) || 0) > 5 * 60000) {
      lastUsed.set(record.keyId, t);
      await store.hset('pt:keys:used', record.keyId, String(t)).catch(() => {});
    }
    return publicKey(record);
  }

  /** Count one order attempt against the key's per-minute and per-day allowance. Throws RATE_LIMITED when over. */
  async function consumeOrderQuota(keyId) {
    const t = now();
    const perMinute = await store.incr(`pt:q:${keyId}:m:${Math.floor(t / 60000)}`, 120);
    if (perMinute > AGENT.ordersPerMinute) throw codedError('RATE_LIMITED', `At most ${AGENT.ordersPerMinute} order requests a minute per key.`);
    const perDay = await store.incr(`pt:q:${keyId}:d:${istYmd(t)}`, 2 * 86400);
    if (perDay > AGENT.ordersPerDay) throw codedError('RATE_LIMITED', `At most ${AGENT.ordersPerDay} order requests a day per key.`);
  }

  /** Count one backtest run against the key's per-minute allowance (backtests are CPU work, so they get their own, lower one). */
  async function consumeBacktestQuota(keyId) {
    const n = await store.incr(`pt:q:${keyId}:bt:${Math.floor(now() / 60000)}`, 120);
    if (n > AGENT.backtestsPerMinute) throw codedError('RATE_LIMITED', `At most ${AGENT.backtestsPerMinute} backtests a minute per key.`);
  }

  /**
   * Run `fn` at most once per (key, Idempotency-Key): a retried request gets the first answer back instead of placing a
   * second order. Without an idempotency key it simply runs. Only results that `keep` accepts are remembered (placed
   * orders): a refused order releases the key, so the same request can be retried once it can succeed. The same key with a
   * different body (`hash`) is an error. This record can be lost (storage failing after the order went in); the copy on
   * the order itself (placeOrder's `idem`) is what makes a second order impossible.
   */
  async function idempotent(keyId, idemKey, fn, { keep = () => true, hash = null } = {}) {
    if (idemKey === undefined || idemKey === null || idemKey === '') return fn();
    checkIdemKey(idemKey);
    const k = `pt:idem:${keyId}:${idemKey}`;
    const claimed = await store.setNx(k, JSON.stringify({ pending: true, hash }), 60);
    if (!claimed) {
      const seen = safeParse(await store.get(k));
      if (seen && seen.hash && hash && seen.hash !== hash) throw codedError('IDEMPOTENCY_MISMATCH', IDEM_MISMATCH);
      if (!seen || seen.pending) throw codedError('IN_PROGRESS', 'A request with this Idempotency-Key is still being handled.');
      return { ...seen.result, replayed: true };
    }
    let result;
    try {
      result = await fn();
    } catch (e) {
      await store.del(k).catch(() => {});
      throw e;
    }
    // the answer is known; failing to remember it must not turn a placed order into an error
    try {
      if (keep(result)) await store.set(k, JSON.stringify({ result, hash }), 86400);
      else await store.del(k);
    } catch (e) {
      console.error('paper: could not save an idempotency record:', e.message);
      await store.del(k).catch(() => {});
    }
    return result;
  }

  async function cancelOrder(id, orderId) {
    return withAccount(id, state => engine.cancelOrder(orderId, state, now()));
  }

  /** What placing this order would do (fill price, charges, free cash after), without saving anything. */
  async function previewOrder(id, input) {
    const state = await load(id);
    const sym = symbolOf(state);
    const acfg = cfgFor(sym);
    const inst = engine.parseInstrument(input && input.instrument);
    const { book, allowed } = await loadBook(inst && inst.symbol === sym ? [inst.expiry] : [], sym);
    const t = now();
    const before = engine.summarize(state, book, acfg);
    const out = engine.placeOrder(input, state, { book, nowMs: t, marketOpen: isMarketOpen(t), allowedExpiries: allowed, cfg: acfg });
    if (!out.ok) return { ok: false, error: out.error, availableBefore: before.available };
    const stopped = lossLimitRefusal(state, out, book, acfg, t);
    if (stopped) return { ok: false, error: stopped, availableBefore: before.available };
    const after = engine.summarize(out.state, book, acfg);
    return {
      ok: true,
      resting: !out.trade,
      fill: out.trade ? { price: out.trade.price, qty: out.trade.qty, charges: out.trade.charges } : null,
      availableBefore: before.available,
      availableAfter: after.available,
      marginAfter: after.margin
    };
  }

  /** Option chain of one index for the order ticket: the tradable expiries and strikes around the money for one of them. */
  async function market(expiry, { width = 12, symbol = 'NIFTY' } = {}) {
    const sym = normSymbol(symbol);
    const acfg = cfgFor(sym);
    let m = await loadBook(expiry ? [expiry] : [], sym);
    const exp = expiry && m.allowed.includes(expiry) ? expiry : m.allowed[0];
    if (exp && !m.book.expiries.includes(exp)) m = await loadBook([exp], sym);
    const t = now();
    const { book } = m;
    const byStrike = new Map();
    for (const [key, q] of Object.entries(book.quotes)) {
      const inst = engine.parseInstrument(key);
      if (!inst || inst.expiry !== exp) continue;
      const row = byStrike.get(inst.strike) || { strike: inst.strike, CE: null, PE: null };
      row[inst.optionType] = { ltp: q.ltp, bid: q.bid, ask: q.ask, iv: q.iv, oi: q.oi };
      byStrike.set(inst.strike, row);
    }
    const rows = [...byStrike.values()].sort((a, b) => a.strike - b.strike);
    let atm = 0;
    rows.forEach((r, i) => { if (Math.abs(r.strike - book.spot) < Math.abs(rows[atm].strike - book.spot)) atm = i; });
    const strikes = rows.slice(Math.max(0, atm - width), atm + width + 1);
    const marketOpen = isMarketOpen(t);
    return {
      symbol: sym,
      asOf: book.asOf,
      spot: book.spot,
      marketOpen,
      health: engine.bookHealth(book, t, { marketOpen, cfg: acfg }),
      expiries: m.allowed,
      expiry: exp || null,
      lotSize: acfg.lotSize,
      atmStrike: rows[atm] ? rows[atm].strike : null,
      strikes
    };
  }

  // ── settlement ──

  /** One settlement price per index and expiry, shared by every account. NIFTY keeps its original storage key. */
  async function settlementPrice(expiry, symbol = 'NIFTY') {
    const key = symbol === 'NIFTY' ? `pt:settle:${expiry}` : `pt:settle:${symbol}:${expiry}`;
    const saved = await store.get(key);
    if (saved && Number(saved) > 0) return Number(saved);
    const px = await loadSettle(expiry, symbol).catch(() => null);
    if (!(px > 0)) return null;
    await store.set(key, String(px), 90 * 24 * 3600);
    return px;
  }

  // ── per-minute tick ──

  /**
   * Fill resting orders, expire DAY orders, settle expired contracts and record the day's equity, for every active
   * account. Safe to run as often as you like: every step is idempotent for the same book.
   */
  async function tick() {
    const t = now();
    await store.set('pt:lasttick', String(t), 600);
    const accounts = (await listAccounts()).filter(a => a.active);
    if (!accounts.length) return { accounts: 0, fills: 0, settled: 0 };
    const states = await Promise.all(accounts.map(a => load(a.id).catch(() => null)));
    // one book per index that some active account trades
    const bySymbol = {};
    for (const st of states.filter(Boolean)) {
      const sym = symbolOf(st);
      const g = bySymbol[sym] || (bySymbol[sym] = { expiries: new Set(), market: null, due: [], prices: {} });
      for (const e of heldExpiries(st)) g.expiries.add(e);
    }
    for (const [sym, g] of Object.entries(bySymbol)) {
      const expiries = [...g.expiries];
      try { g.market = await loadBook(expiries, sym); } catch (e) { g.market = null; }
      // expiries whose close has passed (and settlement window has opened) and that someone still holds
      g.due = expiries.filter(e => { const c = engine.expiryCloseMs(e); return c && t >= c + SETTLE_AFTER_MS; });
      for (const e of g.due) g.prices[e] = await settlementPrice(e, sym);
    }
    const groupOf = st => bySymbol[symbolOf(st)] || { market: null, due: [], prices: {} };

    const marketOpen = isMarketOpen(t);
    const afterClose = t >= engine.sessionCloseMs(t) && calendar.isTradingDay(t);
    // Only lock and rewrite an account that has something to do this minute: live orders to work or expire, a contract to
    // settle, or today's closing equity still to record. Holding positions alone needs nothing until the close.
    const needsWork = st => st && (
      st.orders.some(engine.isLive) ||
      Object.values(st.positions).some(p => groupOf(st).due.includes(p.expiry)) ||
      (afterClose && (!st.curve.length || st.curve[st.curve.length - 1].ymd !== istYmd(t)))
    );
    let fills = 0, settled = 0;
    for (const [n, a] of accounts.entries()) {
      if (!needsWork(states[n])) continue;
      try {
        await withAccount(a.id, state => {
          const { market, due, prices } = groupOf(state);
          const acfg = cfgFor(symbolOf(state));
          let s = state;
          let changed = false;
          if (market) {
            // once the day's loss limit is reached, nothing resting may open or add to a position any more
            if (engine.bookHealth(market.book, t, { marketOpen, cfg: acfg }).ok) {
              const risk = riskStatus(s, market.book, acfg, t);
              const c = risk && risk.breached ? engine.cancelRiskAdding(s, t, 'DAILY_LOSS_LIMIT') : null;
              if (c && c.changed) { s = c.state; changed = true; }
            }
            const m = engine.matchOrders(s, market.book, t, { marketOpen, cfg: acfg });
            if (m.changed) { s = m.state; changed = true; fills += m.trades.length; }
          }
          const ex = engine.expireOrders(s, t);
          if (ex.changed) { s = ex.state; changed = true; }
          for (const e of due) {
            const st = engine.settleExpiry(s, e, prices[e], t, { cfg: acfg });
            if (st.changed) { s = st.state; changed = true; settled += st.trades.length; }
          }
          // one equity point per trading day, written from the close onward
          const last = s.curve[s.curve.length - 1];
          if (afterClose && (!last || last.ymd !== istYmd(t) || changed)) {
            s = engine.recordEquity(s, engine.summarize(s, market && market.book, acfg).equity, t);
            changed = true;
          }
          // marks ride along with a real change; on their own they are not worth a write every minute
          return changed ? { state: market ? engine.recordMarks(s, market.book) : s } : null;
        });
      } catch (e) {
        console.error(`paper tick: account ${a.id} failed:`, e.message);
      }
    }
    const groups = Object.values(bySymbol);
    return { accounts: accounts.length, fills, settled, dataOk: groups.length > 0 && groups.every(g => !!g.market && !g.market.book.stale) };
  }

  /** When any tick last ran (the cron job's, or a page's), in epoch ms; 0 if not within the last 10 minutes. */
  async function lastTickAt() {
    return Number(await store.get('pt:lasttick')) || 0;
  }

  return {
    lastTickAt, listAccounts, createAccount, resetAccount, deleteAccount, getSummary, accountSymbol, placeOrder, previewOrder, cancelOrder, market, tick, loadBook, settlementPrice,
    setAgentsPaused, setRiskLimits, listKeys, createKey, revokeKey, authenticate, consumeOrderQuota, consumeBacktestQuota, idempotent
  };
}

/** The service wired to real storage, the option chain feed (Upstox, or NSE for NIFTY) and daily candles. */
function defaultService() {
  const store = require('../storage/storage');
  const { fetchRawOptionChain } = require('../market/optionChain');
  const candles = require('../market/candles');
  const { lotSizeFor } = require('../providers/upstoxChain');
  const loadSettle = async (expiry, symbol = 'NIFTY') => {
    const ymd = calendar.nseDateToYmd(expiry);
    const { candles: daily } = await candles.getCandles('1d', { symbol });
    const bar = (daily || []).find(c => candles.istDay(c.t) === ymd);
    return bar ? bar.c : null;
  };
  return createService({ store, loadRaw: (e, symbol = 'NIFTY') => fetchRawOptionChain(symbol, e), loadSettle, lotSizeFor: sym => lotSizeFor(sym) });
}

module.exports = { createService, defaultService, idemFor, ID_RE, AGENT, RISK };
