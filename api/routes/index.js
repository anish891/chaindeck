const express = require('express');
const router = express.Router();
const history = require('../services/storage/history');
const { getParticipantHistory } = require('../services/market/participants');
const chartAnalysis = require('../services/analytics/chartAnalysis');
const forwardLog = require('../services/analytics/forwardlog');
const { withRetry } = require('../services/util/retry');
const integrity = require('../services/analytics/integrity');
const { istNow } = require('../services/market/market');
const { refreshHolidays } = require('../services/market/holidays');
const { fetchRawOptionChain, staleReasonCode, sourceName } = require('../services/market/optionChain');
const calendar = require('../services/market/calendar');
const instruments = require('../services/providers/instruments');
const premarket = require('../services/market/premarket');
const paperRoutes = require('./paper');
const { rateLimit, requireSecret, isValidExpiry, isPlausibleExpiry, isRecentDate, sendError } = require('../middleware/security');
const {
  processOptionChainData,
  extractFeatureVector,
  computeSessionSimilarities,
  readableSessions,
  getCacheData
} = require('../services/analytics/analytics');

const READ_CACHE = 'public, s-maxage=3, stale-while-revalidate=10';
const HISTORY_CACHE = 'public, s-maxage=10, stale-while-revalidate=20';
const strictLimit = rateLimit({ windowMs: 60 * 1000, max: 20, name: 'sensitive' });
const historyLimit = rateLimit({ windowMs: 60 * 1000, max: 30, name: 'history' }); // reads that cost dozens of storage commands

/** ?symbol=NIFTY|SENSEX (case-insensitive, NIFTY when absent). null for anything else, which the caller turns into a 400. */
function symbolOf(req) {
  const v = req.query.symbol;
  if (v === undefined) return 'NIFTY';
  return instruments.isSymbol(v) ? String(v).toUpperCase() : null;
}
/** The index's nearest expiry: the last result if it is recent, otherwise computed now. */
async function nearestData(symbol) {
  const cached = getCacheData(symbol);
  if (cached) return cached;
  const { raw, allExpiries, targetExpiry } = await fetchRawOptionChain(symbol);
  return processOptionChainData(raw, allExpiries, targetExpiry, { symbol });
}
const BAD_SYMBOL = { ok: false, error: `symbol must be one of ${instruments.SYMBOLS.join(', ')}.` };

router.get('/option-chain', async (req, res) => {
  refreshHolidays().catch(() => {}); // cheap: at most one upstream call a day, never blocks or throws
  const { expiry } = req.query;
  const symbol = symbolOf(req);
  if (!symbol) return res.status(400).json(BAD_SYMBOL);
  if (expiry !== undefined && !isPlausibleExpiry(expiry)) return res.status(400).json({ ok: false, error: 'expiry must look like 13-Oct-2026.' });
  try {
    const { raw, allExpiries, targetExpiry, fetchedMs, stale, staleReason } = await fetchRawOptionChain(symbol, expiry || null);
    const data = await processOptionChainData(raw, allExpiries, targetExpiry, { symbol });
    res.set('Cache-Control', READ_CACHE);
    // Recompute the headline numbers from the raw payload with separate code and compare (see services/analytics/integrity.js).
    let checks;
    try {
      checks = integrity.verifyProcessed(raw, data, targetExpiry);
    } catch (e) {
      console.error('integrity verification failed:', e.message);
      checks = [{ id: 'integrity_engine', group: 'Option chain', label: 'Integrity checks ran', level: 'fail', detail: 'the verification step itself errored' }];
    }
    // feed: when we last got this from NSE, whether it is a leftover copy served after a failed refresh, and why
    res.json({ ok: true, data: { ...data, feed: { fetchedAt: fetchedMs || null, stale: !!stale, reason: stale ? staleReasonCode(staleReason) : null, source: sourceName() }, integrity: { checks } } });
  } catch (err) {
    if (err.code === 'BAD_EXPIRY') return res.status(400).json({ ok: false, error: 'Unknown expiry.' });
    if (err.code === 'UNSUPPORTED_SYMBOL') return res.status(503).json({ ok: false, error: `${symbol} needs the Upstox data source (set UPSTOX_ACCESS_TOKEN).` });
    return sendError(res, 502, 'Error fetching option chain', err);
  }
});

// Intraday series + baseline strike snapshots (5m / 15m / 30m earlier, and the open)
router.get('/intraday', async (req, res) => {
  const { expiry, date } = req.query;
  const symbol = symbolOf(req);
  if (!symbol) return res.status(400).json(BAD_SYMBOL);
  if (!isPlausibleExpiry(expiry)) return res.status(400).json({ ok: false, error: 'expiry (DD-Mon-YYYY) is required.' });
  if (date !== undefined && !isRecentDate(date)) return res.status(400).json({ ok: false, error: 'date must be YYYY-MM-DD.' });
  try {
    const data = await history.getIntraday(expiry, date || null, symbol);
    res.set('Cache-Control', HISTORY_CACHE);
    res.json({ ok: true, persistent: history.configured, ...data });
  } catch (err) {
    return sendError(res, 500, 'Error reading intraday history', err);
  }
});

// Overnight cues for the pre-market panel (US, US futures, Asia, rupee, crude, gold, US yield). No NSE data involved.
router.get('/premarket', async (req, res) => {
  try {
    const data = await premarket.getPremarket();
    res.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
    res.json({ ok: true, ...data });
  } catch (err) {
    return sendError(res, 502, 'Error reading pre-market cues', err);
  }
});

// Past expiry days still in storage, and one of them as a replay (series + 10-minute strike frames). A past day never
// changes, so the replay is cached for a day at the edge; the list changes once a day.
router.get('/expiry-replay', historyLimit, async (req, res) => {
  const { expiry } = req.query;
  const symbol = symbolOf(req);
  if (!symbol) return res.status(400).json(BAD_SYMBOL);
  if (expiry !== undefined && !isPlausibleExpiry(expiry)) return res.status(400).json({ ok: false, error: 'expiry must look like 27-Oct-2026.' });
  try {
    if (expiry === undefined) {
      const days = await history.listExpiryReplays(Date.now(), symbol);
      res.set('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=3600');
      return res.json({ ok: true, persistent: history.configured, days });
    }
    const data = await history.getExpiryReplay(expiry, symbol);
    const today = istNow().ymd;
    if (data.date && data.date >= today) return res.status(400).json({ ok: false, error: 'Only past expiry days can be replayed.' });
    res.set('Cache-Control', data.points.length ? 'public, s-maxage=86400' : HISTORY_CACHE);
    res.json({ ok: true, ...data });
  } catch (err) {
    return sendError(res, 500, 'Error reading expiry replay', err);
  }
});

// Candles + support/resistance zones + patterns + signals for the price chart. Intervals are whitelisted.
const CHART_INTERVALS = new Set(['5m', '15m', '1d']);
router.get('/chart-analysis', async (req, res) => {
  const interval = req.query.interval || '5m';
  const { expiry } = req.query;
  if (!CHART_INTERVALS.has(interval)) return res.status(400).json({ ok: false, error: 'interval must be 5m, 15m or 1d.' });
  if (expiry !== undefined && !isPlausibleExpiry(expiry)) return res.status(400).json({ ok: false, error: 'expiry must look like 13-Oct-2026.' });
  try {
    // Stored spot history is only read if Yahoo is down (it is a fallback; reading it every time cost a storage round trip).
    const fallbackPoints = expiry && interval !== '1d' ? async () => (await history.getIntraday(expiry)).points : null;
    const d = await nearestData('NIFTY').catch(() => null); // the price chart is NIFTY's; without option data it still draws
    const data = await chartAnalysis.analyze(interval, { d, fallbackPoints });
    res.set('Cache-Control', HISTORY_CACHE);
    res.json({ ok: true, ...data });
  } catch (err) {
    return sendError(res, 502, 'Error building chart analysis', err);
  }
});

// Live track record of the chart's signals and zones (recorded by the cron job, scored against later candles).
router.get('/forward-log', async (req, res) => {
  try {
    if (!forwardLog.configured) return res.json({ ok: true, persistent: false });
    const log = await forwardLog.getLog();
    res.set('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
    res.json({ ok: true, persistent: true, ...log });
  } catch (err) {
    return sendError(res, 500, 'Error reading forward log', err);
  }
});

// How each kind of support / resistance level actually behaved over the stored history (see services/analytics/scorecard.js).
router.get('/level-scorecard', async (req, res) => {
  try {
    const card = await chartAnalysis.getScorecard(require('../services/market/candles'));
    if (!card) return res.status(503).json({ ok: false, error: 'Scorecard is not available yet.' });
    res.set('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=3600');
    res.json({ ok: true, ...card });
  } catch (err) {
    return sendError(res, 502, 'Error building level scorecard', err);
  }
});

// NSE trading holidays, so the page and the server agree on when the market is closed. Refreshed from NSE at most daily.
router.get('/calendar', async (req, res) => {
  try {
    await refreshHolidays();
    res.set('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.json({ ok: true, ...calendar.snapshot() });
  } catch (err) {
    return sendError(res, 500, 'Error reading calendar', err);
  }
});

// For an uptime monitor: HTTP 503 when the per-minute recorder has stopped during market hours, so a failing cron job
// raises an alert instead of waiting to be noticed. Reveals only the age of the last snapshot, nothing else.
router.get('/snapshot-age', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!history.configured) return res.json({ ok: true, persistent: false });
  try {
    const health = history.snapshotHealth(await history.getLastSnapshotMs());
    return res.status(health.healthy ? 200 : 503).json({ ok: health.healthy, persistent: true, ...health });
  } catch (err) {
    return sendError(res, 500, 'Error reading snapshot age', err);
  }
});

// One strike across the day (sampled)
router.get('/strike-history', historyLimit, async (req, res) => {
  const { expiry, date } = req.query;
  const symbol = symbolOf(req);
  if (!symbol) return res.status(400).json(BAD_SYMBOL);
  const strike = Number(req.query.strike);
  if (!isPlausibleExpiry(expiry) || !Number.isInteger(strike) || strike <= 0 || strike > 1000000) {
    return res.status(400).json({ ok: false, error: 'expiry (DD-Mon-YYYY) and an integer strike are required.' });
  }
  const step = instruments.getIndex(symbol).strikeStep;
  if (strike % step !== 0) return res.status(400).json({ ok: false, error: `${symbol} strikes are multiples of ${step}.` });
  if (date !== undefined && !isRecentDate(date)) return res.status(400).json({ ok: false, error: 'date must be YYYY-MM-DD.' });
  try {
    const data = await history.getStrikeHistory(expiry, strike, date || null, 60, symbol);
    res.set('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=60');
    res.json({ ok: true, ...data });
  } catch (err) {
    return sendError(res, 500, 'Error reading strike history', err);
  }
});

// FII / DII / Pro / Client index positions from NSE's end-of-day file (last 10 trading days, newest first).
router.get('/participants', async (req, res) => {
  try {
    const days = await getParticipantHistory(10);
    res.set('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=3600');
    res.json({ ok: true, days });
  } catch (err) {
    return sendError(res, 502, 'Error reading participant OI', err);
  }
});

// Deliberately minimal: no backend names, hostnames or environment variable names.
router.get('/storage-status', (req, res) => {
  res.json({ ok: true, persistent: history.configured });
});

// Records a snapshot even when nobody has the page open. Point an external pinger at it during market hours
// with `Authorization: Bearer <CRON_SECRET>` (the secret is never accepted in the URL).
async function cronSnapshot(req, res) {
  await refreshHolidays(); // keep the holiday list current even when nobody has the page open
  const { expiry } = req.query;
  const symbol = symbolOf(req);
  if (!symbol) return res.status(400).json(BAD_SYMBOL);
  if (expiry !== undefined && !isPlausibleExpiry(expiry)) return res.status(400).json({ ok: false, error: 'expiry must look like 13-Oct-2026.' });
  try {
    // The upstream sometimes rejects a cold request (fast 401/403 or a timeout) and answers a moment later, so try a few times.
    const { raw, allExpiries, targetExpiry, stale: cronStale } = await withRetry(
      attempt => {
        if (attempt > 1) console.error(`cron snapshot: retrying ${symbol} fetch (attempt ${attempt})`);
        return fetchRawOptionChain(symbol, expiry || null);
      },
      { attempts: 3, delayMs: 900, budgetMs: 6500, shouldRetry: e => e.code !== 'BAD_EXPIRY' && e.code !== 'UNSUPPORTED_SYMBOL' && e.code !== 'UPSTOX_AUTH' }
    );
    const data = await processOptionChainData(raw, allExpiries, targetExpiry, { symbol });
    // Score the chart's signals and zones against what price did next. Best effort: the snapshot above is already saved.
    // Never record signals from data that is stale or fails its own consistency checks.
    let healthy = !cronStale;
    try { healthy = healthy && !integrity.hasFailure(integrity.verifyProcessed(raw, data, targetExpiry)); } catch (e) { healthy = false; }
    // The forward log scores NIFTY's price chart signals, so only NIFTY snapshots feed it.
    const forward = symbol !== 'NIFTY' ? { skipped: 'nifty-only' } : healthy ? await forwardLog.run(data) : { skipped: 'unhealthy-data' };
    res.set('Cache-Control', 'no-store');
    // The day's summary for "similar sessions". Best effort too, and only from data that passed its checks.
    const session = !healthy ? { saved: false, reason: 'unhealthy-data' } : await history.saveDailySession(data, extractFeatureVector(data)).catch(e => {
      console.error('cron snapshot: could not save the session summary:', e.message);
      return { saved: false, reason: 'error' };
    });
    res.json({ ok: true, symbol, expiry: data.expiry, dataAsOf: data.dataAsOf, persistent: history.configured, forward, session });
  } catch (err) {
    if (err.code === 'BAD_EXPIRY') return res.status(400).json({ ok: false, error: 'Unknown expiry.' });
    return sendError(res, 502, 'Cron snapshot failed', err);
  }
}
router.get('/cron/snapshot', strictLimit, requireSecret, cronSnapshot);
router.post('/cron/snapshot', strictLimit, requireSecret, cronSnapshot);

// Paper trading: fill resting orders, expire day orders, settle expiries, record each day's equity, then run deployed
// strategies. A separate job from the snapshot so a slow paper tick can never cost a saved snapshot. Same secret, same
// schedule (every minute, 09-15 IST).
async function cronPaper(req, res) {
  await refreshHolidays();
  try {
    const result = await paperRoutes.service().tick();
    // live strategies after the fills: a failure here must not hide the account tick's result
    let strategies;
    try { strategies = await paperRoutes.live().tick(); } catch (e) { console.error('live strategies tick failed:', e.message); strategies = { error: true }; }
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, ...result, strategies });
  } catch (err) {
    return sendError(res, 502, 'Paper tick failed', err);
  }
}
router.get('/cron/paper', strictLimit, requireSecret, cronPaper);
router.post('/cron/paper', strictLimit, requireSecret, cronPaper);

// Paper trading API (owner only, see routes/paper.js)
router.use('/paper', paperRoutes);

// Writes to storage, so it needs the same secret as the cron endpoint (it used to be open to anyone).
router.post('/session-summary', strictLimit, requireSecret, async (req, res) => {
  try {
    const { raw, allExpiries, targetExpiry } = await fetchRawOptionChain('NIFTY');
    const data = await processOptionChainData(raw, allExpiries, targetExpiry);
    const vector = extractFeatureVector(data);
    const date = istNow(new Date(data.dataAsOf || Date.now())).ymd;
    await history.saveSession(history.buildSessionRecord(data, vector, date));
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, message: 'Session summary saved successfully', date, persistent: history.configured });
  } catch (err) {
    return sendError(res, 500, 'Error saving session summary', err);
  }
});

router.get('/similar-sessions', async (req, res) => {
  const symbol = symbolOf(req);
  if (!symbol) return res.status(400).json(BAD_SYMBOL);
  try {
    const liveData = await nearestData(symbol);
    const currentVector = extractFeatureVector(liveData);

    // Exclude the live data's own day (before the open and on holidays that is an earlier session) and today, so a session
    // can't match itself at 100%
    const own = new Set([istNow().ymd, ...(liveData.dataAsOf ? [istNow(new Date(liveData.dataAsOf)).ymd] : [])]);
    const pastSessions = (await history.getSessions(100, symbol)).filter(x => !own.has(x.date));

    if (pastSessions.length === 0) {
      // No stored sessions (DB disabled/empty): say so instead of inventing history.
      return res.json({
        ok: true,
        currentVector,
        topMatches: [],
        reason: history.configured
          ? 'No saved sessions yet. One is stored automatically after each close'
          : 'Session history needs storage (set UPSTASH_REDIS_REST_URL / TOKEN)'
      });
    }

    // BUG-004: one corrupt stored record must not take the whole endpoint down, so unreadable vectors are skipped.
    const readable = readableSessions(pastSessions);
    const sims = computeSessionSimilarities(currentVector, readable.map(r => r.vec));
    const scored = readable.map(({ sess }, i) => ({
      date: sess.date,
      similarityPct: Number(sims[i].toFixed(1)),
      closingPcr: sess.closing_pcr,
      gexRegime: sess.gex_regime,
      cprWidthType: sess.cpr_width_type
    }));

    scored.sort((a, b) => b.similarityPct - a.similarityPct);

    res.set('Cache-Control', HISTORY_CACHE);
    res.json({
      ok: true,
      currentVector,
      topMatches: scored.slice(0, 3)
    });
  } catch (err) {
    return sendError(res, 500, 'Error matching similar sessions', err);
  }
});

router.get('/health', (req, res) => {
  res.json({ ok: true, ts: new Date().toISOString(), source: sourceName() });
});

module.exports = router;
