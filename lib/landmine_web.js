// lib/landmine_web.js — Human-facing Crypto Landmine Alerts page backend (v1, offline bundle).
// Free portfolio preview (teaser of the existing landmine engine) + $9/$19 watchlist waitlist/signup.
// Billing and email are NOT wired: checkout links and the email key are read from process.env at runtime only.
// No keys, payment links, or email credentials are hardcoded. Signal only, not financial advice.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateLandmine, getLandmineCalendar, loadCuratedUnlocks, validLandmineSymbol, LANDMINE_DISCLAIMER,
} from './landmine.js';
import { checkWebhookUrl, hasRedis, redis } from '../alerts.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const PREVIEW_MAX_SYMBOLS = 10;
export const PLANS = Object.freeze({
  personal: Object.freeze({
    id: 'personal', name: 'Personal Watchlist', priceUsdMonth: 9, maxTokens: 10,
    channels: Object.freeze(['email']),
    includes: Object.freeze([
      'Up to 10 tokens on your watchlist',
      'Daily email digest of upcoming risks',
      'Unlock cliffs of 3% or more of circulating supply within 45 days',
      'Exchange delisting, recent exploit, and dilution-vote flags',
    ]),
  }),
  pro: Object.freeze({
    id: 'pro', name: 'Pro Watchlist', priceUsdMonth: 19, maxTokens: 50,
    channels: Object.freeze(['email', 'webhook', 'telegram', 'discord']),
    includes: Object.freeze([
      'Up to 50 tokens on your watchlist',
      'Instant alerts when a token flips to LANDMINE or enters a 45-day cliff window',
      'Delivery by email, webhook, Telegram, or Discord',
      'Everything in Personal',
    ]),
  }),
});

const CHECKOUT_ENV = { personal: 'STRIPE_CHECKOUT_PERSONAL_URL', pro: 'STRIPE_CHECKOUT_PRO_URL' };
const REDIS_KEY = 'gw8:landmine_watchlist';
const MAX_SIGNUPS = 5000;
const PREVIEW_WINDOW_MS = 10 * 60 * 1000;
const PREVIEW_LIMIT = 30; // per IP per window
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;
const SIGNUP_LIMIT = 6; // per IP per window
const WEBHOOK_TEST_LIMIT = 10; // per IP per window
const CACHE_TTL_MS = 5 * 60 * 1000;

// ---------- env hooks (runtime only; values are never logged) ----------
function stripeCheckoutUrl(plan, env = process.env) {
  const raw = String(env[CHECKOUT_ENV[plan]] || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'https:') return null;
    if (!(host === 'stripe.com' || host.endsWith('.stripe.com'))) return null;
    return u.toString();
  } catch { return null; }
}
const emailConfigured = (env = process.env) => !!String(env.RESEND_API_KEY || '').trim();

export function billingStatus(env = process.env) {
  const personal = !!stripeCheckoutUrl('personal', env);
  const pro = !!stripeCheckoutUrl('pro', env);
  const email = emailConfigured(env);
  return {
    mode: personal || pro ? 'checkout' : 'waitlist',
    checkout: { personal, pro },
    email_delivery_configured: email,
    delivery_mode: email ? 'email_configured_not_sending' : 'not_configured',
    env_hooks: ['STRIPE_CHECKOUT_PERSONAL_URL', 'STRIPE_CHECKOUT_PRO_URL', 'RESEND_API_KEY'],
  };
}

export function plansPublic(env = process.env) {
  return Object.values(PLANS).map(p => ({
    ...p,
    channels: [...p.channels],
    includes: [...p.includes],
    checkout_available: !!stripeCheckoutUrl(p.id, env),
  }));
}

// ---------- input parsing ----------
export function parseSymbols(raw, max) {
  let list;
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') list = raw.split(/[\s,;]+/);
  else if (raw == null) list = [];
  else return { error: 'symbols must be a comma-separated string or an array' };
  const out = [];
  const bad = [];
  for (const item of list) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    if (s.length > 25) { bad.push(s.slice(0, 25)); continue; }
    const v = validLandmineSymbol(s.replace(/^\$/, ''));
    if (v.error) { bad.push(s.slice(0, 20)); continue; }
    if (!out.includes(v.symbol)) out.push(v.symbol);
  }
  if (bad.length) return { error: `invalid ticker(s): ${bad.join(', ')}. Use 1-15 letters or digits, e.g. ONDO, HBAR` };
  if (!out.length) return { error: 'enter at least one ticker, e.g. ONDO, HBAR' };
  if (out.length > max) return { error: `too many tickers: ${out.length}. Maximum is ${max}` };
  return { ok: true, symbols: out };
}

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export function validEmail(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 254 || !EMAIL_RE.test(s) || s.includes('..')) return null;
  return s.toLowerCase();
}

function cleanText(raw, max) {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
}

// ---------- rate limiting (in-memory, per IP) ----------
const buckets = new Map();
export function takeSlot(kind, ip, limit, windowMs, now = Date.now()) {
  const key = kind + '|' + (ip || 'unknown');
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) { b = { count: 0, resetAt: now + windowMs }; buckets.set(key, b); }
  if (buckets.size > 20000) {
    for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
  }
  if (b.count >= limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
  b.count += 1;
  return { ok: true };
}
export function _resetRateLimits() { buckets.clear(); }

export function clientIp(req) {
  // Render sits behind one proxy hop; fall back to the socket address.
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || 'unknown';
}

// ---------- free preview (teaser) ----------
const previewCache = new Map();

function teaserFor(full) {
  const c = full.checks || {};
  const u = c.unlocks || {};
  const nc = u.next_cliff || null;
  const cliff45 = !!(nc && nc.days_until != null && nc.days_until <= 45 && nc.pct_circ != null && nc.pct_circ >= 3);
  const reasons = Array.isArray(full.reasons) ? full.reasons : [];
  return {
    symbol: full.symbol,
    verdict: full.verdict,
    flags: {
      unlock_cliff_45d: cliff45,
      delisting: (c.exchange_status && c.exchange_status.status) === 'LANDMINE',
      exploit_180d: (c.recent_hacks && c.recent_hacks.status) === 'LANDMINE',
      dilution_vote: ['LANDMINE', 'WATCH'].includes(c.governance && c.governance.status),
      float_overhang: (c.float_overhang && c.float_overhang.float_status) === 'WATCH',
    },
    checks: {
      unlocks: u.status || 'UNKNOWN',
      delistings: (c.exchange_status && c.exchange_status.status) || 'UNKNOWN',
      exploits: (c.recent_hacks && c.recent_hacks.status) || 'UNKNOWN',
      governance: (c.governance && c.governance.status) || 'UNKNOWN',
    },
    unlock_coverage: u.coverage || 'uncovered',
    next_unlock: nc ? { date: nc.date, days_until: nc.days_until, pct_circ: nc.pct_circ ?? null } : null,
    headlines: reasons.slice(0, 3).map(r => ({ severity: r.severity, message: r.message, source_url: r.source_url || null })),
    more_reasons: Math.max(0, reasons.length - 3),
    unknown_checks: Array.isArray(full.unknowns) ? full.unknowns.length : 0,
  };
}

export async function previewPortfolio(symbols, opts = {}) {
  const nowMs = opts.now ?? Date.now();
  const key = symbols.join(',');
  if (!opts.evaluateFn && !opts.now) {
    const hit = previewCache.get(key);
    if (hit && hit.expiresAt > nowMs) return { ...hit.value, cached: true };
  }
  const evalFn = opts.evaluateFn || evaluateLandmine;
  const results = [];
  for (const s of symbols) {
    try {
      const full = await evalFn(s, opts.now ? { now: nowMs } : {});
      if (!full || full.error) { results.push({ symbol: s, verdict: 'UNKNOWN', error: (full && full.error) || 'check failed', flags: {}, checks: {}, headlines: [] }); continue; }
      results.push(teaserFor(full));
    } catch {
      results.push({ symbol: s, verdict: 'UNKNOWN', error: 'check temporarily unavailable', flags: {}, checks: {}, headlines: [] });
    }
  }
  const order = { LANDMINE: 0, WATCH: 1, UNKNOWN: 2, CLEAR: 3 };
  results.sort((a, b) => (order[a.verdict] ?? 9) - (order[b.verdict] ?? 9));
  const summary = { LANDMINE: 0, WATCH: 0, CLEAR: 0, UNKNOWN: 0 };
  for (const r of results) summary[r.verdict] = (summary[r.verdict] || 0) + 1;

  let upcoming = [];
  try {
    const cal = getLandmineCalendar({ days: 45, now: nowMs });
    const set = new Set(symbols);
    upcoming = (cal.cliffs || []).filter(c => set.has(c.symbol)).map(c => ({
      symbol: c.symbol, date: c.date, days_until: c.days_until, pct_circ: c.pct_circ, source_url: c.source_url || null,
    }));
  } catch { upcoming = []; }

  const out = {
    free_preview: true,
    window_days: 45,
    min_pct_circ: 3,
    scanned: results.length,
    summary,
    results,
    upcoming_cliffs: upcoming,
    unlock_data_covers: Object.keys((loadCuratedUnlocks() || {}).assets || {}).sort(),
    tier: 'free',
    upgrade_note: 'Free preview shows the risk badge, flags, and top reasons per token. Paid watchlists add ongoing monitoring and alerts before scheduled events, plus full per-token detail through the paid API.',
    as_of_utc: new Date(nowMs).toISOString(),
    disclaimer: LANDMINE_DISCLAIMER,
    cached: false,
  };
  if (!opts.evaluateFn && !opts.now) previewCache.set(key, { value: out, expiresAt: nowMs + CACHE_TTL_MS });
  return out;
}

// ---------- watchlist signup storage (same pattern as alerts.js: Upstash Redis if set, else memory) ----------
let signups = null;
let loadState = 'init';
const filePath = () => String(process.env.LANDMINE_WATCHLIST_FILE || '').trim();

export function watchlistPersistenceMode() {
  if (hasRedis()) return 'upstash-redis';
  if (filePath()) return 'local-json-file';
  return 'memory (lost on restart)';
}

async function loadSignups() {
  if (loadState === 'ok') return signups;
  if (hasRedis()) {
    try {
      const raw = await redis(['GET', REDIS_KEY]);
      const parsed = raw ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad shape');
      signups = parsed; loadState = 'ok'; return signups;
    } catch (e) { console.error('[landmine-web] load failed', e && e.message); return null; }
  }
  signups = {};
  const fp = filePath();
  if (fp) {
    try { if (fs.existsSync(fp)) { const p = JSON.parse(fs.readFileSync(fp, 'utf8')); if (p && typeof p === 'object' && !Array.isArray(p)) signups = p; } }
    catch (e) { console.error('[landmine-web] file load failed', e && e.message); }
  }
  loadState = 'ok';
  return signups;
}

async function saveSignups() {
  if (hasRedis()) {
    if (loadState !== 'ok' || signups == null) return false;
    try { await redis(['SET', REDIS_KEY, JSON.stringify(signups)]); return true; }
    catch (e) { console.error('[landmine-web] save failed', e && e.message); return false; }
  }
  const fp = filePath();
  if (fp) {
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const tmp = fp + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(signups, null, 2));
      fs.renameSync(tmp, fp);
    } catch (e) { console.error('[landmine-web] file save failed', e && e.message); return false; }
  }
  return true;
}

export function _resetWatchlistForTest() { signups = null; loadState = 'init'; previewCache.clear(); }
export async function _watchlistCountForTest() { const all = await loadSignups(); return all ? Object.keys(all).length : -1; }

const idFor = (email, plan) => 'wl_' + crypto.createHash('sha256').update(email + '|' + plan).digest('hex').slice(0, 16);

export async function registerWatchlist(body, opts = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  // Honeypot field: bots fill hidden inputs. Pretend success, store nothing.
  if (b.website != null && String(b.website).trim() !== '') return { status: 200, body: { ok: true, status: 'waitlisted' } };

  const planId = String(b.plan ?? '').trim().toLowerCase();
  const plan = PLANS[planId];
  if (!plan) return { status: 400, body: { ok: false, error: 'plan must be personal ($9/mo) or pro ($19/mo)' } };

  const email = validEmail(b.email);
  if (!email) return { status: 400, body: { ok: false, error: 'enter a valid email address' } };

  const syms = parseSymbols(b.symbols ?? b.tickers, plan.maxTokens);
  if (syms.error) return { status: 400, body: { ok: false, error: syms.error, max_tokens: plan.maxTokens } };

  let channel = String(b.channel ?? 'email').trim().toLowerCase();
  if (!channel) channel = 'email';
  if (!plan.channels.includes(channel)) {
    return { status: 400, body: { ok: false, error: plan.id === 'personal' ? 'Personal delivers by email; webhook, Telegram, and Discord are Pro' : 'channel must be email, webhook, telegram, or discord' } };
  }

  let destination = null;
  if (channel === 'webhook' || channel === 'discord') {
    const chk = await (opts.checkWebhookUrl || checkWebhookUrl)(b.destination ?? b.webhookUrl);
    if (!chk.ok) return { status: 400, body: { ok: false, error: chk.reason } };
    const host = chk.url.hostname.toLowerCase();
    if (channel === 'discord' && !(['discord.com', 'discordapp.com', 'www.discord.com'].includes(host) && chk.url.pathname.startsWith('/api/webhooks/'))) {
      return { status: 400, body: { ok: false, error: 'Discord channel needs a Discord webhook URL (https://discord.com/api/webhooks/...)' } };
    }
    destination = chk.url.toString();
  } else if (channel === 'telegram') {
    const t = cleanText(b.destination ?? b.telegram, 64);
    if (!/^(@[A-Za-z0-9_]{5,32}|-?\d{5,20})$/.test(t)) return { status: 400, body: { ok: false, error: 'Telegram destination must be an @username or numeric chat id' } };
    destination = t;
  }

  const all = await loadSignups();
  if (!all) return { status: 503, body: { ok: false, error: 'watchlist signup temporarily unavailable, retry shortly' } };
  const id = idFor(email, plan.id);
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const existing = all[id];
  if (!existing && Object.keys(all).length >= MAX_SIGNUPS) return { status: 503, body: { ok: false, error: 'waitlist is full right now, try later' } };
  all[id] = {
    id, email, plan: plan.id, symbols: syms.symbols, channel, destination,
    status: 'waitlisted', created_at: existing ? existing.created_at : now, updated_at: now,
    updates: existing ? (existing.updates || 0) + 1 : 0,
  };
  const saved = await saveSignups();
  if (!saved) return { status: 503, body: { ok: false, error: 'could not save signup, retry shortly' } };

  const env = opts.env || process.env;
  const checkout = stripeCheckoutUrl(plan.id, env);
  const emailOn = emailConfigured(env);
  return {
    status: existing ? 200 : 201,
    body: {
      ok: true,
      signup_id: id,
      updated: !!existing,
      status: checkout ? 'checkout_available' : 'waitlisted',
      plan: { id: plan.id, name: plan.name, price_usd_month: plan.priceUsdMonth, max_tokens: plan.maxTokens },
      symbols: syms.symbols,
      channel,
      billing: {
        live: false,
        checkout_url: checkout,
        note: checkout
          ? 'Continue to the secure Stripe checkout to start your plan. Your watchlist is saved either way.'
          : 'Card checkout is not open yet. You are on the waitlist and nothing is charged.',
      },
      delivery: {
        live: false,
        email_configured: emailOn,
        note: 'Alert delivery is not sending yet. We will contact you at signup before any alerts or charges start.',
      },
      persistence: watchlistPersistenceMode(),
      disclaimer: LANDMINE_DISCLAIMER,
    },
  };
}

export async function validateWebhookTest(body, opts = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const chk = await (opts.checkWebhookUrl || checkWebhookUrl)(b.webhookUrl ?? b.destination);
  if (!chk.ok) return { status: 400, body: { ok: false, valid: false, error: chk.reason } };
  return {
    status: 200,
    body: {
      ok: true, valid: true, sent: false,
      host: chk.url.hostname,
      note: 'Webhook URL passed the safety check (public https, port 443, no private addresses). No test message was sent; live webhook delivery starts when alerts go live.',
    },
  };
}

// ---------- routes ----------
function tooMany(res, slot) {
  return res.status(429).set('Retry-After', String(slot.retryAfter)).json({ ok: false, error: 'too many requests, slow down', retryAfter: slot.retryAfter });
}

export function mountLandmineWeb(app, opts = {}) {
  const pagePath = path.join(__dirname, '..', 'public', 'landmine.html');
  const sendPage = (req, res) => {
    res.set({ 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.type('html').sendFile(pagePath);
  };
  app.get(['/landmine', '/alerts/landmine'], sendPage);

  const preview = async (req, res) => {
    const slot = takeSlot('preview', clientIp(req), PREVIEW_LIMIT, PREVIEW_WINDOW_MS);
    if (!slot.ok) return tooMany(res, slot);
    const raw = req.method === 'POST' ? (req.body && (req.body.symbols ?? req.body.tickers)) : (req.query.symbols ?? req.query.tickers);
    const p = parseSymbols(raw, PREVIEW_MAX_SYMBOLS);
    if (p.error) return res.status(400).json({ ok: false, error: p.error, max_symbols: PREVIEW_MAX_SYMBOLS });
    try {
      const out = await previewPortfolio(p.symbols, opts.previewOpts || {});
      res.set('Cache-Control', 'no-store');
      return res.json({ ok: true, ...out });
    } catch { return res.status(503).json({ ok: false, error: 'preview temporarily unavailable, retry shortly' }); }
  };
  app.get('/api/landmine/preview', preview);
  app.post('/api/landmine/preview', preview);

  app.get('/api/landmine/plans', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, plans: plansPublic(), billing: billingStatus(), free_preview: { path: '/api/landmine/preview', max_symbols: PREVIEW_MAX_SYMBOLS }, page: '/landmine' });
  });

  app.post('/api/landmine/watchlist-signup', async (req, res) => {
    const slot = takeSlot('signup', clientIp(req), SIGNUP_LIMIT, SIGNUP_WINDOW_MS);
    if (!slot.ok) return tooMany(res, slot);
    try {
      const r = await registerWatchlist(req.body);
      res.set('Cache-Control', 'no-store');
      return res.status(r.status).json(r.body);
    } catch { return res.status(503).json({ ok: false, error: 'signup temporarily unavailable, retry shortly' }); }
  });

  app.post('/api/landmine/watchlist-webhook-test', async (req, res) => {
    const slot = takeSlot('wh', clientIp(req), WEBHOOK_TEST_LIMIT, SIGNUP_WINDOW_MS);
    if (!slot.ok) return tooMany(res, slot);
    try {
      const r = await validateWebhookTest(req.body);
      return res.status(r.status).json(r.body);
    } catch { return res.status(400).json({ ok: false, valid: false, error: 'could not check webhook URL' }); }
  });
}
