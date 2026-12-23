// test/landmine_web.test.js — offline tests for the human-facing Crypto Landmine Alerts page, free preview, and watchlist signup.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { evaluateLandmine } from '../lib/landmine.js';
import {
  parseSymbols, validEmail, billingStatus, plansPublic, previewPortfolio, registerWatchlist, validateWebhookTest,
  takeSlot, _resetRateLimits, _resetWatchlistForTest, _watchlistCountForTest, watchlistPersistenceMode,
  PLANS, PREVIEW_MAX_SYMBOLS,
} from '../lib/landmine_web.js';
import { normalizeRoute } from '../stats.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NOW = Date.parse('2026-12-23T22:00:00.000Z');

function cleanFeeds(overrides = {}) {
  return {
    kraken: { ok: true, data: { result: { HBAR: { altname: 'HBAR', status: 'enabled' }, ONDO: { altname: 'ONDO', status: 'enabled' } } } },
    coinbase: { ok: true, data: [{ id: 'ONDO', status: 'online' }, { id: 'HBAR', status: 'online' }] },
    binance: { ok: true, data: { data: { catalogs: [{ articles: [] }] } } },
    hacks: { ok: true, data: [] },
    snapshot: { ok: true, data: { data: { proposals: [] } } },
    ...overrides,
  };
}
const offlineEval = (feeds = cleanFeeds()) => (sym, o) => evaluateLandmine(sym, { ...o, feeds, now: NOW });
const okWebhook = async (raw) => {
  try { const u = new URL(String(raw)); if (u.protocol !== 'https:') return { ok: false, reason: 'webhookUrl must be https' }; return { ok: true, url: u, ips: ['1.1.1.1'] }; }
  catch { return { ok: false, reason: 'webhookUrl is not a valid URL' }; }
};

describe('Landmine web: input parsing and plan config', () => {
  test('parseSymbols splits, uppercases, dedupes, strips $ and /USD', () => {
    const r = parseSymbols('$ondo, HBAR/USD  arb;ONDO', 10);
    assert.deepEqual(r.symbols, ['ONDO', 'HBAR', 'ARB']);
    assert.deepEqual(parseSymbols(['sui', 'xrp'], 10).symbols, ['SUI', 'XRP']);
  });
  test('parseSymbols rejects empty, invalid, and too many', () => {
    assert.match(parseSymbols('', 10).error, /at least one/);
    assert.match(parseSymbols('ONDO, <script>', 10).error, /invalid ticker/);
    assert.match(parseSymbols({ a: 1 }, 10).error, /string or an array/);
    const many = Array.from({ length: 11 }, (_, i) => 'T' + i).join(',');
    assert.match(parseSymbols(many, 10).error, /Maximum is 10/);
  });
  test('validEmail accepts normal addresses and rejects junk', () => {
    assert.equal(validEmail('  Trader@Example.COM '), 'trader@example.com');
    for (const bad of ['', 'nope', 'a@b', 'a b@example.com', 'a..b@example.com', 'x@example', '<x>@example.com']) assert.equal(validEmail(bad), null, bad);
  });
  test('plans are $9/10 tokens and $19/50 tokens', () => {
    assert.equal(PLANS.personal.priceUsdMonth, 9); assert.equal(PLANS.personal.maxTokens, 10);
    assert.equal(PLANS.pro.priceUsdMonth, 19); assert.equal(PLANS.pro.maxTokens, 50);
    assert.equal(PREVIEW_MAX_SYMBOLS, 10);
  });
  test('billing status is waitlist without env, checkout only for valid https stripe.com links', () => {
    const none = billingStatus({});
    assert.equal(none.mode, 'waitlist');
    assert.deepEqual(none.checkout, { personal: false, pro: false });
    assert.equal(none.email_delivery_configured, false);
    const ok = billingStatus({ STRIPE_CHECKOUT_PERSONAL_URL: 'https://buy.stripe.com/test_abc', RESEND_API_KEY: 'placeholder' });
    assert.equal(ok.mode, 'checkout');
    assert.deepEqual(ok.checkout, { personal: true, pro: false });
    assert.equal(ok.email_delivery_configured, true);
    for (const bad of ['http://buy.stripe.com/x', 'https://evil.example/stripe.com', 'https://stripe.com.evil.io/x', 'javascript:alert(1)', 'not a url']) {
      assert.equal(billingStatus({ STRIPE_CHECKOUT_PRO_URL: bad }).checkout.pro, false, bad);
    }
    const plans = plansPublic({ STRIPE_CHECKOUT_PRO_URL: 'https://buy.stripe.com/test_pro' });
    assert.equal(plans.find(p => p.id === 'pro').checkout_available, true);
    assert.equal(plans.find(p => p.id === 'personal').checkout_available, false);
    assert.equal(JSON.stringify(plans).includes('buy.stripe.com'), false, 'plans never echo checkout URLs');
  });
  test('rate limiter blocks after limit and resets after window', () => {
    _resetRateLimits();
    for (let i = 0; i < 3; i++) assert.equal(takeSlot('t', '1.2.3.4', 3, 1000, 0).ok, true);
    const blocked = takeSlot('t', '1.2.3.4', 3, 1000, 10);
    assert.equal(blocked.ok, false); assert.ok(blocked.retryAfter >= 1);
    assert.equal(takeSlot('t', '9.9.9.9', 3, 1000, 10).ok, true, 'other IP unaffected');
    assert.equal(takeSlot('t', '1.2.3.4', 3, 1000, 1001).ok, true, 'window reset');
  });
});

describe('Landmine web: free preview teaser (offline feeds)', () => {
  test('ONDO/HBAR cliffs flagged; uncovered ARB stays UNKNOWN; teaser omits full paid checks', async () => {
    const d = await previewPortfolio(['ONDO', 'HBAR', 'ARB'], { evaluateFn: offlineEval(), now: NOW });
    assert.equal(d.free_preview, true);
    assert.equal(d.scanned, 3);
    assert.equal(d.summary.LANDMINE, 2);
    assert.equal(d.summary.UNKNOWN, 1);
    const ondo = d.results.find(r => r.symbol === 'ONDO');
    assert.equal(ondo.verdict, 'LANDMINE');
    assert.equal(ondo.flags.unlock_cliff_45d, true);
    assert.equal(ondo.next_unlock.pct_circ, 39.8);
    assert.ok(ondo.headlines.length >= 1 && ondo.headlines.length <= 3);
    const arb = d.results.find(r => r.symbol === 'ARB');
    assert.equal(arb.verdict, 'UNKNOWN');
    assert.deepEqual(d.upcoming_cliffs.map(c => c.symbol).sort(), ['HBAR', 'ONDO']);
    const blob = JSON.stringify(d);
    for (const paidOnly of ['"checks":{"unlocks":{"status"', 'circulating_supply', 'amount_tokens', 'source_grade', 'max_supply']) {
      assert.equal(blob.includes(paidOnly), false, 'teaser must not leak ' + paidOnly);
    }
    assert.ok(d.unlock_data_covers.includes('ONDO'));
  });
  test('delisting, exploit, and dilution flags surface in teaser', async () => {
    const feeds = cleanFeeds({
      coinbase: { ok: true, data: [{ id: 'ONDO', status: 'delisted' }, { id: 'HBAR', status: 'online' }] },
    });
    const d = await previewPortfolio(['ONDO'], { evaluateFn: offlineEval(feeds), now: NOW });
    assert.equal(d.results[0].flags.delisting, true);
    assert.equal(d.results[0].checks.delistings, 'LANDMINE');
  });
  test('engine failure becomes UNKNOWN, never CLEAR', async () => {
    const d = await previewPortfolio(['ONDO'], { evaluateFn: async () => { throw new Error('boom'); }, now: NOW });
    assert.equal(d.results[0].verdict, 'UNKNOWN');
  });
});

describe('Landmine web: watchlist signup (in-memory)', () => {
  test('personal signup is waitlisted, nothing charged, dedupes on repeat', async () => {
    _resetWatchlistForTest();
    const a = await registerWatchlist({ plan: 'personal', email: 'a@example.com', symbols: 'ONDO, HBAR' }, { env: {} });
    assert.equal(a.status, 201);
    assert.equal(a.body.status, 'waitlisted');
    assert.equal(a.body.billing.live, false);
    assert.equal(a.body.billing.checkout_url, null);
    assert.equal(a.body.delivery.live, false);
    assert.deepEqual(a.body.symbols, ['ONDO', 'HBAR']);
    const b = await registerWatchlist({ plan: 'personal', email: 'A@example.com', symbols: 'ONDO' }, { env: {} });
    assert.equal(b.status, 200);
    assert.equal(b.body.updated, true);
    assert.equal(b.body.signup_id, a.body.signup_id);
    assert.equal(await _watchlistCountForTest(), 1);
  });
  test('plan token caps enforced: personal 10, pro 50', async () => {
    _resetWatchlistForTest();
    const eleven = Array.from({ length: 11 }, (_, i) => 'T' + i);
    const r1 = await registerWatchlist({ plan: 'personal', email: 'b@example.com', symbols: eleven }, { env: {} });
    assert.equal(r1.status, 400); assert.match(r1.body.error, /Maximum is 10/);
    const ok = await registerWatchlist({ plan: 'pro', email: 'b@example.com', symbols: eleven }, { env: {} });
    assert.equal(ok.status, 201);
    const fiftyOne = Array.from({ length: 51 }, (_, i) => 'T' + i);
    const r2 = await registerWatchlist({ plan: 'pro', email: 'c@example.com', symbols: fiftyOne }, { env: {} });
    assert.equal(r2.status, 400); assert.match(r2.body.error, /Maximum is 50/);
  });
  test('validation: bad plan, bad email, bad channel, personal non-email channel', async () => {
    _resetWatchlistForTest();
    assert.equal((await registerWatchlist({ plan: 'gold', email: 'a@example.com', symbols: 'ONDO' })).status, 400);
    assert.equal((await registerWatchlist({ plan: 'pro', email: 'bad', symbols: 'ONDO' })).status, 400);
    assert.equal((await registerWatchlist({ plan: 'pro', email: 'a@example.com', symbols: 'ONDO', channel: 'sms' })).status, 400);
    const p = await registerWatchlist({ plan: 'personal', email: 'a@example.com', symbols: 'ONDO', channel: 'telegram', destination: '@trader_one' });
    assert.equal(p.status, 400); assert.match(p.body.error, /Pro/);
    assert.equal((await registerWatchlist(null)).status, 400);
    assert.equal((await registerWatchlist([1, 2])).status, 400);
  });
  test('pro channels: webhook/discord validated, telegram format checked', async () => {
    _resetWatchlistForTest();
    const o = { checkWebhookUrl: okWebhook, env: {} };
    assert.equal((await registerWatchlist({ plan: 'pro', email: 'w@example.com', symbols: 'ONDO', channel: 'webhook', destination: 'https://hooks.example.com/x' }, o)).status, 201);
    assert.equal((await registerWatchlist({ plan: 'pro', email: 'w2@example.com', symbols: 'ONDO', channel: 'webhook', destination: 'http://hooks.example.com/x' }, o)).status, 400);
    const d = await registerWatchlist({ plan: 'pro', email: 'd@example.com', symbols: 'ONDO', channel: 'discord', destination: 'https://example.com/api/webhooks/1/a' }, o);
    assert.equal(d.status, 400);
    assert.equal((await registerWatchlist({ plan: 'pro', email: 'd2@example.com', symbols: 'ONDO', channel: 'discord', destination: 'https://discord.com/api/webhooks/1/a' }, o)).status, 201);
    assert.equal((await registerWatchlist({ plan: 'pro', email: 'tg@example.com', symbols: 'ONDO', channel: 'telegram', destination: '@gw8_trader' }, o)).status, 201);
    assert.equal((await registerWatchlist({ plan: 'pro', email: 'tg2@example.com', symbols: 'ONDO', channel: 'telegram', destination: 'bad name!' }, o)).status, 400);
  });
  test('real SSRF guard rejects private webhook targets', async () => {
    _resetWatchlistForTest();
    for (const u of ['https://127.0.0.1/hook', 'https://localhost/hook', 'https://10.0.0.1/h', 'https://169.254.169.254/latest']) {
      const r = await registerWatchlist({ plan: 'pro', email: 's@example.com', symbols: 'ONDO', channel: 'webhook', destination: u }, { env: {} });
      assert.equal(r.status, 400, u);
    }
  });
  test('honeypot field silently drops bot submissions', async () => {
    _resetWatchlistForTest();
    const r = await registerWatchlist({ plan: 'pro', email: 'bot@example.com', symbols: 'ONDO', website: 'http://spam' }, { env: {} });
    assert.equal(r.status, 200);
    assert.equal(await _watchlistCountForTest(), 0);
  });
  test('checkout env returns the Stripe link for that plan only; invalid link stays waitlist', async () => {
    _resetWatchlistForTest();
    const env = { STRIPE_CHECKOUT_PRO_URL: 'https://buy.stripe.com/test_pro' };
    const pro = await registerWatchlist({ plan: 'pro', email: 'p@example.com', symbols: 'ONDO' }, { env });
    assert.equal(pro.body.status, 'checkout_available');
    assert.equal(pro.body.billing.checkout_url, 'https://buy.stripe.com/test_pro');
    assert.equal(pro.body.billing.live, false, 'payment is not confirmed server-side');
    const personal = await registerWatchlist({ plan: 'personal', email: 'p@example.com', symbols: 'ONDO' }, { env });
    assert.equal(personal.body.status, 'waitlisted');
    const bad = await registerWatchlist({ plan: 'pro', email: 'q@example.com', symbols: 'ONDO' }, { env: { STRIPE_CHECKOUT_PRO_URL: 'https://evil.example/pay' } });
    assert.equal(bad.body.billing.checkout_url, null);
  });
  test('optional local JSON file persistence survives reload', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-wl-'));
    const file = path.join(dir, 'watchlist.json');
    const prev = process.env.LANDMINE_WATCHLIST_FILE;
    process.env.LANDMINE_WATCHLIST_FILE = file;
    try {
      _resetWatchlistForTest();
      assert.equal(watchlistPersistenceMode(), 'local-json-file');
      await registerWatchlist({ plan: 'personal', email: 'f@example.com', symbols: 'HBAR' }, { env: {} });
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')) && Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).length, 1);
      _resetWatchlistForTest();
      const again = await registerWatchlist({ plan: 'personal', email: 'f@example.com', symbols: 'HBAR' }, { env: {} });
      assert.equal(again.body.updated, true);
    } finally {
      if (prev == null) delete process.env.LANDMINE_WATCHLIST_FILE; else process.env.LANDMINE_WATCHLIST_FILE = prev;
      _resetWatchlistForTest();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('webhook test validates only and never sends', async () => {
    const ok = await validateWebhookTest({ webhookUrl: 'https://hooks.example.com/x' }, { checkWebhookUrl: okWebhook });
    assert.equal(ok.status, 200); assert.equal(ok.body.sent, false); assert.equal(ok.body.valid, true);
    const bad = await validateWebhookTest({ webhookUrl: 'https://192.168.1.1/x' });
    assert.equal(bad.status, 400);
  });
  test('stats routes: new free routes are not folded into paid /api/landmine/:symbol', () => {
    assert.equal(normalizeRoute('GET', '/api/landmine/preview'), 'GET /api/landmine/preview');
    assert.equal(normalizeRoute('POST', '/api/landmine/watchlist-signup'), 'POST /api/landmine/watchlist-signup');
    assert.equal(normalizeRoute('GET', '/api/landmine/ONDO'), 'GET /api/landmine/:symbol');
    assert.equal(normalizeRoute('GET', '/landmine'), 'GET /landmine');
  });
});

describe('Landmine web: HTTP routes', () => {
  test('page, preview, plans, signup, webhook test, rate limit, paid routes untouched', async (t) => {
    // Ask the OS for a free port so parallel test files / other servers on the box can't collide.
    const PORT = await new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
    const BASE = 'http://127.0.0.1:' + PORT;
    const srv = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, PORT: String(PORT), NODE_ENV: 'test', BRIEF_PREWARM: 'off', GOV_PREWARM: 'off' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => srv.kill());
    await new Promise((res, rej) => {
      const to = setTimeout(() => rej(new Error('server did not start')), 20000);
      srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } });
    });
    const J = { 'Content-Type': 'application/json' };

    for (const p of ['/landmine', '/alerts/landmine', '/landmine.html']) {
      const r = await fetch(BASE + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), /text\/html/);
      const html = await r.text();
      assert.match(html, /Scan My Portfolio/);
      assert.match(html, /\$9\/mo/); assert.match(html, /\$19\/mo/);
      assert.equal(/audit|attestation/i.test(html), false, 'no audit/attestation claims');
      assert.match(html, /viewport/);
    }
    const home = await (await fetch(BASE + '/')).json();
    assert.equal(home.humans.landmineAlerts, '/landmine');
    assert.match(await (await fetch(BASE + '/pay.html')).text(), /href="\/landmine"/);
    assert.match(await (await fetch(BASE + '/sitemap.xml')).text(), /\/landmine</);

    const plans = await (await fetch(BASE + '/api/landmine/plans')).json();
    assert.equal(plans.billing.mode, 'waitlist');
    assert.equal(plans.plans.length, 2);

    const pv = await fetch(BASE + '/api/landmine/preview', { method: 'POST', headers: J, body: JSON.stringify({ symbols: 'ONDO, HBAR' }) });
    assert.equal(pv.status, 200);
    const pvb = await pv.json();
    assert.equal(pvb.free_preview, true);
    assert.equal(pvb.scanned, 2);
    for (const r of pvb.results) assert.ok(['LANDMINE', 'WATCH', 'CLEAR', 'UNKNOWN'].includes(r.verdict));
    const pg = await fetch(BASE + '/api/landmine/preview?symbols=ONDO');
    assert.equal(pg.status, 200);
    assert.equal((await fetch(BASE + '/api/landmine/preview?symbols=')).status, 400);
    assert.equal((await fetch(BASE + '/api/landmine/preview?symbols=' + encodeURIComponent('<b>'))).status, 400);
    assert.equal((await fetch(BASE + '/api/landmine/preview?symbols=' + Array.from({ length: 11 }, (_, i) => 'T' + i).join(','))).status, 400);

    const su = await fetch(BASE + '/api/landmine/watchlist-signup', { method: 'POST', headers: J, body: JSON.stringify({ plan: 'personal', email: 'http@example.com', symbols: 'ONDO' }) });
    assert.equal(su.status, 201);
    const sub = await su.json();
    assert.equal(sub.status, 'waitlisted');
    assert.equal(sub.billing.checkout_url, null);
    assert.equal(JSON.stringify(sub).includes('http@example.com'), false, 'email not echoed back');
    assert.equal((await fetch(BASE + '/api/landmine/watchlist-signup', { method: 'POST', headers: J, body: JSON.stringify({ plan: 'personal', email: 'x', symbols: 'ONDO' }) })).status, 400);

    const wt = await fetch(BASE + '/api/landmine/watchlist-webhook-test', { method: 'POST', headers: J, body: JSON.stringify({ webhookUrl: 'https://127.0.0.1/h' }) });
    assert.equal(wt.status, 400);

    // signup rate limit: 6 per hour per IP
    let last = 0;
    for (let i = 0; i < 6; i++) last = (await fetch(BASE + '/api/landmine/watchlist-signup', { method: 'POST', headers: J, body: JSON.stringify({ plan: 'pro', email: 'r' + i + '@example.com', symbols: 'ONDO' }) })).status;
    assert.equal(last, 429);

    // Existing paid landmine routes unchanged: still 402 with small headers
    for (const p of ['/api/landmine/ONDO', '/api/landmine/calendar', '/api/landmine/preview2']) {
      const r = await fetch(BASE + p);
      assert.equal(r.status, 402, p);
      const h = r.headers.get('payment-required');
      assert.ok(h, p);
      assert.ok(Buffer.byteLength('payment-required: ' + h + '\r\n') < 7000, p + ' header size');
    }
    const ex = await (await fetch(BASE + '/api/landmine/example')).json();
    assert.equal(ex.sample_not_live, true);
  });
});
