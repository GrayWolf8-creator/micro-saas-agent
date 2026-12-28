// lib/genius_act.js — GENIUS Act Stablecoin Readiness Check v1 (offline bundle).
// Curated, source-cited public facts about major USD stablecoins mapped to GENIUS Act (Public Law 119-27) criteria.
// Status is informational only. Unknown or unverified facts stay UNKNOWN / NOT_VERIFIED; nothing is guessed.
// Informational readiness check, not legal advice or official attestation.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_PATH = path.join(__dirname, '..', 'data', 'genius_act_stablecoins.json');

export const GENIUS_PRICE_USD = '0.01';
export const GENIUS_LIST_PRICE_USD = '0.005';
export const GENIUS_SERVICE_NAME = 'GW8 GENIUS Act Check';
export const GENIUS_LIST_SERVICE_NAME = 'GW8 GENIUS Act Table';
export const GENIUS_STATUSES = [
  'US_ISSUER_APPROVAL_NOT_LISTED',
  'US_ISSUER_APPLICATION_LISTED',
  'US_ISSUER_APPROVED',
  'FOREIGN_ISSUER_PATH',
  'OUTSIDE_PAYMENT_STABLECOIN_MODEL',
  'UNKNOWN',
];
export const GENIUS_DISCLAIMER = 'Informational readiness check, not legal advice or official attestation. Built from public statute text, regulator pages, and issuer disclosures cited in each field. Not affiliated with any regulator or issuer. Signal only.';
export const GENIUS_EFFECTIVE_DATE = '2027-01-18';

export const GENIUS_TAGS = ['GENIUS Act', 'stablecoin compliance', 'stablecoin reserves', 'permitted issuer', 'stablecoin'];
export const GENIUS_LIST_TAGS = ['GENIUS Act', 'stablecoin list', 'stablecoin reserves', 'stablecoin compliance', 'stablecoins'];

export const GENIUS_BLURB = `GENIUS Act readiness check for one USD stablecoin: issuer and permitted-issuer path, reserve composition vs the Sec. 4(a)(1)(A) permitted list, reserve reporting, yield note, watchouts, cited sources, and days to the Jan 18, 2027 effective date. Coins: USDC, USDT, PYUSD, USDP, RLUSD, USDG, USAT, USDS, DAI, FDUSD, USDE, TUSD, USDB, OUSD. Informational, not legal advice. Free example: GET /api/genius-act/example. $${GENIUS_PRICE_USD} USDC.`;
export const GENIUS_LIST_BLURB = `Table of covered USD stablecoins with GENIUS Act readiness status, issuer path, reserve screen, and days to the Jan 18, 2027 effective date. Informational, not legal advice. Free example: GET /api/genius-act/example. Free web checker: /genius-act. $${GENIUS_LIST_PRICE_USD} USDC.`;

export const GENIUS_PATH_SCHEMA = {
  symbol: { type: 'string', description: 'Stablecoin ticker, e.g. USDC, USDT, PYUSD, RLUSD.', example: 'USDC' },
};

export const GENIUS_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    symbol: { type: 'string' },
    covered: { type: 'boolean' },
    status: { type: 'string', enum: GENIUS_STATUSES },
    status_meaning: { type: 'string' },
    issuer: { type: 'object' },
    reserves: { type: 'object' },
    criteria: { type: 'array', items: { type: 'object' } },
    watchouts: { type: 'array', items: { type: 'string' } },
    countdown: { type: 'object' },
    sources: { type: 'array', items: { type: 'string' } },
    disclaimer: { type: 'string' },
  },
};

export const GENIUS_LIST_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    count: { type: 'integer' },
    stablecoins: { type: 'array', items: { type: 'object' } },
    countdown: { type: 'object' },
    key_dates: { type: 'array', items: { type: 'object' } },
    disclaimer: { type: 'string' },
  },
};

let dataCache = null;
export function loadGeniusData() {
  if (!dataCache) dataCache = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  return dataCache;
}
export function _resetGeniusCache() { dataCache = null; }

const DAY_MS = 86_400_000;

export function normalizeGeniusSymbol(raw) {
  let s = String(raw ?? '').trim().toUpperCase();
  s = s.replace('₮', 'T');
  s = s.replace(/[\/-]USD$/, '');
  return s;
}

export function validGeniusSymbol(raw) {
  const s = normalizeGeniusSymbol(raw);
  if (!s || !/^[A-Z0-9]{1,15}$/.test(s)) {
    return { error: 'symbol must be 1-15 letters or digits (e.g. USDC, USDT, PYUSD)' };
  }
  return { ok: true, symbol: s };
}

function daysUntil(nowMs, isoDate) {
  const target = Date.parse(isoDate + 'T00:00:00.000Z');
  const d = new Date(nowMs);
  const todayUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return Math.round((target - todayUtc) / DAY_MS);
}

export function geniusCountdown(now = Date.now()) {
  const data = loadGeniusData();
  const days = daysUntil(now, GENIUS_EFFECTIVE_DATE);
  return {
    effective_date: GENIUS_EFFECTIVE_DATE,
    days_until_effective: days,
    effective: days <= 0,
    key_dates: data.statute.key_dates.map(k => ({ ...k, days_until: daysUntil(now, k.date) })),
  };
}

function statusFor(coin) {
  if (!coin) return 'UNKNOWN';
  if (coin.reserves?.screen === 'DIFFERENT_BACKING_MODEL') return 'OUTSIDE_PAYMENT_STABLECOIN_MODEL';
  if (coin.issuer?.formed_in_us === false) return 'FOREIGN_ISSUER_PATH';
  if (coin.issuer?.formed_in_us === true) {
    const g = coin.genius_approval?.status;
    if (g === 'APPROVED') return 'US_ISSUER_APPROVED';
    if (g === 'APPLICATION_LISTED') return 'US_ISSUER_APPLICATION_LISTED';
    return 'US_ISSUER_APPROVAL_NOT_LISTED';
  }
  return 'UNKNOWN';
}

function criteriaFor(coin, status) {
  const data = loadGeniusData();
  const byId = Object.fromEntries(data.statute.criteria.map(c => [c.id, c]));
  const row = (id, finding, detail, source_url) => ({ id, title: byId[id].title, cite: byId[id].cite, finding, detail, source_url: source_url ?? null });
  if (!coin) return data.statute.criteria.map(c => row(c.id, 'UNKNOWN', 'Symbol not covered by this dataset.', null));
  const out = [];
  const issuerSrc = coin.issuer?.sources?.[0] ?? null;
  if (status === 'US_ISSUER_APPROVAL_NOT_LISTED') out.push(row('permitted_issuer', 'APPROVAL_NOT_LISTED', `Issuer ${coin.issuer.name} is formed in the United States. No GENIUS Act permitted-issuer approval for it appears on the OCC public applications list checked ${data.statute.occ_public_applications.checked_at}.`, data.statute.occ_public_applications.source_url));
  else if (status === 'FOREIGN_ISSUER_PATH') out.push(row('foreign_issuer_path', 'NOT_VERIFIED', `Issuer ${coin.issuer.name} is not formed in the United States. No Treasury comparability determination or OCC foreign-issuer registration was verified in this check.`, issuerSrc));
  else if (status === 'OUTSIDE_PAYMENT_STABLECOIN_MODEL') out.push(row('permitted_issuer', 'LEGAL_QUESTION', 'Backing model differs from the fiat-reserve payment stablecoin model. Whether and how the GENIUS Act applies is not decided by this check.', issuerSrc));
  else out.push(row('permitted_issuer', 'UNKNOWN', 'Issuer entity or domicile not verified from a primary source.', issuerSrc));

  const rs = coin.reserves || {};
  let rf = 'NOT_VERIFIED', rd = rs.summary || 'Reserve composition not verified.';
  if (rs.screen === 'NO_NON_LISTED_CATEGORY_REPORTED') rf = 'NO_NON_LISTED_CATEGORY_REPORTED';
  else if (rs.screen === 'NON_LISTED_CATEGORIES_REPORTED') { rf = 'NON_LISTED_CATEGORIES_REPORTED'; rd += ' Non-listed categories reported: ' + rs.non_listed_categories_reported.join('; ') + '.'; }
  else if (rs.screen === 'DIFFERENT_BACKING_MODEL') rf = 'DIFFERENT_BACKING_MODEL';
  else if (rs.screen === 'NOT_VERIFIED_DETAIL') rf = 'NOT_VERIFIED_DETAIL';
  out.push(row('reserves_1to1', rf, rd, rs.source_url));

  out.push(row('monthly_reserve_report', coin.reserve_reporting?.frequency ? 'REPORTED_PRACTICE' : 'NOT_VERIFIED', coin.reserve_reporting?.frequency || 'Not verified.', coin.reserve_reporting?.source_url));
  out.push(row('monthly_examination_certification', coin.reserve_reporting?.frequency ? 'REPORTED_PRACTICE' : 'NOT_VERIFIED', 'Issuer-published third-party reserve reports: ' + (coin.reserve_reporting?.frequency || 'not verified') + '. Whether they meet the Sec. 4(a)(3) monthly examination and CEO/CFO certification is not verified.', coin.reserve_reporting?.source_url));

  const y = coin.yield || {};
  out.push(row('no_interest_yield', y.issuer_pays_holder_yield === false ? 'NO_ISSUER_YIELD_STATED' : 'NOT_VERIFIED', y.note || 'Not verified.', y.source_url));

  for (const id of ['redemption_policy', 'no_rehypothecation', 'bsa_aml_sanctions', 'lawful_orders']) {
    out.push(row(id, 'NOT_VERIFIED', 'Not verified per issuer in this v1 check.', null));
  }
  return out;
}

function sourcesFor(coin) {
  const data = loadGeniusData();
  const s = new Set([data.statute.source_url]);
  if (!coin) return [...s];
  for (const u of coin.issuer?.sources || []) s.add(u);
  for (const u of [coin.genius_approval?.source_url, coin.reserves?.source_url, coin.reserve_reporting?.source_url, coin.yield?.source_url]) if (u) s.add(u);
  if (coin.issuer?.formed_in_us === true) s.add(data.statute.occ_public_applications.source_url);
  return [...s];
}

export function evaluateGenius(rawSymbol, { now = Date.now() } = {}) {
  const data = loadGeniusData();
  const v = validGeniusSymbol(rawSymbol);
  if (v.error) return { error: v.error };
  const coin = data.stablecoins[v.symbol] || null;
  const status = statusFor(coin);
  return {
    engine: 'gw8-genius-act/1',
    symbol: v.symbol,
    name: coin?.name ?? null,
    covered: !!coin,
    status,
    status_meaning: coin ? data.status_labels[status] : `${v.symbol} is not covered by this dataset. Covered: ${Object.keys(data.stablecoins).join(', ')}.`,
    issuer: coin ? { ...coin.issuer, genius_approval: coin.genius_approval } : null,
    reserves: coin ? coin.reserves : null,
    reserve_reporting: coin ? coin.reserve_reporting : null,
    yield: coin ? coin.yield : null,
    criteria: criteriaFor(coin, status),
    watchouts: coin ? coin.watchouts : ['Symbol not covered; no facts recorded.'],
    countdown: geniusCountdown(now),
    dataset_checked_at: data.checked_at,
    statute: { name: data.statute.name, source_url: data.statute.source_url },
    sources: sourcesFor(coin),
    as_of_utc: new Date(now).toISOString(),
    disclaimer: GENIUS_DISCLAIMER,
  };
}

export function getGeniusList({ now = Date.now() } = {}) {
  const data = loadGeniusData();
  const rows = Object.values(data.stablecoins).map(c => {
    const status = statusFor(c);
    return {
      symbol: c.symbol,
      name: c.name,
      status,
      issuer: c.issuer.name,
      issuer_formed_in_us: c.issuer.formed_in_us,
      reserve_screen: c.reserves.screen,
      reserves_as_of: c.reserves.as_of,
      watchouts_count: c.watchouts.length,
    };
  });
  return {
    engine: 'gw8-genius-act/1',
    count: rows.length,
    stablecoins: rows,
    status_labels: data.status_labels,
    countdown: geniusCountdown(now),
    key_dates: data.statute.key_dates,
    implementation_status: data.statute.implementation_status,
    occ_public_applications: data.statute.occ_public_applications,
    dataset_checked_at: data.checked_at,
    detail_endpoint: { path: '/api/genius-act/stablecoin/{symbol}', price_usd: GENIUS_PRICE_USD },
    free_web_checker: '/genius-act',
    as_of_utc: new Date(now).toISOString(),
    disclaimer: GENIUS_DISCLAIMER,
  };
}

export const GENIUS_EXAMPLE_SIGNAL = {
  engine: 'gw8-genius-act/1',
  symbol: 'USDC',
  name: 'USD Coin',
  covered: true,
  status: 'US_ISSUER_APPROVAL_NOT_LISTED',
  status_meaning: 'U.S. issuer. No GENIUS Act permitted-issuer approval for this issuer appears on the OCC public applications list checked on 2026-12-28.',
  issuer: { name: 'Circle Internet Financial, LLC', formed_in_us: true },
  reserves: { as_of: '2026-12-21', screen: 'NO_NON_LISTED_CATEGORY_REPORTED' },
  criteria: [
    { id: 'permitted_issuer', cite: 'Sec. 2(23), Sec. 3(a)', finding: 'APPROVAL_NOT_LISTED' },
    { id: 'reserves_1to1', cite: 'Sec. 4(a)(1)(A)', finding: 'NO_NON_LISTED_CATEGORY_REPORTED' },
  ],
  watchouts: ['Permitted-issuer approval not listed on the OCC public list as of 2026-12-28.'],
  countdown: { effective_date: '2027-01-18', days_until_effective: 26 },
  disclaimer: GENIUS_DISCLAIMER,
};

export function geniusExampleBody() {
  return {
    sample_not_live: true,
    note: 'Static sample showing the shape of GET /api/genius-act/stablecoin/:symbol ($0.01) and GET /api/genius-act/stablecoins ($0.005). Not a live check. Free web checker: /genius-act.',
    paid_endpoints: {
      stablecoin: { path: '/api/genius-act/stablecoin/{symbol}', price_usd: GENIUS_PRICE_USD },
      table: { path: '/api/genius-act/stablecoins', price_usd: GENIUS_LIST_PRICE_USD },
    },
    free_web_checker: '/genius-act',
    signal: structuredClone(GENIUS_EXAMPLE_SIGNAL),
  };
}

// Free human-facing teaser used only by the free web checker page (/genius-act).
// Deliberately omits paid-only detail: statute-by-statute criteria, full citations/sources,
// deep reserve breakdown, reserve reporting, yield notes, key dates, and implementation status.
function reserveHeadline(rs) {
  if (!rs) return 'Reserve composition not verified.';
  switch (rs.screen) {
    case 'NO_NON_LISTED_CATEGORY_REPORTED': return 'Issuer-reported reserves show no categories outside the Section 4(a)(1)(A) permitted list.';
    case 'NON_LISTED_CATEGORIES_REPORTED': return 'Issuer-reported reserves include categories not on the Section 4(a)(1)(A) permitted list.';
    case 'DIFFERENT_BACKING_MODEL': return 'Backing model differs from the fiat-reserve payment stablecoin model.';
    default: return 'Reserve composition detail not verified from a primary source.';
  }
}

function issuerPath(coin, status) {
  if (!coin) return 'Not covered by this dataset';
  if (status === 'OUTSIDE_PAYMENT_STABLECOIN_MODEL') return 'Different backing model';
  if (coin.issuer?.formed_in_us === false) return 'Foreign issuer path';
  if (coin.issuer?.formed_in_us === true) return 'U.S. issuer path';
  return 'Issuer path not verified';
}

const GENIUS_TEASER_UPGRADE = {
  note: 'Free preview shows the status badge, issuer path, a reserve summary headline, the countdown, and up to 2 watchouts. The full statute-by-statute criteria table, full citations and sources, deep reserve breakdown, and machine-readable compliance flags are on the paid x402 API.',
  full_detail: { method: 'GET', path: '/api/genius-act/stablecoin/{symbol}', price_usd: GENIUS_PRICE_USD, payment: 'x402 USDC' },
  full_table: { method: 'GET', path: '/api/genius-act/stablecoins', price_usd: GENIUS_LIST_PRICE_USD, payment: 'x402 USDC' },
};

export function geniusCheckerPayload(rawSymbol, opts = {}) {
  const data = loadGeniusData();
  if (rawSymbol == null || rawSymbol === '') {
    const list = getGeniusList(opts);
    return {
      free_web_checker: true,
      teaser: true,
      covered: list.stablecoins.map(c => ({ symbol: c.symbol, name: c.name })),
      countdown: { effective_date: list.countdown.effective_date, days_until_effective: list.countdown.days_until_effective, effective: list.countdown.effective },
      upgrade: structuredClone(GENIUS_TEASER_UPGRADE),
      disclaimer: GENIUS_DISCLAIMER,
      dataset_checked_at: list.dataset_checked_at,
    };
  }
  const v = validGeniusSymbol(rawSymbol);
  if (v.error) return { error: v.error };
  const full = evaluateGenius(v.symbol, opts);
  if (full.error) return full;
  const coin = data.stablecoins[v.symbol] || null;
  return {
    free_web_checker: true,
    teaser: true,
    symbol: full.symbol,
    name: full.name,
    covered: full.covered,
    status: full.status,
    status_meaning: full.status_meaning,
    issuer: { name: coin?.issuer?.name ?? null, path: issuerPath(coin, full.status) },
    reserve_summary_headline: reserveHeadline(coin?.reserves),
    countdown: { effective_date: full.countdown.effective_date, days_until_effective: full.countdown.days_until_effective, effective: full.countdown.effective },
    watchouts: (full.watchouts || []).slice(0, 2),
    watchouts_total: (full.watchouts || []).length,
    upgrade: structuredClone(GENIUS_TEASER_UPGRADE),
    dataset_checked_at: full.dataset_checked_at,
    disclaimer: GENIUS_DISCLAIMER,
  };
}
