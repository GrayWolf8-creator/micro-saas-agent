// Keyless FMCSA carrier safety / authority / insurance lookup, and EIA regional diesel lookup.
// Offline staged patch (Dec 28, 2026 MT). Public, keyless upstreams only. No webKey, no API key, no env reads.
// Parsing rules reuse the audited P7 no-key Motus checker (copy4, PASS WITH NOTES, Dec 23, 2026):
//   - insurance counts only for liability forms BMC-91, BMC-91X, BMC-35, BMC-82 (BMC-82 is BI&PD liability per dataset metadata)
//   - bond forms BMC-84, BMC-85 count only when the carrier has ACTIVE broker or freight-forwarder authority
//   - cargo-only forms (BMC-34, BMC-83) and unknown forms never count as liability
//   - an insurance row counts only on a docket listed for this carrier (audit note B: no docket list => insurance unknown)
//   - an insurance row on an inactive docket does not count (audit note C)
//   - a bond row alone never satisfies motor-carrier liability (audit note D)
//   - SAFER "Record Inactive" is not treated as "carrier inactive": Motus can show an active docket (Dec 23 finding)
// Never fabricates: a failed source is "unavailable" and its fields are null; a carrier absent from every source is "not_found".
import { loadDiesel, normalizePadd, PADD_LABELS, DIESEL_URL, DIESEL_SOURCE } from '../diesel.js';

export const CARRIER_PRICE_USD = '0.01';
export const DIESEL_LOOKUP_PRICE_USD = '0.005';

export const SODA_BASE = 'https://data.transportation.gov/resource/';
export const SODA_META_BASE = 'https://data.transportation.gov/api/views/';
export const SAFER_BASE = 'https://safer.fmcsa.dot.gov/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot';
export const DATASETS = Object.freeze({
  motusCarrier: 'b7hi-urve',   // Motus Complete Carrier - All With History
  motusAuthHist: 'p9yb-q9bt',  // Motus Complete AuthHist - All With History
  motusInsur: 'c5y8-a4uz',     // Motus Insur - All With History
  oosOrders: 'p2mt-9ige',      // OUT OF SERVICE ORDERS
  smsCensus: 'kjg3-diqy'       // SMS Input - Motor Carrier Census Information
});
const ALLOWED_HOSTS = new Set(['data.transportation.gov', 'safer.fmcsa.dot.gov']);

const FETCH_MS = 9000;
const RETRY_WAIT_MS = 600;
const MAX_JSON_BYTES = 1_500_000;
const MAX_HTML_BYTES = 1_500_000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const STALE_MAX_MS = 48 * 60 * 60 * 1000;
const META_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 500;

export const LIABILITY_FORMS = new Set(['BMC-91', 'BMC-91X', 'BMC-35', 'BMC-82']);
export const BOND_FORMS = new Set(['BMC-84', 'BMC-85']);
export const CARGO_FORMS = new Set(['BMC-34', 'BMC-83']);

// ---------- input validation ----------
const DOT_MAX = 99_999_999; // USDOT numbers are at most 8 digits today
export function normalizeDot(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!/^[0-9]{1,8}$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > DOT_MAX) return null;
  return String(n);
}
export function normalizeMc(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toUpperCase().replace(/\s+/g, '').replace(/-/g, '');
  const m = s.match(/^(MC|MX|FF)?([0-9]{1,8})$/);
  if (!m) return null;
  const n = Number(m[2]);
  if (!Number.isInteger(n) || n < 1) return null;
  return { prefix: m[1] || null, digits: String(n) };
}

const CARRIER_INPUT_ERROR = 'send one identifier: dot (USDOT, 1-8 digits) or mc (MC/MX/FF docket, optional prefix, 1-8 digits)';
export function validCarrierQuery(q = {}) {
  const dotRaw = q.dot ?? q.usdot ?? q.dot_number;
  const mcRaw = q.mc ?? q.docket ?? q.mx;
  const hasDot = dotRaw != null && String(dotRaw).trim() !== '';
  const hasMc = mcRaw != null && String(mcRaw).trim() !== '';
  if (hasDot && hasMc) return { error: 'send only one of dot or mc' };
  if (!hasDot && !hasMc) return { error: CARRIER_INPUT_ERROR };
  if (hasDot) {
    const dot = normalizeDot(dotRaw);
    if (!dot) return { error: 'dot must be a USDOT number of 1 to 8 digits' };
    return { kind: 'dot', dot };
  }
  const mc = normalizeMc(mcRaw);
  if (!mc) return { error: 'mc must be an MC, MX or FF docket of 1 to 8 digits, e.g. MC1515' };
  return { kind: 'mc', mc };
}

const PADD_ERROR = 'padd must be us or a PADD: 1, 1A, 1B, 1C, 2, 3, 4 (Rocky Mountain, default), or 5';
export function validDieselQuery(q = {}) {
  if (q.padd != null && String(q.padd).length > 24) return { error: PADD_ERROR };
  const padd = normalizePadd(q.padd);
  if (!padd || !Object.prototype.hasOwnProperty.call(PADD_LABELS, padd)) return { error: PADD_ERROR };
  return { padd };
}

// ---------- fetch helpers (injectable fetch, timeouts, size caps, host allowlist) ----------
async function readCapped(res, maxBytes) {
  const len = Number(res.headers && res.headers.get ? res.headers.get('content-length') : NaN);
  if (Number.isFinite(len) && len > maxBytes) throw new Error('too_large');
  const text = await res.text();
  if (text.length > maxBytes) throw new Error('too_large');
  return text;
}

function hostOk(res, fallbackUrl) {
  try { return ALLOWED_HOSTS.has(new URL(res.url || fallbackUrl).hostname); } catch { return false; }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const RETRYABLE = new Set(['http_503', 'http_429', 'http_502', 'http_504', 'timeout', 'fetch_failed']);

async function getJsonOnce(url, fetchImpl) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_MS), headers: { accept: 'application/json' }, redirect: 'follow' });
    if (!hostOk(r, url)) return { ok: false, error: 'unexpected_host' };
    if (!r.ok) return { ok: false, error: 'http_' + r.status };
    const text = await readCapped(r, MAX_JSON_BYTES);
    const data = JSON.parse(text);
    if (!Array.isArray(data)) return { ok: false, error: 'unexpected_shape' };
    if (data.some(x => !x || typeof x !== 'object' || Array.isArray(x))) return { ok: false, error: 'unexpected_shape' };
    return { ok: true, rows: data };
  } catch (e) {
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'timeout' : (e && e.message === 'too_large' ? 'too_large' : 'fetch_failed') };
  }
}

// data.transportation.gov returned intermittent HTTP 503 / 429 and slow answers on Dec 28, 2026. One retry on transient errors only.
async function getJson(url, fetchImpl, retryWaitMs = RETRY_WAIT_MS) {
  const first = await getJsonOnce(url, fetchImpl);
  if (first.ok || !RETRYABLE.has(first.error)) return first;
  await sleep(retryWaitMs);
  const second = await getJsonOnce(url, fetchImpl);
  return second.ok ? second : { ...second, retried: true };
}

async function getHtml(url, fetchImpl) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_MS), headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (GW8 Signal API; public SAFER lookup)' }, redirect: 'follow' });
    if (!hostOk(r, url)) return { ok: false, error: 'unexpected_host' };
    if (!r.ok) return { ok: false, error: 'http_' + r.status };
    return { ok: true, html: await readCapped(r, MAX_HTML_BYTES) };
  } catch (e) {
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'timeout' : (e && e.message === 'too_large' ? 'too_large' : 'fetch_failed') };
  }
}

const sodaUrl = (ds, params) => SODA_BASE + ds + '.json?' + new URLSearchParams(params).toString();
export const saferUrl = ({ dot, mcDigits }) => dot
  ? SAFER_BASE + '&query_param=USDOT&query_string=' + encodeURIComponent(dot)
  : SAFER_BASE + '&query_param=MC_MX&query_string=' + encodeURIComponent(mcDigits);

// ---------- SAFER HTML parsing ----------
function textTokens(html) {
  let t = String(html || '');
  t = t.replace(/<!--[\s\S]*?-->/g, ' ');
  t = t.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
  t = t.replace(/<[^>]+>/g, '\n');
  t = t.replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'");
  return t.split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
const clean = v => { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return !s || /^none$/i.test(s) ? null : s; };
function after(tokens, label, from = 0) {
  const i = tokens.findIndex((t, idx) => idx >= from && t.toLowerCase() === label.toLowerCase());
  return i < 0 ? -1 : i + 1;
}
const usToIso = s => { const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? m[3] + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0') : null; };

export function parseSaferHtml(html) {
  const raw = String(html || '');
  const tokens = textTokens(raw);
  const joined = tokens.join(' | ');
  if (/Record Not Found/i.test(joined) && /No records matching/i.test(joined)) return { kind: 'not_found' };
  if (/Record Inactive/i.test(joined) && /is INACTIVE in the SAFER database/i.test(joined)) return { kind: 'record_inactive' };
  if (!/USDOT INFORMATION/i.test(joined)) return { kind: 'unparsed' };
  const val = label => { const i = after(tokens, label); return i < 0 ? null : clean(tokens[i]); };
  const asOfM = joined.match(/as of\s*\|\s*(\d{1,2}\/\d{1,2}\/\d{4})/i);
  // Operating authority: tokens between "Operating Authority Status:" and "For Licensing and Insurance details".
  let opAuth = null, authorizedFor = [];
  const a0 = after(tokens, 'Operating Authority Status:');
  if (a0 >= 0) {
    const seg = [];
    for (let i = a0; i < tokens.length && i < a0 + 30; i++) {
      if (/^For Licensing and Insurance details/i.test(tokens[i]) || /^MC\/MX\/FF/i.test(tokens[i])) break;
      seg.push(tokens[i]);
    }
    if (seg.some(s => /^NOT AUTHORIZED$/i.test(s))) opAuth = 'NOT AUTHORIZED';
    else if (seg.some(s => /^AUTHORIZED FOR/i.test(s))) {
      opAuth = 'AUTHORIZED';
      authorizedFor = seg.filter(s => !/^AUTHORIZED FOR:?$/i.test(s) && !/^OUT-OF-SERVICE$/i.test(s));
    } else if (seg.some(s => /^OUT-OF-SERVICE$/i.test(s))) opAuth = 'OUT-OF-SERVICE';
  }
  // MC/MX/FF numbers
  const dockets = [];
  const d0 = after(tokens, 'MC/MX/FF Number(s):');
  if (d0 >= 0) {
    for (let i = d0; i < tokens.length && i < d0 + 12; i++) {
      if (/^COMPANY INFORMATION$/i.test(tokens[i])) break;
      const m = tokens[i].match(/^(MC|MX|FF)-?(\d{1,8})$/i);
      if (m) dockets.push(m[1].toUpperCase() + m[2]);
    }
  }
  // Safety rating block: last "Rating Date:" occurrence
  let ratingDate = null, reviewDate = null, rating = null;
  const rdIdx = tokens.map((t, i) => /^Rating Date:$/i.test(t) ? i : -1).filter(i => i >= 0).pop();
  if (rdIdx != null) {
    ratingDate = clean(tokens[rdIdx + 1]);
    const rv = after(tokens, 'Review Date:', rdIdx);
    if (rv >= 0) reviewDate = clean(tokens[rv]);
    const rt = after(tokens, 'Rating:', rdIdx);
    if (rt >= 0) rating = clean(tokens[rt]);
  }
  const intOrNull = v => { const s = String(v || '').replace(/,/g, ''); return /^\d+$/.test(s) ? Number(s) : null; };
  // US inspections / crashes (24 months)
  const inspections = {};
  const usIns = joined.match(/Total Inspections:\s*\|\s*([\d,]+)/i);
  if (usIns) inspections.totalInspections = intOrNull(usIns[1]);
  const crashIdx = tokens.findIndex(t => /^Crashes reported to FMCSA by states/i.test(t));
  const crashes = {};
  if (crashIdx >= 0) {
    const ci = tokens.findIndex((t, i) => i > crashIdx && /^Crashes$/i.test(t));
    if (ci >= 0) {
      const nums = tokens.slice(ci + 1, ci + 5).map(intOrNull);
      if (nums.length === 4 && nums.every(n => n != null)) { crashes.fatal = nums[0]; crashes.injury = nums[1]; crashes.tow = nums[2]; crashes.total = nums[3]; }
    }
  }
  const oosRaw = (() => { const i = after(tokens, 'Out of Service Date:'); return i < 0 ? undefined : tokens[i]; })();
  return {
    kind: 'found',
    asOf: asOfM ? usToIso(asOfM[1]) : null,
    entityType: val('Entity Type:'),
    usdotStatus: val('USDOT Status:'),
    outOfServiceDate: oosRaw === undefined ? null : (/^none$/i.test(oosRaw) ? null : usToIso(oosRaw) || clean(oosRaw)),
    outOfServiceDateReported: oosRaw === undefined ? false : true,
    usdotNumber: (() => { const v = val('USDOT Number:'); return v && /^\d+$/.test(v) ? v : null; })(),
    operatingAuthority: opAuth,
    authorizedFor,
    dockets,
    legalName: val('Legal Name:'),
    dbaName: val('DBA Name:'),
    powerUnits: intOrNull(val('Power Units:')),
    drivers: intOrNull(val('Drivers:')),
    inspections,
    crashes,
    safetyRating: { rating, ratingDate: usToIso(ratingDate), reviewDate: usToIso(reviewDate) }
  };
}

// ---------- Motus helpers ----------
const up = v => String(v == null ? '' : v).trim().toUpperCase();
const normDocket = v => up(v).replace(/[^A-Z0-9]/g, '');
const ymd = v => { const s = String(v || '').trim(); return /^\d{8}$/.test(s) ? s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) : (/^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null); };
const money = v => { if (v == null || String(v).trim() === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const normForm = v => { const s = up(v).replace(/\s+/g, ''); if (!s) return null; return s.startsWith('BMC-') ? s : (s.startsWith('BMC') ? 'BMC-' + s.slice(3) : s); };

export function summarizeAuthority(rows) {
  const byDocket = new Map();
  for (const r of rows) {
    const d = normDocket(r.docket_number);
    if (!d) continue;
    if (!byDocket.has(d)) byDocket.set(d, []);
    byDocket.get(d).push({ type: clean(r.op_auth_type), status: clean(r.op_auth_status), bipdOnFileUsd: money(r.bipd_file), requiredMinimumUsd: money(r.min_cov_amount), bondRequired: up(r.bond_req) === 'TRUE', cargoRequired: up(r.cargo_req) === 'TRUE' });
  }
  const authorities = [];
  for (const [docket, list] of byDocket) for (const a of list) authorities.push({ docket, ...a });
  const active = authorities.filter(a => up(a.status) === 'ACTIVE');
  return {
    authorities,
    dockets: [...byDocket.keys()],
    activeDockets: [...new Set(active.map(a => a.docket))],
    anyActive: active.length > 0,
    activeBrokerOrForwarder: active.some(a => /BROKER|FREIGHT FORWARDER/i.test(a.type || '')),
    activeMotorCarrier: active.some(a => /MOTOR CARRIER/i.test(a.type || ''))
  };
}

export function evaluateInsurance(insRows, authority) {
  const warnings = [];
  if (!authority || !authority.dockets.length) {
    return { status: 'unknown', liabilityOnFile: null, bondOnFile: null, counted: [], ignored: [], warnings: ['MOTUS_INSURANCE_DOCKET_LIST_MISSING'] };
  }
  const known = new Set(authority.dockets);
  const active = new Set(authority.activeDockets);
  const seen = new Set();
  const counted = [], ignored = [];
  for (const r of insRows) {
    const row = {
      docket: normDocket(r.docket_number) || null,
      form: normForm(r.ins_form_code),
      insurer: clean(r.insurance_company_name),
      policyNumber: clean(r.policy_no),
      maxCoverageUsd: money(r.max_cov_amount),
      effectiveDate: ymd(r.effective_date),
      transactionDate: ymd(r.trans_date)
    };
    const key = JSON.stringify(row);
    if (seen.has(key)) continue; // Motus Insur repeats identical rows
    seen.add(key);
    let why = null;
    if (!row.docket || !known.has(row.docket)) { why = 'unrelated_or_missing_docket'; if (!warnings.includes('MOTUS_INSURANCE_UNRELATED_DOCKET')) warnings.push('MOTUS_INSURANCE_UNRELATED_DOCKET'); }
    else if (!active.has(row.docket)) why = 'inactive_docket';
    else if (row.form && LIABILITY_FORMS.has(row.form)) row.counts = 'liability';
    else if (row.form && BOND_FORMS.has(row.form)) {
      if (authority.activeBrokerOrForwarder) row.counts = 'bond';
      else { why = 'bond_not_on_active_bond_authority'; if (!warnings.includes('MOTUS_BOND_FLAG_NOT_ON_ACTIVE_BOND_AUTHORITY')) warnings.push('MOTUS_BOND_FLAG_NOT_ON_ACTIVE_BOND_AUTHORITY'); }
    } else if (row.form && CARGO_FORMS.has(row.form)) why = 'cargo_only_form';
    else why = 'unknown_form';
    if (why) ignored.push({ ...row, ignoredBecause: why }); else counted.push(row);
  }
  const liabilityOnFile = counted.some(r => r.counts === 'liability');
  const bondOnFile = counted.some(r => r.counts === 'bond');
  return { status: 'checked', liabilityOnFile, bondOnFile, counted, ignored, warnings };
}

// ---------- caches ----------
const carrierCache = new Map();
const metaCache = new Map();
export function _resetTruckCaches() { carrierCache.clear(); metaCache.clear(); }

async function datasetUpdatedAt(ds, fetchImpl, now) {
  const hit = metaCache.get(ds);
  if (hit && now - hit.at < META_TTL_MS) return hit.value;
  const r = await getJsonObject(SODA_META_BASE + ds + '.json', fetchImpl);
  const value = r.ok && Number.isFinite(Number(r.obj.rowsUpdatedAt)) ? new Date(Number(r.obj.rowsUpdatedAt) * 1000).toISOString() : null;
  if (value) metaCache.set(ds, { at: now, value });
  return value;
}
async function getJsonObject(url, fetchImpl) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_MS), headers: { accept: 'application/json' } });
    if (!hostOk(r, url)) return { ok: false };
    if (!r.ok) return { ok: false };
    const obj = JSON.parse(await readCapped(r, MAX_JSON_BYTES));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? { ok: true, obj } : { ok: false };
  } catch { return { ok: false }; }
}

function cachePut(key, value, now) {
  if (carrierCache.size >= CACHE_MAX) carrierCache.delete(carrierCache.keys().next().value);
  carrierCache.set(key, { at: now, value });
}

// ---------- carrier lookup ----------
const SRC = {
  motusCarrier: 'FMCSA Motus Complete Carrier (data.transportation.gov b7hi-urve)',
  motusAuthHist: 'FMCSA Motus Complete AuthHist (data.transportation.gov p9yb-q9bt)',
  motusInsur: 'FMCSA Motus Insur (data.transportation.gov c5y8-a4uz)',
  oosOrders: 'FMCSA Out of Service Orders (data.transportation.gov p2mt-9ige)',
  smsCensus: 'FMCSA SMS Input Motor Carrier Census (data.transportation.gov kjg3-diqy)',
  safer: 'FMCSA SAFER Company Snapshot (safer.fmcsa.dot.gov)'
};

async function resolveMc(mc, fetchImpl, retryWaitMs = RETRY_WAIT_MS) {
  const prefixes = mc.prefix ? [mc.prefix] : ['MC', 'MX', 'FF'];
  let anyOk = false;
  for (const p of prefixes) {
    const url = sodaUrl(DATASETS.motusCarrier, { docket_number: p + mc.digits, $limit: '50' });
    const r = await getJson(url, fetchImpl, retryWaitMs);
    if (r.ok) {
      anyOk = true;
      const dots = [...new Set(r.rows.map(x => normalizeDot(x.usdot_number)).filter(Boolean))];
      if (dots.length) return { ok: true, dot: dots[0], docket: p + mc.digits, ambiguous: dots.length > 1, url };
    }
  }
  return { ok: anyOk, dot: null };
}

async function buildCarrier(input, fetchImpl, now, retryWaitMs = RETRY_WAIT_MS) {
  const fetchedAt = new Date(now).toISOString();
  let dot = input.kind === 'dot' ? input.dot : null;
  const sources = {};
  let mcResolution = null;
  if (!dot) {
    mcResolution = await resolveMc(input.mc, fetchImpl, retryWaitMs);
    if (mcResolution.dot) dot = mcResolution.dot;
  }

  // SAFER (by USDOT when known, else by MC digits)
  const sUrl = dot ? saferUrl({ dot }) : saferUrl({ mcDigits: input.mc.digits });
  const saferP = getHtml(sUrl, fetchImpl).then(r => ({ ...r, parsed: r.ok ? parseSaferHtml(r.html) : null }));

  // If we only have an MC and Motus could not resolve it, SAFER may still give the USDOT.
  let safer = await saferP;
  if (!dot && safer.ok && safer.parsed && safer.parsed.kind === 'found' && safer.parsed.usdotNumber) dot = normalizeDot(safer.parsed.usdotNumber);

  const jobs = {};
  if (dot) {
    jobs.motusCarrier = getJson(sodaUrl(DATASETS.motusCarrier, { usdot_number: dot, $limit: '100' }), fetchImpl, retryWaitMs);
    jobs.motusAuthHist = getJson(sodaUrl(DATASETS.motusAuthHist, { usdot_number: dot, $select: 'docket_number,op_auth_type,op_auth_status,reason,status_change_date', $order: 'status_change_date DESC', $limit: '200' }), fetchImpl, retryWaitMs);
    jobs.motusInsur = getJson(sodaUrl(DATASETS.motusInsur, { usdot_number: dot, $limit: '200' }), fetchImpl, retryWaitMs);
    jobs.oosOrders = getJson(sodaUrl(DATASETS.oosOrders, { dot_number: dot, $limit: '50' }), fetchImpl, retryWaitMs);
    jobs.smsCensus = getJson(sodaUrl(DATASETS.smsCensus, { dot_number: dot, $limit: '5' }), fetchImpl, retryWaitMs);
  }
  const keys = Object.keys(jobs);
  const results = Object.fromEntries(await Promise.all(keys.map(async k => [k, await jobs[k]])));

  const metaIds = { motusCarrier: DATASETS.motusCarrier, motusAuthHist: DATASETS.motusAuthHist, motusInsur: DATASETS.motusInsur, oosOrders: DATASETS.oosOrders, smsCensus: DATASETS.smsCensus };
  const metas = dot ? Object.fromEntries(await Promise.all(keys.map(async k => [k, results[k].ok ? await datasetUpdatedAt(metaIds[k], fetchImpl, now) : null]))) : {};

  for (const k of keys) {
    sources[k] = { name: SRC[k], url: sodaUrl(metaIds[k], k === 'oosOrders' || k === 'smsCensus' ? { dot_number: dot } : { usdot_number: dot }), status: results[k].ok ? (results[k].rows.length ? 'ok' : 'no_records') : 'unavailable', ...(results[k].ok ? { records: results[k].rows.length } : { error: results[k].error }), datasetUpdatedAt: metas[k] ?? null };
  }
  const saferKind = safer.ok && safer.parsed ? safer.parsed.kind : 'unavailable';
  sources.safer = { name: SRC.safer, url: sUrl, status: safer.ok ? (saferKind === 'unparsed' ? 'unavailable' : saferKind) : 'unavailable', ...(!safer.ok ? { error: safer.error } : saferKind === 'unparsed' ? { error: 'unparsed' } : {}), dataAt: safer.ok && safer.parsed && safer.parsed.asOf ? safer.parsed.asOf : null };
  if (mcResolution) sources.motusDocketLookup = { name: SRC.motusCarrier + ' by docket', status: mcResolution.ok ? (mcResolution.dot ? 'ok' : 'no_records') : 'unavailable' };

  const warnings = [];
  const motus = results.motusCarrier;
  const census = results.smsCensus;
  const saferFound = saferKind === 'found';
  const anyRecord = (motus && motus.ok && motus.rows.length) || (census && census.ok && census.rows.length) || saferFound || saferKind === 'record_inactive' || (results.motusInsur && results.motusInsur.ok && results.motusInsur.rows.length) || (results.oosOrders && results.oosOrders.ok && results.oosOrders.rows.length);
  const coreUnavailable = [];
  if (!safer.ok || saferKind === 'unparsed') coreUnavailable.push('safer');
  if (dot && motus && !motus.ok) coreUnavailable.push('motusCarrier');
  if (!dot && mcResolution && !mcResolution.ok && !saferFound) coreUnavailable.push('motusDocketLookup');

  const query = input.kind === 'dot' ? { dot: input.dot } : { mc: (input.mc.prefix || 'MC') + input.mc.digits, ...(input.mc.prefix ? {} : { note: 'no prefix given; MC, MX and FF tried in that order' }) };

  if (!anyRecord) {
    if (coreUnavailable.length) {
      return { error: 'FMCSA public sources unavailable, retry shortly', http: 503, sourceStatus: { status: 'unavailable', verified: false, dataAt: fetchedAt, unavailableSources: coreUnavailable, sources } };
    }
    return { status: 'not_found', verified: false, query, usdot: dot, dataAt: fetchedAt, sources, note: 'No record for this identifier in the public SAFER snapshot or the public Motus / SMS census datasets. Nothing was inferred.', disclaimer: DISCLAIMER };
  }

  const sp = saferFound ? safer.parsed : null;
  const mRows = motus && motus.ok ? motus.rows : [];
  const authority = motus && motus.ok ? summarizeAuthority(mRows) : null;
  const cRow = census && census.ok && census.rows.length ? census.rows[0] : null;
  if (mcResolution && mcResolution.ambiguous) warnings.push('DOCKET_MAPS_TO_MULTIPLE_USDOT');
  if (saferKind === 'record_inactive') warnings.push('SAFER_RECORD_INACTIVE');

  // USDOT status: SAFER only. Blank stays unknown (copy4 rule: blank USDOT status is not treated as active).
  let usdotStatus = null, usdotStatusSource = null;
  if (sp && sp.usdotStatus) { usdotStatus = up(sp.usdotStatus); usdotStatusSource = 'SAFER snapshot' + (sp.asOf ? ' as of ' + sp.asOf : ''); }
  else warnings.push('USDOT_STATUS_UNKNOWN');

  // Authority
  let authorityOut;
  if (authority) {
    authorityOut = {
      status: 'checked',
      anyActiveAuthority: authority.anyActive,
      activeMotorCarrierAuthority: authority.activeMotorCarrier,
      activeBrokerOrForwarderAuthority: authority.activeBrokerOrForwarder,
      authorities: authority.authorities,
      saferOperatingAuthority: sp ? sp.operatingAuthority : null,
      saferAuthorizedFor: sp ? sp.authorizedFor : null
    };
  } else {
    authorityOut = { status: dot && motus ? 'unavailable' : 'unavailable', anyActiveAuthority: null, authorities: null, saferOperatingAuthority: sp ? sp.operatingAuthority : null, saferAuthorizedFor: sp ? sp.authorizedFor : null };
  }

  // Insurance
  let insurance;
  const ins = results.motusInsur;
  if (!dot || !ins || !ins.ok) insurance = { status: 'unavailable', liabilityOnFile: null, bondOnFile: null, records: null, warnings: ['MOTUS_INSURANCE_NOT_CHECKED'] };
  else if (!authority) insurance = { status: 'unknown', liabilityOnFile: null, bondOnFile: null, records: null, warnings: ['MOTUS_INSURANCE_DOCKET_LIST_MISSING'] };
  else {
    const ev = evaluateInsurance(ins.rows, authority);
    insurance = { status: ev.status, liabilityOnFile: ev.liabilityOnFile, bondOnFile: ev.bondOnFile, records: ev.counted, ignoredRecords: ev.ignored, warnings: ev.warnings, note: 'Motus Insur lists active or pending filings on record. Pending cancellation is not shown here.' };
  }

  // Out-of-service orders
  let oos;
  const oo = results.oosOrders;
  if (!dot || !oo || !oo.ok) oos = { status: 'unavailable', activeOrder: null, orders: null };
  else {
    const orders = oo.rows.map(r => ({ status: clean(r.status), oosDate: clean(r.oos_date), reason: clean(r.oos_reason), rescindDate: clean(r.rescind_date) }));
    oos = { status: 'checked', activeOrder: orders.some(o => up(o.status) === 'ACTIVE'), orders };
  }

  // Latest authority history change
  let latestChange = null;
  const ah = results.motusAuthHist;
  if (ah && ah.ok && ah.rows.length) {
    const dates = ah.rows.map(r => ymd(r.status_change_date)).filter(Boolean).sort();
    latestChange = dates.length ? dates[dates.length - 1] : null;
  }

  const partial = Object.values(sources).some(s => s.status === 'unavailable') || insurance.status !== 'checked' || (authority && authorityOut.status !== 'checked');
  const first = mRows[0] || {};
  return {
    status: partial ? 'partial' : 'ok',
    verified: !partial,
    query,
    usdot: dot,
    dataAt: fetchedAt,
    identity: {
      legalName: clean(first.legal_name) || (sp && sp.legalName) || (cRow && clean(cRow.legal_name)) || null,
      dbaName: clean(first.dba_name) || (sp && sp.dbaName) || (cRow && clean(cRow.dba_name)) || null,
      physicalCity: clean(first.bus_city) || (cRow && clean(cRow.phy_city)) || null,
      physicalState: clean(first.bus_state_code) || (cRow && clean(cRow.phy_state)) || null,
      entityType: sp ? sp.entityType : null,
      dockets: authority ? authority.dockets : (sp ? sp.dockets : null)
    },
    usdotStatus,
    usdotStatusSource,
    saferRecordInactive: safer.ok && saferKind !== 'unparsed' ? saferKind === 'record_inactive' : null,
    authority: authorityOut,
    insurance,
    outOfService: {
      saferOutOfServiceDate: sp ? sp.outOfServiceDate : null,
      orders: oos
    },
    safety: {
      rating: sp ? sp.safetyRating.rating : null,
      ratingDate: sp ? sp.safetyRating.ratingDate : null,
      reviewDate: sp ? sp.safetyRating.reviewDate : null,
      usInspections24m: sp ? sp.inspections : null,
      usCrashes24m: sp && Object.keys(sp.crashes).length ? sp.crashes : null,
      source: sp ? 'SAFER snapshot' : null
    },
    operations: cRow ? { carrierOperation: clean(cRow.carrier_operation), powerUnits: money(cRow.nbr_power_unit), drivers: money(cRow.driver_total), hazmat: up(cRow.hm_flag) === 'TRUE', passengerCarrier: up(cRow.pc_flag) === 'TRUE' } : (sp ? { carrierOperation: null, powerUnits: sp.powerUnits, drivers: sp.drivers, hazmat: null, passengerCarrier: null } : null),
    latestAuthorityChange: latestChange,
    warnings: [...new Set([...warnings, ...(insurance.warnings || [])])],
    sources,
    disclaimer: DISCLAIMER
  };
}

const DISCLAIMER = 'Public FMCSA data (SAFER and data.transportation.gov Motus / SMS datasets), read without an API key. Informational carrier screen, not a safety determination, not insurance verification with the insurer, and not legal advice. Fields a source did not return are null.';

export async function getCarrierLookup(query = {}, deps = {}) {
  const v = validCarrierQuery(query);
  if (v.error) return { error: v.error, http: 400 };
  const now = deps.now ?? Date.now();
  const fetchImpl = deps.fetch || fetch;
  const key = v.kind === 'dot' ? 'dot:' + v.dot : 'mc:' + (v.mc.prefix || '?') + v.mc.digits;
  const hit = carrierCache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return { ...hit.value, cached: true };
  const out = await buildCarrier(v, fetchImpl, now, deps.retryWaitMs ?? RETRY_WAIT_MS);
  if (out.error) {
    if (hit && now - hit.at < STALE_MAX_MS) return { ...hit.value, cached: true, stale: true };
    return out;
  }
  // Cache complete and partial answers and not_found; partial answers are cached too (short-lived by TTL).
  cachePut(key, out, now);
  return { ...out, cached: false };
}

// ---------- EIA regional diesel lookup ----------
export async function getDieselRegion(query = {}, deps = {}) {
  const v = validDieselQuery(query);
  if (v.error) return { error: v.error, http: 400 };
  const now = deps.now ?? Date.now();
  const snap = await loadDiesel({ ...deps, now });
  const fetchedAt = new Date(now).toISOString();
  const source = { name: 'U.S. EIA weekly retail on-highway diesel', url: DIESEL_URL };
  if (!snap) return { error: 'EIA diesel page unavailable, retry shortly', http: 503, sourceStatus: { status: 'unavailable', verified: false, dataAt: fetchedAt, sources: { eia: { ...source, status: 'unavailable' } } } };
  const row = snap.regions && snap.regions[v.padd];
  const regions = {};
  for (const [id, r] of Object.entries(snap.regions || {})) regions[id] = { region: r.label, pricePerGallon: r.pricePerGallon, weekOverWeek: r.weekOverWeek };
  if (!row) {
    return { status: 'unavailable', verified: false, padd: v.padd, region: PADD_LABELS[v.padd], pricePerGallon: null, previousPricePerGallon: null, weekOverWeek: null, weekEnding: snap.weekEnding || null, releaseDate: snap.releaseDate || null, dataAt: fetchedAt, sources: { eia: { ...source, status: 'ok_region_missing' } }, note: 'The EIA table did not include this region this week. Nothing was estimated.', source: DIESEL_SOURCE };
  }
  const us = snap.regions.us;
  return {
    status: snap.stale ? 'stale' : 'ok',
    verified: !snap.stale,
    padd: v.padd,
    region: row.label,
    pricePerGallon: row.pricePerGallon,
    previousPricePerGallon: row.previousPricePerGallon,
    weekOverWeek: row.weekOverWeek,
    vsUsAverage: us && v.padd !== 'us' ? Math.round((row.pricePerGallon - us.pricePerGallon) * 1000) / 1000 : null,
    weekEnding: snap.weekEnding,
    previousWeekEnding: snap.previousWeekEnding,
    releaseDate: snap.releaseDate,
    nextReleaseDate: snap.nextReleaseDate,
    allRegions: regions,
    dataAt: fetchedAt,
    cached: !!snap.cached,
    ...(snap.stale ? { stale: true } : {}),
    sources: { eia: { ...source, status: 'ok' } },
    source: DIESEL_SOURCE,
    related: 'Per-mile fuel surcharge from a base price and mpg: GET /api/truck/fuel-surcharge?padd=4&base=1.25&mpg=6',
    disclaimer: 'Weekly retail on-highway diesel from the public U.S. EIA page. Not a carrier fuel quote and not financial advice.'
  };
}

// ---------- discovery copy ----------
export const CARRIER_SERVICE_NAME = 'GW8 FMCSA Carrier Lookup';
export const CARRIER_TAGS = ['fmcsa', 'usdot', 'carrier safety', 'operating authority', 'insurance', 'truck', 'x402'];
export const CARRIER_BLURB = 'FMCSA carrier lookup by USDOT (?dot=) or MC/MX/FF docket (?mc=): USDOT status, operating authority by docket, insurance filings on record, out-of-service orders, safety rating, inspections and crashes. Public SAFER and Motus data, no API key. Missing sources stay null and are marked unavailable. Informational, not a safety determination. $' + CARRIER_PRICE_USD + ' USDC.';
export const CARRIER_EXAMPLE = {
  status: 'ok', verified: true, query: { dot: '44110' }, usdot: '44110',
  identity: { legalName: 'GREYHOUND LINES INC', dbaName: 'BOLT BUS', physicalCity: 'DALLAS', physicalState: 'TX', entityType: 'CARRIER/BROKER', dockets: ['MC1515'] },
  usdotStatus: 'ACTIVE', usdotStatusSource: 'SAFER snapshot as of 2026-12-26', saferRecordInactive: false,
  authority: { status: 'checked', anyActiveAuthority: true, activeMotorCarrierAuthority: true, activeBrokerOrForwarderAuthority: false },
  insurance: { status: 'checked', liabilityOnFile: true, bondOnFile: false },
  outOfService: { saferOutOfServiceDate: null, orders: { status: 'checked', activeOrder: false } },
  safety: { rating: 'Satisfactory', ratingDate: '2026-07-08', reviewDate: '2026-09-09', source: 'SAFER snapshot' },
  warnings: []
};
export const CARRIER_OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: true,
  description: 'FMCSA carrier safety, authority and insurance lookup from public keyless sources. status is ok, partial, or not_found.',
  required: ['status', 'verified', 'sources'],
  properties: {
    status: { type: 'string', enum: ['ok', 'partial', 'not_found'] },
    verified: { type: 'boolean' },
    usdot: { type: ['string', 'null'] },
    usdotStatus: { type: ['string', 'null'] },
    authority: { type: 'object' },
    insurance: { type: 'object' },
    outOfService: { type: 'object' },
    safety: { type: 'object' },
    sources: { type: 'object' }
  }
};

export const DIESEL_LOOKUP_SERVICE_NAME = 'GW8 Regional Diesel Price';
export const DIESEL_LOOKUP_TAGS = ['eia', 'diesel', 'diesel price', 'padd', 'truck', 'x402'];
export const DIESEL_LOOKUP_BLURB = 'EIA weekly regional diesel price for trucking: U.S. or a PADD (1, 1A, 1B, 1C, 2, 3, 4 Rocky Mountain default, 5). Price per gallon, prior week, week-over-week change, gap vs the U.S. average, week ending and release date, plus every region. Public EIA page, no API key. Source: U.S. EIA. Example ?padd=4. $' + DIESEL_LOOKUP_PRICE_USD + ' USDC.';
export const DIESEL_LOOKUP_EXAMPLE = { status: 'ok', verified: true, padd: 'padd4', region: 'Rocky Mountain (PADD4)', pricePerGallon: 4.695, previousPricePerGallon: 4.892, weekOverWeek: -0.197, vsUsAverage: -0.091, weekEnding: '2026-12-21', releaseDate: '2026-12-22', source: DIESEL_SOURCE };
export const DIESEL_LOOKUP_OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: true,
  description: 'EIA weekly on-highway diesel for one region, with every region included. Source: U.S. EIA.',
  required: ['status', 'padd', 'pricePerGallon', 'weekOverWeek', 'source'],
  properties: {
    status: { type: 'string' }, padd: { type: 'string' }, region: { type: 'string' },
    pricePerGallon: { type: ['number', 'null'] }, previousPricePerGallon: { type: ['number', 'null'] },
    weekOverWeek: { type: ['number', 'null'] }, vsUsAverage: { type: ['number', 'null'] },
    weekEnding: { type: 'string' }, releaseDate: { type: 'string' }, allRegions: { type: 'object' }
  }
};
