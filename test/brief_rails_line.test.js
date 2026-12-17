// P8 8A: the paid brief carries a short "payment rails now" line; price stays $0.02.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { railsNowLine, getRailsNowLine, buildRails } from '../rails.js';
import { BRIEF_QUOTE } from '../upgrades.js';
import { withCategory } from '../catalog.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAYTO = '0xB4527dccaC81eB73d4988A51a4cb1FBBF2C3CaBd';

test('rails line names best rail, fee and settle time', () => {
  const r = buildRails(100, { gas: { wei: 1e7, at: 'x' }, fee: { drops: 12, at: 'x' }, tick: { eth: 3000, xrp: 2, at: 'x' }, tempo: { wei: 1e6, at: 'x' }, arc: { wei: 1e9, at: 'x' } });
  const line = railsNowLine(r);
  assert.equal(line.status, 'ok');
  assert.equal(line.bestRail, r.recommended.rail);
  const best = r.rails.find(x => x.rail === r.recommended.rail);
  assert.equal(line.feeUsd, best.feeUsd);
  assert.equal(line.settleTime, best.settlement);
  assert.match(line.line, /Payment rails now/);
  assert.equal(railsNowLine({ error: 'down' }).status, 'unavailable');
  assert.equal(railsNowLine(null).status, 'unavailable');
});

test('rails line never throws or hangs when the rails read fails or stalls', async () => {
  assert.equal((await getRailsNowLine({ getRails: async () => { throw new Error('x'); } })).status, 'unavailable');
  const slow = await getRailsNowLine({ getRails: () => new Promise(() => {}), waitMs: 50 });
  assert.equal(slow.status, 'unavailable');
});

test('brief quote mentions the rails line, stays $0.02 and within 500 chars', () => {
  assert.match(BRIEF_QUOTE, /payment rails now line/);
  assert.match(BRIEF_QUOTE, /\$0\.02 USDC/);
  assert.ok(withCategory('/api/brief', BRIEF_QUOTE).length <= 500);
});

test('paid GET /api/brief includes paymentRailsNow; daily bundle does not', async (t) => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const port = 49800 + Math.floor(Math.random() * 150);
  const srv = spawn(process.execPath, ['--import', path.join(ROOT, 'test', 'helpers', 'facilitator_ok.mjs'), '--import', path.join(ROOT, 'test', 'helpers', 'brief_rails_hook.mjs'), 'server.js'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, PORT: String(port), GW8_TEST_HOOKS: '1', BRIEF_PREWARM: 'off',
      GW8_SALES_FILE: path.join(mkdtempSync(path.join(tmpdir(), 'gw8-p8-')), 'sales-counts.json'),
      CDP_API_KEY_ID: 'organizations/test/apiKeys/test', CDP_API_KEY_SECRET: pem },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => srv.kill());
  await new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('server did not start')), 20000);
    srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } });
  });
  const base = `http://127.0.0.1:${port}`;
  const quote = await fetch(base + '/api/brief');
  assert.equal(quote.status, 402);
  assert.equal(quote.headers.get('x-402-amount-usdc'), '0.02');
  const pay = amount => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: 'exact', network: 'eip155:8453', asset: USDC, payTo: PAYTO, amount }, payload: { signature: '0xstub' } })).toString('base64');
  const paid = await fetch(base + '/api/brief', { headers: { 'PAYMENT-SIGNATURE': pay('20000') } });
  const body = await paid.json();
  assert.equal(paid.status, 200, JSON.stringify(body).slice(0, 300));
  assert.equal(body.signal.regime.score, 3);
  assert.ok(body.signal.paymentRailsNow, 'paymentRailsNow missing');
  assert.ok(['ok', 'unavailable'].includes(body.signal.paymentRailsNow.status));
  const daily = await fetch(base + '/api/daily', { headers: { 'PAYMENT-SIGNATURE': pay('25000') } });
  const dbody = await daily.json();
  assert.equal(daily.status, 200);
  assert.equal(dbody.signal.brief.paymentRailsNow, undefined);
  const teaser = await (await fetch(base + '/api/brief/teaser')).json();
  assert.equal(JSON.stringify(teaser).includes('paymentRailsNow'), false);
});
