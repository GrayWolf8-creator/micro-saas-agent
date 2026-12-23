// test/gatekeeper.test.js: OFFLINE tests for the Pre-Trade Gatekeeper v1 bundle. No network: sources are injected.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  getGatekeeper, composeGatekeeper, validGatekeeperInput, gatekeeperExampleBody, liquidityBand,
  GATEKEEPER_PRICE_USD, GATEKEEPER_BLURB, GATEKEEPER_SERVICE_NAME,
} from '../lib/gatekeeper.js';
import { getTokenBrief, _resetBriefCache } from '../products.js';
import { evaluateLandmine, _resetLandmineCache } from '../lib/landmine.js';
import { buildRails } from '../rails.js';
import { withCategory, MAX_RESOURCE_DESCRIPTION, categoryOf } from '../catalog.js';
import { normalizeRoute } from '../stats.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADDR = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ONDO = '0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3';
const NOW = Date.parse('2026-12-23T22:00:00.000Z');
const OLD = NOW - 30 * 86400000;

const evm = (over = {}) => ({ is_honeypot: '0', buy_tax: '0', sell_tax: '0', is_open_source: '1', is_proxy: '0', is_in_dex: '1', trust_list: '1', creator_percent: '0', token_name: 'Zebec Network', token_symbol: 'ZBCN', holder_count: '10', holders: [{ percent: '0.01', is_locked: 0, is_contract: 0 }], ...over });
const pair = (over = {}) => ({ liquidity: { usd: 2_000_000 }, priceUsd: '1', priceChange: { h24: 0.1 }, volume: { h24: 250000 }, fdv: 9_000_000, pairCreatedAt: OLD, url: 'https://dexscreener.com/base/pair', baseToken: { symbol: 'ZBCN' }, ...over });
const mockFetch = (addr, token, pairs) => async (url) => {
  const u = String(url);
  if (u.includes('goplus')) return token === null ? { code: 1, result: {} } : { code: 1, result: { [addr.toLowerCase()]: token, [addr]: token } };
  if (u.includes('dexscreener')) return pairs;
  throw new Error('unexpected ' + u);
};
const briefWith = (token, pairs, addr = ADDR) => (chain, address, opts) => getTokenBrief(chain, address, { ...opts, fetchJson: mockFetch(addr, token, pairs), now: NOW, fresh: true });
const briefDown = async () => ({ error: 'upstream data unavailable, retry shortly', http: 503 });
const briefHang = () => new Promise(() => {});

function cleanFeeds(overrides = {}) {
  return {
    kraken: { ok: true, data: { result: { HBAR: { altname: 'HBAR', status: 'enabled' }, ONDO: { altname: 'ONDO', status: 'enabled' }, ZBCN: { altname: 'ZBCN', status: 'enabled' } } } },
    coinbase: { ok: true, data: [{ id: 'ONDO', status: 'online' }, { id: 'HBAR', status: 'online' }, { id: 'UNI', status: 'online' }, { id: 'ZBCN', status: 'online' }] },
    binance: { ok: true, data: { data: { catalogs: [{ articles: [{ title: 'Notice of Removal of Spot Trading Pairs - 2026-12-10', releaseDate: NOW - 13 * 86400000 }] }] } } },
    hacks: { ok: true, data: [] },
    snapshot: { ok: true, data: { data: { proposals: [] } } },
    ...overrides,
  };
}
const lmWith = (feeds = cleanFeeds(), now = NOW) => (symbol, o) => evaluateLandmine(symbol, { ...o, now, feeds });
const lmDown = async () => { throw new Error('landmine down'); };
const railsOk = async (amount) => buildRails(amount, {
  gas: { wei: 10_000_000, at: 'x' }, fee: { drops: 12, at: 'x' }, tick: { eth: 3000, xrp: 2, at: 'x' },
  tempo: { wei: 1_000_000, at: 'x' }, arc: { wei: 1_000_000, at: 'x' }
});
const railsDown = async () => { throw new Error('down'); };

const run = (input, deps) => { _resetBriefCache(); _resetLandmineCache(); return getGatekeeper(input, { now: NOW, getRails: railsOk, ...deps }); };
const FULL = { symbol: 'ZBCN', chain: 'base', address: ADDR };

function assertContract(out) {
  assert.ok(['PASS', 'WARN', 'BLOCK'].includes(out.verdict), 'verdict enum');
  assert.equal(typeof out.safe_to_trade, 'boolean');
  assert.equal(out.safe_to_trade, out.verdict === 'PASS');
  assert.ok(Number.isInteger(out.risk_score) && out.risk_score >= 0 && out.risk_score <= 100, 'risk_score 0..100');
  assert.ok(Array.isArray(out.blocking_reasons) && Array.isArray(out.warnings) && Array.isArray(out.data_gaps));
  if (out.verdict === 'BLOCK') { assert.ok(out.blocking_reasons.length > 0); assert.ok(out.risk_score >= 80); }
  if (out.verdict === 'WARN') { assert.equal(out.blocking_reasons.length, 0); assert.ok(out.warnings.length > 0); assert.ok(out.risk_score >= 40 && out.risk_score <= 79); }
  if (out.verdict === 'PASS') { assert.equal(out.blocking_reasons.length, 0); assert.equal(out.warnings.length, 0); assert.ok(out.risk_score <= 39); }
  for (const k of ['contract_risk', 'liquidity', 'rails', 'landmine']) assert.ok(out.checks[k], k);
}

describe('Pre-Trade Gatekeeper engine (offline)', () => {
  test('price is $0.02; description fits the 500-char cap; service name <= 32 chars', () => {
    assert.equal(GATEKEEPER_PRICE_USD, '0.02');
    assert.ok(withCategory('/api/gatekeeper/ZBCN', GATEKEEPER_BLURB).length <= MAX_RESOURCE_DESCRIPTION);
    assert.ok(GATEKEEPER_SERVICE_NAME.length <= 32);
    assert.match(categoryOf('/api/gatekeeper/ZBCN'), /gatekeeper/i);
    assert.equal(categoryOf('/api/gatekeeper/example'), null);
  });

  test('PASS: clean contract, deep liquidity, landmine CLEAR', async () => {
    const out = await run(FULL, { getTokenBrief: briefWith(evm(), [pair()]), evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.verdict, 'PASS');
    assert.equal(out.safe_to_trade, true);
    assert.equal(out.checks.contract_risk.verdict, 'CLEAR');
    assert.equal(out.checks.contract_risk.honeypot, false);
    assert.equal(out.checks.liquidity.band, 'ok');
    assert.equal(out.checks.landmine.verdict, 'CLEAR');
    assert.equal(out.checks.rails.status, 'ok');
    assert.deepEqual(out.data_gaps, []);
    assert.equal(out.symbol_match, true);
  });

  test('BLOCK: honeypot / contract red flag', async () => {
    const out = await run(FULL, { getTokenBrief: briefWith(evm({ is_honeypot: '1' }), [pair()]), evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.verdict, 'BLOCK');
    assert.equal(out.safe_to_trade, false);
    assert.equal(out.checks.contract_risk.honeypot, true);
    assert.ok(out.blocking_reasons.some(r => r.check === 'contract_risk' && r.code === 'honeypot'));
  });

  test('BLOCK: liquidity under $10k; WARN: thin liquidity under $50k', async () => {
    const low = await run(FULL, { getTokenBrief: briefWith(evm(), [pair({ liquidity: { usd: 5000 } })]), evaluateLandmine: lmWith() });
    assertContract(low);
    assert.equal(low.verdict, 'BLOCK');
    assert.ok(low.blocking_reasons.some(r => r.check === 'liquidity' && r.code === 'low_liquidity'));
    const thin = await run(FULL, { getTokenBrief: briefWith(evm(), [pair({ liquidity: { usd: 25000 } })]), evaluateLandmine: lmWith() });
    assertContract(thin);
    assert.equal(thin.verdict, 'WARN');
    assert.ok(thin.warnings.some(r => r.check === 'liquidity' && r.code === 'thin_liquidity'));
    assert.deepEqual([liquidityBand(null), liquidityBand(9999), liquidityBand(20000), liquidityBand(50000)], ['UNKNOWN', 'low', 'thin', 'ok']);
  });

  test('BLOCK: imminent >=3% unlock cliff (ONDO 2027-01-18)', async () => {
    const out = await run({ symbol: 'ONDO', chain: 'ethereum', address: ONDO }, { getTokenBrief: briefWith(evm({ token_symbol: 'ONDO' }), [pair()], ONDO), evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.verdict, 'BLOCK');
    assert.ok(out.blocking_reasons.some(r => r.check === 'landmine' && r.code === 'unlock_cliff_45d'));
    assert.equal(out.checks.landmine.unlock_cliff.date, '2027-01-18');
    assert.equal(out.checks.landmine.unlock_cliff.pct_circ, 39.8);
  });

  test('BLOCK: exchange delisting (Coinbase delisted)', async () => {
    const feeds = cleanFeeds({ coinbase: { ok: true, data: [{ id: 'ZBCN', status: 'delisted' }] } });
    const out = await run(FULL, { getTokenBrief: briefWith(evm(), [pair()]), evaluateLandmine: lmWith(feeds) });
    assertContract(out);
    assert.equal(out.verdict, 'BLOCK');
    assert.ok(out.blocking_reasons.some(r => r.check === 'landmine' && /delist|withdrawal/.test(r.code)));
  });

  test('BLOCK: recent hack and active dilution vote', async () => {
    const hack = await run(FULL, { getTokenBrief: briefWith(evm(), [pair()]), evaluateLandmine: lmWith(cleanFeeds({ hacks: { ok: true, data: [{ name: 'Zebec', symbol: 'ZBCN', date: Math.floor(NOW / 1000) - 30 * 86400, amount: 4200000 }] } })) });
    assertContract(hack);
    assert.equal(hack.verdict, 'BLOCK');
    assert.ok(hack.blocking_reasons.some(r => r.code === 'recent_hack_180d'));
  });

  test('BLOCK: active Snapshot dilution vote (UNI)', async () => {
    const feeds = cleanFeeds({ snapshot: { ok: true, data: { data: { proposals: [{ id: 'prop1', title: 'Proposal to mint 50M UNI new supply for treasury', body: 'Increase emission schedule', state: 'active', end: Math.floor(NOW / 1000) + 86400 * 3, space: { id: 'uniswapgovernance.eth', name: 'Uniswap' } }] } } } });
    const out = await run({ symbol: 'UNI', chain: 'base', address: ADDR }, { getTokenBrief: briefWith(evm({ token_symbol: 'UNI' }), [pair()]), evaluateLandmine: lmWith(feeds, Date.parse('2026-12-01T00:00:00.000Z')) });
    assertContract(out);
    assert.equal(out.verdict, 'BLOCK');
    assert.ok(out.blocking_reasons.some(r => r.check === 'landmine' && r.code === 'active_dilution_vote'));
  });

  test('WARN: landmine WATCH (CC none_until expiring) with clean contract', async () => {
    const out = await run({ symbol: 'CC', chain: 'base', address: ADDR }, { getTokenBrief: briefWith(evm({ token_symbol: 'CC' }), [pair()]), evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.verdict, 'WARN');
    assert.equal(out.checks.landmine.verdict, 'WATCH');
  });

  test('fail-cautious: landmine live feeds time out -> never PASS, WARN with data gaps', async () => {
    const down = { ok: false, error: 'timeout' };
    const out = await run(FULL, { getTokenBrief: briefWith(evm(), [pair()]), evaluateLandmine: lmWith({ kraken: down, coinbase: down, binance: down, hacks: down, snapshot: down }) });
    assertContract(out);
    assert.notEqual(out.verdict, 'PASS');
    assert.equal(out.verdict, 'WARN');
    assert.equal(out.checks.landmine.verdict, 'UNKNOWN');
    assert.ok(out.data_gaps.length > 0);
  });

  test('fail-cautious: uncovered unlock schedule (UNKNOWN) never PASS', async () => {
    const out = await run({ symbol: 'ZZZUNKNOWN', chain: 'base', address: ADDR }, { getTokenBrief: briefWith(evm({ token_symbol: 'ZZZUNKNOWN' }), [pair()]), evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.verdict, 'WARN');
    assert.ok(out.data_gaps.includes('landmine_unknown'));
  });

  test('fail-cautious: token brief down -> contract and liquidity unavailable, WARN not PASS, landmine still reported', async () => {
    const out = await run(FULL, { getTokenBrief: briefDown, evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.verdict, 'WARN');
    assert.equal(out.checks.contract_risk.status, 'UNAVAILABLE');
    assert.equal(out.checks.liquidity.status, 'UNAVAILABLE');
    assert.equal(out.checks.landmine.verdict, 'CLEAR');
    assert.ok(out.data_gaps.includes('contract_risk_unavailable'));
  });

  test('fail-cautious: token brief hangs -> capped wait, WARN, no hang', async () => {
    const t0 = Date.now();
    const out = await run(FULL, { getTokenBrief: briefHang, evaluateLandmine: lmWith(), waitMs: { brief: 150 } });
    assert.ok(Date.now() - t0 < 3000);
    assertContract(out);
    assert.equal(out.verdict, 'WARN');
    assert.ok(out.data_gaps.includes('contract_risk_timeout'));
  });

  test('fail-cautious: landmine hangs while contract is a honeypot -> still BLOCK', async () => {
    const out = await run(FULL, { getTokenBrief: briefWith(evm({ is_honeypot: '1' }), [pair()]), evaluateLandmine: () => new Promise(() => {}), waitMs: { landmine: 150 } });
    assertContract(out);
    assert.equal(out.verdict, 'BLOCK');
    assert.ok(out.data_gaps.includes('landmine_timeout'));
  });

  test('fail-cautious: no chain/address -> contract and liquidity not requested, WARN at best', async () => {
    const out = await run({ symbol: 'ZBCN' }, { getTokenBrief: async () => { throw new Error('must not be called'); }, evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.verdict, 'WARN');
    assert.equal(out.checks.contract_risk.status, 'NOT_REQUESTED');
    assert.ok(out.data_gaps.includes('contract_risk_not_requested'));
    assert.ok(out.data_gaps.includes('liquidity_not_requested'));
  });

  test('missing liquidity value stays unknown and never PASS', async () => {
    const out = await run(FULL, { getTokenBrief: briefWith(evm(), [pair({ liquidity: undefined })]), evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.checks.liquidity.liquidityUsd, null);
    assert.notEqual(out.verdict, 'PASS');
  });

  test('rails down: informational only, PASS still possible, gap noted', async () => {
    const out = await run(FULL, { getTokenBrief: briefWith(evm(), [pair()]), evaluateLandmine: lmWith(), getRails: railsDown });
    assertContract(out);
    assert.equal(out.checks.rails.status, 'unavailable');
    assert.equal(out.verdict, 'PASS');
    assert.ok(out.data_gaps.includes('rails_unavailable'));
    assert.ok(out.notes.some(n => n.code === 'rails_unavailable'));
  });

  test('rails slow: capped wait', async () => {
    const t0 = Date.now();
    const out = await run(FULL, { getTokenBrief: briefWith(evm(), [pair()]), evaluateLandmine: lmWith(), getRails: () => new Promise(() => {}), waitMs: { rails: 100 } });
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(out.checks.rails.status, 'unavailable');
  });

  test('symbol mismatch between contract ticker and requested symbol -> WARN', async () => {
    const out = await run({ symbol: 'ZBCN', chain: 'base', address: ADDR }, { getTokenBrief: briefWith(evm({ token_symbol: 'USDC' }), [pair()]), evaluateLandmine: lmWith() });
    assertContract(out);
    assert.equal(out.verdict, 'WARN');
    assert.equal(out.symbol_match, false);
    assert.ok(out.warnings.some(w => w.code === 'symbol_mismatch'));
  });

  test('every critical source dead -> 503 error (not settled, no charge)', async () => {
    const a = await run(FULL, { getTokenBrief: briefDown, evaluateLandmine: lmDown });
    assert.equal(a.http, 503);
    const b = await run({ symbol: 'ZBCN' }, { evaluateLandmine: lmDown });
    assert.equal(b.http, 503);
  });

  test('bad input rejected before any lookup; ?amount= honored', async () => {
    let called = 0;
    const spy = async () => { called++; return {}; };
    assert.ok(validGatekeeperInput({ symbol: 'bad sym!' }).error);
    assert.ok(validGatekeeperInput({ symbol: 'ZBCN', chain: 'base' }).error);
    assert.ok(validGatekeeperInput({ symbol: 'ZBCN', chain: 'nope', address: ADDR }).error);
    assert.ok(validGatekeeperInput({ symbol: 'ZBCN', amount: '-1' }).error);
    assert.equal((await getGatekeeper({ symbol: 'ZBCN', chain: 'base' }, { getTokenBrief: spy, evaluateLandmine: spy })).http, 400);
    assert.equal(called, 0);
    let seen = null;
    const out = await run({ ...FULL, amount: '25' }, { getTokenBrief: briefWith(evm(), [pair()]), evaluateLandmine: lmWith(), getRails: async a => { seen = a; return railsOk(a); } });
    assert.equal(seen, 25);
    assert.equal(out.checks.rails.amountUsd, 25);
  });

  test('free example is static, labeled sample_not_live, and shows the full contract', () => {
    const ex = gatekeeperExampleBody();
    assert.equal(ex.sample_not_live, true);
    assert.equal(ex.paid_endpoint.price_usd, '0.02');
    assertContract(ex.signal);
    assert.equal(ex.signal.verdict, 'BLOCK');
    assert.deepEqual(gatekeeperExampleBody(), ex);
  });

  test('stats.js normalizes gatekeeper routes', () => {
    assert.equal(normalizeRoute('GET', '/api/gatekeeper/ONDO'), 'GET /api/gatekeeper/:symbol');
    assert.equal(normalizeRoute('GET', '/api/gatekeeper/example'), 'GET /api/gatekeeper/example');
  });
});

describe('Gatekeeper HTTP routes, PAYMENT-REQUIRED header budget, and discovery', () => {
  test('402 at $0.02, header < 8,190 B on every paid route, free example, 400 on bad paid input, discovery', async (t) => {
    const PORT = 42000 + Math.floor(Math.random() * 700);
    const BASE = 'http://127.0.0.1:' + PORT;
    const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, PORT: String(PORT), NODE_ENV: 'test', BRIEF_PREWARM: 'off', GOV_PREWARM: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => srv.kill());
    await new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('server did not start')), 20000); srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } }); });

    const lineBytes = h => Buffer.byteLength('PAYMENT-REQUIRED: ' + h + '\r\n');
    const r = await fetch(BASE + '/api/gatekeeper/ONDO?chain=ethereum&address=' + ONDO);
    assert.equal(r.status, 402);
    const pr = r.headers.get('payment-required');
    assert.ok(pr, 'PAYMENT-REQUIRED header present');
    const gkBytes = lineBytes(pr);
    assert.ok(gkBytes < 8190, 'gatekeeper header line ' + gkBytes + ' bytes');
    const ch = JSON.parse(Buffer.from(pr, 'base64').toString());
    assert.equal(ch.accepts[0].amount, '20000');
    assert.ok(ch.resource.description.length <= 500);
    const body = await r.json();
    assert.equal(body.freeExample.sample_not_live, true);

    const ex = await fetch(BASE + '/api/gatekeeper/example');
    assert.equal(ex.status, 200);
    const exj = await ex.json();
    assert.equal(exj.sample_not_live, true);
    assertContract(exj.signal);

    assert.equal((await fetch(BASE + '/api/gatekeeper/bad!sym')).status, 402);
    assert.equal((await fetch(BASE + '/api/gatekeeper/bad!sym', { headers: { 'payment-signature': 'e30=' } })).status, 400);
    assert.equal((await fetch(BASE + '/api/gatekeeper/ONDO?chain=ethereum', { headers: { 'payment-signature': 'e30=' } })).status, 400);
    assert.equal((await fetch(BASE + '/api/gatekeeper/ONDO?amount=-1', { headers: { 'payment-signature': 'e30=' } })).status, 400);

    // Every paid route's header stays under the aiohttp 8,190-byte default limit.
    const doc = await (await fetch(BASE + '/openapi.json')).json();
    const sizes = {};
    let paid = 0;
    for (const [p, ops] of Object.entries(doc.paths)) {
      for (const [m, op] of Object.entries(ops)) {
        if (!op['x-payment-info']) continue;
        const c = p.replace('{symbol}', p.includes('gatekeeper') ? 'ONDO' : 'BTC').replace('{chain}', 'base').replace('{address}', ADDR).replace('{id}', 'x').replace(/\{[^}]+\}/g, 'x');
        const x = await fetch(BASE + c, { method: m.toUpperCase(), ...(m === 'post' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}) });
        if (x.status !== 402) continue;
        paid++;
        sizes[m.toUpperCase() + ' ' + p] = lineBytes(x.headers.get('payment-required'));
        assert.ok(sizes[m.toUpperCase() + ' ' + p] < 8190, p + ' ' + sizes[m.toUpperCase() + ' ' + p]);
      }
    }
    const sorted = Object.entries(sizes).sort((a, b) => b[1] - a[1]);
    console.log('GATEKEEPER_HEADER_BYTES', gkBytes, 'PAID_CHECKED', paid, 'LARGEST', JSON.stringify(sorted.slice(0, 5)));

    const [home, x402, card, llms, agents, pay] = await Promise.all([
      fetch(BASE + '/').then(r => r.json()),
      fetch(BASE + '/.well-known/x402').then(r => r.json()),
      fetch(BASE + '/.well-known/agent.json').then(r => r.json()),
      fetch(BASE + '/llms.txt').then(r => r.text()),
      fetch(BASE + '/agents.md').then(r => r.text()),
      fetch(BASE + '/pay.html').then(r => r.text()),
    ]);
    assert.ok(home.tiers.research.paid.some(p => p.path === '/api/gatekeeper/{symbol}' && p.priceUsd === '0.02'));
    assert.equal(x402.gatekeeper.priceUsd, '0.02');
    assert.equal(x402.gatekeeper.freeExample, '/api/gatekeeper/example');
    assert.ok(x402.endpoints.some(e => e.path === '/api/gatekeeper/{symbol}' && e.priceUsd === '0.02'));
    assert.ok(doc.paths['/api/gatekeeper/{symbol}']);
    assert.ok(card.skills.some(s => s.name === 'Pre-trade gatekeeper'));
    for (const text of [llms, agents, pay]) assert.match(text, /\/api\/gatekeeper\/(\{symbol\}|ONDO)/);
    // Existing landmine discovery is untouched.
    assert.equal(x402.landmine.priceUsd, '0.01');
    assert.ok(doc.paths['/api/landmine/{symbol}']);
  });
});
