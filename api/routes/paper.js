// Paper trading API (owner only). Mounted at /api/paper.
//
//   GET    /session                      { configured, signedIn }
//   POST   /session                      { secret } -> sets the session cookie
//   DELETE /session                      signs out
//   POST   /session/revoke-all           signs out every browser (ends all sessions issued so far)
//   GET    /market?expiry=&symbol=       option chain for the order ticket (nearest four expiries; NIFTY or SENSEX)
//   GET    /accounts                     list (creates the default account on first use)
//   POST   /accounts                     { id, name, startingCapital, symbol } (symbol NIFTY by default, or SENSEX)
//   GET    /accounts/:id                 summary, orders, trades, equity curve
//   POST   /accounts/:id/orders          place an order
//   POST   /accounts/:id/orders/preview  what an order would do, nothing saved
//   DELETE /accounts/:id/orders/:orderId cancel
//   POST   /accounts/:id/reset           start over with the same capital
//   DELETE /accounts/:id                 remove the account
//   GET    /accounts/:id/keys            agent API keys (never the keys themselves)
//   POST   /accounts/:id/keys            { label, scope } -> the new key, shown once
//   DELETE /accounts/:id/keys/:keyId     revoke
//   POST   /accounts/:id/agents          { paused } pause or resume agent trading on the account
//   POST   /accounts/:id/risk            { maxDailyLoss } rupees, or null for none: the account's daily loss limit
//   GET    /strategies                   saved strategies and the presets
//   POST   /strategies                   { strategy } save a new one
//   PUT    /strategies/:sid              { strategy } replace a saved one
//   DELETE /strategies/:sid              remove
//   POST   /backtest                     { strategy, accountId? } backtest on 60 sessions (capital from the account)
//   GET    /deployments                  live strategies with their live results
//   POST   /deployments                  { strategyId, accountId } deploy a saved strategy
//   POST   /deployments/:did/status      { status: active | paused | stopped }
//   DELETE /deployments/:did             remove a stopped deployment
//   GET    /accounts/:id/analytics       performance, split by who traded and by tag
//   GET    /compare                      every account side by side
//   GET    /accounts/:id/export?kind=    trades or orders as CSV
//   /v1/...                              the agent API (routes/paperAgent.js), authenticated by agent key instead

const crypto = require('crypto');
const express = require('express');
const {
  rateLimit, clientIp, requirePaperOwner, isPaperOwner, paperSignIn, paperSignOutCookie, paperSecret, isProduction, isPlausibleExpiry, sendError,
  setSessionsNotBefore, getSessionsNotBefore
} = require('../middleware/security');
const { defaultService, idemFor, ID_RE } = require('../services/paper/paperAccounts');
const { defaultStrategyService } = require('../services/paper/paperStrategies');
const { createLiveService } = require('../services/paper/strategyLive');
const analytics = require('../services/paper/paperAnalytics');

const router = express.Router();
const SIGN_IN = { windowMs: 15 * 60 * 1000, max: 10 };
const signInLimit = rateLimit({ ...SIGN_IN, name: 'paper-signin' });
/**
 * The same limit counted in storage. On serverless every instance has its own memory, so the limiter above lets through
 * 10 tries per instance; this one is shared. If storage is down the per-instance limit still applies.
 */
async function sharedSignInLimit(req, res, next) {
  const window = Math.floor(Date.now() / SIGN_IN.windowMs);
  // the address is stored only as a keyed hash
  const who = crypto.createHmac('sha256', paperSecret() || 'dev').update(clientIp(req)).digest('hex').slice(0, 24);
  let n = 0;
  try { n = await sessionStore().incr(`pt:signin:${window}:${who}`, SIGN_IN.windowMs / 1000); } catch (err) { console.error('paper sign-in: shared limit unavailable:', err.message); }
  if (n <= SIGN_IN.max) return next();
  res.set('Retry-After', String(Math.ceil(((window + 1) * SIGN_IN.windowMs - Date.now()) / 1000)));
  return res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });
}
// An open page works resting orders itself only when the cron job seems to be missing (no tick for 90 seconds), so the
// two never duplicate each other's storage traffic.
const TICK_EVERY_MS = 60 * 1000;
const CRON_GRACE_MS = 90 * 1000;

let service = null;
const svc = () => service || (service = defaultService());
let strategyService = null;
const strategies = () => strategyService || (strategyService = defaultStrategyService());
let liveService = null;
const live = () => liveService || (liveService = createLiveService({
  store: require('../services/storage/storage'),
  accounts: svc(),
  loadLive: (interval, symbol = 'NIFTY') => require('../services/market/candles').getLiveData(interval, { symbol })
}));
const backtestLimit = rateLimit({ windowMs: 60 * 1000, max: 20, name: 'paper-backtest' });
let lastTick = 0;

/** Test hook: swap in a service built on a fake store and feed. */
router.setService = s => { service = s; lastTick = 0; };
router.service = svc;
router.setStrategyService = s => { strategyService = s; };
router.setLiveService = s => { liveService = s; };
router.live = live;

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(express.json({ limit: '8kb' }));

const STATUS = {
  NOT_FOUND: 404, BUSY: 409, EXISTS: 409, TOO_MANY_ACCOUNTS: 409, TOO_MANY_KEYS: 409,
  BAD_ID: 400, BAD_CAPITAL: 400, BAD_NAME: 400, BAD_LABEL: 400, BAD_SCOPE: 400, BAD_STRATEGY: 400, TOO_MANY_STRATEGIES: 409,
  TOO_MANY_DEPLOYMENTS: 409, ACCOUNT_IN_USE: 409, BAD_STATUS: 400, STOPPED: 409, NOT_STOPPED: 409,
  BAD_SYMBOL: 400, WRONG_INDEX: 409, BAD_LIMIT: 400, BAD_IDEMPOTENCY_KEY: 400, IDEMPOTENCY_MISMATCH: 422
};

/** Known, user-facing errors keep their message; anything else is logged and hidden. */
function fail(res, err, context) {
  if (err && err.code && STATUS[err.code]) return res.status(STATUS[err.code]).json({ ok: false, code: err.code, error: err.message });
  return sendError(res, 502, context, err);
}

const validId = (req, res, next) => (ID_RE.test(req.params.id) ? next() : res.status(400).json({ ok: false, error: 'Bad account id.' }));

// ── session ──

// "Sign out everywhere" is one timestamp in storage: sessions issued before it are refused (middleware/security.js).
// Each server instance keeps its own copy and reads it again at most once a minute, so when several instances are
// running (serverless) a sign-out made on one reaches the others within that minute. If storage cannot be read the
// last known value stays in use and it is asked for again on the next request. An instance that has never read it cannot
// tell a signed-out cookie from a good one, so it accepts none until it has (`Authorization: Bearer` keeps working).
const SESSION_EPOCH_KEY = 'pt:sessions:notbefore';
const SESSION_EPOCH_TTL_MS = 60 * 1000;
let epochStore = null;
const sessionStore = () => epochStore || require('../services/storage/storage');
let epochLoadedAt = 0;
let epochLoading = null;
function loadSessionEpoch() {
  if (epochLoadedAt && Date.now() - epochLoadedAt < SESSION_EPOCH_TTL_MS) return Promise.resolve();
  if (!epochLoading) {
    epochLoading = sessionStore().get(SESSION_EPOCH_KEY)
      .then(v => { setSessionsNotBefore(Math.max(getSessionsNotBefore(), Number(v) || 0)); epochLoadedAt = Date.now(); })
      .catch(err => console.error('paper sessions: could not read the sign-out marker:', err.message))
      .finally(() => { epochLoading = null; });
  }
  return epochLoading;
}
router.loadSessionEpoch = loadSessionEpoch;
/** Test hook: use this store for the marker and forget what was loaded. */
router.setSessionStore = s => { epochStore = s; epochLoadedAt = 0; epochLoading = null; setSessionsNotBefore(0); };
router.use((req, res, next) => { loadSessionEpoch().then(() => next(), () => next()); });
const sessionsUnverified = req => !epochLoadedAt && !!paperSecret() && !req.headers.authorization && /(?:^|;\s*)cd_paper=/.test(req.headers.cookie || '');
const checkSessionsKnown = (req, res, next) => (sessionsUnverified(req)
  ? res.status(503).json({ ok: false, code: 'SESSION_UNKNOWN', error: 'Your sign-in cannot be checked right now. Try again in a moment.' })
  : next());

router.get('/session', checkSessionsKnown, (req, res) => {
  res.json({ ok: true, configured: !!paperSecret() || !isProduction(), signedIn: isPaperOwner(req), needsSecret: !!paperSecret() });
});

router.post('/session', signInLimit, sharedSignInLimit, (req, res) => {
  if (!paperSecret()) {
    return isProduction()
      ? res.status(503).json({ ok: false, error: 'Paper trading is disabled until PAPER_SECRET is configured.' })
      : res.json({ ok: true, signedIn: true });
  }
  const cookie = paperSignIn(req.body && req.body.secret);
  if (!cookie) return res.status(401).json({ ok: false, error: 'That secret is not right.' });
  res.set('Set-Cookie', cookie);
  res.json({ ok: true, signedIn: true });
});

router.delete('/session', (req, res) => {
  res.set('Set-Cookie', paperSignOutCookie());
  res.json({ ok: true, signedIn: false });
});

// Ends every session issued so far, on every device (a copied or forgotten cookie included), and this one with them.
// `Authorization: Bearer <PAPER_SECRET>` is not a session and keeps working: change the secret to cut that off.
router.post('/session/revoke-all', checkSessionsKnown, requirePaperOwner, async (req, res) => {
  const at = Date.now();
  try {
    await sessionStore().set(SESSION_EPOCH_KEY, String(at));
  } catch (err) {
    return sendError(res, 502, 'Error saving the sign-out marker', err); // not saved: say so rather than pretend
  }
  setSessionsNotBefore(at);
  res.set('Set-Cookie', paperSignOutCookie());
  res.json({ ok: true, signedIn: false, revokedAt: at });
});

// the agent API authenticates with its own keys, so it sits before the owner gate
router.use('/v1', require('./paperAgent')(svc, strategies));

// everything below is owner only
router.use(checkSessionsKnown);
router.use(requirePaperOwner);

// ── market ──

router.get('/market', async (req, res) => {
  const { expiry, symbol = 'NIFTY' } = req.query;
  if (expiry !== undefined && !isPlausibleExpiry(expiry)) return res.status(400).json({ ok: false, error: 'expiry must look like 03-Nov-2026.' });
  if (!['NIFTY', 'SENSEX'].includes(symbol)) return res.status(400).json({ ok: false, code: 'BAD_SYMBOL', error: 'symbol must be NIFTY or SENSEX.' });
  try {
    res.json({ ok: true, ...(await svc().market(expiry || null, { symbol })) });
  } catch (err) {
    return fail(res, err, 'Error loading paper market');
  }
});

// ── accounts ──

router.get('/accounts', async (req, res) => {
  try {
    let accounts = await svc().listAccounts();
    if (!accounts.length) {
      await svc().createAccount({ id: 'main', name: 'My account' });
      accounts = await svc().listAccounts();
    }
    res.json({ ok: true, accounts });
  } catch (err) {
    return fail(res, err, 'Error listing paper accounts');
  }
});

router.post('/accounts', async (req, res) => {
  const b = req.body || {};
  try {
    const state = await svc().createAccount({ id: b.id, name: b.name, startingCapital: b.startingCapital === undefined ? undefined : Number(b.startingCapital), symbol: b.symbol });
    res.status(201).json({ ok: true, account: { id: state.id, name: state.name, symbol: state.symbol } });
  } catch (err) {
    return fail(res, err, 'Error creating paper account');
  }
});

router.get('/accounts/:id', validId, async (req, res) => {
  try {
    if (Date.now() - lastTick > TICK_EVERY_MS) {
      lastTick = Date.now();
      const last = await svc().lastTickAt().catch(() => 0);
      if (Date.now() - last > CRON_GRACE_MS) await svc().tick().catch(e => console.error('paper tick from page failed:', e.message));
    }
    const { summary, state, risk } = await svc().getSummary(req.params.id);
    res.json({
      ok: true,
      agentsPaused: !!state.agentsPaused,
      risk: risk || null,
      summary,
      orders: state.orders.slice(-150).reverse(),
      trades: state.trades.slice(-150).reverse(),
      curve: state.curve,
      settlements: state.settlements || [],
      createdAt: state.createdAt
    });
  } catch (err) {
    return fail(res, err, 'Error reading paper account');
  }
});

router.post('/accounts/:id/orders/preview', validId, async (req, res) => {
  try {
    res.json(await svc().previewOrder(req.params.id, { ...req.body, source: 'manual' }));
  } catch (err) {
    return fail(res, err, 'Error previewing paper order');
  }
});

router.post('/accounts/:id/orders', validId, async (req, res) => {
  try {
    // the page sends an Idempotency-Key, so a double tap or a retry after a dropped connection places one order
    const idem = idemFor('owner', req.headers['idempotency-key'], req.body);
    const out = await svc().placeOrder(req.params.id, { ...req.body, source: 'manual' }, { idem });
    if (!out.ok) return res.status(422).json({ ok: false, code: out.error.code, error: out.error.message });
    if (out.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(201).json({ ok: true, order: out.order, trade: out.trade });
  } catch (err) {
    return fail(res, err, 'Error placing paper order');
  }
});

router.delete('/accounts/:id/orders/:orderId', validId, async (req, res) => {
  if (!/^O\d{1,9}$/.test(req.params.orderId)) return res.status(400).json({ ok: false, error: 'Bad order id.' });
  try {
    const out = await svc().cancelOrder(req.params.id, req.params.orderId);
    if (!out.ok) return res.status(422).json({ ok: false, code: out.error.code, error: out.error.message });
    res.json({ ok: true, order: out.order });
  } catch (err) {
    return fail(res, err, 'Error cancelling paper order');
  }
});

router.post('/accounts/:id/reset', validId, async (req, res) => {
  try {
    await svc().resetAccount(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    return fail(res, err, 'Error resetting paper account');
  }
});

router.delete('/accounts/:id', validId, async (req, res) => {
  try {
    if (await live().runningOn(req.params.id)) return res.status(409).json({ ok: false, code: 'ACCOUNT_IN_USE', error: 'A strategy is still running on this account. Stop it first, then delete the account.' });
    await svc().deleteAccount(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    return fail(res, err, 'Error deleting paper account');
  }
});

// ── agent keys and the pause switch ──

router.get('/accounts/:id/keys', validId, async (req, res) => {
  try {
    res.json({ ok: true, keys: await svc().listKeys(req.params.id) });
  } catch (err) {
    return fail(res, err, 'Error listing agent keys');
  }
});

router.post('/accounts/:id/keys', validId, async (req, res) => {
  const b = req.body || {};
  try {
    const { token, key } = await svc().createKey(req.params.id, { label: b.label, scope: b.scope || 'trade' });
    res.status(201).json({ ok: true, token, key });
  } catch (err) {
    return fail(res, err, 'Error creating agent key');
  }
});

router.delete('/accounts/:id/keys/:keyId', validId, async (req, res) => {
  if (!/^[0-9a-f]{8}$/.test(req.params.keyId)) return res.status(400).json({ ok: false, error: 'Bad key id.' });
  try {
    res.json({ ok: true, key: await svc().revokeKey(req.params.id, req.params.keyId) });
  } catch (err) {
    return fail(res, err, 'Error revoking agent key');
  }
});

router.post('/accounts/:id/agents', validId, async (req, res) => {
  if (typeof (req.body || {}).paused !== 'boolean') return res.status(400).json({ ok: false, error: 'paused must be true or false.' });
  try {
    await svc().setAgentsPaused(req.params.id, req.body.paused);
    res.json({ ok: true, paused: req.body.paused });
  } catch (err) {
    return fail(res, err, 'Error updating agent switch');
  }
});

router.post('/accounts/:id/risk', validId, async (req, res) => {
  const v = (req.body || {}).maxDailyLoss;
  if (v !== null && typeof v !== 'number') return res.status(400).json({ ok: false, code: 'BAD_LIMIT', error: 'maxDailyLoss must be a number of rupees, or null for no limit.' });
  try {
    res.json({ ok: true, risk: await svc().setRiskLimits(req.params.id, { maxDailyLoss: v }) });
  } catch (err) {
    return fail(res, err, 'Error saving the daily loss limit');
  }
});

// ── strategies and backtests ──

router.get('/strategies', async (req, res) => {
  try {
    res.json({ ok: true, saved: await strategies().list(), presets: strategies().presets() });
  } catch (err) {
    return fail(res, err, 'Error listing strategies');
  }
});

router.post('/strategies', async (req, res) => {
  try {
    res.status(201).json({ ok: true, saved: await strategies().save((req.body || {}).strategy) });
  } catch (err) {
    return fail(res, err, 'Error saving strategy');
  }
});

router.put('/strategies/:sid', async (req, res) => {
  try {
    res.json({ ok: true, saved: await strategies().save((req.body || {}).strategy, req.params.sid) });
  } catch (err) {
    return fail(res, err, 'Error saving strategy');
  }
});

router.delete('/strategies/:sid', async (req, res) => {
  try {
    await strategies().remove(req.params.sid);
    res.json({ ok: true });
  } catch (err) {
    return fail(res, err, 'Error deleting strategy');
  }
});

router.post('/backtest', backtestLimit, async (req, res) => {
  const b = req.body || {};
  try {
    let capital;
    if (b.accountId !== undefined) {
      if (!ID_RE.test(String(b.accountId))) return res.status(400).json({ ok: false, error: 'Bad account id.' });
      capital = (await svc().getSummary(b.accountId)).summary.startingCapital;
    }
    res.json({ ok: true, report: await strategies().backtest(b.strategy, { capital }) });
  } catch (err) {
    return fail(res, err, 'Error running backtest');
  }
});

// ── live strategies ──

const DID_RE = /^d-[0-9a-f]{8}$/;

async function withReports(list) {
  const names = new Map((await svc().listAccounts()).map(a => [a.id, a.name]));
  const out = [];
  for (const d of list) {
    let capital = 100000;
    try { capital = (await svc().getSummary(d.accountId)).summary.startingCapital; } catch (e) { /* account removed */ }
    out.push({ ...d, accountName: names.get(d.accountId) || `${d.accountId} (deleted)`, report: live().report(d, capital) });
  }
  return out;
}

router.get('/deployments', async (req, res) => {
  try {
    res.json({ ok: true, deployments: await withReports(await live().list()) });
  } catch (err) {
    return fail(res, err, 'Error listing deployments');
  }
});

router.post('/deployments', async (req, res) => {
  const b = req.body || {};
  if (!ID_RE.test(String(b.accountId || ''))) return res.status(400).json({ ok: false, error: 'Pick an account.' });
  try {
    const row = (await strategies().list()).find(r => r.id === b.strategyId);
    if (!row) return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Save the strategy before deploying it.' });
    const d = await live().deploy({ strategy: row.strategy, strategyId: row.id, accountId: b.accountId });
    res.status(201).json({ ok: true, deployment: d });
  } catch (err) {
    return fail(res, err, 'Error deploying strategy');
  }
});

router.post('/deployments/:did/status', async (req, res) => {
  if (!DID_RE.test(req.params.did)) return res.status(400).json({ ok: false, error: 'Bad deployment id.' });
  try {
    res.json({ ok: true, deployment: await live().setStatus(req.params.did, (req.body || {}).status) });
  } catch (err) {
    return fail(res, err, 'Error changing deployment');
  }
});

router.delete('/deployments/:did', async (req, res) => {
  if (!DID_RE.test(req.params.did)) return res.status(400).json({ ok: false, error: 'Bad deployment id.' });
  try {
    await live().remove(req.params.did);
    res.json({ ok: true });
  } catch (err) {
    return fail(res, err, 'Error deleting deployment');
  }
});

// ── analytics and export ──

router.get('/accounts/:id/analytics', validId, async (req, res) => {
  try {
    const { summary, state } = await svc().getSummary(req.params.id);
    res.json({ ok: true, analytics: analytics.accountAnalytics(state, summary) });
  } catch (err) {
    return fail(res, err, 'Error building analytics');
  }
});

router.get('/compare', async (req, res) => {
  try {
    const rows = [];
    for (const a of await svc().listAccounts()) {
      const { summary, state } = await svc().getSummary(a.id);
      const x = analytics.accountAnalytics(state, summary);
      rows.push({
        id: x.id, name: x.name, startingCapital: x.startingCapital, equity: x.equity, returnPct: x.returnPct, realized: x.realized,
        unrealized: x.unrealized, charges: x.charges, closes: x.closes, winRate: x.winRate, profitFactor: x.profitFactor,
        maxDrawdownPct: x.maxDrawdownPct, traders: x.byWho.map(b => b.label)
      });
    }
    res.json({ ok: true, accounts: rows });
  } catch (err) {
    return fail(res, err, 'Error comparing accounts');
  }
});

router.get('/accounts/:id/export', validId, async (req, res) => {
  const kind = req.query.kind;
  if (!['trades', 'orders'].includes(kind)) return res.status(400).json({ ok: false, error: 'kind must be trades or orders.' });
  try {
    const { state } = await svc().getSummary(req.params.id);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="chaindeck-paper-${state.id}-${kind}.csv"`);
    res.send(kind === 'trades' ? analytics.tradesCsv(state) : analytics.ordersCsv(state));
  } catch (err) {
    return fail(res, err, 'Error exporting');
  }
});

// malformed JSON and other body errors: answer in JSON, not Express's HTML page
router.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
    return res.status(400).json({ ok: false, error: err.type === 'entity.too.large' ? 'Request too large.' : 'Malformed JSON.' });
  }
  return next(err);
});

module.exports = router;
