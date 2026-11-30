// Free teaser and free sample must not hand out the paid brief.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { shapeBriefTeaser, teaserFromBrief, FREE_TEASER_SUMMARY, FREE_SAMPLE_SUMMARY, FREE_TEASER_TOOL, FREE_SAMPLE_TOOL } from '../upgrades.js';
import { delayedBtcSample, sampleFromWaveTrend, PAID_BRIEF } from '../Signal.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const COIN_NAMES = ['ETH', 'SOL', 'LINK', 'XRP', 'AAVE', 'DOGE'];

function assertNoCoinNames(value, extra = []) {
  const blob = JSON.stringify(value);
  for (const name of [...COIN_NAMES, ...extra]) assert.equal(blob.includes(name), false, name);
}

test('delayed sample is BTC from the previous 4h bar and has no dot count', () => {
  assert.equal(PAID_BRIEF.priceUsd, '0.02');
  assert.equal(PAID_BRIEF.path, '/api/brief');
  const wt = {
    bandDots: [{ name: 'ETH' }, { name: 'SOL' }, { name: 'LINK' }, { name: 'XRP' }],
    core: [
      { name: 'ETH', barOpen: '2026-11-19T16:00:00.000Z', wt1: 11, wt2: 9, prevWt1: 4, prevWt2: 3 },
      { name: 'BTC', barOpen: '2026-11-19T16:00:00.000Z', wt1: -10.1, wt2: -8.2, prevWt1: -22.5, prevWt2: -20.1, close: 90123 },
      { name: 'SOL', barOpen: '2026-11-19T16:00:00.000Z', wt1: 2, wt2: 1, prevWt1: -40, prevWt2: -38 },
      { name: 'LINK', barOpen: '2026-11-19T16:00:00.000Z', wt1: -60, wt2: -58, prevWt1: -61, prevWt2: -59 },
      { name: 'XRP', barOpen: '2026-11-19T16:00:00.000Z', wt1: 15, wt2: 14, prevWt1: 12, prevWt2: 11 }
    ]
  };
  const sample = sampleFromWaveTrend(wt);
  assert.equal(sample.delayed, true);
  assert.equal(sample.coin, 'BTC');
  assert.equal(sample.wt1, -22.5);
  assert.equal(sample.wt2, -20.1);
  assert.equal(sample.bar, '2026-11-19T12:00:00.000Z');
  assert.equal(sample.asOf, '2026-11-19T16:00:00.000Z');
  assert.equal(sample.paid.path, '/api/brief');
  assert.equal(sample.paid.priceUsd, '0.02');
  assert.equal(sample.bandDotCount, undefined);
  assert.equal(sample.wavetrend, undefined);
  assert.equal(sample.stage1, undefined);
  assert.deepEqual(Object.keys(sample).sort(), ['asOf', 'bar', 'coin', 'delayed', 'disclaimer', 'free', 'paid', 'sample', 'wt1', 'wt2']);
  const blob = JSON.stringify(sample);
  assertNoCoinNames(sample);
  assert.equal(blob.includes('-10.1'), false);
  assert.equal(blob.includes('90123'), false);
  assert.doesNotMatch(blob, /bandDot|dotCount|dots|core/);
  assert.equal(delayedBtcSample({ name: 'ETH', barOpen: sample.asOf, prevWt1: 1, prevWt2: 1 }), null);
  assert.equal(sampleFromWaveTrend({ core: [{ name: 'ETH', prevWt1: 1, prevWt2: 1, barOpen: sample.asOf }] }), null);
});

test('teaser from a full brief keeps only the regime status and the bar', () => {
  const brief = {
    bar: '2026-11-18T20:00:00.000Z',
    barClose: '2026-11-19T00:00:00.000Z',
    asOf: '2026-11-19T00:00:00.000Z',
    regime: { score: 2, checks: { etfInflows: 'pass', btcQuietSupport: 'fail' } },
    dots: { green: 4, red: 1 },
    top10ByDotStrength: [
      { name: 'LINK', kind: 'green', band: 'outer', wt1: -70 },
      { name: 'ETH', kind: 'red', band: 'inner', wt1: 55 }
    ],
    flowsSummary: [{ symbol: 'BTC', largeNetUsd: 10 }]
  };
  const teaser = teaserFromBrief(brief);
  assert.deepEqual(teaser.regime, { status: 'mixed' });
  assert.equal(teaser.bar, brief.bar);
  assert.equal(teaser.paid.priceUsd, '0.02');
  assertNoCoinNames(teaser, ['BTC']);
  assert.doesNotMatch(JSON.stringify(teaser), /score|checks|wt1|dots|flows|green/);
  const off = shapeBriefTeaser({
    regime: { score: 0, checks: { etfInflows: { status: 'fail', detail: { name: 'SOL' } } } },
    bar: brief.bar,
    dots: { bandDots: [{ name: 'XRP', wt1: 1 }] }
  });
  assert.equal(off.regime.status, 'risk-off');
  assertNoCoinNames(off);
});

test('copy for the free routes matches the slimmer payloads', () => {
  assert.match(FREE_TEASER_SUMMARY, /today's regime only/);
  assert.match(FREE_SAMPLE_SUMMARY, /delayed BTC-only sample/);
  assert.doesNotMatch(FREE_TEASER_SUMMARY + FREE_TEASER_TOOL, /top 3|coin name/i);
  assert.doesNotMatch(FREE_SAMPLE_SUMMARY + FREE_SAMPLE_TOOL, /ETH|SOL|LINK|XRP|band-dot|band dot/i);
});

test('GET /api/brief/teaser and GET /api/sample stay free and do not leak the brief', async (t) => {
  const port = 53000 + Math.floor(Math.random() * 800);
  const srv = spawn(process.execPath, ['--import', path.join(ROOT, 'test', 'helpers', 'free_sample_hook.mjs'), 'server.js'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, PORT: String(port), GW8_TEST_HOOKS: '1', BRIEF_PREWARM: 'off' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let err = '';
  srv.stderr.on('data', d => { err += d; });
  t.after(() => srv.kill());
  await new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('server did not start ' + err.slice(0, 400))), 20000);
    srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } });
  });
  const base = `http://127.0.0.1:${port}`;

  const teaserRes = await fetch(base + '/api/brief/teaser');
  const teaser = await teaserRes.json();
  assert.equal(teaserRes.status, 200);
  assert.equal(teaser.free, true);
  assert.equal(teaser.regime.status, 'risk-off');
  assert.equal(teaser.bar, '2026-11-18T20:00:00.000Z');
  assert.equal(teaser.paid.path, '/api/brief');
  assert.equal(teaser.paid.priceUsd, '0.02');
  assertNoCoinNames(teaser, ['BTC']);
  assert.doesNotMatch(JSON.stringify(teaser), /wt1|score|checks|top3|dots/);

  const sampleRes = await fetch(base + '/api/sample');
  const sample = await sampleRes.json();
  assert.equal(sampleRes.status, 200);
  assert.equal(sample.delayed, true);
  assert.equal(sample.coin, 'BTC');
  assert.equal(sample.wt1, -22.5);
  assert.equal(sample.wt2, -20.1);
  assert.equal(sample.asOf, '2026-11-19T16:00:00.000Z');
  assert.equal(sample.paid.priceUsd, '0.02');
  assert.equal(sample.bandDotCount, undefined);
  assertNoCoinNames(sample);
  assert.doesNotMatch(JSON.stringify(sample), /bandDot|dotCount|"dots"|-10\.1/);

  const doc = await (await fetch(base + '/openapi.json')).json();
  assert.equal(doc.paths['/api/brief/teaser'].get.summary, FREE_TEASER_SUMMARY);
  assert.equal(doc.paths['/api/sample'].get.summary, FREE_SAMPLE_SUMMARY);
  assert.match(doc.info['x-guidance'], /today's regime only/);
  assert.match(doc.info['x-guidance'], /delayed BTC-only sample/);
  const home = await (await fetch(base + '/')).json();
  assert.equal(home.free.teaserNote, "today's regime only");
  assert.equal(home.free.sampleNote, 'delayed BTC-only sample');
  assert.equal(home.lead.priceUsd, '0.02');
  const llms = await (await fetch(base + '/llms.txt')).text();
  assert.match(llms, /today's regime only/);
  assert.match(llms, /delayed BTC-only sample/);
  assert.doesNotMatch(llms, /top 3 coin/);

  const mcp = async (body) => {
    const res = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    assert.equal(res.status, 200, text.slice(0, 400));
    return JSON.parse(text);
  };
  const listed = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = listed.result.tools;
  const sampleTool = tools.find(tool => tool.name === 'get_sample');
  const teaserTool = tools.find(tool => tool.name === 'get_brief_teaser');
  assert.equal(sampleTool.description, FREE_SAMPLE_TOOL);
  assert.equal(teaserTool.description, FREE_TEASER_TOOL);
  const called = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_sample', arguments: {} } });
  const body = called.result.structuredContent;
  assert.equal(body.coin, 'BTC');
  assert.equal(body.delayed, true);
  assert.equal(body.wt1, -22.5);
  assert.equal(body.bandDotCount, undefined);
  assertNoCoinNames(body);
});
