// lib/gatekeeper.js: OFFLINE All-in-One Pre-Trade Gatekeeper v1 (not deployed).
// One paid call answers "safe to trade?" by combining:
//   contract_risk + liquidity  (existing token brief: GoPlus + DexScreener, same as /api/token-brief and the offline pre-trade bundle)
//   rails                      (existing "payment rails now" line, same as the offline pre-trade bundle)
//   landmine                   (live Crypto Landmine engine: unlock cliff >=3% in 45d, delistings, 180d hacks, dilution votes, float overhang)
// Top-level verdict PASS | WARN | BLOCK so a bot can branch in one if statement.
// Fail-cautious: a missing critical check (contract_risk, liquidity, landmine) can never yield PASS.
// Signal only: no keys, no orders, no execution, no custody.
import { getTokenBrief } from '../products.js';
import { validVerdictInput } from '../upgrades.js';
import { getRails, railsNowLine, validAmount } from '../rails.js';
import { evaluateLandmine, validLandmineSymbol, normalizeSymbol } from './landmine.js';

export const GATEKEEPER_PRICE_USD = '0.02';
export const GATEKEEPER_SERVICE_NAME = 'GW8 Pre-Trade Gatekeeper';
export const GATEKEEPER_TAGS = ['safe to trade', 'pre-trade check', 'honeypot check', 'token unlocks', 'delisting check'];
export const GATEKEEPER_VERDICTS = ['PASS', 'WARN', 'BLOCK'];
export const GATEKEEPER_DISCLAIMER = 'Factual screen of public records and primary-source unlock research. Signal only, not financial advice, not a trade recommendation, and nothing here places or prepares an order.';
export const GATEKEEPER_BLURB = 'Safe to trade? One call: contract risk, liquidity, payment rails, and Crypto Landmine (unlock cliff >=3% in 45d, delistings, hacks, dilution votes). Returns verdict PASS, WARN, or BLOCK, safe_to_trade, risk_score 0-100, blocking_reasons, warnings. Missing critical checks never PASS. Free example: GET /api/gatekeeper/example. $0.02 USDC.';

export const GATEKEEPER_RULES = {
  block: [
    'contract_risk verdict AVOID (honeypot, cannot sell all, fake token, score < 40, ...)',
    'liquidity under $10,000 (low) or no DEX pairs',
    'landmine verdict LANDMINE (unlock cliff >=3% of circulating supply within 45 days, exchange delisting, hack within 180 days, active dilution vote)',
  ],
  warn: [
    'contract_risk CAUTION, or contract_risk unknown / unavailable',
    'liquidity $10,000-$49,999 (thin), or liquidity unknown / unavailable',
    'landmine WATCH, or landmine UNKNOWN (uncovered unlock schedule or a live feed down)',
    'token symbol from the contract differs from the requested symbol',
  ],
  pass: 'Only when contract_risk, liquidity, and landmine were all read and none fired a BLOCK or WARN rule.',
  rails: 'Payment rails are informational: unavailable rails add a data gap and a note, never BLOCK, and do not by themselves stop PASS.',
  risk_score: '0-100, higher = riskier. Weighted mean: contract risk 40%, landmine 35%, liquidity 25% (an unread check counts as 50). Floor 80 on BLOCK, floor 40 on WARN, cap 39 on PASS.',
};

const DAY_NOTE = 'Full comparison: GET /api/rails ($0.002).';
const LIQ_CODES = new Set(['low_liquidity', 'thin_liquidity', 'no_pairs', 'new_pair', 'not_in_dex', 'lp_unlocked']);

export function liquidityBand(usd) {
  if (usd == null || !Number.isFinite(Number(usd))) return 'UNKNOWN';
  const n = Number(usd);
  return n < 10000 ? 'low' : n < 50000 ? 'thin' : 'ok';
}

const reason = (check, code, detail, source_url) => ({ check, code, detail: String(detail || code), ...(source_url ? { source_url } : {}) });

// ---------- input ----------
export function validGatekeeperInput({ symbol, chain, address, amount } = {}) {
  const sc = validLandmineSymbol(symbol);
  if (sc.error) return { error: sc.error };
  const c = chain ? String(chain).trim().toLowerCase() : null;
  const a = address ? String(address).trim() : null;
  if ((c && !a) || (!c && a)) return { error: 'chain and address must both be provided for the contract risk and liquidity checks' };
  if (c && a) { const bad = validVerdictInput(c, a); if (bad) return { error: bad }; }
  const amt = validAmount(amount);
  if (amt.error) return { error: amt.error };
  return { ok: true, symbol: sc.symbol, chain: c, address: a, amount: amt.amount };
}

// ---------- sub-checks ----------
export function contractRiskCheck(brief, requested) {
  if (!requested) return { status: 'NOT_REQUESTED', critical: true, available: false, verdict: null, score: null, honeypot: null, reasons: [], unknowns: ['contract_risk_not_requested: pass ?chain= and ?address='], note: 'No chain/address given, so the contract (honeypot) screen was not run.' };
  if (!brief || brief.error || brief.__timeout) return { status: 'UNAVAILABLE', critical: true, available: false, verdict: null, score: null, honeypot: null, reasons: [], unknowns: [brief && brief.__timeout ? 'contract_risk_timeout' : 'contract_risk_unavailable'] };
  const reasons = Array.isArray(brief.reasons) ? brief.reasons : [];
  const honeypotHit = reasons.some(r => r && r.code === 'honeypot');
  const goplus = (Array.isArray(brief.sources) ? brief.sources : []).find(s => s && s.name === 'goplus');
  const goplusOk = goplus && goplus.status === 'ok' && brief.verdict !== 'UNKNOWN';
  const v = brief.verdict || 'UNKNOWN';
  return {
    status: v, critical: true, available: v !== 'UNKNOWN', chain: brief.chain, address: brief.address,
    verdict: v, score: brief.score ?? null,
    honeypot: honeypotHit ? true : goplusOk ? false : null,
    token_symbol: brief.token && brief.token.symbol ? String(brief.token.symbol) : null,
    reasons: reasons.filter(r => r && !LIQ_CODES.has(r.code)),
    unknowns: (Array.isArray(brief.unknowns) ? brief.unknowns : []).filter(u => !(u && u.code === 'dex_no_pairs')),
  };
}

export function liquidityCheck(brief, requested) {
  if (!requested) return { status: 'NOT_REQUESTED', critical: true, available: false, band: 'UNKNOWN', liquidityUsd: null, flags: [], note: 'No chain/address given, so DEX liquidity was not read.' };
  if (!brief || brief.error || brief.__timeout) return { status: 'UNAVAILABLE', critical: true, available: false, band: 'UNKNOWN', liquidityUsd: null, flags: [] };
  const snap = brief.marketSnapshot || {};
  const m = brief.market || null;
  const reasons = Array.isArray(brief.reasons) ? brief.reasons : [];
  const noPairs = reasons.some(r => r && r.code === 'no_pairs') || (m && m.pairs === 0);
  const liqUsd = snap.liquidityUsd ?? null;
  const band = noPairs && liqUsd == null ? 'none' : liquidityBand(liqUsd);
  return {
    status: band === 'UNKNOWN' ? 'UNKNOWN' : 'ok', critical: true, available: band !== 'UNKNOWN',
    liquidityUsd: liqUsd, band,
    volume24hUsd: snap.volume24hUsd ?? null, priceUsd: snap.priceUsd ?? null, change24hPct: snap.change24hPct ?? null, fdvUsd: snap.fdvUsd ?? null,
    pairs: m ? m.pairs ?? null : null, pairAgeHours: m ? m.pairAgeHours ?? null : null, topPair: m ? m.topPair ?? null : null,
    flags: reasons.filter(r => r && LIQ_CODES.has(r.code)),
    bands: 'low < $10k, thin < $50k, ok >= $50k',
  };
}

export function railsCheck(line, amountUsd) {
  if (line && line.status === 'ok') return { status: 'ok', critical: false, available: true, amountUsd: line.amountUsd, recommendedRail: line.bestRail, feeUsd: line.feeUsd ?? null, settleTime: line.settleTime ?? null, fastestRail: line.fastestRail ?? null, asOf: line.asOf ?? null, more: DAY_NOTE };
  return { status: 'unavailable', critical: false, available: false, amountUsd, recommendedRail: null, feeUsd: null, settleTime: null, fastestRail: null, asOf: null, note: 'Live payment-rail data is unavailable right now. ' + DAY_NOTE };
}

const LANDMINE_PARTS = ['unlocks', 'float_overhang', 'exchange_status', 'recent_hacks', 'governance'];
export function landmineCheck(lm) {
  if (!lm || lm.error || lm.__timeout) return { status: 'UNAVAILABLE', critical: true, available: false, verdict: null, reasons: [], unknowns: [lm && lm.__timeout ? 'landmine_timeout' : 'landmine_unavailable'], checks: null };
  const checks = lm.checks || {};
  const part = k => (checks[k] ? (checks[k].status ?? checks[k].float_status ?? null) : null);
  return {
    status: lm.verdict || 'UNKNOWN', critical: true, available: lm.verdict !== 'UNKNOWN', symbol: lm.symbol,
    verdict: lm.verdict || 'UNKNOWN',
    reasons: Array.isArray(lm.reasons) ? lm.reasons : [],
    unknowns: Array.isArray(lm.unknowns) ? lm.unknowns : [],
    unlock_cliff: { ...(checks.unlocks && checks.unlocks.next_cliff ? checks.unlocks.next_cliff : {}), coverage: checks.unlocks ? checks.unlocks.coverage ?? null : null, none_until: checks.unlocks ? checks.unlocks.none_until ?? null : null, rule: '>=3% of circulating supply within 45 days = LANDMINE' },
    parts: Object.fromEntries(LANDMINE_PARTS.map(k => [k, part(k)])),
    exchange_status: checks.exchange_status ? checks.exchange_status.exchanges ?? null : null,
    recent_hacks: checks.recent_hacks ? checks.recent_hacks.incidents ?? null : null,
    dilution_votes: checks.governance ? checks.governance.active_dilution_proposals ?? null : null,
  };
}

// ---------- composite ----------
const clamp = n => Math.max(0, Math.min(100, Math.round(n)));

export function composeGatekeeper({ symbol, chain = null, address = null, amountUsd = 100, brief, landmine, railsLine, nowMs = Date.now() }) {
  const requested = !!(chain && address);
  const cr = contractRiskCheck(brief, requested);
  const lq = liquidityCheck(brief, requested);
  const rl = railsCheck(railsLine, amountUsd);
  const lm = landmineCheck(landmine);
  const blocking = [], warnings = [], notes = [], gaps = [];

  // contract risk
  if (cr.status === 'AVOID' || cr.honeypot === true) {
    const hit = cr.reasons.filter(r => r && r.code && r.code !== 'no_flags');
    blocking.push(reason('contract_risk', cr.honeypot === true ? 'honeypot' : 'contract_risk_avoid', cr.honeypot === true ? 'Honeypot flag on the contract safety screen' : 'Contract safety verdict is AVOID' + (cr.score != null ? ' (score ' + cr.score + ')' : '')));
    for (const r of hit.slice(0, 6)) if (r.code !== 'honeypot') blocking.push(reason('contract_risk', r.code, r.detail));
  } else if (cr.status === 'CAUTION') {
    warnings.push(reason('contract_risk', 'contract_risk_caution', 'Contract safety verdict is CAUTION' + (cr.score != null ? ' (score ' + cr.score + ')' : '') + ': ' + cr.reasons.filter(r => r && r.code !== 'no_flags').map(r => r.code).slice(0, 6).join(', ')));
  } else if (!cr.available) {
    gaps.push(cr.status === 'NOT_REQUESTED' ? 'contract_risk_not_requested' : (cr.unknowns[0] || 'contract_risk_unavailable'));
    warnings.push(reason('contract_risk', cr.status === 'NOT_REQUESTED' ? 'contract_risk_not_requested' : 'contract_risk_unknown', cr.status === 'NOT_REQUESTED' ? 'Contract risk not checked: pass ?chain= and ?address=' : 'Contract risk could not be read; not treated as safe'));
  }

  // liquidity
  if (lq.band === 'low' || lq.band === 'none') blocking.push(reason('liquidity', lq.band === 'none' ? 'no_pairs' : 'low_liquidity', lq.band === 'none' ? 'No DEX pairs found for this token' : 'Top pair liquidity $' + Math.round(lq.liquidityUsd) + ' is under $10,000'));
  else if (lq.band === 'thin') warnings.push(reason('liquidity', 'thin_liquidity', 'Top pair liquidity $' + Math.round(lq.liquidityUsd) + ' is under $50,000'));
  else if (!lq.available) {
    gaps.push(lq.status === 'NOT_REQUESTED' ? 'liquidity_not_requested' : lq.status === 'UNAVAILABLE' ? 'liquidity_unavailable' : 'liquidity_unknown');
    warnings.push(reason('liquidity', gaps[gaps.length - 1], lq.status === 'NOT_REQUESTED' ? 'Liquidity not checked: pass ?chain= and ?address=' : 'Liquidity could not be read; not treated as safe'));
  }
  if (lq.flags.some(f => f.code === 'new_pair')) warnings.push(reason('liquidity', 'new_pair', 'Top pair younger than 24h'));

  // landmine
  if (lm.verdict === 'LANDMINE') {
    const hits = lm.reasons.filter(r => r && r.severity === 'LANDMINE');
    if (!hits.length) blocking.push(reason('landmine', 'landmine', 'Crypto Landmine verdict is LANDMINE'));
    for (const r of hits) blocking.push(reason('landmine', r.code, r.message, r.source_url));
    for (const r of lm.reasons.filter(r => r && r.severity === 'WATCH')) warnings.push(reason('landmine', r.code, r.message, r.source_url));
  } else if (lm.verdict === 'WATCH') {
    const hits = lm.reasons.filter(r => r && r.severity !== 'LANDMINE');
    if (!hits.length) warnings.push(reason('landmine', 'landmine_watch', 'Crypto Landmine verdict is WATCH'));
    for (const r of hits) warnings.push(reason('landmine', r.code, r.message, r.source_url));
  } else if (lm.verdict !== 'CLEAR') {
    gaps.push(lm.status === 'UNAVAILABLE' ? lm.unknowns[0] : 'landmine_unknown');
    for (const u of lm.unknowns) if (!gaps.includes(u)) gaps.push(u);
    warnings.push(reason('landmine', gaps.includes('landmine_unknown') ? 'landmine_unknown' : lm.unknowns[0], lm.status === 'UNAVAILABLE' ? 'Crypto Landmine check unavailable; not treated as safe' : 'Crypto Landmine verdict is UNKNOWN (' + (lm.unknowns.join(', ') || 'incomplete data') + '); not treated as safe'));
  }

  // symbol consistency: the contract's ticker should match the symbol screened by Landmine
  let symbolMatch = null;
  if (cr.token_symbol) {
    const tok = normalizeSymbol(cr.token_symbol);
    symbolMatch = tok === symbol;
    if (!symbolMatch) warnings.push(reason('input', 'symbol_mismatch', 'Contract ticker ' + tok + ' differs from requested symbol ' + symbol + '; landmine screen ran on ' + symbol));
  }

  // rails (informational)
  if (!rl.available) { gaps.push('rails_unavailable'); notes.push(reason('rails', 'rails_unavailable', 'Payment-rail comparison unavailable; does not affect the verdict')); }

  const verdict = blocking.length ? 'BLOCK' : warnings.length ? 'WARN' : 'PASS';

  // risk score
  const cScore = cr.available && cr.score != null ? 100 - cr.score : cr.status === 'AVOID' ? 100 : 50;
  const lScore = { ok: 0, thin: 50, low: 90, none: 100 }[lq.band] ?? 50;
  const mScore = { CLEAR: 0, WATCH: 50, LANDMINE: 100 }[lm.verdict] ?? 50;
  let risk = 0.40 * cScore + 0.35 * mScore + 0.25 * lScore;
  if (verdict === 'BLOCK') risk = Math.max(risk, 80);
  if (verdict === 'WARN') risk = Math.max(risk, 40);
  if (verdict === 'PASS') risk = Math.min(risk, 39);

  return {
    engine: 'gw8-gatekeeper/1',
    symbol, chain, address,
    verdict,
    safe_to_trade: verdict === 'PASS',
    risk_score: clamp(risk),
    blocking_reasons: blocking,
    warnings,
    notes,
    data_gaps: gaps,
    checks: { contract_risk: cr, liquidity: lq, rails: rl, landmine: lm },
    symbol_match: symbolMatch,
    parts: { contract_risk: 'GET /api/verdict/{chain}/{address}', liquidity: 'GET /api/token-brief/{chain}/{address}', rails: 'GET /api/rails', landmine: 'GET /api/landmine/{symbol}' },
    as_of_utc: new Date(nowMs).toISOString(),
    disclaimer: GATEKEEPER_DISCLAIMER,
  };
}

function withTimeout(p, ms, label) {
  let t;
  const timeout = new Promise(resolve => { t = setTimeout(() => resolve({ __timeout: true, label }), ms); if (t.unref) t.unref(); });
  return Promise.race([Promise.resolve().then(() => p).catch(e => ({ error: String(e && e.message || e) })), timeout]).finally(() => clearTimeout(t));
}

export const GATEKEEPER_WAIT_MS = { brief: 9000, landmine: 9000, rails: 2500 };

export async function getGatekeeper(input = {}, opts = {}) {
  const v = validGatekeeperInput(input);
  if (v.error) return { error: v.error, http: 400 };
  const fresh = input.fresh === true || input.fresh === '1' || input.fresh === 'true';
  const requested = !!(v.chain && v.address);
  const loadBrief = opts.getTokenBrief || getTokenBrief;
  const loadLandmine = opts.evaluateLandmine || evaluateLandmine;
  const loadRails = opts.getRails || getRails;
  const wait = { ...GATEKEEPER_WAIT_MS, ...(opts.waitMs || {}) };

  const railsP = withTimeout(Promise.resolve().then(() => loadRails(v.amount)), wait.rails, 'rails');
  const briefP = requested ? withTimeout(Promise.resolve().then(() => loadBrief(v.chain, v.address, { fresh })), wait.brief, 'brief') : Promise.resolve(null);
  // Landmine without chain/address: the contract screen is done once via the token brief above.
  const lmP = withTimeout(Promise.resolve().then(() => loadLandmine(v.symbol, { fresh, ...(opts.landmineOpts || {}) })), wait.landmine, 'landmine');
  const [brief, landmine, rails] = await Promise.all([briefP, lmP, railsP]);

  // Every critical source failed outright: nothing to screen, so return an error (not settled, no charge),
  // the same convention as the verdict and token brief routes. A partial failure still answers, fail-cautious.
  const briefDead = requested && (!brief || brief.error || brief.__timeout);
  const lmDead = !landmine || landmine.error || landmine.__timeout;
  if (lmDead && (!requested || briefDead)) return { error: 'upstream data unavailable, retry shortly', http: 503 };
  return composeGatekeeper({ symbol: v.symbol, chain: v.chain, address: v.address, amountUsd: v.amount, brief, landmine, railsLine: railsNowLine(rails && !rails.__timeout ? rails : null), nowMs: opts.now ?? Date.now() });
}

// ---------- free static example ----------
export const GATEKEEPER_EXAMPLE_SIGNAL = composeGatekeeper({
  symbol: 'ONDO', chain: 'ethereum', address: '0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3', amountUsd: 100,
  brief: { chain: 'ethereum', address: '0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3', verdict: 'CLEAR', score: 100, reasons: [{ code: 'no_flags', points: 0, detail: 'No published rule fired.' }], unknowns: [], token: { symbol: 'ONDO' }, market: { pairs: 8, pairAgeHours: 9000, topPair: 'https://dexscreener.com/ethereum/example' }, marketSnapshot: { priceUsd: 0.95, change24hPct: 1.2, volume24hUsd: 1500000, liquidityUsd: 3200000, fdvUsd: 9000000, status: 'ok' }, sources: [{ name: 'goplus', status: 'ok' }, { name: 'dexscreener', status: 'ok' }] },
  landmine: { symbol: 'ONDO', verdict: 'LANDMINE', reasons: [{ code: 'unlock_cliff_45d', severity: 'LANDMINE', message: 'Upcoming 39.8% circulating unlock cliff on 2027-01-18 (26d away)', source_url: 'https://forum.fluxfinance.com/t/fip-08-release-of-the-ondo-token-lock-up/563' }], unknowns: [], checks: { unlocks: { status: 'LANDMINE', coverage: 'curated_primary', next_cliff: { date: '2027-01-18', days_until: 26, pct_circ: 39.8 } }, float_overhang: { float_status: 'WATCH' }, exchange_status: { status: 'CLEAR' }, recent_hacks: { status: 'CLEAR', incidents: [] }, governance: { status: 'CLEAR', active_dilution_proposals: [] } } },
  railsLine: { status: 'ok', amountUsd: 100, bestRail: 'xrpl-rlusd-xrp', feeUsd: 0.000025, settleTime: '~3-5s (XRPL ledger close)', fastestRail: 'tempo', asOf: '2026-12-23T00:00:00.000Z' },
  nowMs: Date.parse('2026-12-23T22:00:00.000Z'),
});

// Compact copy used only inside the 402 challenge (PAYMENT-REQUIRED header), to keep the header small.
// The free example and the paid response keep the full shape.
export const GATEKEEPER_HEADER_EXAMPLE = (() => {
  const e = structuredClone(GATEKEEPER_EXAMPLE_SIGNAL);
  const c = e.checks;
  return {
    verdict: e.verdict, safe_to_trade: e.safe_to_trade, risk_score: e.risk_score,
    blocking_reasons: e.blocking_reasons.map(({ check, code }) => ({ check, code })),
    warnings: [], data_gaps: [],
    checks: {
      contract_risk: { verdict: c.contract_risk.verdict, score: c.contract_risk.score, honeypot: c.contract_risk.honeypot },
      liquidity: { liquidityUsd: c.liquidity.liquidityUsd, band: c.liquidity.band },
      rails: { status: c.rails.status, recommendedRail: c.rails.recommendedRail },
      landmine: { verdict: c.landmine.verdict, unlock_cliff: { date: c.landmine.unlock_cliff.date, pct_circ: c.landmine.unlock_cliff.pct_circ } },
    },
  };
})();

export function gatekeeperExampleBody() {
  return {
    sample_not_live: true,
    free: true,
    note: 'Static sample of the paid GET /api/gatekeeper/{symbol} JSON. Illustrative values, not a live check. Branch on signal.verdict (PASS, WARN, BLOCK) or signal.safe_to_trade.',
    paid_endpoint: { path: '/api/gatekeeper/{symbol}?chain={chain}&address={address}', price_usd: GATEKEEPER_PRICE_USD },
    signal: structuredClone(GATEKEEPER_EXAMPLE_SIGNAL),
    disclaimer: GATEKEEPER_DISCLAIMER,
  };
}

export const GATEKEEPER_OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: true,
  properties: {
    verdict: { type: 'string', enum: GATEKEEPER_VERDICTS },
    safe_to_trade: { type: 'boolean' },
    risk_score: { type: 'number' },
    blocking_reasons: { type: 'array', items: { type: 'object' } },
    warnings: { type: 'array', items: { type: 'object' } },
    data_gaps: { type: 'array', items: { type: 'string' } },
    checks: { type: 'object' },
  },
  required: ['verdict', 'safe_to_trade', 'risk_score', 'blocking_reasons', 'warnings', 'checks'],
};
export const GATEKEEPER_PATH_SCHEMA = {
  symbol: { type: 'string', description: 'Token ticker symbol, e.g. ONDO, HBAR, UNI.', example: 'ONDO' },
};
export const GATEKEEPER_QUERY_SCHEMA = {
  chain: { type: 'string', description: 'Chain for contract risk + liquidity (with address).', example: 'ethereum' },
  address: { type: 'string', description: 'Token contract (with chain).', example: '0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3' },
  amount: { type: 'number', description: 'USD for rails (default 100).', example: 100 },
  fresh: { type: 'string', enum: ['0', '1'], description: '1 skips caches.', example: '0' },
};
