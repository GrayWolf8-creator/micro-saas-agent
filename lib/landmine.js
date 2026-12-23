// lib/landmine.js — Crypto Landmine v1 structural risk engine (offline bundle).
// Evaluates any symbol into LANDMINE | WATCH | CLEAR | UNKNOWN across:
//   1. Curated primary-source unlock cliffs (>=3% of circulating within 45d = LANDMINE)
//   2. Float / FDV overhang (computed from curated primary-source supply fields only; otherwise UNKNOWN)
//   3. Exchange delisting / withdrawal-only feeds (Kraken, Coinbase Exchange, Binance catalog 161)
//   4. Recent hacks (DefiLlama api.llama.fi/hacks, last 180d)
//   5. Active governance dilution votes (Snapshot GraphQL)
//   6. Optional contract risk enrichment via existing GoPlus/DexScreener helper when chain+address given
// Unknown ALWAYS stays UNKNOWN — never defaults missing unlock coverage to CLEAR.
// Signal only, not financial advice, no trading or execution.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getVerdict, validVerdictInput } from '../upgrades.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UNLOCKS_PATH = path.join(__dirname, '..', 'data', 'landmine_unlocks.json');

export const LANDMINE_PRICE_USD = '0.01';
export const LANDMINE_CALENDAR_PRICE_USD = '0.005';
export const LANDMINE_SERVICE_NAME = 'GW8 Crypto Landmine';
export const LANDMINE_CALENDAR_SERVICE_NAME = 'GW8 Landmine Calendar';
export const LANDMINE_VERDICTS = ['LANDMINE', 'WATCH', 'CLEAR', 'UNKNOWN'];
export const LANDMINE_DISCLAIMER = 'Factual structural risk screen from primary-source unlock research and public exchange, hack, and governance feeds. Signal only, not financial advice.';

export const LANDMINE_TAGS = ['token unlocks', 'crypto landmine', 'delisting check', 'unlock cliff', 'token risk'];
export const LANDMINE_CALENDAR_TAGS = ['unlock calendar', 'token unlocks', 'cliff schedule', 'crypto landmine', 'supply overhang'];

export const LANDMINE_BLURB = `One-call crypto landmine verdict (LANDMINE, WATCH, CLEAR, or UNKNOWN): primary-source unlock cliffs (>=3% circ in 45d), float/FDV overhang, Kraken/Coinbase/Binance delistings, 180d hacks, and active Snapshot dilution votes. Optional ?chain=&address= adds contract check. Unknown stays UNKNOWN. Free example: GET /api/landmine/example. $${LANDMINE_PRICE_USD} USDC.`;
export const LANDMINE_CALENDAR_BLURB = `Upcoming primary-source token unlock cliffs (>=3% of circulating supply) within ?days=45 (1-365, default 45), sorted soonest first, with source URLs and expiring none_until flags. Signal only. Free example: GET /api/landmine/example. $${LANDMINE_CALENDAR_PRICE_USD} USDC.`;

export const LANDMINE_URLS = {
  kraken: 'https://api.kraken.com/0/public/Assets',
  coinbase: 'https://api.exchange.coinbase.com/currencies',
  binance: 'https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&catalogId=161&pageNo=1&pageSize=20',
  hacks: 'https://api.llama.fi/hacks',
  snapshot: 'https://hub.snapshot.org/graphql',
};

export const LANDMINE_PATH_SCHEMA = {
  symbol: { type: 'string', description: 'Token ticker symbol, e.g. ONDO, HBAR, UNI, CC.', example: 'ONDO' },
};

export const LANDMINE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    symbol: { type: 'string' },
    verdict: { type: 'string', enum: LANDMINE_VERDICTS },
    reasons: { type: 'array', items: { type: 'object' } },
    unknowns: { type: 'array', items: { type: 'string' } },
    checks: { type: 'object' },
    as_of_utc: { type: 'string' },
    disclaimer: { type: 'string' },
  },
};

export const LANDMINE_CALENDAR_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    window_days: { type: 'integer' },
    min_pct_circ: { type: 'number' },
    count: { type: 'integer' },
    cliffs: { type: 'array', items: { type: 'object' } },
    expiring_none_until: { type: 'array', items: { type: 'object' } },
    as_of_utc: { type: 'string' },
    disclaimer: { type: 'string' },
  },
};

const DAY_MS = 86_400_000;
const FEED_TTL_MS = 15 * 60 * 1000;
const HACKS_TTL_MS = 30 * 60 * 1000;
const RESULT_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const DILUTION_RE = /\b(mint|minting|supply|emission|emissions|unlock|unlocking|inflation|dilut\w*)\b/i;

// Curated dataset loader (cached in memory)
let curatedCache = null;
export function loadCuratedUnlocks() {
  if (!curatedCache) {
    curatedCache = JSON.parse(fs.readFileSync(UNLOCKS_PATH, 'utf8'));
  }
  return curatedCache;
}

// In-memory caches
const feedCache = new Map();
const resultCache = new Map();

export function _resetLandmineCache() {
  feedCache.clear();
  resultCache.clear();
  curatedCache = null;
}

export function normalizeSymbol(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/([/-]USD|USDT|USD)$/, (m, _g, offset, str) => {
      // Only strip explicit /USD or -USD suffix; don't mangle tickers ending in USD like TUSD
      if (m.startsWith('/') || m.startsWith('-')) return '';
      return m;
    });
}

export function validLandmineSymbol(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/[/-]USD$/, '');
  if (!s || !/^[A-Z0-9]{1,15}$/.test(s)) {
    return { error: 'symbol must be 1-15 alphanumeric characters (e.g. ONDO, HBAR, UNI)' };
  }
  return { ok: true, symbol: s };
}

export function validCalendarDays(raw) {
  if (raw == null || raw === '') return { ok: true, days: 45 };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 365) {
    return { error: 'days must be an integer from 1 to 365' };
  }
  return { ok: true, days: n };
}

function daysBetweenUtc(nowMs, isoDate) {
  if (!isoDate) return null;
  const target = Date.parse(isoDate.length === 10 ? isoDate + 'T00:00:00.000Z' : isoDate);
  if (!Number.isFinite(target)) return null;
  const todayUtc = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate()
  );
  return Math.round((target - todayUtc) / DAY_MS);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// ---------- Check 1: Curated primary-source unlocks ----------
export function evaluateUnlocks(symbol, dataset, nowMs = Date.now()) {
  const assets = (dataset && dataset.assets) || {};
  const row = assets[symbol] || null;
  if (!row) {
    return {
      status: 'UNKNOWN',
      severity: 'UNKNOWN',
      coverage: 'uncovered',
      source_url: null,
      source_grade: null,
      checked_at: null,
      none_until: null,
      next_cliff: null,
      reasons: [],
      unknowns: ['unlock_schedule_uncovered'],
    };
  }

  const reasons = [];
  const unknowns = [];
  const events = Array.isArray(row.events) ? row.events : [];

  // Find upcoming events (days_until >= 0), sorted soonest first
  const upcoming = events
    .map(ev => ({ ...ev, days_until: daysBetweenUtc(nowMs, ev.date) }))
    .filter(ev => ev.days_until != null && ev.days_until >= 0)
    .sort((a, b) => a.days_until - b.days_until);

  if (upcoming.length > 0) {
    const next = upcoming[0];
    const pct = next.pct_circ != null && Number.isFinite(Number(next.pct_circ)) ? Number(next.pct_circ) : null;
    let severity = 'CLEAR';
    if (next.days_until <= 45) {
      if (pct != null && pct >= 3) {
        severity = 'LANDMINE';
        reasons.push({
          code: 'unlock_cliff_45d',
          severity: 'LANDMINE',
          message: `Upcoming ${pct}% circulating unlock cliff on ${next.date} (${next.days_until}d away)`,
          source_url: next.source_url || row.source_url || null,
        });
      } else if (pct != null && pct >= 1) {
        severity = 'WATCH';
        reasons.push({
          code: 'unlock_moderate_45d',
          severity: 'WATCH',
          message: `Moderate ${pct}% circulating unlock on ${next.date} (${next.days_until}d away)`,
          source_url: next.source_url || row.source_url || null,
        });
      } else if (pct == null) {
        severity = 'WATCH';
        reasons.push({
          code: 'unlock_amount_unknown_45d',
          severity: 'WATCH',
          message: `Unlock scheduled on ${next.date} (${next.days_until}d away), exact % of circulating supply unverified`,
          source_url: next.source_url || row.source_url || null,
        });
        unknowns.push('unlock_pct_unverified');
      }
    } else if (next.days_until <= 90 && (pct == null || pct >= 3)) {
      severity = 'WATCH';
      reasons.push({
        code: 'unlock_approaching_90d',
        severity: 'WATCH',
        message: `Large unlock approaching on ${next.date} (${next.days_until}d away${pct != null ? `, ${pct}% circ` : ', amount unverified'})`,
        source_url: next.source_url || row.source_url || null,
      });
    }

    return {
      status: severity,
      severity,
      coverage: 'curated_primary',
      source_url: row.source_url || null,
      source_grade: row.source_grade || null,
      checked_at: row.checked_at || null,
      none_until: row.none_until || null,
      next_cliff: {
        date: next.date,
        days_until: next.days_until,
        type: next.type || 'cliff',
        amount_tokens: next.amount_tokens ?? null,
        pct_circ: pct,
        source_grade: next.source_grade || row.source_grade || null,
        amount_source_grade: next.amount_source_grade ?? null,
        source_url: next.source_url || row.source_url || null,
      },
      reasons,
      unknowns,
    };
  }

  // No upcoming scheduled events: check none_until or verified_no_cliff
  if (row.none_until) {
    const daysToExpiry = daysBetweenUtc(nowMs, row.none_until);
    if (daysToExpiry != null && daysToExpiry < 0) {
      unknowns.push('unlock_none_until_expired');
      return {
        status: 'UNKNOWN',
        severity: 'UNKNOWN',
        coverage: 'curated_expired',
        source_url: row.source_url || null,
        source_grade: row.source_grade || null,
        checked_at: row.checked_at || null,
        none_until: row.none_until,
        none_until_days: daysToExpiry,
        next_cliff: null,
        reasons: [],
        unknowns,
      };
    }
    if (daysToExpiry != null && daysToExpiry <= 14) {
      reasons.push({
        code: 'unlock_none_until_expiring',
        severity: 'WATCH',
        message: `No-cliff verification window expires on ${row.none_until} (${daysToExpiry}d left)`,
        source_url: row.source_url || null,
      });
      return {
        status: 'WATCH',
        severity: 'WATCH',
        coverage: 'curated_primary',
        source_url: row.source_url || null,
        source_grade: row.source_grade || null,
        checked_at: row.checked_at || null,
        none_until: row.none_until,
        none_until_days: daysToExpiry,
        next_cliff: null,
        reasons,
        unknowns,
      };
    }
    return {
      status: 'CLEAR',
      severity: 'CLEAR',
      coverage: 'curated_primary',
      source_url: row.source_url || null,
      source_grade: row.source_grade || null,
      checked_at: row.checked_at || null,
      none_until: row.none_until,
      none_until_days: daysToExpiry,
      next_cliff: null,
      reasons,
      unknowns,
    };
  }

  if (row.verified_no_cliff) {
    return {
      status: 'CLEAR',
      severity: 'CLEAR',
      coverage: 'curated_primary',
      source_url: row.source_url || null,
      source_grade: row.source_grade || null,
      checked_at: row.checked_at || null,
      none_until: null,
      next_cliff: null,
      reasons,
      unknowns,
    };
  }

  return {
    status: 'UNKNOWN',
    severity: 'UNKNOWN',
    coverage: 'curated_incomplete',
    source_url: row.source_url || null,
    source_grade: row.source_grade || null,
    checked_at: row.checked_at || null,
    none_until: null,
    next_cliff: null,
    reasons: [],
    unknowns: ['unlock_schedule_incomplete'],
  };
}

// ---------- Check 2: Float / FDV overhang (curated primary-source supply only) ----------
export function evaluateFloatOverhang(symbol, dataset) {
  const row = (dataset && dataset.assets && dataset.assets[symbol]) || null;
  const sup = row && row.supply ? row.supply : null;
  const circ = sup && sup.circulating_supply != null ? Number(sup.circulating_supply) : null;
  const max = sup && sup.max_supply != null ? Number(sup.max_supply) : null;

  if (!circ || !max || !Number.isFinite(circ) || !Number.isFinite(max) || circ <= 0 || max <= 0) {
    return {
      float_status: 'UNKNOWN',
      severity: 'UNKNOWN',
      circulating_supply: circ,
      max_supply: max,
      float_pct: null,
      fdv_to_mcap: null,
      source_grade: (sup && sup.supply_source_grade) || null,
      reasons: [],
    };
  }

  const floatPct = round2((circ / max) * 100);
  const fdvToMcap = round2(max / circ);
  const reasons = [];
  let severity = 'CLEAR';

  if (floatPct < 25 || fdvToMcap >= 4) {
    severity = 'WATCH';
    reasons.push({
      code: 'low_float_high_fdv',
      severity: 'WATCH',
      message: `Low float (${floatPct}% circulating, ${fdvToMcap}x FDV/mcap overhang)`,
      source_url: (sup && sup.supply_source_url) || (row && row.source_url) || null,
    });
  } else if (floatPct < 50 || fdvToMcap >= 2) {
    severity = 'WATCH';
    reasons.push({
      code: 'moderate_float_overhang',
      severity: 'WATCH',
      message: `Moderate supply overhang (${floatPct}% circulating, ${fdvToMcap}x FDV/mcap)`,
      source_url: (sup && sup.supply_source_url) || (row && row.source_url) || null,
    });
  }

  return {
    float_status: severity,
    severity,
    circulating_supply: circ,
    max_supply: max,
    float_pct: floatPct,
    fdv_to_mcap: fdvToMcap,
    source_grade: (sup && sup.supply_source_grade) || null,
    reasons,
  };
}

// ---------- Cached public feed fetchers ----------
async function cachedFetch(key, ttlMs, fn, { fresh = false, now = Date.now() } = {}) {
  const hit = !fresh ? feedCache.get(key) : null;
  if (hit && hit.expiresAt > now) return hit.value;
  const value = await fn();
  if (value && value.ok) {
    feedCache.set(key, { value, expiresAt: now + ttlMs });
  }
  return value;
}

async function fetchJson(fetchFn, url, opts = {}) {
  try {
    const r = await fetchFn(url, {
      method: opts.method || 'GET',
      headers: {
        'User-Agent': 'GW8-Landmine/1.0',
        Accept: 'application/json',
        ...(opts.headers || {}),
      },
      body: opts.body,
      signal: AbortSignal.timeout(opts.timeoutMs || FETCH_TIMEOUT_MS),
    });
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
    const data = await r.json();
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : 'fetch_error' };
  }
}

// ---------- Check 3: Exchange status / delistings ----------
function matchKrakenSymbol(symbol, assetsObj) {
  const matches = [];
  const aliases = new Set([symbol]);
  if (symbol === 'BTC') aliases.add('XBT');
  if (symbol === 'DOGE') aliases.add('XDG');
  for (const [key, info] of Object.entries(assetsObj || {})) {
    const alt = String((info && info.altname) || '').toUpperCase();
    const k = String(key).toUpperCase();
    if (aliases.has(alt) || aliases.has(k) || aliases.has(k.replace(/^[XZ]/, ''))) {
      matches.push({ key, altname: alt, status: info && info.status ? String(info.status) : 'unknown' });
    }
  }
  return matches;
}

function titleMentionsDelistSymbol(title, symbol) {
  if (!title || !/delist/i.test(title)) return false;
  const esc = symbol.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  // Require explicit ticker context: (SYM), SYM/USDT, SYM, or list item after Delist
  const strictPatterns = [
    new RegExp(`\\(${esc}\\)`, 'i'),
    new RegExp(`\\b${esc}/[A-Z0-9]{2,6}\\b`, 'i'),
    new RegExp(`(?:delist|remove)\\b[^.]*?\\b${esc}\\b`, 'i'),
  ];
  // Guard very short 1-2 char tickers against matching ordinary words unless parenthesized or paired
  if (symbol.length <= 2) {
    return strictPatterns[0].test(title) || strictPatterns[1].test(title);
  }
  return strictPatterns.some(re => re.test(title));
}

export function evaluateExchangeStatus(symbol, feeds, nowMs = Date.now()) {
  const reasons = [];
  const unknowns = [];
  const exchanges = {};
  let anyLandmine = false;
  let anyUnknown = false;

  // 1. Kraken
  if (feeds.kraken && feeds.kraken.ok && feeds.kraken.data && feeds.kraken.data.result) {
    const hits = matchKrakenSymbol(symbol, feeds.kraken.data.result);
    const flagged = hits.filter(h => h.status && h.status !== 'enabled');
    if (flagged.length > 0) {
      anyLandmine = true;
      exchanges.kraken = { status: flagged[0].status, flagged: true, matched: flagged.map(f => f.altname) };
      reasons.push({
        code: 'exchange_withdrawal_only',
        severity: 'LANDMINE',
        message: `Kraken asset status for ${symbol} is ${flagged[0].status}`,
        source_url: LANDMINE_URLS.kraken,
      });
    } else {
      exchanges.kraken = { status: hits.length ? 'enabled' : 'not_listed', flagged: false };
    }
  } else {
    anyUnknown = true;
    exchanges.kraken = { status: 'UNKNOWN', error: (feeds.kraken && feeds.kraken.error) || 'unavailable' };
    unknowns.push('kraken_feed_unavailable');
  }

  // 2. Coinbase Exchange
  if (feeds.coinbase && feeds.coinbase.ok && Array.isArray(feeds.coinbase.data)) {
    const hit = feeds.coinbase.data.find(c => c && String(c.id || '').toUpperCase() === symbol);
    if (hit && (hit.status === 'delisted' || hit.status === 'offline')) {
      anyLandmine = true;
      exchanges.coinbase = { status: hit.status, flagged: true };
      reasons.push({
        code: 'exchange_delisting',
        severity: 'LANDMINE',
        message: `Coinbase Exchange status for ${symbol} is ${hit.status}`,
        source_url: LANDMINE_URLS.coinbase,
      });
    } else {
      exchanges.coinbase = { status: hit ? (hit.status || 'online') : 'not_listed', flagged: false };
    }
  } else {
    anyUnknown = true;
    exchanges.coinbase = { status: 'UNKNOWN', error: (feeds.coinbase && feeds.coinbase.error) || 'unavailable' };
    unknowns.push('coinbase_feed_unavailable');
  }

  // 3. Binance delisting announcements (catalogId=161)
  const binanceCatalogs = feeds.binance && feeds.binance.ok && feeds.binance.data && feeds.binance.data.data && Array.isArray(feeds.binance.data.data.catalogs)
    ? feeds.binance.data.data.catalogs : null;
  if (binanceCatalogs) {
    const articles = binanceCatalogs.flatMap(c => (Array.isArray(c.articles) ? c.articles : []));
    const cutoff = nowMs - 90 * DAY_MS;
    const hits = articles.filter(a => {
      const ts = a && a.releaseDate ? Number(a.releaseDate) : null;
      if (ts && ts < cutoff) return false;
      return titleMentionsDelistSymbol(a && a.title, symbol);
    });
    if (hits.length > 0) {
      anyLandmine = true;
      exchanges.binance = { status: 'delisting_announced', flagged: true, notices: hits.slice(0, 3).map(h => h.title) };
      reasons.push({
        code: 'exchange_delisting',
        severity: 'LANDMINE',
        message: `Binance delisting notice mentions ${symbol}: ${hits[0].title}`,
        source_url: LANDMINE_URLS.binance,
      });
    } else {
      exchanges.binance = { status: 'clear', flagged: false };
    }
  } else {
    anyUnknown = true;
    exchanges.binance = { status: 'UNKNOWN', error: (feeds.binance && feeds.binance.error) || 'unavailable' };
    unknowns.push('binance_feed_unavailable');
  }

  const severity = anyLandmine ? 'LANDMINE' : anyUnknown ? 'UNKNOWN' : 'CLEAR';
  return { status: severity, severity, exchanges, reasons, unknowns };
}

// ---------- Check 4: Recent hacks (DefiLlama api.llama.fi/hacks, 180d) ----------
export function evaluateRecentHacks(symbol, dataset, hacksFeed, nowMs = Date.now()) {
  if (!hacksFeed || !hacksFeed.ok || !Array.isArray(hacksFeed.data)) {
    return {
      status: 'UNKNOWN',
      severity: 'UNKNOWN',
      incidents: [],
      reasons: [],
      unknowns: ['hacks_feed_unavailable'],
    };
  }
  const row = (dataset && dataset.assets && dataset.assets[symbol]) || null;
  const aliases = new Set(
    ((row && row.protocol_aliases) || []).map(a => String(a).trim().toLowerCase()).filter(Boolean)
  );
  if (row && row.protocol) aliases.add(String(row.protocol).trim().toLowerCase());

  const cutoffSec = (nowMs - 180 * DAY_MS) / 1000;
  const matched = hacksFeed.data.filter(h => {
    if (!h) return false;
    const d = Number(h.date);
    if (!Number.isFinite(d) || d < cutoffSec) return false;
    const hSym = String(h.symbol || '').trim().toUpperCase();
    const hName = String(h.name || '').trim().toLowerCase();
    return (hSym && hSym === symbol) || (hName && aliases.has(hName));
  });

  if (matched.length > 0) {
    const top = matched[0];
    const incidents = matched.slice(0, 5).map(h => ({
      name: h.name || null,
      symbol: h.symbol || null,
      date_utc: Number.isFinite(Number(h.date)) ? new Date(Number(h.date) * 1000).toISOString().slice(0, 10) : null,
      amount_usd: h.amount != null ? Number(h.amount) : null,
      classification: h.classification || null,
      source: h.source || null,
    }));
    return {
      status: 'LANDMINE',
      severity: 'LANDMINE',
      incidents,
      reasons: [{
        code: 'recent_hack_180d',
        severity: 'LANDMINE',
        message: `Recent exploit/hack recorded in last 180d: ${top.name || symbol}${top.amount ? ` ($${Math.round(Number(top.amount)).toLocaleString('en-US')})` : ''}`,
        source_url: top.source || LANDMINE_URLS.hacks,
      }],
      unknowns: [],
    };
  }

  return { status: 'CLEAR', severity: 'CLEAR', incidents: [], reasons: [], unknowns: [] };
}

// ---------- Check 5: Active Snapshot governance dilution votes ----------
export function evaluateGovernance(symbol, dataset, snapshotFeed) {
  const proposals = snapshotFeed && snapshotFeed.ok && snapshotFeed.data && snapshotFeed.data.data && Array.isArray(snapshotFeed.data.data.proposals)
    ? snapshotFeed.data.data.proposals : null;

  if (!proposals) {
    return {
      status: 'UNKNOWN',
      severity: 'UNKNOWN',
      active_dilution_proposals: [],
      reasons: [],
      unknowns: ['snapshot_feed_unavailable'],
    };
  }

  const row = (dataset && dataset.assets && dataset.assets[symbol]) || null;
  const spaces = new Set(((row && row.snapshot_spaces) || []).map(s => String(s).toLowerCase()));
  const aliases = new Set(
    ((row && row.protocol_aliases) || []).map(a => String(a).toLowerCase()).filter(Boolean)
  );
  if (row && row.protocol) aliases.add(String(row.protocol).toLowerCase());
  const symRe = new RegExp(`\\b${symbol.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}\\b`, 'i');

  const hits = [];
  let inPrimarySpace = false;

  for (const p of proposals) {
    if (!p || p.state !== 'active') continue;
    const spaceId = String((p.space && p.space.id) || '').toLowerCase();
    const spaceName = String((p.space && p.space.name) || '').toLowerCase();
    const title = String(p.title || '');
    const body = String(p.body || '').slice(0, 1000);
    const text = `${title} ${body}`;
    if (!DILUTION_RE.test(text)) continue;

    const exactSpace = spaces.has(spaceId);
    const nameMatch = aliases.has(spaceName) || (symbol.length >= 3 && (symRe.test(title) || symRe.test(spaceName)));
    if (exactSpace || nameMatch) {
      if (exactSpace) inPrimarySpace = true;
      hits.push({
        id: p.id || null,
        space: spaceId || null,
        title,
        end_utc: p.end ? new Date(Number(p.end) * 1000).toISOString() : null,
        link: p.link || (spaceId && p.id ? `https://snapshot.org/#/${spaceId}/proposal/${p.id}` : null),
        matched_space: exactSpace,
      });
    }
  }

  if (hits.length > 0) {
    const severity = inPrimarySpace ? 'LANDMINE' : 'WATCH';
    return {
      status: severity,
      severity,
      active_dilution_proposals: hits.slice(0, 5),
      reasons: [{
        code: 'active_dilution_vote',
        severity,
        message: `Active Snapshot governance proposal with dilution keywords: ${hits[0].title}`,
        source_url: hits[0].link || LANDMINE_URLS.snapshot,
      }],
      unknowns: [],
    };
  }

  return { status: 'CLEAR', severity: 'CLEAR', active_dilution_proposals: [], reasons: [], unknowns: [] };
}

// ---------- Overall verdict aggregation ----------
export function aggregateLandmineVerdict(checks) {
  const list = [
    checks.unlocks,
    checks.float_overhang,
    checks.exchange_status,
    checks.recent_hacks,
    checks.governance,
    checks.contract_risk && checks.contract_risk.status !== 'NOT_REQUESTED' ? checks.contract_risk : null,
  ].filter(Boolean);

  const reasons = list.flatMap(c => (Array.isArray(c.reasons) ? c.reasons : []));
  const unknowns = [...new Set(list.flatMap(c => (Array.isArray(c.unknowns) ? c.unknowns : [])))];

  if (list.some(c => c.severity === 'LANDMINE')) {
    return { verdict: 'LANDMINE', reasons, unknowns };
  }
  if (list.some(c => c.severity === 'WATCH')) {
    return { verdict: 'WATCH', reasons, unknowns };
  }
  // Never default missing unlock coverage or unavailable critical live feeds to CLEAR
  if (
    checks.unlocks.severity === 'UNKNOWN' ||
    checks.exchange_status.severity === 'UNKNOWN' ||
    checks.recent_hacks.severity === 'UNKNOWN' ||
    checks.governance.severity === 'UNKNOWN'
  ) {
    return { verdict: 'UNKNOWN', reasons, unknowns };
  }
  return { verdict: 'CLEAR', reasons, unknowns };
}

// ---------- Main async evaluators ----------
async function fetchLiveFeeds({ fetchFn = fetch, fresh = false, now = Date.now(), snapshotSpaces = [] } = {}) {
  const spaceFilter = snapshotSpaces.length
    ? `space_in: [${snapshotSpaces.map(s => JSON.stringify(s)).join(', ')}], `
    : '';
  const snapshotQuery = {
    query: `query { proposals(first: 40, where: { ${spaceFilter}state: "active" }, orderBy: "created", orderDirection: desc) { id title body state end link space { id name } } }`,
  };
  const snapKey = snapshotSpaces.length ? 'snapshot:' + snapshotSpaces.slice().sort().join(',') : 'snapshot:all';

  const [kraken, coinbase, binance, hacks, snapshot] = await Promise.all([
    cachedFetch('kraken', FEED_TTL_MS, () => fetchJson(fetchFn, LANDMINE_URLS.kraken), { fresh, now }),
    cachedFetch('coinbase', FEED_TTL_MS, () => fetchJson(fetchFn, LANDMINE_URLS.coinbase), { fresh, now }),
    cachedFetch('binance', FEED_TTL_MS, () => fetchJson(fetchFn, LANDMINE_URLS.binance), { fresh, now }),
    cachedFetch('hacks', HACKS_TTL_MS, () => fetchJson(fetchFn, LANDMINE_URLS.hacks), { fresh, now }),
    cachedFetch(snapKey, FEED_TTL_MS, () => fetchJson(fetchFn, LANDMINE_URLS.snapshot, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshotQuery),
    }), { fresh, now }),
  ]);

  return { kraken, coinbase, binance, hacks, snapshot };
}

export async function evaluateLandmine(rawSymbol, opts = {}) {
  const symCheck = validLandmineSymbol(rawSymbol);
  if (symCheck.error) return { error: symCheck.error };
  const symbol = symCheck.symbol;

  const nowMs = opts.now ?? Date.now();
  const fresh = !!opts.fresh;
  const dataset = opts.dataset || loadCuratedUnlocks();
  const fetchFn = opts.fetchFn || fetch;
  const getVerdictFn = opts.getVerdictFn || getVerdict;

  const chain = opts.chain ? String(opts.chain).trim().toLowerCase() : null;
  const address = opts.address ? String(opts.address).trim() : null;
  if ((chain && !address) || (!chain && address)) {
    return { error: 'chain and address must both be provided for contract risk enrichment' };
  }
  if (chain && address) {
    const vcErr = validVerdictInput(chain, address);
    if (vcErr) return { error: vcErr };
  }

  const cacheKey = `${symbol}|${chain || ''}|${address || ''}`;
  if (!fresh && !opts.feeds && !opts.dataset) {
    const hit = resultCache.get(cacheKey);
    if (hit && hit.expiresAt > nowMs) return hit.value;
  }

  const row = (dataset && dataset.assets && dataset.assets[symbol]) || null;
  const snapshotSpaces = (row && Array.isArray(row.snapshot_spaces)) ? row.snapshot_spaces : [];

  const feeds = opts.feeds || await fetchLiveFeeds({ fetchFn, fresh, now: nowMs, snapshotSpaces });

  const unlocks = evaluateUnlocks(symbol, dataset, nowMs);
  const floatOverhang = evaluateFloatOverhang(symbol, dataset);
  const exchangeStatus = evaluateExchangeStatus(symbol, feeds, nowMs);
  const recentHacks = evaluateRecentHacks(symbol, dataset, feeds.hacks, nowMs);
  const governance = evaluateGovernance(symbol, dataset, feeds.snapshot);

  let contractRisk = { status: 'NOT_REQUESTED', severity: 'NOT_REQUESTED', reasons: [], unknowns: [] };
  if (chain && address) {
    try {
      const v = await getVerdictFn(chain, address, { fresh });
      if (v && v.verdict === 'AVOID') {
        contractRisk = {
          status: 'LANDMINE',
          severity: 'LANDMINE',
          chain,
          address,
          verdict: v.verdict,
          score: v.score ?? null,
          reasons: [{ code: 'contract_risk_avoid', severity: 'LANDMINE', message: `Contract safety verdict is AVOID (score ${v.score ?? 'n/a'})`, source_url: null }],
          unknowns: [],
        };
      } else if (v && v.verdict === 'CAUTION') {
        contractRisk = {
          status: 'WATCH',
          severity: 'WATCH',
          chain,
          address,
          verdict: v.verdict,
          score: v.score ?? null,
          reasons: [{ code: 'contract_risk_caution', severity: 'WATCH', message: `Contract safety verdict is CAUTION (score ${v.score ?? 'n/a'})`, source_url: null }],
          unknowns: [],
        };
      } else if (v && v.verdict === 'CLEAR') {
        contractRisk = { status: 'CLEAR', severity: 'CLEAR', chain, address, verdict: v.verdict, score: v.score ?? null, reasons: [], unknowns: [] };
      } else {
        contractRisk = { status: 'UNKNOWN', severity: 'UNKNOWN', chain, address, verdict: (v && v.verdict) || 'UNKNOWN', score: (v && v.score) ?? null, reasons: [], unknowns: ['contract_risk_unknown'] };
      }
    } catch {
      contractRisk = { status: 'UNKNOWN', severity: 'UNKNOWN', chain, address, verdict: 'UNKNOWN', score: null, reasons: [], unknowns: ['contract_risk_error'] };
    }
  }

  const checks = {
    unlocks,
    float_overhang: floatOverhang,
    exchange_status: exchangeStatus,
    recent_hacks: recentHacks,
    governance,
    contract_risk: contractRisk,
  };

  const { verdict, reasons, unknowns } = aggregateLandmineVerdict(checks);

  const out = {
    engine: 'gw8-landmine/1',
    symbol,
    verdict,
    reasons,
    unknowns,
    checks: {
      unlocks: {
        status: unlocks.status,
        coverage: unlocks.coverage,
        source_url: unlocks.source_url,
        source_grade: unlocks.source_grade,
        checked_at: unlocks.checked_at,
        none_until: unlocks.none_until,
        next_cliff: unlocks.next_cliff,
      },
      float_overhang: {
        float_status: floatOverhang.float_status,
        circulating_supply: floatOverhang.circulating_supply,
        max_supply: floatOverhang.max_supply,
        float_pct: floatOverhang.float_pct,
        fdv_to_mcap: floatOverhang.fdv_to_mcap,
        source_grade: floatOverhang.source_grade,
      },
      exchange_status: {
        status: exchangeStatus.status,
        exchanges: exchangeStatus.exchanges,
      },
      recent_hacks: {
        status: recentHacks.status,
        incidents: recentHacks.incidents,
      },
      governance: {
        status: governance.status,
        active_dilution_proposals: governance.active_dilution_proposals,
      },
      contract_risk: {
        status: contractRisk.status,
        ...(contractRisk.chain ? { chain: contractRisk.chain, address: contractRisk.address, verdict: contractRisk.verdict, score: contractRisk.score } : {}),
      },
    },
    as_of_utc: new Date(nowMs).toISOString(),
    disclaimer: LANDMINE_DISCLAIMER,
  };

  if (!opts.feeds && !opts.dataset) {
    resultCache.set(cacheKey, { value: out, expiresAt: nowMs + RESULT_TTL_MS });
  }
  return out;
}

export function getLandmineCalendar(opts = {}) {
  const dc = validCalendarDays(opts.days);
  if (dc.error) return { error: dc.error };
  const days = dc.days;
  const minPct = opts.minPct != null && Number.isFinite(Number(opts.minPct)) ? Number(opts.minPct) : 3;
  const nowMs = opts.now ?? Date.now();
  const dataset = opts.dataset || loadCuratedUnlocks();
  const assets = (dataset && dataset.assets) || {};

  const cliffs = [];
  const expiringNoneUntil = [];

  for (const [symbol, row] of Object.entries(assets)) {
    const events = Array.isArray(row.events) ? row.events : [];
    for (const ev of events) {
      const daysUntil = daysBetweenUtc(nowMs, ev.date);
      if (daysUntil == null || daysUntil < 0 || daysUntil > days) continue;
      const pct = ev.pct_circ != null && Number.isFinite(Number(ev.pct_circ)) ? Number(ev.pct_circ) : null;
      if (pct != null && pct < minPct) continue;
      cliffs.push({
        symbol,
        protocol: row.protocol || symbol,
        date: ev.date,
        days_until: daysUntil,
        type: ev.type || 'cliff',
        pct_circ: pct,
        amount_tokens: ev.amount_tokens ?? null,
        severity: pct != null && pct >= 3 && daysUntil <= 45 ? 'LANDMINE' : 'WATCH',
        source_grade: ev.source_grade || row.source_grade || null,
        amount_source_grade: ev.amount_source_grade ?? null,
        source_url: ev.source_url || row.source_url || null,
      });
    }
    if (row.none_until) {
      const d = daysBetweenUtc(nowMs, row.none_until);
      if (d != null && d <= 14) {
        expiringNoneUntil.push({
          symbol,
          none_until: row.none_until,
          days_left: d,
          status: d < 0 ? 'EXPIRED' : 'EXPIRING',
          source_url: row.source_url || null,
        });
      }
    }
  }

  cliffs.sort((a, b) => a.days_until - b.days_until || (b.pct_circ ?? 0) - (a.pct_circ ?? 0));
  expiringNoneUntil.sort((a, b) => a.days_left - b.days_left);

  return {
    engine: 'gw8-landmine/1',
    window_days: days,
    min_pct_circ: minPct,
    covered_symbols: Object.keys(assets).length,
    count: cliffs.length,
    cliffs,
    expiring_none_until: expiringNoneUntil,
    as_of_utc: new Date(nowMs).toISOString(),
    disclaimer: LANDMINE_DISCLAIMER,
  };
}

export const LANDMINE_EXAMPLE_SIGNAL = {
  engine: 'gw8-landmine/1',
  symbol: 'ONDO',
  verdict: 'LANDMINE',
  reasons: [
    {
      code: 'unlock_cliff_45d',
      severity: 'LANDMINE',
      message: 'Upcoming 39.8% circulating unlock cliff on 2027-01-18 (26d away)',
      source_url: 'https://forum.fluxfinance.com/t/fip-08-release-of-the-ondo-token-lock-up/563',
    },
  ],
  unknowns: [],
  checks: {
    unlocks: { status: 'LANDMINE', coverage: 'curated_primary', next_cliff: { date: '2027-01-18', days_until: 26, pct_circ: 39.8 } },
    float_overhang: { float_status: 'WATCH', float_pct: 48.7, fdv_to_mcap: 2.05 },
    exchange_status: { status: 'CLEAR' },
    recent_hacks: { status: 'CLEAR', incidents: [] },
    governance: { status: 'CLEAR', active_dilution_proposals: [] },
    contract_risk: { status: 'NOT_REQUESTED' },
  },
  as_of_utc: '2026-12-23T22:00:00.000Z',
  disclaimer: LANDMINE_DISCLAIMER,
};

export const LANDMINE_CALENDAR_EXAMPLE_SIGNAL = {
  engine: 'gw8-landmine/1',
  window_days: 45,
  min_pct_circ: 3,
  covered_symbols: 11,
  count: 2,
  cliffs: [
    { symbol: 'HBAR', date: '2026-12-31', days_until: 8, pct_circ: 9.16, severity: 'LANDMINE' },
    { symbol: 'ONDO', date: '2027-01-18', days_until: 26, pct_circ: 39.8, severity: 'LANDMINE' },
  ],
  as_of_utc: '2026-12-23T22:00:00.000Z',
  disclaimer: LANDMINE_DISCLAIMER,
};

// Always returns a fresh copy so P10 header trim never mutates shared objects.
export function landmineExampleBody() {
  return {
    sample_not_live: true,
    note: 'Static sample response showing the exact shape of GET /api/landmine/:symbol ($0.01) and GET /api/landmine/calendar ($0.005). Not a live check.',
    paid_endpoints: {
      verdict: { path: '/api/landmine/{symbol}', price_usd: LANDMINE_PRICE_USD },
      calendar: { path: '/api/landmine/calendar?days=45', price_usd: LANDMINE_CALENDAR_PRICE_USD },
    },
    signal: structuredClone(LANDMINE_EXAMPLE_SIGNAL),
    calendar_example: structuredClone(LANDMINE_CALENDAR_EXAMPLE_SIGNAL),
  };
}
