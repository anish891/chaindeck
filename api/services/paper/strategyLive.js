// Live (forward-tested) strategies: a saved strategy deployed to a paper account trades by itself on real option prices.
// The strategy's index (strategy.symbol, NIFTY when absent) must be the account's index.
//
// Every cron tick (once a minute while the market is open) each active deployment:
//   - with a position open: marks it at real prices and exits with market orders on the stop, target, index move or
//     exit time, exactly as the backtest rules say
//   - with no position: once per newly CLOSED candle, judges the entry conditions on that candle (same code as the
//     backtest) and, inside the window, enters every leg with a market order at the real ask / bid
// Orders go through the same engine and checks as manual and agent orders (market hours, fresh data, funds, margin),
// marked source 'strategy'. Next to every real fill it records what the backtest's option model would have charged, so
// backtests can be judged against reality.
//
//   pt:deploy           hash    id -> deployment (strategy snapshot, account, status, open position, live trades, log)
//   pt:dctl             hash    id -> { status, at }: what the owner last asked for (active, paused or stopped)
//   pt:dlock:{id}       string  short lock so two overlapping ticks never trade the same deployment twice
//
// The owner's request lives in its own record because a tick holds a copy of the deployment while it talks to the market:
// saving that copy could otherwise undo a Stop pressed in the meantime. Only a holder of the lock writes pt:deploy, and a
// tick reads pt:dctl again right before it opens a position.
//
// Before any entry order goes out the plan is saved (`entering`). If the function dies or storage fails half way, the next
// tick compares the plan with the orders the account really holds and adopts or undoes them; it never enters twice.
//
// Pausing stops new entries only. An open position keeps its stop, target, index and time exits.

const crypto = require('crypto');
const B = require('./strategyBacktest');
const engine = require('./paperEngine');
const calendar = require('../market/calendar');
const { strikeStepFor, toMins, LAST_EXIT_MIN } = require('./strategy');

const MAX_DEPLOYMENTS = 10;
const MAX_LIVE_TRADES = 500;
const MAX_LOG = 40;
const LOCK_SEC = 55;
const STATUS_TRIES = 6; // how long a Stop waits for a tick that is already running before leaving it to that tick
const STATUS_WAIT_MS = 300;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const IST_OFFSET_MS = 330 * 60 * 1000;
const istYmd = ms => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
const r2 = x => Math.round(x * 100) / 100;
const safeParse = s => { try { return JSON.parse(s); } catch (e) { return null; } };
const codedError = (code, message) => Object.assign(new Error(message), { code });
const symbolOf = strategy => (strategy && strategy.symbol) || 'NIFTY';

// ── pure decisions ───────────────────────────────────────────────────────

/** Only candles that have finished by `nowMs` (the last one from a chart feed is usually still forming). */
function closedCandles(candles, interval, nowMs) {
  const bar = B.BAR_MIN[interval] * 60000;
  return (candles || []).filter(c => c.t + bar <= nowMs);
}

/**
 * Is an entry due now? Judged on the last closed candle; the trade would enter at the open of the candle forming now.
 * Returns { due, candleT, why }. `candleT` lets the caller judge each candle only once.
 */
function entryDue(strategy, candles, vix, nowMs) {
  const closed = closedCandles(candles, strategy.interval, nowMs);
  if (closed.length < 2) return { due: false, candleT: null, why: 'not enough candles' };
  const last = closed.length - 1;
  const bar = B.BAR_MIN[strategy.interval] * 60000;
  const candleT = closed[last].t;
  const entryStart = candleT + bar;
  if (nowMs - entryStart >= bar) return { due: false, candleT, why: 'candle data is behind' }; // a stale feed must not trigger late entries
  if (istYmd(entryStart) !== istYmd(candleT)) return { due: false, candleT, why: 'new session' };
  const m = B.istMins(entryStart);
  if (m < toMins(strategy.entry.window.from) || m > toMins(strategy.entry.window.to)) return { due: false, candleT, why: 'outside the entry window' };
  if (!strategy.entry.weekdays.includes(B.istDow(entryStart))) return { due: false, candleT, why: 'not an entry day' };
  const prep = B.prepare(closed, vix, strategy.interval);
  if (!B.conditionsHold(strategy.entry.conditions, closed, prep.ctx[last])) return { due: false, candleT, why: 'conditions not met' };
  return { due: true, candleT, why: 'conditions met', vix: prep.ctx[last].vix };
}

/** The strategy's legs as orders at today's ATM (spot rounded to the index's strike grid) and the tradable expiries. */
function legOrders(strategy, spot, tradable) {
  const symbol = symbolOf(strategy);
  const step = strikeStepFor(symbol);
  const atm = Math.round(spot / step) * step;
  return strategy.legs.map(l => {
    const expiry = l.expiry === 'next' ? tradable[1] : tradable[0];
    const strike = atm + l.strikeOffset * step;
    return { instrument: expiry ? engine.instrumentKey({ symbol, expiry, strike, optionType: l.optionType }) : null, side: l.side, lots: l.lots, optionType: l.optionType, strike, expiry };
  });
}

/** Should the open position be closed now, and why? marks: instrument -> real mark price. */
function exitReason(strategy, open, marks, spot, nowMs) {
  const mins = B.istMins(nowMs);
  if (istYmd(nowMs) !== open.day) return 'late'; // still open from an earlier session (data was down at the exit time)
  if (mins >= Math.min(toMins(strategy.exits.exitAt), LAST_EXIT_MIN)) return 'time';
  let pnl = 0;
  for (const l of open.legs) {
    const mark = marks[l.instrument];
    if (!(mark > 0)) return null; // cannot judge without a price for every leg
    pnl += (l.side === 'BUY' ? 1 : -1) * l.qty * (mark - l.entry);
  }
  if (open.stopRs !== null && pnl <= -open.stopRs) return 'stop';
  if (strategy.exits.indexMovePts && spot && Math.abs(spot - open.entrySpot) >= strategy.exits.indexMovePts) return 'index';
  if (open.targetRs !== null && pnl >= open.targetRs) return 'target';
  return null;
}

/** Money values for the stop and target, from the real entry fills (same rule as the backtest). */
function thresholds(strategy, legs) {
  const net = Math.abs(legs.reduce((a, l) => a + (l.side === 'BUY' ? 1 : -1) * l.entry * l.qty, 0));
  const rs = r => (!r ? null : r.unit === 'rupees' ? r.value : r2((r.value / 100) * net));
  return { stopRs: rs(strategy.exits.stopLoss), targetRs: rs(strategy.exits.target) };
}

/** What the backtest model would price this leg at (no spread), for the model-vs-real comparison. */
function modelLeg(leg, spot, nowMs, vix, entryT) {
  const expiryMs = engine.expiryCloseMs(leg.expiry);
  if (!expiryMs || !(vix > 0) || !(spot > 0)) return null;
  const m = { optionType: leg.optionType, strike: leg.strike, expiryMs, t0: entryT, T0: Math.max(0, (expiryMs - entryT) / (365 * 24 * 3600 * 1000)), tradingMin0: calendar.tradingMinutesBetween(entryT, expiryMs) };
  return r2(B.modelPrice(m, spot, nowMs, vix));
}

/** Live results in the backtest's shape, plus how far the model's premiums were from the real fills. */
function liveReport(deployment, capital) {
  const trades = deployment.trades || [];
  const s = B.stats(trades.map(t => ({ ...t, minutes: Math.round((t.exitT - t.entryT) / 60000) })), capital);
  const gaps = [];
  for (const t of trades) for (const l of t.legs) if (l.modelEntry > 0) gaps.push((l.entry - l.modelEntry) / l.modelEntry);
  const mean = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
  const absMean = gaps.length ? gaps.reduce((a, b) => a + Math.abs(b), 0) / gaps.length : null;
  return {
    ...s,
    model: {
      legs: gaps.length,
      meanGapPct: mean === null ? null : r2(mean * 100),
      meanAbsGapPct: absMean === null ? null : r2(absMean * 100),
      modelNet: r2(trades.reduce((a, t) => a + (t.modelNet || 0), 0)),
      note: 'Gap = real entry fill against the backtest model\'s price for the same leg at the same moment. Positive means real premiums were dearer than the model.'
    }
  };
}

// ── service ──────────────────────────────────────────────────────────────

/** The status the owner asked for, applied to a deployment. A stop with a position on (or being opened) closes it first. */
function effectiveStatus(d, asked) {
  if (d.status === 'stopped' || !asked) return d.status;
  if (asked.status === 'stopped') return d.open || d.entering ? 'stopping' : 'stopped';
  return asked.status;
}

/**
 * deps: store, accounts (paperAccounts service), loadLive (interval, symbol) => { candles, vix, stale }, now
 */
function createLiveService({ store, accounts, loadLive, now = Date.now }) {
  const log = (d, text, at = now()) => { d.log = [...(d.log || []), { at, text }].slice(-MAX_LOG); };

  /** Bring a deployment's status (and log) in line with what the owner asked for. */
  function applyAsked(d, asked) {
    const status = effectiveStatus(d, asked);
    if (status === d.status) return d;
    d.status = status;
    log(d, status === 'stopping' ? 'Stop requested: closing the open position first.' : `Status: ${status}.`, asked.at);
    return d;
  }

  async function all() {
    const rows = Object.values(await store.hgetall('pt:deploy')).map(safeParse).filter(Boolean);
    if (!rows.length) return [];
    const asked = await store.hgetall('pt:dctl');
    return rows.map(d => applyAsked(d, safeParse(asked[d.id]))).sort((a, b) => a.createdAt - b.createdAt);
  }
  const askedFor = async id => safeParse((await store.hgetall('pt:dctl'))[id]);

  /** Run `fn(lock)` while holding a lock; returns undefined without running it when the lock stays taken. */
  async function withLock(key, fn, tries = 1) {
    const token = crypto.randomBytes(8).toString('hex');
    let got = false;
    for (let i = 0; i < tries && !got; i++) {
      if (i) await sleep(STATUS_WAIT_MS);
      got = await store.setNx(key, token, LOCK_SEC);
    }
    if (!got) return undefined;
    try {
      return await fn({ key, token });
    } finally {
      // never release a lock that expired and now belongs to someone else
      if (store.delIf) await store.delIf(key, token);
      else if ((await store.get(key)) === token) await store.del(key);
    }
  }
  const lockKey = id => `pt:dlock:${id}`;

  /** Save a deployment. Only for the holder of its lock: a holder whose lock has expired must not overwrite a newer copy. */
  async function save(d, lock) {
    if (lock && (await store.get(lock.key)) !== lock.token) throw codedError('LOCK_LOST', 'the deployment lock expired before the save');
    await store.hset('pt:deploy', d.id, JSON.stringify(d));
  }

  async function list() {
    return all();
  }

  async function get(id) {
    const d = (await all()).find(x => x.id === id);
    if (!d) throw codedError('NOT_FOUND', 'No such deployment.');
    return d;
  }

  /** Is a strategy still running on this account? Such an account must not be deleted. */
  async function runningOn(accountId) {
    return (await all()).some(d => d.accountId === accountId && d.status !== 'stopped');
  }

  async function deploy({ strategy, strategyId = null, accountId }) {
    const { summary } = await accounts.getSummary(accountId); // the account must exist
    const symbol = symbolOf(strategy);
    if ((summary.symbol || 'NIFTY') !== symbol) throw codedError('WRONG_INDEX', `This strategy trades ${symbol} but account ${accountId} trades ${summary.symbol || 'NIFTY'}. Deploy it to a ${symbol} account.`);
    // one deploy at a time, so two requests at once cannot both find the account free
    const made = await withLock('pt:dlock:deploy', async () => {
      const live = (await all()).filter(d => d.status !== 'stopped');
      if (live.length >= MAX_DEPLOYMENTS) throw codedError('TOO_MANY_DEPLOYMENTS', `At most ${MAX_DEPLOYMENTS} running deployments. Stop one first.`);
      if (live.some(d => d.accountId === accountId)) throw codedError('ACCOUNT_IN_USE', 'Another strategy is already running on that account. Use a separate account per strategy so results stay apart.');
      const d = {
        id: `d-${crypto.randomBytes(4).toString('hex')}`,
        strategyId,
        strategy,
        accountId,
        status: 'active',
        createdAt: now(),
        day: null,
        tradesToday: 0,
        lastCandleT: null,
        entering: null,
        open: null,
        trades: [],
        log: []
      };
      log(d, `Deployed to account ${accountId}.`);
      await save(d);
      return d;
    }, STATUS_TRIES);
    if (!made) throw codedError('BUSY', 'Another deployment is being made. Try again.');
    return made;
  }

  async function setStatus(id, status) {
    if (!['active', 'paused', 'stopped'].includes(status)) throw codedError('BAD_STATUS', 'status must be active, paused or stopped.');
    const d = await get(id);
    if (d.status === 'stopped' && status !== 'stopped') throw codedError('STOPPED', 'A stopped deployment cannot be restarted. Deploy the strategy again.');
    if (d.status === 'stopped') return d;
    await store.hset('pt:dctl', id, JSON.stringify({ status, at: now() })); // from here on no tick can miss it
    // stopping with a position open closes it now, or on the next tick if the market is shut or a tick is already running
    if ((await get(id)).status === 'stopping') await tick({ only: id, tries: STATUS_TRIES });
    return get(id);
  }

  async function remove(id) {
    const done = await withLock(lockKey(id), async () => {
      const d = await get(id);
      if (d.status !== 'stopped') throw codedError('NOT_STOPPED', 'Stop the deployment before deleting it.');
      await store.hdel('pt:deploy', id);
      await store.hdel('pt:dctl', id);
      return true;
    }, STATUS_TRIES);
    if (!done) throw codedError('BUSY', 'The strategy is being checked right now. Try again in a moment.');
  }

  /** Place one market order for the deployment. Returns the engine result. */
  function order(d, input, reason) {
    return accounts.placeOrder(d.accountId, { ...input, orderType: 'MARKET', source: 'strategy', reason: `${d.strategy.name}: ${reason}`, tag: d.strategy.name.slice(0, 40) }, { strategy: { deploymentId: d.id, name: d.strategy.name } });
  }

  async function closePosition(d, why, spot, vix) {
    const t = now();
    const out = [];
    for (const l of d.open.legs) {
      if (l.exit !== undefined) { out.push(l); continue; } // already closed on an earlier attempt
      const res = await order(d, { instrument: l.instrument, side: l.side === 'BUY' ? 'SELL' : 'BUY', lots: l.lots }, `exit (${why})`);
      if (!res.ok || !res.trade) {
        log(d, `Exit of ${l.instrument} failed (${res.error ? res.error.code : 'no fill'}). Will retry next tick.`);
        return false;
      }
      l.exit = res.trade.price;
      l.exitCharges = res.trade.charges;
      l.modelExit = modelLeg(l, spot, t, vix, d.open.entryT);
      out.push(l);
    }
    const legs = d.open.legs;
    const gross = legs.reduce((a, l) => a + (l.side === 'BUY' ? 1 : -1) * l.qty * (l.exit - l.entry), 0);
    const charges = legs.reduce((a, l) => a + l.entryCharges + l.exitCharges, 0);
    const modelOk = legs.every(l => l.modelEntry > 0 && l.modelExit !== null);
    d.trades = [...d.trades, {
      day: d.open.day,
      entryT: d.open.entryT,
      exitT: t,
      reason: why,
      entryIndex: d.open.entrySpot,
      exitIndex: spot || null,
      legs: legs.map(l => ({ instrument: l.instrument, side: l.side, qty: l.qty, entry: l.entry, exit: l.exit, modelEntry: l.modelEntry, modelExit: l.modelExit })),
      gross: r2(gross),
      charges: r2(charges),
      net: r2(gross - charges),
      modelNet: modelOk ? r2(legs.reduce((a, l) => a + (l.side === 'BUY' ? 1 : -1) * l.qty * (l.modelExit - l.modelEntry), 0)) : null
    }].slice(-MAX_LIVE_TRADES);
    log(d, `Closed (${why}): net ${r2(gross - charges)}.`);
    d.open = null;
    return true;
  }

  /** This deployment's filled orders since `since`, oldest first, each with its trade. */
  function filledSince(d, state, since) {
    const trades = new Map(state.trades.filter(t => t.orderId).map(t => [t.orderId, t]));
    return state.orders
      .filter(o => o.strategy && o.strategy.deploymentId === d.id && o.placedAt >= since && trades.has(o.id))
      .map(o => ({ order: o, trade: trades.get(o.id) }));
  }

  /**
   * Finish an entry whose outcome is not known (the save failed, the function died, or a leg was refused): adopt the
   * position when every planned leg filled, otherwise sell back what did. `entering` stays set until that is settled.
   */
  async function settleEntry(d) {
    const plan = d.entering;
    const { state } = await accounts.getSummary(d.accountId);
    const pool = filledSince(d, state, plan.at);
    const net = {};
    for (const { order: o, trade } of pool) net[o.instrument] = (net[o.instrument] || 0) + (o.side === 'BUY' ? 1 : -1) * trade.qty;
    const used = new Set();
    const legs = plan.legs.map(l => {
      const hit = pool.find(x => !used.has(x) && x.order.instrument === l.instrument && x.order.side === l.side && x.order.lots === l.lots);
      if (!hit) return null;
      used.add(hit);
      return { ...l, qty: hit.trade.qty, entry: hit.trade.price, entryCharges: hit.trade.charges, modelEntry: l.modelEntry };
    });
    const untouched = pool.length === plan.legs.length; // nothing has been sold back yet
    if (untouched && legs.every(Boolean)) {
      adopt(d, legs, plan);
      return;
    }
    for (const [instrument, qty] of Object.entries(net)) {
      if (!qty) continue;
      const lot = pool.find(x => x.order.instrument === instrument).order.lotSize;
      const res = await order(d, { instrument, side: qty > 0 ? 'SELL' : 'BUY', lots: Math.abs(qty) / lot }, 'undo partial entry');
      if (!res.ok || !res.trade) {
        log(d, `Could not undo the partial entry of ${instrument} (${res.error ? res.error.code : 'no fill'}). Will retry next tick.`);
        return;
      }
    }
    d.entering = null;
  }

  function adopt(d, legs, plan) {
    d.open = { day: istYmd(plan.at), entryT: plan.at, entrySpot: plan.spot, legs, ...thresholds(d.strategy, legs) };
    d.entering = null;
    d.tradesToday += 1;
    log(d, `Entered ${legs.map(f => `${f.side} ${f.strike} ${f.optionType}`).join(', ')} at ${symbolOf(d.strategy)} ${plan.spot}.`);
  }

  async function openPosition(d, spot, vix, tradable, lock) {
    const t = now();
    const wanted = legOrders(d.strategy, spot, tradable);
    if (wanted.some(w => !w.instrument)) { log(d, 'Entry skipped: the expiry it needs is not tradable.'); return; }
    d.entering = { at: t, spot, legs: wanted.map(w => ({ ...w, modelEntry: modelLeg(w, spot, t, vix, t) })) };
    await save(d, lock); // if this fails no order is sent
    const asked = await askedFor(d.id);
    if (asked && asked.status !== 'active') { d.entering = null; return; } // stopped or paused while this tick was working
    const legs = [];
    for (const w of d.entering.legs) {
      const res = await order(d, { instrument: w.instrument, side: w.side, lots: w.lots }, 'entry');
      if (!res.ok || !res.trade) {
        log(d, `Entry of ${w.instrument} refused (${res.error ? res.error.code : 'no fill'}).`);
        if (legs.length) await settleEntry(d); // never leave half a structure on
        else d.entering = null;
        return;
      }
      legs.push({ ...w, qty: res.trade.qty, entry: res.trade.price, entryCharges: res.trade.charges });
    }
    adopt(d, legs, d.entering);
  }

  /** Exits that filled but were never written down (the save after them failed). Returns true when any were found. */
  function recoverExits(d, state, spot, vix) {
    const pool = filledSince(d, state, d.open.entryT);
    let found = false;
    for (const l of d.open.legs) {
      if (l.exit !== undefined) continue;
      const i = pool.findIndex(x => x.order.instrument === l.instrument && x.order.side !== l.side && x.trade.qty === l.qty);
      if (i < 0) continue;
      const [{ trade }] = pool.splice(i, 1);
      l.exit = trade.price;
      l.exitCharges = trade.charges;
      l.modelExit = modelLeg(l, spot, trade.at, vix, d.open.entryT);
      found = true;
    }
    return found;
  }

  async function work(d, lock, t) {
    const done = { entered: 0, exited: 0 };
    if (d.day !== istYmd(t)) { d.day = istYmd(t); d.tradesToday = 0; }
    let view;
    try {
      view = await accounts.getSummary(d.accountId);
    } catch (e) {
      if (e.code !== 'NOT_FOUND') throw e;
      d.status = 'stopped'; // nothing left to trade on; without this the deployment could never be stopped or deleted
      d.open = null;
      d.entering = null;
      log(d, 'Stopped: its account no longer exists.');
      return done;
    }
    if (d.entering && !d.open) {
      await settleEntry(d);
      if (d.entering) return done;
      view = await accounts.getSummary(d.accountId);
    }
    const { summary, state } = view;
    const spot = summary.spot;
    let live = null;
    try { live = await loadLive(d.strategy.interval, symbolOf(d.strategy)); } catch (e) { live = null; }
    const vixNow = live && live.vix.length ? live.vix[live.vix.length - 1].c : null;

    if (d.open) {
      const recovered = recoverExits(d, state, spot, vixNow);
      const marks = Object.fromEntries(summary.positions.map(p => [p.instrument, p.mark]));
      const gone = d.open.legs.some(l => l.exit === undefined && !summary.positions.some(p => p.instrument === l.instrument));
      if (gone) {
        log(d, 'A leg was closed outside the strategy; the strategy stops tracking this position.');
        d.open = null;
      } else {
        const why = d.status === 'stopping' ? 'stopped' : recovered ? 'exit' : exitReason(d.strategy, d.open, marks, spot, t);
        if (why && await closePosition(d, why, spot, vixNow)) done.exited += 1;
      }
    } else if (d.status === 'active' && spot > 0 && live && !live.stale && d.tradesToday < d.strategy.entry.maxTradesPerDay) {
      const sig = entryDue(d.strategy, live.candles, live.vix, t);
      if (sig.candleT && sig.candleT !== d.lastCandleT) {
        d.lastCandleT = sig.candleT;
        if (sig.due) {
          const { allowed } = await accounts.loadBook([], symbolOf(d.strategy));
          await openPosition(d, spot, sig.vix || vixNow, allowed, lock);
          if (d.open) done.entered += 1;
        }
      }
    }
    return done;
  }

  const needsTick = d => ['active', 'stopping'].includes(d.status) || (d.status === 'paused' && (d.open || d.entering));

  /** One pass over every running deployment. opts.only limits it to one deployment. */
  async function tick({ only = null, tries = 1 } = {}) {
    const running = (await all()).filter(d => needsTick(d) && (!only || d.id === only));
    let entered = 0, exited = 0;
    for (const d0 of running) {
      try {
        await withLock(lockKey(d0.id), async lock => {
          const d = (await all()).find(x => x.id === d0.id); // fresh copy under the lock
          if (!d || !needsTick(d)) return;
          const before = JSON.stringify(d);
          const done = await work(d, lock, now());
          entered += done.entered;
          exited += done.exited;
          applyAsked(d, await askedFor(d.id)); // the owner may have pressed Stop or Pause while this tick was working
          if (d.status === 'stopping' && !d.open && !d.entering) { d.status = 'stopped'; log(d, 'Stopped.'); }
          if (JSON.stringify(d) !== before) await save(d, lock); // most minutes change nothing
        }, tries);
      } catch (e) {
        console.error(`live strategy ${d0.id}:`, e.message);
      }
    }
    return { deployments: running.length, entered, exited };
  }

  return { list, get, deploy, setStatus, remove, runningOn, tick, report: (d, capital) => liveReport(d, capital) };
}

module.exports = { closedCandles, entryDue, legOrders, exitReason, thresholds, modelLeg, liveReport, createLiveService, MAX_DEPLOYMENTS };
