// N1 "Verified answer" offline prototype: paid answers on rails, rails/route and verdict carry a top-level
// "verification" block; signal and receipt hashes stay the same; PAYMENT-REQUIRED is unchanged; other routes untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { verifiedRouteKey, buildVerification, withVerification } from '../verified_answer.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PAYTO = '0xB4527dccaC81eB73d4988A51a4cb1FBBF2C3CaBd';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const sha = s => createHash('sha256').update(s).digest('hex');

test('route matching covers only the three N1 routes', () => {
  assert.equal(verifiedRouteKey('GET', '/api/rails'), 'GET /api/rails');
  assert.equal(verifiedRouteKey('GET', '/api/rails/route'), 'GET /api/rails/route');
  assert.equal(verifiedRouteKey('GET', '/api/verdict/base/0xabc'), 'GET /api/verdict/:chain/:address');
  assert.equal(verifiedRouteKey('GET', '/api/verdict/example'), null);
  assert.equal(verifiedRouteKey('GET', '/api/honeypot/base/0xabc'), null);
  assert.equal(verifiedRouteKey('GET', '/api/regime'), null);
});

test('verification reads source URLs and source times from each route signal', () => {
  const rails = buildVerification('GET /api/rails', { rails: [
    { rail: 'base-usdc', status: 'live', dataAt: '2026-12-23T18:00:05.000Z', source: 'https://mainnet.base.org eth_gasPrice x Kraken ETH/USD' },
    { rail: 'xrpl-rlusd-xrp', status: 'live', dataAt: '2026-12-23T18:00:04.000Z', source: 'https://xrplcluster.com fee x Kraken XRP/USD' },
    { rail: 'tempo', status: 'unavailable', source: 'https://rpc.tempo.xyz' },
    { rail: 'card', status: 'static-estimate', dataAt: null, source: 'static published reference rate' }
  ], cached: true });
  assert.deepEqual(rails.sources, ['https://mainnet.base.org', 'https://xrplcluster.com', 'https://rpc.tempo.xyz', 'https://api.kraken.com/0/public/Ticker?pair=ETHUSD,XRPUSD', 'static published card reference rate (see signal.rails card source); not live']);
  assert.equal(rails.sourceTime, '2026-12-23T18:00:04.000Z');
  assert.equal(rails.lastVerifiedAt, rails.sourceTime);
  assert.equal(rails.cached, true);
  const route = buildVerification('GET /api/rails/route', { sources: ['https://facilitator.payai.network/supported'], probedAt: '2026-12-23T18:00:00.000Z', cached: false });
  assert.deepEqual(route.sources, ['https://facilitator.payai.network/supported']);
  assert.equal(route.sourceTime, '2026-12-23T18:00:00.000Z');
  const verdict = buildVerification('GET /api/verdict/:chain/:address', { sources: [{ name: 'goplus', url: 'https://api.gopluslabs.io/x' }], freshness: { checkedAt: '2026-12-23T17:55:00.000Z', cached: true } }, { signed: true, alg: 'Ed25519', id: 'rcpt_1' });
  assert.deepEqual(verdict.sources, ['https://api.gopluslabs.io/x']);
  assert.equal(verdict.sourceTime, '2026-12-23T17:55:00.000Z');
  assert.equal(verdict.receipt.signed, true);
  assert.equal(verdict.receipt.id, 'rcpt_1');
  const body = { signal: { a: 1 } };
  assert.equal(withVerification({ method: 'GET', path: '/api/regime' }, body), body);
});

test('paid answers: verification on the three routes, hashes intact, 402 header unchanged, quote extras in body', async (t) => {
  const pem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const port = 49800 + Math.floor(Math.random() * 150);
  const srv = spawn(process.execPath, ['--import', path.join(ROOT, 'test', 'helpers', 'facilitator_ok.mjs'), 'server.js'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, PORT: String(port), GW8_TEST_HOOKS: '1', GW8_SALES_FILE: path.join(mkdtempSync(path.join(tmpdir(), 'gw8-n1-')), 'sales-counts.json'),
      CDP_API_KEY_ID: 'organizations/test/apiKeys/test', CDP_API_KEY_SECRET: pem },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let err = '';
  srv.stderr.on('data', d => { err += d; });
  t.after(() => srv.kill());
  await new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('server did not start ' + err.slice(0, 500))), 20000);
    srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } });
  });
  const base = 'http://127.0.0.1:' + port;
  let n = 0;
  const paidGet = async (p) => {
    const q = await fetch(base + p);
    assert.equal(q.status, 402, p);
    const hdr = q.headers.get('payment-required');
    const quote = await q.json();
    const amount = JSON.parse(Buffer.from(hdr, 'base64').toString('utf8')).accepts[0].amount;
    const payload = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: 'exact', network: 'eip155:8453', asset: USDC, payTo: PAYTO, amount }, payload: { signature: '0xstub' + (++n) } })).toString('base64');
    const r = await fetch(base + p, { headers: { 'PAYMENT-SIGNATURE': payload } });
    const text = await r.text();
    return { hdr, quote, status: r.status, text, body: JSON.parse(text), receiptHeader: r.headers.get('x-gw8-receipt') };
  };
  for (const [p, key] of [['/api/rails?amount=100', 'GET /api/rails'], ['/api/rails/route?chain=base&amount=1', 'GET /api/rails/route'], ['/api/verdict/base/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'GET /api/verdict/:chain/:address']]) {
    const x = await paidGet(p);
    assert.equal(x.status, 200, p + ' ' + x.text.slice(0, 300));
    const v = x.body.verification;
    assert.ok(v, p + ' missing verification');
    assert.equal(v.route, key);
    assert.ok(Array.isArray(v.sources) && v.sources.length > 0 && v.sources.some(s => /^https:\/\//.test(s)), p + ' sources');
    assert.ok(!Number.isNaN(Date.parse(v.sourceTime)), p + ' sourceTime');
    assert.equal(v.lastVerifiedAt, v.sourceTime);
    assert.equal(v.receipt.id, x.body.receipt.id);
    assert.equal(v.receipt.signed, x.body.receipt.signed);
    assert.equal(x.body.receipt.response_sha256, sha(JSON.stringify(x.body.signal)), p + ' signal hash');
    assert.equal('verification' in x.body.signal, false, p + ' signal must not change');
    if (x.receiptHeader) {
      const h = JSON.parse(Buffer.from(x.receiptHeader, 'base64url').toString('utf8'));
      assert.equal(h.bodySha256, sha(x.text), p + ' header body hash');
    }
    assert.ok(Buffer.byteLength(x.hdr) + 'PAYMENT-REQUIRED: '.length + 2 < 8000, p + ' header size');
    assert.match(x.quote.gw8.useWhen, /^Use when /);
    assert.ok(Array.isArray(x.quote.gw8.errors) && x.quote.gw8.errors.some(e => e.status === 402) && x.quote.gw8.errors.some(e => e.status === 503));
  }
  const other = await paidGet('/api/regime');
  assert.equal(other.status, 200, other.text.slice(0, 300));
  assert.equal('verification' in other.body, false);
  assert.equal('useWhen' in other.quote.gw8, false);
  assert.equal('errors' in other.quote.gw8, false);
});
