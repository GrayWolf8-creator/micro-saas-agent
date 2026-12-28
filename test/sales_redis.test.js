// Sales Redis mirror: /api/sales survives a wiped instance disk by restoring from the same
// Upstash Redis that /api/stats uses, without double counting.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.UPSTASH_REDIS_REST_URL = 'https://example.test/redis';
process.env.UPSTASH_REDIS_REST_TOKEN = 'unit-test-token';

const strings = new Map();
const calls = [];
let down = false;
globalThis.fetch = async (_url, opts) => {
  if (down) throw new Error('redis down');
  const cmd = JSON.parse(opts.body);
  const op = String(cmd[0]).toUpperCase();
  calls.push(op + ' ' + cmd[1]);
  if (op === 'GET') return { ok: true, json: async () => ({ result: strings.has(cmd[1]) ? strings.get(cmd[1]) : null }) };
  if (op === 'APPEND') {
    const next = (strings.get(cmd[1]) || '') + String(cmd[2]);
    strings.set(cmd[1], next);
    return { ok: true, json: async () => ({ result: next.length }) };
  }
  if (op === 'EXPIRE') return { ok: true, json: async () => ({ result: 1 }) };
  return { ok: true, json: async () => ({ result: null }) };
};

const sales = await import('../sales.js');
const stats = await import('../stats.js');

function freshFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw8-sales-redis-'));
  return path.join(dir, 'sales-counts.json');
}
function row(report, route) {
  return report.routes.find(r => r.route === route && r.surface === 'x402') || { paid: 0, quotes: 0 };
}
function quote(n, p = '/api/verdict/base/0x1111111111111111111111111111111111111111') {
  for (let i = 0; i < n; i++) sales.recordFromResponse({ method: 'GET', path: p, statusCode: 402 });
}
function storedTotal(field) {
  let n = 0;
  for (const [k, v] of strings) {
    if (!k.startsWith(sales.SALES_REDIS_PREFIX)) continue;
    for (const line of String(v).split('\n')) {
      if (!line) continue;
      const o = JSON.parse(line);
      n += o[field] || 0;
    }
  }
  return n;
}

test('counts flushed to Redis come back after the disk file is wiped (redeploy)', async () => {
  strings.clear();
  sales._resetSalesForTests({ file: freshFile() });
  await sales.ensureSalesRedisLoaded();
  quote(5);
  sales.recordFromResponse({ method: 'GET', path: '/api/rails', statusCode: 200, access: 'x402' });
  await sales.flushSalesRedisNow();
  assert.equal(storedTotal('GET /api/verdict/:chain/:address|x402|quotes'), 5);
  assert.equal(storedTotal('GET /api/rails|x402|paid'), 1);

  // Redeploy: new process, empty disk.
  sales._resetSalesForTests({ file: freshFile() });
  assert.equal(row(sales.getSales(1), 'GET /api/verdict/:chain/:address').quotes, 0, 'disk alone is empty');
  await sales.ensureSalesRedisLoaded();
  const r = sales.getSales(1);
  assert.equal(row(r, 'GET /api/verdict/:chain/:address').quotes, 5);
  assert.equal(row(r, 'GET /api/rails').paid, 1);
  assert.match(r.persistence.redis, /restored/);

  // New calls after restore add on top, and a second flush does not double count.
  quote(2);
  await sales.flushSalesRedisNow();
  assert.equal(storedTotal('GET /api/verdict/:chain/:address|x402|quotes'), 7);
  sales._resetSalesForTests({ file: freshFile() });
  await sales.ensureSalesRedisLoaded();
  assert.equal(row(sales.getSales(1), 'GET /api/verdict/:chain/:address').quotes, 7);
});

test('calls that arrive before the restore finishes are kept and counted once', async () => {
  strings.clear();
  sales._resetSalesForTests({ file: freshFile() });
  await sales.ensureSalesRedisLoaded();
  quote(4);
  await sales.flushSalesRedisNow();

  sales._resetSalesForTests({ file: freshFile() });
  quote(3); // before restore
  const restoring = sales.ensureSalesRedisLoaded();
  quote(1); // while restore is in flight
  await restoring;
  assert.equal(row(sales.getSales(1), 'GET /api/verdict/:chain/:address').quotes, 8);
  await sales.flushSalesRedisNow();
  assert.equal(storedTotal('GET /api/verdict/:chain/:address|x402|quotes'), 8);
});

test('a surviving disk file that is ahead of Redis is kept and Redis catches up', async () => {
  strings.clear();
  const file = freshFile();
  sales._resetSalesForTests({ file });
  await sales.ensureSalesRedisLoaded();
  quote(2);
  await sales.flushSalesRedisNow();
  quote(3); // on disk after flush, not yet in Redis (crash before next flush)
  sales.flushSalesNow();

  sales._resetSalesForTests({ file, load: true });
  await sales.ensureSalesRedisLoaded();
  assert.equal(row(sales.getSales(1), 'GET /api/verdict/:chain/:address').quotes, 5);
  await sales.flushSalesRedisNow();
  assert.equal(storedTotal('GET /api/verdict/:chain/:address|x402|quotes'), 5);
});

test('Redis down: disk counts still served, deltas retried later', async () => {
  strings.clear();
  sales._resetSalesForTests({ file: freshFile() });
  await sales.ensureSalesRedisLoaded();
  down = true;
  quote(2);
  await sales.flushSalesRedisNow();
  assert.equal(row(sales.getSales(1), 'GET /api/verdict/:chain/:address').quotes, 2);
  down = false;
  await sales.flushSalesRedisNow();
  assert.equal(storedTotal('GET /api/verdict/:chain/:address|x402|quotes'), 2);
});

test('Redis stores route templates only, never addresses or query strings', async () => {
  for (const [k, v] of strings) {
    if (!k.startsWith(sales.SALES_REDIS_PREFIX)) continue;
    assert.equal(String(v).includes('0x1111'), false);
    assert.equal(String(v).includes('?'), false);
  }
  assert.ok(stats.utcDate());
});
