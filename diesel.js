import { FUEL_SURCHARGE_PRICE_USD } from './prices.js';
import { inflateRawSync } from 'node:zlib';
import { redis as upstashRedis, hasRedis as upstashHasRedis } from './alerts.js';

// Weekly U.S. on-highway diesel from the public EIA page (no API key).
// Per-mile surcharge = max(0, current - base) / mpg. Week-over-week is this week minus last week.
// Cached until the page's next release, or the next Monday 17:30 America/New_York
// (Tuesday when that Monday is a US federal holiday). A failed refresh keeps the last snapshot.
export const DIESEL_URL = 'https://www.eia.gov/petroleum/gasdiesel/';
export const DIESEL_SOURCE = 'Source: U.S. EIA';
const FETCH_MS = 8000;
const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const round3 = n => Math.round(n * 1000) / 1000;
const round6 = n => Math.round(n * 1e6) / 1e6;

export const PADD_LABELS = {
  us: 'U.S.',
  padd1: 'East Coast (PADD1)',
  padd1a: 'New England (PADD1A)',
  padd1b: 'Central Atlantic (PADD1B)',
  padd1c: 'Lower Atlantic (PADD1C)',
  padd2: 'Midwest (PADD2)',
  padd3: 'Gulf Coast (PADD3)',
  padd4: 'Rocky Mountain (PADD4)',
  padd5: 'West Coast (PADD5)'
};
const PADD_ERROR = 'padd must be us or a PADD: 1, 1A, 1B, 1C, 2, 3, 4 (Rocky Mountain, default), or 5';
const ALIAS = {
  us: 'us', 'u.s.': 'us', 'u.s': 'us', usa: 'us', 'united states': 'us', national: 'us', nus: 'us',
  '1': 'padd1', padd1: 'padd1', 'padd 1': 'padd1', 'padd-1': 'padd1', east: 'padd1', 'east coast': 'padd1', eastcoast: 'padd1',
  '1a': 'padd1a', padd1a: 'padd1a', 'padd 1a': 'padd1a', 'new england': 'padd1a',
  '1b': 'padd1b', padd1b: 'padd1b', 'padd 1b': 'padd1b', 'central atlantic': 'padd1b',
  '1c': 'padd1c', padd1c: 'padd1c', 'padd 1c': 'padd1c', 'lower atlantic': 'padd1c',
  '2': 'padd2', padd2: 'padd2', 'padd 2': 'padd2', midwest: 'padd2',
  '3': 'padd3', padd3: 'padd3', 'padd 3': 'padd3', gulf: 'padd3', 'gulf coast': 'padd3',
  '4': 'padd4', padd4: 'padd4', 'padd 4': 'padd4', rocky: 'padd4', 'rocky mountain': 'padd4', rockymountain: 'padd4',
  '5': 'padd5', padd5: 'padd5', 'padd 5': 'padd5', west: 'padd5', 'west coast': 'padd5', westcoast: 'padd5'
};

export function normalizePadd(raw) {
  if (raw == null || String(raw).trim() === '') return 'padd4';
  const s = String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
  return ALIAS[s] || null;
}

export function validFuelQuery(q = {}) {
  const padd = normalizePadd(q.padd);
  if (!padd) return { error: PADD_ERROR };
  if (q.base == null || q.base === '' || q.mpg == null || q.mpg === '') return { error: 'base (USD per gallon) and mpg are required' };
  const base = Number(q.base);
  const mpg = Number(q.mpg);
  if (!Number.isFinite(base) || base < 0 || base > 100) return { error: 'base must be a USD-per-gallon number from 0 to 100' };
  if (!Number.isFinite(mpg) || mpg <= 0 || mpg > 100) return { error: 'mpg must be a number > 0 and <= 100' };
  return { padd, base, mpg };
}

export function etClockToUtc(ymd, hour, minute) {
  const [y, mo, d] = ymd.split('-').map(Number);
  let utc = Date.UTC(y, mo - 1, d, hour + 5, minute);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  for (let i = 0; i < 4; i++) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(utc)).map(p => [p.type, p.value]));
    const got = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute);
    const want = Date.UTC(y, mo - 1, d, hour, minute);
    if (want === got) break;
    utc += want - got;
  }
  return utc;
}

function ymd(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}
function nthMonday(year, month, n) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const delta = (1 - first.getUTCDay() + 7) % 7;
  return 1 + delta + (n - 1) * 7;
}
function lastMonday(year, month) {
  const last = new Date(Date.UTC(year, month, 0));
  return last.getUTCDate() - ((last.getUTCDay() - 1 + 7) % 7);
}
function observedFixed(year, month, day) {
  return ymd(year, month, day + (new Date(Date.UTC(year, month - 1, day)).getUTCDay() === 0 ? 1 : new Date(Date.UTC(year, month - 1, day)).getUTCDay() === 6 ? -1 : 0));
}
export function federalHolidays(year) {
  return new Set([
    observedFixed(year, 1, 1),
    ymd(year, 1, nthMonday(year, 1, 3)),
    ymd(year, 2, nthMonday(year, 2, 3)),
    ymd(year, 5, lastMonday(year, 5)),
    observedFixed(year, 6, 19),
    observedFixed(year, 7, 4),
    ymd(year, 9, nthMonday(year, 9, 1)),
    ymd(year, 10, nthMonday(year, 10, 2)),
    observedFixed(year, 11, 11),
    observedFixed(year, 12, 25)
  ]);
}
export function isFederalHoliday(ymdStr) {
  const year = Number(String(ymdStr).slice(0, 4));
  return federalHolidays(year).has(ymdStr) || federalHolidays(year - 1).has(ymdStr);
}
function etYmd(ms) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
  const g = t => parts.find(p => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}
function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function weekday(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// Next EIA-style release instant after `now`: Monday 17:30 ET, or Tuesday when Monday is a federal holiday.
export function nextMondayTuesdayRelease(now) {
  const start = etYmd(now);
  for (let i = 0; i < 21; i++) {
    const day = addDays(start, i);
    const at = etClockToUtc(day, 17, 30);
    if (at <= now) continue;
    const wd = weekday(day);
    if (wd === 1 && !isFederalHoliday(day)) return at;
    if (wd === 2 && isFederalHoliday(addDays(day, -1))) return at;
  }
  return now + 8 * 86400000;
}

export function refreshAtFrom(nextReleaseDate, now) {
  if (nextReleaseDate) {
    const at = etClockToUtc(nextReleaseDate, 17, 30);
    if (at > now) return at;
    return now + 30 * 60 * 1000;
  }
  return nextMondayTuesdayRelease(now);
}

function isoDateLong(text) {
  const m = String(text).match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  if (!month) return null;
  return ymd(Number(m[3]), month, Number(m[2]));
}
function isoDateShort(text) {
  const m = String(text).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
  if (!m) return null;
  return ymd(2000 + Number(m[3]), Number(m[1]), Number(m[2]));
}
function cellsOf(row) {
  return [...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(m => m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
}
function regionId(label) {
  const padd = label.match(/PADD\s*([1-5][A-C]?)/i);
  if (padd) return 'padd' + padd[1].toLowerCase();
  if (/^u\.s\.?$/i.test(label)) return 'us';
  return null;
}

export function parseDieselHtml(html, now = Date.now()) {
  const text = String(html || '');
  const dieselAt = text.search(/Diesel Fuel Release Date/i);
  if (dieselAt < 0) return null;
  const releaseDate = isoDateLong(text.slice(dieselAt, dieselAt + 180));
  const nextMatch = text.slice(dieselAt, dieselAt + 600).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').match(/Next Release Date:\s*([A-Za-z]+\s+\d{1,2},\s*\d{4})/i);
  const nextReleaseDate = nextMatch ? isoDateLong(nextMatch[1]) : null;
  const tableAt = text.toLowerCase().indexOf('on-highway diesel fuel prices');
  if (tableAt < 0 || !releaseDate) return null;
  const slice = text.slice(tableAt, tableAt + 20000);
  const rows = [...slice.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map(m => cellsOf(m[0]));
  const header = rows.find(r => r.filter(c => isoDateShort(c)).length >= 2);
  if (!header) return null;
  const dateIdx = header.map((c, i) => isoDateShort(c) ? i : -1).filter(i => i >= 0);
  const curIdx = dateIdx[dateIdx.length - 1];
  const prevIdx = dateIdx[dateIdx.length - 2];
  const regions = {};
  for (const r of rows) {
    const id = regionId(r[0] || '');
    if (!id || regions[id]) continue;
    const price = Number(r[curIdx]);
    const previous = Number(r[prevIdx]);
    if (!Number.isFinite(price) || !Number.isFinite(previous)) continue;
    regions[id] = { label: r[0], pricePerGallon: round3(price), previousPricePerGallon: round3(previous), weekOverWeek: round3(price - previous) };
  }
  if (!regions.us || !regions.padd4) return null;
  return {
    releaseDate,
    nextReleaseDate,
    weekEnding: isoDateShort(header[curIdx]),
    previousWeekEnding: isoDateShort(header[prevIdx]),
    regions,
    refreshAt: refreshAtFrom(nextReleaseDate, now),
    source: DIESEL_SOURCE,
    sourceUrl: DIESEL_URL
  };
}

export function buildFuelQuote(snapshot, input) {
  const row = snapshot && snapshot.regions && snapshot.regions[input.padd];
  if (!row || row.pricePerGallon == null || row.previousPricePerGallon == null) return { error: 'EIA table has no diesel price for this PADD', http: 503 };
  return {
    padd: input.padd,
    region: row.label,
    pricePerGallon: row.pricePerGallon,
    previousPricePerGallon: row.previousPricePerGallon,
    weekOverWeek: row.weekOverWeek,
    weekEnding: snapshot.weekEnding,
    releaseDate: snapshot.releaseDate,
    basePerGallon: input.base,
    mpg: input.mpg,
    surchargePerMile: round6(Math.max(0, row.pricePerGallon - input.base) / input.mpg),
    source: DIESEL_SOURCE,
    sourceUrl: DIESEL_URL,
    cached: !!snapshot.cached,
    ...(snapshot.stale ? { stale: true } : {}),
    disclaimer: 'Weekly retail on-highway diesel from the public U.S. EIA page. Not a carrier fuel quote and not financial advice.'
  };
}

export const FUEL_SERVICE_NAME = 'GW8 Fuel Surcharge';
export const FUEL_TAGS = ['eia', 'diesel', 'fuel-surcharge', 'truck', 'x402'];
export const FUEL_PRICE_USD = FUEL_SURCHARGE_PRICE_USD;
export const FUEL_BLURB = `EIA diesel fuel surcharge calculator for carriers and freight agents. Input: base (USD/gal) and mpg, both required; padd = us or 1, 1A, 1B, 1C, 2-5 (default Rocky Mountain, PADD 4). Returns pricePerGallon, weekOverWeek, weekEnding, releaseDate, surchargePerMile = max(0, current - base) / mpg. EIA weekly release, cached until the next one. Source: U.S. EIA. Example ?padd=4&base=1.25&mpg=6. Free example: GET /api/truck/fuel-surcharge/example. $${FUEL_SURCHARGE_PRICE_USD} USDC.`;
export const FUEL_EXAMPLE = {
  padd: 'padd4', region: 'Rocky Mountain (PADD4)', pricePerGallon: 4.892, previousPricePerGallon: 5.247, weekOverWeek: -0.355,
  weekEnding: '2026-12-14', releaseDate: '2026-12-15', basePerGallon: 1.25, mpg: 6, surchargePerMile: 0.607,
  source: DIESEL_SOURCE, sourceUrl: DIESEL_URL, cached: false
};
export const FUEL_OUTPUT_SCHEMA = {
  type: 'object',
  description: 'EIA weekly on-highway diesel and a per-mile fuel surcharge. surchargePerMile = max(0, pricePerGallon - basePerGallon) / mpg. Source: U.S. EIA.',
  additionalProperties: true,
  required: ['padd', 'region', 'pricePerGallon', 'weekOverWeek', 'surchargePerMile', 'releaseDate', 'source'],
  properties: {
    padd: { type: 'string', description: 'us or padd1, padd1a, padd1b, padd1c, padd2, padd3, padd4, padd5. Default padd4.' },
    region: { type: 'string', description: 'EIA region label for the requested PADD.' },
    pricePerGallon: { type: 'number', description: 'Current weekly U.S. on-highway diesel, dollars per gallon.' },
    previousPricePerGallon: { type: 'number', description: 'Prior week on-highway diesel, dollars per gallon.' },
    weekOverWeek: { type: 'number', description: 'Current week minus the previous week, dollars per gallon.' },
    weekEnding: { type: 'string', description: 'Week the EIA diesel price covers, YYYY-MM-DD.' },
    releaseDate: { type: 'string', description: 'EIA diesel release date (YYYY-MM-DD).' },
    basePerGallon: { type: 'number', description: 'Caller base diesel price, dollars per gallon.' },
    mpg: { type: 'number', description: 'Miles per gallon used to turn the diesel gap into a per-mile surcharge.' },
    surchargePerMile: { type: 'number', description: 'max(0, current - base) / mpg, dollars per mile.' },
    source: { type: 'string', const: DIESEL_SOURCE, description: 'Source line. Source: U.S. EIA.' }
  }
};

// ---------- Resilience (Dec 28, 2026): survive restarts and EIA fetch failures ----------
// Order: fresh in-memory snapshot -> EIA page -> EIA page retry with a plain curl User-Agent
// (EIA answers 403 to some clients) -> EIA weekly diesel XLSX (same keyless public data)
// -> last good snapshot saved in the Upstash Redis that /api/sales uses -> bundled snapshot.
// A fallback snapshot keeps its true weekEnding/releaseDate and is marked stale only when a
// newer EIA release was due (now >= its next release). Redis trouble never breaks the lookup.

export const DIESEL_XLSX_URL = 'https://www.eia.gov/petroleum/gasdiesel/includes/dieselfuel_recent_prices_and_SEs.xlsx';
export const DIESEL_REDIS_KEY = 'gw8:diesel:snapshot:v1';
const RETRY_HEADERS = { accept: 'text/html,application/xhtml+xml', 'user-agent': 'curl/8.5.0' };
const REDIS_RETRY_MS = 60 * 1000;
const FAILED_RETRY_MS = 10 * 60 * 1000;

// Last EIA release read from the public page on Dec 28, 2026 (release Dec 22, week ending Dec 21).
export const BUNDLED_DIESEL_SNAPSHOT = Object.freeze({
  releaseDate: '2026-12-22',
  nextReleaseDate: '2026-12-29',
  weekEnding: '2026-12-21',
  previousWeekEnding: '2026-12-14',
  regions: {
    us: { label: 'U.S.', pricePerGallon: 4.786, previousPricePerGallon: 5.015, weekOverWeek: -0.229 },
    padd1: { label: 'East Coast (PADD1)', pricePerGallon: 4.955, previousPricePerGallon: 5.155, weekOverWeek: -0.2 },
    padd1a: { label: 'New England (PADD1A)', pricePerGallon: 5.404, previousPricePerGallon: 5.636, weekOverWeek: -0.232 },
    padd1b: { label: 'Central Atlantic (PADD1B)', pricePerGallon: 5.469, previousPricePerGallon: 5.675, weekOverWeek: -0.206 },
    padd1c: { label: 'Lower Atlantic (PADD1C)', pricePerGallon: 4.718, previousPricePerGallon: 4.913, weekOverWeek: -0.195 },
    padd2: { label: 'Midwest (PADD2)', pricePerGallon: 4.603, previousPricePerGallon: 4.828, weekOverWeek: -0.225 },
    padd3: { label: 'Gulf Coast (PADD3)', pricePerGallon: 4.438, previousPricePerGallon: 4.713, weekOverWeek: -0.275 },
    padd4: { label: 'Rocky Mountain (PADD4)', pricePerGallon: 4.695, previousPricePerGallon: 4.892, weekOverWeek: -0.197 },
    padd5: { label: 'West Coast (PADD5)', pricePerGallon: 5.68, previousPricePerGallon: 5.894, weekOverWeek: -0.214 }
  },
  source: DIESEL_SOURCE,
  sourceUrl: DIESEL_URL
});

let cache = null;            // { refreshAt, retryAt, data, fresh, from }
let inflight = null;
let persisted = null;        // last good snapshot read from or written to Redis
let persistedLoaded = false;
let persistedLoadPromise = null;
let persistedFailedAt = 0;
let lastStatus = { source: null, at: null, lastFetchError: null };

export function _resetDieselCache() {
  cache = null; inflight = null;
  persisted = null; persistedLoaded = false; persistedLoadPromise = null; persistedFailedAt = 0;
  lastStatus = { source: null, at: null, lastFetchError: null };
}

function validSnapshot(s) {
  return !!(s && typeof s === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(String(s.weekEnding || '')) &&
    /^\d{4}-\d{2}-\d{2}$/.test(String(s.releaseDate || '')) && s.regions && s.regions.us && s.regions.padd4 &&
    Number.isFinite(Number(s.regions.us.pricePerGallon)) && Number.isFinite(Number(s.regions.padd4.pricePerGallon)));
}
function cleanSnapshot(s) {
  const { cached, stale, servedFrom, refreshAt, ...rest } = s;
  return rest;
}
// Stale = a newer weekly release was due after this snapshot and we could not confirm it.
function isPastCycle(s, now) {
  if (s.nextReleaseDate) return now >= etClockToUtc(s.nextReleaseDate, 17, 30);
  const anchor = Math.max(now > etClockToUtc(s.releaseDate, 18, 0) ? etClockToUtc(s.releaseDate, 18, 0) : now, etClockToUtc(s.releaseDate, 18, 0));
  return now >= nextMondayTuesdayRelease(anchor);
}

// ----- Redis (same Upstash REST client as sales.js / alerts.js; env names UPSTASH_REDIS_REST_URL / _TOKEN) -----
function redisOps(deps) {
  if (deps.redis) return deps.redis;
  if (deps.noRedis) return null;
  if (!upstashHasRedis()) return null;
  return { get: async () => upstashRedis(['GET', DIESEL_REDIS_KEY]), set: async v => upstashRedis(['SET', DIESEL_REDIS_KEY, v]) };
}
async function loadPersisted(deps, now) {
  const ops = redisOps(deps);
  if (!ops || persistedLoaded) return persisted;
  if (persistedLoadPromise) return persistedLoadPromise;
  if (persistedFailedAt && now - persistedFailedAt < REDIS_RETRY_MS) return persisted;
  persistedLoadPromise = (async () => {
    try {
      const raw = await ops.get();
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (validSnapshot(parsed) && (!persisted || parsed.weekEnding >= persisted.weekEnding)) persisted = cleanSnapshot(parsed);
      }
      persistedLoaded = true;
    } catch (e) {
      persistedFailedAt = Date.now();
      console.error('[diesel] redis snapshot read failed, using memory/bundled snapshot', e && e.message);
    }
    return persisted;
  })().finally(() => { persistedLoadPromise = null; });
  return persistedLoadPromise;
}
async function savePersisted(deps, snap) {
  const ops = redisOps(deps);
  persisted = cleanSnapshot(snap);
  if (!ops) return;
  try { await ops.set(JSON.stringify(persisted)); }
  catch (e) { console.error('[diesel] redis snapshot write failed', e && e.message); }
}
// Warm the saved snapshot at startup so the first request after a restart already has it.
export function warmDieselSnapshot(deps = {}) { return loadPersisted(deps, deps.now ?? Date.now()).catch(() => null); }

// ----- Minimal XLSX reader (zip + sheet XML), no new dependency -----
function unzipEntries(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 66000); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip');
  const count = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  const out = {};
  for (let n = 0; n < count; n++) {
    if (b.readUInt32LE(p) !== 0x02014b50) break;
    const method = b.readUInt16LE(p + 10);
    const csize = b.readUInt32LE(p + 20);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nameLen);
    const lNameLen = b.readUInt16LE(local + 26);
    const lExtraLen = b.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen;
    const data = b.subarray(start, start + csize);
    if (method === 0) out[name] = data;
    else if (method === 8) out[name] = inflateRawSync(data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
const xmlUnescape = t => String(t).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&');
const XLSX_AREA = {
  'united states': 'us', 'east coast (padd 1)': 'padd1', 'new england (padd 1a)': 'padd1a',
  'central atlantic (padd 1b)': 'padd1b', 'lower atlantic (padd 1c)': 'padd1c', 'midwest (padd 2)': 'padd2',
  'gulf coast (padd 3)': 'padd3', 'rocky mountain (padd 4)': 'padd4', 'west coast (padd 5)': 'padd5'
};
function excelSerialToIso(n) {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000).toISOString().slice(0, 10);
}

// EIA "recent diesel prices" XLSX: rows of Date (week ending, Excel serial), Geographic_Area, Average price.
// It carries no release date; EIA posts the Monday week-ending figure the next day, so releaseDate = weekEnding + 1.
export function parseDieselXlsx(buf, now = Date.now()) {
  const files = unzipEntries(buf);
  const sheetName = Object.keys(files).find(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  if (!sheetName) return null;
  const sheet = files[sheetName].toString('utf8');
  const sst = files['xl/sharedStrings.xml'] ? files['xl/sharedStrings.xml'].toString('utf8') : '';
  const strings = [...sst.matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => xmlUnescape([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join('')));
  const byWeek = new Map();
  for (const rm of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = {};
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = (cm[1].match(/r="([A-Z]+)\d+"/) || [])[1];
      if (!ref) continue;
      const inner = cm[2] || '';
      const t = (cm[1].match(/t="([^"]+)"/) || [])[1];
      let v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      if (t === 's' && v != null) v = strings[Number(v)];
      else if (t === 'inlineStr') v = xmlUnescape([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join(''));
      else if (v != null) v = xmlUnescape(v);
      cells[ref] = v;
    }
    const serial = Number(cells.A);
    const id = XLSX_AREA[String(cells.B || '').trim().toLowerCase()];
    const price = Number(cells.C);
    if (!id || cells.C == null || cells.C === '' || !Number.isFinite(serial) || serial < 30000 || !Number.isFinite(price) || price <= 0) continue;
    if (!byWeek.has(serial)) byWeek.set(serial, {});
    byWeek.get(serial)[id] = round3(price);
  }
  const weeks = [...byWeek.keys()].sort((a, b) => a - b);
  if (weeks.length < 2) return null;
  const cur = weeks[weeks.length - 1], prev = weeks[weeks.length - 2];
  const curRows = byWeek.get(cur), prevRows = byWeek.get(prev);
  const regions = {};
  for (const id of Object.keys(PADD_LABELS)) {
    if (curRows[id] == null || prevRows[id] == null) continue;
    regions[id] = { label: PADD_LABELS[id], pricePerGallon: curRows[id], previousPricePerGallon: prevRows[id], weekOverWeek: round3(curRows[id] - prevRows[id]) };
  }
  if (!regions.us || !regions.padd4) return null;
  const weekEnding = excelSerialToIso(cur);
  const releaseDate = addDays(weekEnding, 1);
  return {
    releaseDate,
    nextReleaseDate: null,
    weekEnding,
    previousWeekEnding: excelSerialToIso(prev),
    regions,
    refreshAt: refreshAtFrom(null, Math.max(now, etClockToUtc(releaseDate, 18, 0))),
    source: DIESEL_SOURCE,
    sourceUrl: DIESEL_URL
  };
}

// ----- Upstream fetch chain -----
async function fetchPage(fetchImpl, headers, now) {
  const r = await fetchImpl(DIESEL_URL, { signal: AbortSignal.timeout(FETCH_MS), headers });
  if (!r.ok) throw new Error('page http ' + r.status);
  const parsed = parseDieselHtml(await r.text(), now);
  if (!parsed) throw new Error('page unparsed');
  return { parsed, source: 'eia-page' };
}
async function fetchXlsx(fetchImpl, now) {
  const r = await fetchImpl(DIESEL_XLSX_URL, { signal: AbortSignal.timeout(FETCH_MS), headers: { accept: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*' } });
  if (!r.ok) throw new Error('xlsx http ' + r.status);
  const parsed = parseDieselXlsx(Buffer.from(await r.arrayBuffer()), now);
  if (!parsed) throw new Error('xlsx unparsed');
  return { parsed, source: 'eia-xlsx' };
}
async function fetchFresh(fetchImpl, now) {
  const errors = [];
  const steps = [
    () => fetchPage(fetchImpl, { accept: 'text/html' }, now),
    () => fetchPage(fetchImpl, RETRY_HEADERS, now),
    () => fetchXlsx(fetchImpl, now)
  ];
  for (const step of steps) {
    try { return { ...(await step()), errors }; }
    catch (e) { errors.push(String((e && e.message) || e)); }
  }
  return { parsed: null, source: null, errors };
}

function serveFallback(now, candidates) {
  // Newest weekEnding wins; ties keep the earlier candidate (memory, then Redis, then bundled).
  let best = null;
  for (const c of candidates) if (c && validSnapshot(c.snap) && (!best || c.snap.weekEnding > best.snap.weekEnding)) best = c;
  if (!best) return null;
  const stale = isPastCycle(best.snap, now);
  lastStatus = { ...lastStatus, source: best.from, at: new Date(now).toISOString() };
  return { ...cleanSnapshot(best.snap), cached: true, servedFrom: best.from, ...(stale ? { stale: true } : {}) };
}

export async function loadDiesel(deps = {}) {
  const now = deps.now ?? Date.now();
  const fetchImpl = deps.fetch || fetch;
  if (cache && cache.fresh && now < cache.refreshAt) return { ...cache.data, cached: true };
  if (cache && !cache.fresh && now < cache.retryAt) {
    return serveFallback(now, [{ snap: cache.data, from: cache.from }, { snap: persisted, from: 'redis' }, { snap: BUNDLED_DIESEL_SNAPSHOT, from: 'bundled' }]);
  }
  if (!inflight) {
    inflight = (async () => {
      const warm = loadPersisted(deps, now);
      const got = await fetchFresh(fetchImpl, now);
      await warm;
      if (got.parsed) {
        cache = { refreshAt: got.parsed.refreshAt, data: cleanSnapshot(got.parsed), fresh: true };
        lastStatus = { source: got.source, at: new Date(now).toISOString(), lastFetchError: got.errors.length ? got.errors.join('; ') : null };
        if (!persisted || got.parsed.weekEnding >= persisted.weekEnding) await savePersisted(deps, got.parsed);
        return { ...cache.data, cached: false };
      }
      lastStatus = { ...lastStatus, lastFetchError: got.errors.join('; ') };
      const fb = serveFallback(now, [
        { snap: cache && cache.data, from: cache ? (cache.fresh ? 'memory' : cache.from) : null },
        { snap: persisted, from: 'redis' },
        { snap: BUNDLED_DIESEL_SNAPSHOT, from: 'bundled' }
      ]);
      if (fb) {
        const { cached, stale, servedFrom, ...data } = fb;
        cache = { refreshAt: 0, retryAt: now + FAILED_RETRY_MS, data, fresh: false, from: servedFrom };
      }
      return fb;
    })().finally(() => { inflight = null; });
  }
  return inflight;
}

export async function getFuelSurcharge(query = {}, deps = {}) {
  const v = validFuelQuery(query);
  if (v.error) return { error: v.error, http: 400 };
  const snap = await loadDiesel(deps);
  if (!snap) return { error: 'upstream data unavailable, retry shortly', http: 503 };
  return buildFuelQuote(snap, v);
}
