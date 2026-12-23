// test/landmine.test.js — 100% offline unit & HTTP integration tests for Crypto Landmine v1 + Phase 2 alerts.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  evaluateLandmine, getLandmineCalendar, validLandmineSymbol, validCalendarDays,
  landmineExampleBody, loadCuratedUnlocks, _resetLandmineCache,
  LANDMINE_PRICE_USD, LANDMINE_CALENDAR_PRICE_USD,
  LANDMINE_BLURB, LANDMINE_CALENDAR_BLURB, LANDMINE_SERVICE_NAME, LANDMINE_CALENDAR_SERVICE_NAME
} from '../lib/landmine.js';
import { withCategory, MAX_RESOURCE_DESCRIPTION } from '../catalog.js';
import { normalizeRoute } from '../stats.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NOW = Date.parse('2026-12-23T22:00:00.000Z');
const NOW_SEC = Math.floor(NOW / 1000);

function cleanFeeds(overrides = {}) {
  return {
    kraken: { ok: true, data: { result: { HBAR: { altname: 'HBAR', status: 'enabled' }, ONDO: { altname: 'ONDO', status: 'enabled' }, ZBCN: { altname: 'ZBCN', status: 'enabled' } } } },
    coinbase: { ok: true, data: [{ id: 'ONDO', status: 'online' }, { id: 'HBAR', status: 'online' }, { id: 'UNI', status: 'online' }] },
    binance: { ok: true, data: { data: { catalogs: [{ articles: [{ title: 'Notice of Removal of Spot Trading Pairs - 2026-12-10', releaseDate: NOW - 13 * 86400000 }] }] } } },
    hacks: { ok: true, data: [] },
    snapshot: { ok: true, data: { data: { proposals: [] } } },
    ...overrides,
  };
}

describe('Crypto Landmine v1 engine (offline)', () => {
  test('catalog descriptions stay within CDP 500-char cap and service names <= 32 chars', () => {
    const d1 = withCategory('/api/landmine/ONDO', LANDMINE_BLURB);
    const d2 = withCategory('/api/landmine/calendar', LANDMINE_CALENDAR_BLURB);
    assert.ok(d1.length <= MAX_RESOURCE_DESCRIPTION, `verdict desc too long: ${d1.length}`);
    assert.ok(d2.length <= MAX_RESOURCE_DESCRIPTION, `calendar desc too long: ${d2.length}`);
    assert.ok(LANDMINE_SERVICE_NAME.length <= 32);
    assert.ok(LANDMINE_CALENDAR_SERVICE_NAME.length <= 32);
  });

  test('ONDO & HBAR return LANDMINE on >=3% curated cliff within 45 days', async () => {
    _resetLandmineCache();
    const ondo = await evaluateLandmine('ONDO', { now: NOW, feeds: cleanFeeds() });
    assert.equal(ondo.verdict, 'LANDMINE');
    assert.ok(ondo.reasons.some(r => r.code === 'unlock_cliff_45d'));
    assert.equal(ondo.checks.unlocks.next_cliff.date, '2027-01-18');
    assert.equal(ondo.checks.unlocks.next_cliff.pct_circ, 39.8);
    assert.equal(ondo.checks.float_overhang.float_status, 'WATCH');
    assert.equal(ondo.checks.float_overhang.float_pct, 48.7);
    assert.equal(ondo.checks.float_overhang.fdv_to_mcap, 2.05);

    const hbar = await evaluateLandmine('HBAR', { now: NOW, feeds: cleanFeeds() });
    assert.equal(hbar.verdict, 'LANDMINE');
    assert.ok(hbar.reasons.some(r => r.code === 'unlock_cliff_45d'));
    assert.equal(hbar.checks.unlocks.next_cliff.days_until, 8);
  });

  test('ZBCN & FLR return CLEAR when verified_no_cliff and all live feeds are clean', async () => {
    _resetLandmineCache();
    const zbcn = await evaluateLandmine('ZBCN', { now: NOW, feeds: cleanFeeds() });
    assert.equal(zbcn.verdict, 'CLEAR');
    assert.equal(zbcn.checks.unlocks.status, 'CLEAR');
    assert.equal(zbcn.checks.float_overhang.float_status, 'UNKNOWN'); // absent curated supply stays UNKNOWN, no CoinGecko resale
    assert.equal(zbcn.reasons.length, 0);

    const flr = await evaluateLandmine('FLR', { now: NOW, feeds: cleanFeeds() });
    assert.equal(flr.verdict, 'CLEAR');
  });

  test('CC with none_until expiring within 14 days returns WATCH; after expiry returns UNKNOWN', async () => {
    _resetLandmineCache();
    const ccWatch = await evaluateLandmine('CC', { now: NOW, feeds: cleanFeeds() });
    assert.equal(ccWatch.verdict, 'WATCH');
    assert.ok(ccWatch.reasons.some(r => r.code === 'unlock_none_until_expiring'));

    const afterExpiry = Date.parse('2027-01-05T00:00:00.000Z');
    const ccExpired = await evaluateLandmine('CC', { now: afterExpiry, feeds: cleanFeeds() });
    assert.equal(ccExpired.verdict, 'UNKNOWN');
    assert.ok(ccExpired.unknowns.includes('unlock_none_until_expired'));
  });

  test('uncovered symbol returns UNKNOWN and NEVER defaults to CLEAR', async () => {
    _resetLandmineCache();
    const res = await evaluateLandmine('UNKNOWNCOIN', { now: NOW, feeds: cleanFeeds() });
    assert.equal(res.verdict, 'UNKNOWN');
    assert.equal(res.checks.unlocks.coverage, 'uncovered');
    assert.ok(res.unknowns.includes('unlock_schedule_uncovered'));
  });

  test('exchange delistings (Kraken withdrawal_only, Coinbase delisted, Binance catalog 161) return LANDMINE', async () => {
    _resetLandmineCache();
    const k = await evaluateLandmine('ANSEM', {
      now: NOW,
      feeds: cleanFeeds({ kraken: { ok: true, data: { result: { ANSEM: { altname: 'ANSEM', status: 'withdrawal_only' } } } } }),
    });
    assert.equal(k.verdict, 'LANDMINE');
    assert.ok(k.reasons.some(r => r.code === 'exchange_withdrawal_only'));

    const cb = await evaluateLandmine('DELISTEDX', {
      now: NOW,
      feeds: cleanFeeds({ coinbase: { ok: true, data: [{ id: 'DELISTEDX', status: 'delisted' }] } }),
    });
    assert.equal(cb.verdict, 'LANDMINE');
    assert.ok(cb.reasons.some(r => r.code === 'exchange_delisting'));

    const bn = await evaluateLandmine('XYZ', {
      now: NOW,
      feeds: cleanFeeds({
        binance: {
          ok: true,
          data: { data: { catalogs: [{ articles: [{ title: 'Binance Will Delist XYZ, ABC on 2027-01-05', releaseDate: NOW - 2 * 86400000 }] }] } },
        },
      }),
    });
    assert.equal(bn.verdict, 'LANDMINE');
    assert.ok(bn.reasons.some(r => r.code === 'exchange_delisting'));

    // Short 2-char ticker guard: "CC" must not false-match "account"
    const noFalse = await evaluateLandmine('CC', {
      now: Date.parse('2026-12-01T00:00:00.000Z'),
      feeds: cleanFeeds({
        binance: {
          ok: true,
          data: { data: { catalogs: [{ articles: [{ title: 'Binance Will Delist Account Margin Pairs', releaseDate: NOW - 2 * 86400000 }] }] } },
        },
      }),
    });
    assert.equal(noFalse.checks.exchange_status.status, 'CLEAR');
  });

  test('recent DefiLlama hack (<=180d) returns LANDMINE; old hack (>180d) is CLEAR', async () => {
    _resetLandmineCache();
    const recent = await evaluateLandmine('ZBCN', {
      now: NOW,
      feeds: cleanFeeds({
        hacks: { ok: true, data: [{ name: 'Zebec', symbol: 'ZBCN', date: NOW_SEC - 30 * 86400, amount: 4200000, classification: 'Smart Contract' }] },
      }),
    });
    assert.equal(recent.verdict, 'LANDMINE');
    assert.ok(recent.reasons.some(r => r.code === 'recent_hack_180d'));

    const old = await evaluateLandmine('ZBCN', {
      now: NOW,
      feeds: cleanFeeds({
        hacks: { ok: true, data: [{ name: 'Zebec', symbol: 'ZBCN', date: NOW_SEC - 220 * 86400, amount: 4200000 }] },
      }),
    });
    assert.equal(old.verdict, 'CLEAR');
  });

  test('active Snapshot dilution vote triggers LANDMINE in primary space', async () => {
    _resetLandmineCache();
    const uni = await evaluateLandmine('UNI', {
      now: Date.parse('2026-12-01T00:00:00.000Z'),
      feeds: cleanFeeds({
        snapshot: {
          ok: true,
          data: {
            data: {
              proposals: [{
                id: 'prop1',
                title: 'Proposal to mint 50M UNI new supply for treasury',
                body: 'Increase emission schedule',
                state: 'active',
                end: NOW_SEC + 86400 * 3,
                space: { id: 'uniswapgovernance.eth', name: 'Uniswap' },
              }],
            },
          },
        },
      }),
    });
    assert.equal(uni.verdict, 'LANDMINE');
    assert.ok(uni.reasons.some(r => r.code === 'active_dilution_vote'));
  });

  test('graceful fallback to UNKNOWN when live feeds error', async () => {
    _resetLandmineCache();
    const res = await evaluateLandmine('ZBCN', {
      now: NOW,
      feeds: {
        kraken: { ok: false, error: 'timeout' },
        coinbase: { ok: false, error: 'timeout' },
        binance: { ok: false, error: 'HTTP 503' },
        hacks: { ok: false, error: 'timeout' },
        snapshot: { ok: false, error: 'timeout' },
      },
    });
    assert.equal(res.verdict, 'UNKNOWN');
    assert.ok(res.unknowns.includes('kraken_feed_unavailable'));
    assert.ok(res.unknowns.includes('hacks_feed_unavailable'));
    assert.ok(res.unknowns.includes('snapshot_feed_unavailable'));
  });

  test('optional GoPlus contract risk enrichment escalates AVOID -> LANDMINE and CAUTION -> WATCH', async () => {
    _resetLandmineCache();
    const addr = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
    const avoid = await evaluateLandmine('ZBCN', {
      now: NOW,
      feeds: cleanFeeds(),
      chain: 'base',
      address: addr,
      getVerdictFn: async () => ({ verdict: 'AVOID', score: 15 }),
    });
    assert.equal(avoid.verdict, 'LANDMINE');
    assert.ok(avoid.reasons.some(r => r.code === 'contract_risk_avoid'));

    const caution = await evaluateLandmine('ZBCN', {
      now: NOW,
      feeds: cleanFeeds(),
      chain: 'base',
      address: addr,
      getVerdictFn: async () => ({ verdict: 'CAUTION', score: 62 }),
    });
    assert.equal(caution.verdict, 'WATCH');
    assert.ok(caution.reasons.some(r => r.code === 'contract_risk_caution'));
  });

  test('calendar filters by days window and sorts soonest first', () => {
    const cal45 = getLandmineCalendar({ days: 45, now: NOW });
    assert.equal(cal45.window_days, 45);
    assert.deepEqual(cal45.cliffs.map(c => c.symbol), ['HBAR', 'ONDO']);
    assert.ok(cal45.expiring_none_until.length >= 3); // CC, UNI, XLM

    const cal180 = getLandmineCalendar({ days: 180, now: NOW });
    assert.deepEqual(cal180.cliffs.map(c => c.symbol), ['HBAR', 'ONDO', 'ALLO', 'PYTH']);

    assert.ok(validCalendarDays(0).error);
    assert.ok(validCalendarDays(400).error);
    assert.ok(validLandmineSymbol('bad/sym!').error);
  });

  test('stats.js normalizes landmine routes cleanly', () => {
    assert.equal(normalizeRoute('GET', '/api/landmine/ONDO'), 'GET /api/landmine/:symbol');
    assert.equal(normalizeRoute('GET', '/api/landmine/calendar'), 'GET /api/landmine/calendar');
    assert.equal(normalizeRoute('GET', '/api/landmine/example'), 'GET /api/landmine/example');
  });
});

describe('Phase 2 alerts.js landmine webhook filter (offline)', () => {
  test('subscribe, seed, verdict-flip trigger, cliff-45d trigger, dedupe, and isolation from WaveTrend', async (t) => {
    process.env.ALERTS_TEST_ALLOW_LOCAL = '1';
    const alerts = await import('../alerts.js?landmine_test=' + Date.now());
    alerts._resetForTest();

    const received = [];
    const hookSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        received.push({ headers: req.headers, body, json: JSON.parse(body) });
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise(r => hookSrv.listen(0, '127.0.0.1', r));
    t.after(() => hookSrv.close());
    const hookUrl = `http://127.0.0.1:${hookSrv.address().port}/hook`;

    // 1. Validate landmine subscription (with type alias & symbols)
    const v = await alerts.validateSubscribe({ webhookUrl: hookUrl, type: 'landmine', symbols: ['ONDO', 'HBAR/USD'] }, ['BTC', 'ETH']);
    assert.equal(v.ok, true);
    assert.equal(v.filter, 'landmine');
    assert.deepEqual(v.pairs, ['ONDO', 'HBAR']);

    const bad = await alerts.validateSubscribe({ webhookUrl: hookUrl, filter: 'landmine', symbols: ['BAD!SYM'] }, ['BTC']);
    assert.ok(bad.error);

    const sub = await alerts.createSubscription(v, '0xabc');
    assert.equal(sub.filter, 'landmine');
    assert.deepEqual(sub.symbols, ['ONDO', 'HBAR']);

    // Backward-compat: WaveTrend outer sub still works and ignores landmine events
    const wtV = await alerts.validateSubscribe({ webhookUrl: hookUrl, filter: 'outer', pairs: ['BTC'] }, ['BTC', 'ETH']);
    assert.equal(wtV.ok, true);
    await alerts.createSubscription(wtV, '0xdef');

    // 2. Seed run does NOT fire alerts
    const seedRes = await alerts.onLandmineRefresh([
      { symbol: 'ONDO', verdict: 'WATCH', next_cliff_days: 46, next_cliff_pct: 39.8, next_cliff_date: '2027-01-18', reasons: [], as_of_utc: '2026-12-22T00:00:00.000Z' },
      { symbol: 'HBAR', verdict: 'CLEAR', next_cliff_days: null, next_cliff_pct: null, reasons: [], as_of_utc: '2026-12-22T00:00:00.000Z' },
      { symbol: 'ZBCN', verdict: 'CLEAR', next_cliff_days: null, next_cliff_pct: null, reasons: [], as_of_utc: '2026-12-22T00:00:00.000Z' },
    ]);
    assert.equal(seedRes.seeded, true);
    assert.equal(received.length, 0);

    // 3. ONDO enters 45d cliff window & flips to LANDMINE; ZBCN flips to WATCH (not in sub.symbols -> filtered out)
    const r1 = await alerts.onLandmineRefresh([
      { symbol: 'ONDO', verdict: 'LANDMINE', next_cliff_days: 45, next_cliff_pct: 39.8, next_cliff_date: '2027-01-18', reasons: [{ code: 'unlock_cliff_45d' }], as_of_utc: '2026-12-23T00:00:00.000Z' },
      { symbol: 'HBAR', verdict: 'CLEAR', next_cliff_days: null, next_cliff_pct: null, reasons: [], as_of_utc: '2026-12-23T00:00:00.000Z' },
      { symbol: 'ZBCN', verdict: 'WATCH', next_cliff_days: null, next_cliff_pct: null, reasons: [], as_of_utc: '2026-12-23T00:00:00.000Z' },
    ]);
    assert.equal(r1.sent, 1);
    assert.equal(received.length, 1);
    assert.equal(received[0].json.type, 'landmine_alert');
    assert.equal(received[0].json.events.length, 1);
    assert.equal(received[0].json.events[0].symbol, 'ONDO');
    assert.ok(received[0].json.events[0].triggers.includes('verdict_change'));
    assert.ok(received[0].json.events[0].triggers.includes('cliff_45d_entered'));

    // Verify HMAC-SHA256 signature
    const sigHeader = received[0].headers['x-gw8-signature'];
    const m = /^t=(\d+),v1=([a-f0-9]+)$/.exec(sigHeader);
    assert.ok(m, 'valid signature header format');
    const expected = crypto.createHmac('sha256', sub.secret).update(`${m[1]}.${received[0].body}`).digest('hex');
    assert.equal(m[2], expected);

    // 4. Identical subsequent refresh is deduplicated (0 sends)
    const r2 = await alerts.onLandmineRefresh([
      { symbol: 'ONDO', verdict: 'LANDMINE', next_cliff_days: 45, next_cliff_pct: 39.8, next_cliff_date: '2027-01-18', reasons: [{ code: 'unlock_cliff_45d' }], as_of_utc: '2026-12-23T01:00:00.000Z' },
    ]);
    assert.equal(r2.sent, 0);
    assert.equal(received.length, 1);

    // 5. Status shows 299 alertsLeft
    const st = await alerts.getStatus(sub.subscriptionId);
    assert.equal(st.alertsLeft, 299);
    assert.deepEqual(st.symbols, ['ONDO', 'HBAR']);
  });
});

describe('Landmine HTTP routes, 402 headers (< 7,000 B), and discovery', () => {
  test('402 header sizes, free example P10 invariance, and discovery surfaces', async (t) => {
    const PORT = 49100 + Math.floor(Math.random() * 700);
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

    // Free example
    const exBefore = await (await fetch(BASE + '/api/landmine/example')).json();
    assert.equal(exBefore.sample_not_live, true);
    assert.equal(exBefore.signal.symbol, 'ONDO');
    assert.equal(exBefore.signal.verdict, 'LANDMINE');

    // Paid verdict route 402 + header size < 7,000 bytes
    const rVerdict = await fetch(BASE + '/api/landmine/ONDO');
    assert.equal(rVerdict.status, 402);
    const hVerdict = rVerdict.headers.get('payment-required');
    assert.ok(hVerdict, 'PAYMENT-REQUIRED header present on /api/landmine/ONDO');
    const verdictBytes = Buffer.byteLength('payment-required: ' + hVerdict + '\r\n');
    assert.ok(verdictBytes < 7000, `/api/landmine/ONDO header line too large: ${verdictBytes} bytes`);
    const bVerdict = await rVerdict.json();
    assert.equal(bVerdict.freeExample.sample_not_live, true);
    const decodedVerdict = JSON.parse(Buffer.from(hVerdict, 'base64').toString('utf8'));
    assert.equal(decodedVerdict.accepts[0].amount, '10000');
    assert.ok(decodedVerdict.resource.description.length <= 500);

    // Paid calendar route 402 + header size < 7,000 bytes
    const rCal = await fetch(BASE + '/api/landmine/calendar?days=45');
    assert.equal(rCal.status, 402);
    const hCal = rCal.headers.get('payment-required');
    assert.ok(hCal, 'PAYMENT-REQUIRED header present on /api/landmine/calendar');
    const calBytes = Buffer.byteLength('payment-required: ' + hCal + '\r\n');
    assert.ok(calBytes < 7000, `/api/landmine/calendar header line too large: ${calBytes} bytes`);
    const bCal = await rCal.json();
    assert.equal(bCal.freeExample.sample_not_live, true);
    const decodedCal = JSON.parse(Buffer.from(hCal, 'base64').toString('utf8'));
    assert.equal(decodedCal.accepts[0].amount, '5000');
    assert.ok(decodedCal.resource.description.length <= 500);

    // Alerts subscribe 402 header still < 7,000 bytes
    const rAlerts = await fetch(BASE + '/api/alerts/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(rAlerts.status, 402);
    const hAlerts = rAlerts.headers.get('payment-required');
    const alertsBytes = Buffer.byteLength('payment-required: ' + hAlerts + '\r\n');
    assert.ok(alertsBytes < 7000, `/api/alerts/subscribe header line too large: ${alertsBytes} bytes`);

    // Free example unchanged after 402 quotes (P10 immutability)
    const exAfter = await (await fetch(BASE + '/api/landmine/example')).json();
    assert.deepEqual(exAfter, exBefore);

    // Discovery surfaces
    const [home, x402, openapi, llms, agents, pay] = await Promise.all([
      fetch(BASE + '/').then(r => r.json()),
      fetch(BASE + '/.well-known/x402').then(r => r.json()),
      fetch(BASE + '/openapi.json').then(r => r.json()),
      fetch(BASE + '/llms.txt').then(r => r.text()),
      fetch(BASE + '/agents.md').then(r => r.text()),
      fetch(BASE + '/pay.html').then(r => r.text()),
    ]);
    assert.ok(home.tiers.research.paid.some(p => p.path === '/api/landmine/{symbol}'));
    assert.ok(home.tiers.research.paid.some(p => p.path === '/api/landmine/calendar'));
    assert.equal(x402.landmine.priceUsd, LANDMINE_PRICE_USD);
    assert.equal(x402.landmineCalendar.priceUsd, LANDMINE_CALENDAR_PRICE_USD);
    assert.ok(openapi.paths['/api/landmine/{symbol}']);
    assert.ok(openapi.paths['/api/landmine/calendar']);
    assert.match(llms, /\/api\/landmine\/\{symbol\}/);
    assert.match(agents, /\/api\/landmine\/\{symbol\}/);
    assert.match(pay, /\/api\/landmine\/ONDO/);
  });
});
