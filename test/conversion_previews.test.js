// Quote-to-paid conversion previews (staged offline Dec 28, 2026): free static examples for regime, honeypot-deep,
// fuel-surcharge and should-i-pay; example links in the 402 description; prices and header limits unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { normalizeRoute } from '../stats.js';
import { PREVIEW_PATHS } from '../previews.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const decode = h => JSON.parse(Buffer.from(h, 'base64').toString('utf8'));

async function start(t) {
  const PORT = 48200 + Math.floor(Math.random() * 300);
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
  return 'http://127.0.0.1:' + PORT;
}
const get = (base, p, opts = {}) => fetch(base + p, { ...opts, headers: { 'accept-encoding': 'identity', ...(opts.headers || {}) } });

const EXAMPLES = [
  [PREVIEW_PATHS.regime, 'GET /api/regime', '0.01', ['asOf', 'score', 'outOf', 'checks', 'disclaimer']],
  [PREVIEW_PATHS.deep, 'GET /api/honeypot-deep/{chain}/{address}', '0.03', ['verdict', 'score', 'reasons', 'unknowns', 'sources', 'freshness', 'deep']],
  [PREVIEW_PATHS.deepAlias, 'GET /api/honeypot-deep/{chain}/{address}', '0.03', ['verdict', 'score', 'reasons', 'unknowns', 'sources', 'freshness', 'deep']],
  [PREVIEW_PATHS.fuel, 'GET /api/truck/fuel-surcharge?padd=4&base=1.25&mpg=6', '0.005', ['padd', 'region', 'pricePerGallon', 'weekOverWeek', 'weekEnding', 'releaseDate', 'surchargePerMile', 'source']],
  [PREVIEW_PATHS.shouldIPay, 'POST /api/pay/should-i-pay', '0.02', ['engine', 'verdict', 'reasons', 'steps', 'spend', 'seller', 'decisionReceipt']],
];

test('free static examples: 200, labeled not live, cacheable, paid route and unchanged price named, schema keys present', async (t) => {
  const base = await start(t);
  for (const [p, route, price, keys] of EXAMPLES) {
    const r = await get(base, p);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get('payment-required'), null, p + ' must not ask for payment');
    assert.match(r.headers.get('cache-control') || '', /public/, p);
    const b = await r.json();
    assert.equal(b.free, true, p);
    assert.equal(b.example, true, p);
    assert.equal(b.live, false, p);
    assert.equal(b.paidRoute, route, p);
    assert.equal(b.paidPriceUsd, price, p);
    assert.ok(b.url.endsWith(p), p);
    for (const k of keys) assert.ok(Object.prototype.hasOwnProperty.call(b.signal, k), p + ' signal.' + k);
  }
  const sip = await (await get(base, PREVIEW_PATHS.shouldIPay)).json();
  assert.equal(sip.signal.decisionReceipt.signed, false, 'example receipt is unsigned');
  assert.equal(sip.signal.decisionReceipt.signature, null);
  const regime = await (await get(base, PREVIEW_PATHS.regime)).json();
  assert.deepEqual(Object.keys(regime.signal.checks), ['etfInflows', 'btcQuietSupport', 'altsNotFreefall', 'noGreedChase']);
  const deep = await (await get(base, PREVIEW_PATHS.deep)).json();
  assert.deepEqual(Object.keys(deep.signal.deep), ['holderConcentration', 'liquidity', 'privileges', 'tax', 'contractAge']);
});

test('example paths are counted as their own free routes, not as paid templates or other', () => {
  for (const p of Object.values(PREVIEW_PATHS)) assert.equal(normalizeRoute('GET', p), 'GET ' + p);
  assert.equal(normalizeRoute('GET', '/api/regime'), 'GET /api/regime');
  assert.equal(normalizeRoute('GET', '/api/honeypot-deep/base/' + TOKEN), 'GET /api/honeypot-deep/:chain/:address');
});

const QUOTES = [
  ['GET', '/api/regime', '10000', PREVIEW_PATHS.regime, 8190],
  ['GET', '/api/honeypot-deep/base/' + TOKEN, '30000', PREVIEW_PATHS.deep, 7000],
  ['GET', '/api/verdict-deep/base/' + TOKEN, '30000', PREVIEW_PATHS.deep, 7000],
  ['GET', '/api/truck/fuel-surcharge?padd=4&base=1.25&mpg=6', '5000', PREVIEW_PATHS.fuel, 7000],
  ['POST', '/api/pay/should-i-pay', '20000', PREVIEW_PATHS.shouldIPay, 8190],
  ['GET', '/api/pay/should-i-pay', '20000', PREVIEW_PATHS.shouldIPay, 8190],
  ['GET', '/api/verdict/base/' + TOKEN, '10000', '/api/verdict/example', 7000],
];

test('402 quotes: description links the free example, stays <= 500 chars, header stays under its limit, price unchanged, body carries freeExample', async (t) => {
  const base = await start(t);
  for (const [m, p, amount, ex, limit] of QUOTES) {
    const r = await get(base, p, { method: m, headers: m === 'POST' ? { 'content-type': 'application/json' } : {}, body: m === 'POST' ? '{}' : undefined });
    assert.equal(r.status, 402, m + ' ' + p);
    const h = r.headers.get('payment-required');
    const bytes = Buffer.byteLength(h);
    assert.ok(bytes < limit, m + ' ' + p + ' PAYMENT-REQUIRED ' + bytes + ' B >= ' + limit);
    assert.ok(bytes < 8190, m + ' ' + p);
    const ch = decode(h);
    assert.equal(ch.accepts[0].amount, amount, m + ' ' + p + ' price');
    assert.ok(ch.resource.description.length <= 500, m + ' ' + p + ' description ' + ch.resource.description.length);
    assert.ok(ch.resource.description.includes('Free example: GET ' + ex), m + ' ' + p + ' description lacks example link: ' + ch.resource.description);
    assert.ok(!ch.resource.description.endsWith('...'), m + ' ' + p + ' description was truncated');
    const body = await r.json();
    assert.ok(body.freeExample && String(body.freeExample.url).includes(ex), m + ' ' + p + ' body freeExample');
    assert.equal(body.freeExample.live, false);
  }
});

test('compact repeat quotes keep the example link, because compact keeps resource.description', async (t) => {
  const base = await start(t);
  const headers = { 'cf-connecting-ip': '203.0.113.77', 'user-agent': 'x402-monitor-probe/1.0' };
  let compactSeen = 0;
  for (let i = 0; i < 12; i++) {
    const r = await get(base, '/api/regime', { headers });
    assert.equal(r.status, 402);
    if (r.headers.get('x-gw8-quote') === 'compact') {
      compactSeen++;
      const ch = decode(r.headers.get('payment-required'));
      assert.ok(ch.resource.description.includes('Free example: GET /api/regime/example'));
      assert.equal(ch.accepts[0].amount, '10000');
    }
  }
  assert.ok(compactSeen > 0, 'expected at least one compact repeat quote for a monitor UA');
});

test('paid routes still answer 402 unpaid, and fuel-surcharge stays listed in discovery', async (t) => {
  const base = await start(t);
  for (const p of ['/agents.md', '/llms.txt']) {
    const text = await (await get(base, p)).text();
    assert.ok(text.includes('/api/truck/fuel-surcharge'), p + ' lists fuel-surcharge');
    for (const ex of [PREVIEW_PATHS.regime, PREVIEW_PATHS.deep, PREVIEW_PATHS.fuel, PREVIEW_PATHS.shouldIPay]) assert.ok(text.includes(ex), p + ' lists ' + ex);
  }
  const wk = await (await get(base, '/.well-known/x402')).text();
  assert.ok(wk.includes('/api/truck/fuel-surcharge'));
  const openapi = await (await get(base, '/openapi.json')).json();
  assert.ok(openapi.paths['/api/truck/fuel-surcharge'], 'fuel-surcharge in openapi');
  assert.equal(readFileSync(path.join(ROOT, 'prices.js'), 'utf8').includes("FUEL_SURCHARGE_PRICE_USD = '0.005'"), true);
});
