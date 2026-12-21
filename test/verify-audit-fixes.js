// Regression tests for the December 2026 audit: each block reproduces one bug that was found and checks it stays fixed.
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN']) process.env[k] = ''; // in-memory store only
const { createService, idemFor } = require('../api/services/paper/paperAccounts');
const { createLiveService } = require('../api/services/paper/strategyLive');
const { validateStrategy } = require('../api/services/paper/strategy');
const storage = require('../api/services/storage/storage');
const history = require('../api/services/storage/history');
const { loadPaperUi } = require('./helpers/paperUi');

const IST = 330 * 60000;
const at = (d, h, m, s = 0) => Date.UTC(2026, 10, d, h, m, s) - IST; // November 2026
const EXP = ['03-Nov-2026', '17-Nov-2026', '24-Nov-2026'];
const CE = 'NIFTY|03-Nov-2026|25000|CE';
const LOT = 65;
const buy = (o = {}) => ({ instrument: CE, side: 'BUY', lots: 1, orderType: 'MARKET', reason: 'test', ...o });

function fakeStore() {
  const m = new Map();
  return {
    get: async k => (m.has(k) ? m.get(k) : null),
    set: async (k, v) => { m.set(k, String(v)); return 'OK'; },
    setNx: async (k, v) => (m.has(k) ? false : (m.set(k, String(v)), true)),
    del: async k => (m.delete(k) ? 1 : 0),
    delIf: async (k, v) => (m.get(k) === v && m.delete(k) ? 1 : 0),
    setIfLocked: async (l, t, k, v) => (m.get(l) === t ? (m.set(k, String(v)), true) : false),
    incr: async k => { const n = Number(m.get(k) || 0) + 1; m.set(k, String(n)); return n; },
    hset: async (k, f, v) => { m.set(k, { ...(m.get(k) || {}), [f]: String(v) }); return 1; },
    hgetall: async k => ({ ...(m.get(k) || {}) }),
    hdel: async (k, f) => { const h = { ...(m.get(k) || {}) }; delete h[f]; m.set(k, h); return 1; }
  };
}

const strategy = o => validateStrategy({
  name: 'T', interval: '5m',
  entry: { window: { from: '09:30', to: '14:00' }, weekdays: [1, 2, 3, 4, 5], maxTradesPerDay: 3, conditions: [] },
  legs: [{ side: 'BUY', optionType: 'CE', strikeOffset: 0, lots: 1, expiry: 'weekly' }],
  exits: { stopLoss: { unit: 'pct', value: 30 }, target: { unit: 'pct', value: 60 }, exitAt: '15:15', indexMovePts: null }, ...o
}).value;

function world() {
  const w = { clock: at(2, 10, 2, 30), ce: 100, store: fakeStore(), gate: null };
  const stamp = ms => { const d = new Date(ms + IST), p = n => String(n).padStart(2, '0'); return `${p(d.getUTCDate())}-Nov-2026 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`; };
  const q = p => ({ lastPrice: p, bidprice: p - 0.5, askPrice: p + 0.5, impliedVolatility: 12, openInterest: 1000 });
  const feed = x => {
    const data = [];
    for (let k = 24500; k <= 25500; k += 50) data.push({ expiryDate: x, strikePrice: k, CE: q(k === 25000 ? w.ce : Math.max(5, 25100 - k)), PE: q(Math.max(5, k - 24910)) });
    return { records: { timestamp: stamp(w.clock - 10000), underlyingValue: 25010, expiryDates: EXP, data } };
  };
  w.accounts = createService({ store: w.store, now: () => w.clock, isMarketOpen: () => true, loadRaw: async e => ({ raw: feed(e || EXP[0]), allExpiries: EXP, targetExpiry: e || EXP[0], stale: false }), loadSettle: async () => null });
  const loadLive = async () => {
    if (w.gate) await w.gate();
    const c = [];
    for (const [mo, d] of [[9, 30], [10, 2]]) for (let k = 0; k < 75; k++) {
      const t = Date.UTC(2026, mo, d, 9, 15 + 5 * k) - IST;
      if (t >= w.clock + 300000) break;
      c.push({ t, o: 25000, h: 25005, l: 24995, c: 25000, v: 1000 });
    }
    return { candles: c, vix: c.map(x => ({ t: x.t, c: 14 })), stale: false };
  };
  w.live = createLiveService({ store: w.store, accounts: w.accounts, loadLive, now: () => w.clock });
  w.pos = async id => Object.values((await w.accounts.getSummary(id)).state.positions).map(p => p.qty);
  w.minute = async () => { w.clock += 60000; await w.live.tick(); };
  return w;
}
const deployed = async (o, id = 'a') => { const w = world(); await w.accounts.createAccount({ id }); w.d = await w.live.deploy({ strategy: strategy(o), accountId: id }); return w; };
const quiet = async fn => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };
const once = { entry: { window: { from: '09:30', to: '14:00' }, weekdays: [1, 2, 3, 4, 5], maxTradesPerDay: 1, conditions: [] } };

(async () => {
  // ── live strategies ──
  for (const [ask, want] of [['stopped', 'stopped'], ['paused', 'paused']]) { // pressed while a tick is deciding
    const w = await deployed();
    w.gate = async () => { w.gate = null; await w.live.setStatus(w.d.id, ask); };
    await w.live.tick();
    const d = await w.live.get(w.d.id);
    assert.deepStrictEqual([d.status, d.open, await w.pos('a')], [want, null, []], `${ask} during a tick must win and open nothing`);
  }
  {
    const w = await deployed(); // pressed after the entry order went in, before the tick saved
    const place = w.accounts.placeOrder;
    w.accounts.placeOrder = async (...a) => { const r = await place(...a); w.accounts.placeOrder = place; await w.store.hset('pt:dctl', w.d.id, JSON.stringify({ status: 'stopped', at: w.clock })); return r; };
    await w.live.tick();
    assert.strictEqual((await w.live.get(w.d.id)).status, 'stopping');
    await w.minute();
    assert.deepStrictEqual([(await w.live.get(w.d.id)).status, await w.pos('a')], ['stopped', []], 'the stop closes what the running tick had opened');
  }
  {
    const w = await deployed(once); // the row cannot be saved: nothing may be ordered
    const hset = w.store.hset;
    w.store.hset = async (k, f, v) => { if (k === 'pt:deploy') throw new Error('timeout'); return hset(k, f, v); };
    await quiet(async () => { await w.live.tick(); await w.minute(); });
    assert.deepStrictEqual(await w.pos('a'), [], 'no order without a saved plan');
    w.store.hset = async (k, f, v) => { if (k === 'pt:deploy' && JSON.parse(v).open) throw new Error('timeout'); return hset(k, f, v); };
    w.clock = at(2, 10, 7, 30);
    await quiet(() => w.live.tick()); // the order goes in, the save after it fails
    w.store.hset = hset;
    assert.deepStrictEqual(await w.pos('a'), [LOT]);
    await w.minute();
    const d = await w.live.get(w.d.id);
    assert(d.open && d.tradesToday === 1, 'the next tick adopts the position instead of entering again');
    assert.deepStrictEqual(await w.pos('a'), [LOT]);
    // the same for an exit: filled, but the save after it fails
    w.ce = 60;
    w.clock += 60000;
    w.store.hset = async (k, f, v) => { if (k === 'pt:deploy') throw new Error('timeout'); return hset(k, f, v); };
    await quiet(() => w.live.tick());
    w.store.hset = hset;
    assert.deepStrictEqual(await w.pos('a'), []);
    await w.minute();
    const after = await w.live.get(w.d.id);
    assert.deepStrictEqual([after.open, after.trades.length, after.trades[0].legs[0].exit], [null, 1, 59.5], 'the closed trade is still recorded');
  }
  {
    // the undo of a half-filled entry is refused at first: it must be tried again, not forgotten
    const w = await deployed({ legs: [{ side: 'BUY', optionType: 'CE', strikeOffset: 0, lots: 1, expiry: 'weekly' }, { side: 'SELL', optionType: 'PE', strikeOffset: 0, lots: 1, expiry: 'weekly' }] });
    const place = w.accounts.placeOrder;
    w.accounts.placeOrder = async (id, input, o) => (/undo/.test(input.reason) ? { ok: false, error: { code: 'DATA_OLD' } } : place(id, input, o));
    await w.live.tick();
    assert.deepStrictEqual(await w.pos('a'), [LOT]);
    w.accounts.placeOrder = place;
    await w.minute();
    assert.deepStrictEqual([await w.pos('a'), (await w.live.get(w.d.id)).entering], [[], null]);
  }
  {
    const w = await deployed(); // paused keeps its exits
    await w.live.tick();
    await w.live.setStatus(w.d.id, 'paused');
    w.ce = 60;
    await w.minute();
    const d = await w.live.get(w.d.id);
    assert.deepStrictEqual([d.status, d.open, d.trades[0].reason, await w.pos('a')], ['paused', null, 'stop', []]);
    w.clock = at(2, 10, 12, 30);
    await w.live.tick();
    assert.deepStrictEqual(await w.pos('a'), [], 'and enters nothing new');
  }
  {
    const w = await deployed(); // account gone
    await w.accounts.deleteAccount('a');
    await w.minute();
    assert.strictEqual((await w.live.get(w.d.id)).status, 'stopped');
    await w.live.remove(w.d.id);
    assert.deepStrictEqual(await w.store.hgetall('pt:dctl'), {});
  }
  {
    const w = world(); // two deploys at once
    await w.accounts.createAccount({ id: 'a' });
    const r = await Promise.allSettled([1, 2].map(() => w.live.deploy({ strategy: strategy(), accountId: 'a' })));
    assert.deepStrictEqual(r.map(x => x.status).sort(), ['fulfilled', 'rejected']);
    assert.strictEqual(await w.live.runningOn('a'), true);
  }

  // ── accounts and keys ──
  {
    const w = world();
    const r = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => w.accounts.createAccount({ id: `a${i}` })));
    assert(r.every(x => x.status === 'fulfilled'));
    for (let i = 6; i < 19; i++) await w.accounts.createAccount({ id: `a${i}` });
    const last = await Promise.allSettled([19, 20, 21].map(i => w.accounts.createAccount({ id: `a${i}` })));
    assert.strictEqual(last.filter(x => x.status === 'fulfilled').length, 1, 'the 20 account limit holds for simultaneous requests');
    const keys = await Promise.allSettled(Array.from({ length: 7 }, () => w.accounts.createKey('a0', { label: 'k' })));
    assert.strictEqual(keys.filter(x => x.status === 'fulfilled').length, 5, 'and so does the key limit');
  }
  {
    const w = world(); // revoked between reading the key and noting its use
    await w.accounts.createAccount({ id: 'a' });
    const { token, key } = await w.accounts.createKey('a', { label: 'k' });
    const hset = w.store.hset;
    let revoked = false;
    w.store.hset = async (k, f, v) => { if (!revoked) { revoked = true; await w.accounts.revokeKey('a', key.keyId); } return hset(k, f, v); };
    await w.accounts.authenticate(token);
    w.store.hset = hset;
    assert(revoked);
    assert.strictEqual(await w.accounts.authenticate(token), null, 'using a key must never undo its revocation');
    assert.strictEqual((await w.accounts.listKeys('a'))[0].lastUsedAt, w.clock);
  }
  {
    const w = world(); // the order is in, remembering the answer fails, the agent retries
    await w.accounts.createAccount({ id: 'a' });
    const go = (body, key = 'k1') => { const idem = idemFor('agent', key, body); return w.accounts.idempotent('agent', key, () => w.accounts.placeOrder('a', body, { idem }), { keep: r => r.ok, hash: idem.hash }); };
    const set = w.store.set;
    w.store.set = async (k, v) => { if (k.startsWith('pt:idem')) throw new Error('timeout'); return set(k, v); };
    const first = await quiet(() => go(buy()));
    w.store.set = set;
    const again = await go(buy());
    assert.deepStrictEqual([again.replayed, again.order.id, await w.pos('a')], [true, first.order.id, [LOT]], 'one order, however often it is sent');
    await assert.rejects(go(buy({ lots: 5 })), e => e.code === 'IDEMPOTENCY_MISMATCH');
    const { lots, ...rest } = buy();
    assert.strictEqual((await go({ ...rest, lots })).order.id, first.order.id, 'the order of the fields does not matter');
    await go(buy(), 'k2');
    assert.deepStrictEqual(await w.pos('a'), [2 * LOT], 'a new key is a new order');
  }

  // ── daily loss limit ──
  {
    const w = world();
    await w.accounts.createAccount({ id: 'a' });
    await w.accounts.setRiskLimits('a', { maxDailyLoss: 1000 });
    const ok = async o => { const r = await w.accounts.placeOrder('a', o); assert(r.ok, r.error && r.error.code); return r; };
    await ok(buy());
    await ok(buy({ orderType: 'LIMIT', limitPrice: 75, lots: 3 })); // accepted before the limit was reached
    w.ce = 80;
    w.clock += 60000;
    await w.accounts.tick();
    let { state, risk } = await w.accounts.getSummary('a');
    assert(risk.breached);
    assert.deepStrictEqual([state.orders[1].status, state.orders[1].statusReason], ['CANCELLED', 'DAILY_LOSS_LIMIT'], 'a resting order that adds risk is cancelled');
    w.ce = 74;
    w.clock += 60000;
    await w.accounts.tick();
    assert.deepStrictEqual(await w.pos('a'), [LOT]);
    await ok(buy({ side: 'SELL', orderType: 'LIMIT', limitPrice: 90 }));
    const second = await w.accounts.placeOrder('a', buy({ side: 'SELL', orderType: 'LIMIT', limitPrice: 91 }));
    assert.strictEqual(second.error.code, 'DAILY_LOSS_LIMIT', 'two resting sells cannot both reduce one lot');
    assert.strictEqual((await w.accounts.previewOrder('a', buy({ side: 'SELL', orderType: 'LIMIT', limitPrice: 91 }))).error.code, 'DAILY_LOSS_LIMIT');
    await ok(buy({ side: 'SELL' })); // getting out at market always works, and leaves nothing behind that could open a short
    ({ state } = await w.accounts.getSummary('a'));
    assert.deepStrictEqual([Object.keys(state.positions).length, state.orders.filter(o => o.status === 'OPEN').length], [0, 0]);
  }

  // ── storage ──
  assert.strictEqual(await storage.setNx('t:lock', 'mine', 60), true);
  assert.strictEqual(Number(await storage.delIf('t:lock', 'other')), 0, "somebody else's lock is left alone");
  assert.strictEqual(await storage.setIfLocked('t:lock', 'other', 't:v', '1'), false);
  assert.strictEqual(await storage.get('t:v'), null);
  assert.strictEqual(await storage.setIfLocked('t:lock', 'mine', 't:v', '1'), true);
  assert.strictEqual(Number(await storage.delIf('t:lock', 'mine')), 1);

  // ── strike history: one read serves every strike of the day ──
  {
    const t0 = at(2, 10, 0);
    const day = '2026-11-02';
    await storage.pipeline([0, 1, 2].flatMap(i => [
      ['RPUSH', `oi:s:${day}:${EXP[0]}`, JSON.stringify({ t: t0 + i * 60000, spot: 25000 })],
      ['SET', `oi:k:${EXP[0]}:${t0 + i * 60000}`, JSON.stringify([[25000, 1, 2, 0, 0, 100, 90, 12, 13], [25050, 3, 4, 0, 0, 80, 110, 12, 13]])]
    ]));
    let calls = 0;
    const { pipeline, lrange } = storage;
    storage.pipeline = async c => { calls += c.length; return pipeline(c); };
    storage.lrange = async (...a) => { calls += 1; return lrange(...a); };
    const a = await history.getStrikeHistory(EXP[0], 25000, day);
    const after = calls;
    const b = await history.getStrikeHistory(EXP[0], 25050, day);
    Object.assign(storage, { pipeline, lrange });
    assert.deepStrictEqual([a.samples.length, a.samples[0].ceOI, b.samples[0].ceOI], [3, 1, 3]);
    assert(after > 0 && calls === after, 'another strike costs no storage commands');
  }

  // ── payoff extremes ──
  {
    const { payoffSeries } = await loadPaperUi();
    const run = legs => { const s = payoffSeries(legs.map(([strike, optionType, qty, avgPrice]) => ({ strike, optionType, qty, avgPrice, iv: 12 })), { spot: 25000, expiryMs: at(3, 15, 30), nowMs: at(2, 10, 0) }); return [s.maxProfit, s.maxLoss]; };
    assert.deepStrictEqual(run([[25000, 'CE', -65, 100], [27000, 'CE', 65, 5]]), [6175, -123825], 'a wing outside the chart still caps the loss');
    assert.deepStrictEqual(run([[25000, 'PE', -65, 100]]), [6500, -65 * 24900], 'a short put loses at most the strike');
    assert.deepStrictEqual(run([[25000, 'CE', -65, 100]]), [6500, null]);
    assert.deepStrictEqual(run([[25000, 'CE', 65, 100]]), [null, -6500]);
  }

  // ── HTTP: sessions, sign-in limit, routes ──
  {
    const app = require('../api/index');
    const router = require('../api/routes/paper');
    const w = await deployed();
    router.setService(w.accounts);
    router.setLiveService(w.live);
    const keep = { P: process.env.PAPER_SECRET, V: process.env.VERCEL };
    delete process.env.VERCEL;
    process.env.PAPER_SECRET = 'owner-secret-for-tests';
    const server = await new Promise(res => { const s = http.createServer(app).listen(0, '127.0.0.1', () => res(s)); });
    const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, { method, headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers }, body: body && JSON.stringify(body) });
      return { status: res.status, json: await res.json(), headers: res.headers };
    };
    const owner = { Authorization: 'Bearer owner-secret-for-tests' };
    try {
      const shared = fakeStore();
      router.setSessionStore(shared);
      const cookie = (await call('/paper/session', { method: 'POST', body: { secret: 'owner-secret-for-tests' } })).headers.get('set-cookie').split(';')[0];
      assert.strictEqual((await call('/paper/session', { headers: { cookie } })).json.signedIn, true);
      router.setSessionStore({ ...shared, get: async () => { throw new Error('quota exceeded'); } }); // a fresh instance that cannot read the marker
      await quiet(async () => {
        assert.strictEqual((await call('/paper/accounts', { headers: { cookie } })).json.code, 'SESSION_UNKNOWN');
        assert.strictEqual((await call('/paper/accounts', { headers: owner })).status, 200, 'the secret itself still works');
      });
      const windowKey = [];
      router.setSessionStore({ ...shared, incr: async k => { windowKey.push(k); return 11; } }); // ten tries already made through other instances
      assert.strictEqual((await call('/paper/session', { method: 'POST', body: { secret: 'x' } })).status, 429);
      assert(!/127\.0\.0\.1/.test(windowKey[0]), 'the address is not stored');
      router.setSessionStore(shared);

      assert.strictEqual((await call('/paper/accounts/a', { method: 'DELETE', headers: owner })).json.code, 'ACCOUNT_IN_USE');
      const order = () => call('/paper/accounts/a/orders', { method: 'POST', body: buy(), headers: { ...owner, 'Idempotency-Key': 'tap-1' } });
      const [x, y] = await Promise.all([order(), order()]);
      assert.deepStrictEqual([x.status, y.status, x.json.order.id === y.json.order.id, await w.pos('a')], [201, 201, true, [LOT]], 'a double tap is one order');

      const soon = new Date(Date.now() + 5 * 86400000).toUTCString().slice(5, 16).replace(/ /g, '-'); // any plausible expiry
      assert.match((await call(`/strike-history?expiry=${soon}&strike=25001`)).json.error, /multiples of 50/);
      assert.match((await call(`/strike-history?expiry=${soon}&strike=80050&symbol=SENSEX`)).json.error, /multiples of 100/);
      assert.strictEqual((await call(`/strike-history?expiry=${soon}&strike=25000`)).status, 200);
      let last;
      for (let i = 0; i < 31; i++) last = await call('/strike-history?strike=1');
      assert.strictEqual(last.status, 429, 'history reads have their own, lower limit');
    } finally {
      if (keep.P === undefined) delete process.env.PAPER_SECRET; else process.env.PAPER_SECRET = keep.P;
      if (keep.V !== undefined) process.env.VERCEL = keep.V;
      server.close();
    }
  }

  // ── the page ──
  {
    const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const html = read('public/index.html');
    assert.strictEqual((html.match(/<div\b/g) || []).length, (html.match(/<\/div>/g) || []).length, 'every <div> is closed');
    assert.strictEqual((html.match(/<h1\b/g) || []).length, 1);
    assert.strictEqual((html.match(/<main\b/g) || []).length, 1);
    for (const c of html.match(/<canvas[^>]*>/g)) assert(/aria-label="/.test(c), c);
    const checks = read('public/js/data-checks.js');
    for (const id of [...checks.slice(checks.indexOf('CHECK_TARGETS'), checks.indexOf('};', checks.indexOf('CHECK_TARGETS'))).matchAll(/'(\w+)'/g)].map(m => m[1])) assert(html.includes(`id="${id}"`), `data check target #${id} exists`);
    // muted and coloured text keeps 4.5:1 on every surface, in both themes
    const css = read('public/css/styles.css');
    const lum = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    for (const [name, from] of [['dark', '[data-theme="dark"] {'], ['light', '[data-theme="light"] {'], ['system', '[data-theme="system"] {']]) {
      const block = css.slice(css.indexOf(from), css.indexOf('}', css.indexOf(from)));
      const v = Object.fromEntries([...block.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map(m => [m[1], m[2]]));
      for (const fg of ['muted', 'bull', 'bear', 'warn', 'accent', 'violet', 'bull-text', 'bear-text', 'warn-text']) for (const bg of ['bg', 'surface']) {
        assert(ratio(v[fg], v[bg]) >= 4.5, `${name}: --${fg} on --${bg} is ${ratio(v[fg], v[bg]).toFixed(2)}:1`);
      }
    }
  }
  console.log('audit fixes OK (live strategies, accounts, keys, loss limit, storage, history, payoff, sessions, page)');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
