// P10 v4 regression tests (offline research copy). Audit defects A and B.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { trimBazaarP10 } from '../bazaar_trim_p10.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 48100 + Math.floor(Math.random() * 800);
const BASE = 'http://127.0.0.1:' + PORT;
const ADDR = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const names = o => (o && o.signal && Array.isArray(o.signal.sources) ? o.signal.sources.map(s => s.name) : null);

test('P10 A: free GET /api/verdict/example and 402 freeExample keep goplus and dexscreener after paid quotes', async (t) => {
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => srv.kill());
  await new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('server did not start')), 20000);
    srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } });
  });
  const before = await (await fetch(BASE + '/api/verdict/example')).json();
  assert.deepEqual(names(before), ['goplus', 'dexscreener'], 'fresh free example lists both sources');
  for (const p of ['/api/verdict/base/' + ADDR, '/api/honeypot/base/' + ADDR]) {
    const r = await fetch(BASE + p);
    assert.equal(r.status, 402, p);
    const body = await r.json();
    assert.deepEqual(names(body.freeExample), ['goplus', 'dexscreener'], p + ' 402 body freeExample unchanged');
    const after = await (await fetch(BASE + '/api/verdict/example')).json();
    assert.deepEqual(names(after), ['goplus', 'dexscreener'], 'free example after unpaid ' + p);
    assert.deepEqual(after, before, 'free example identical after unpaid ' + p);
  }
});

test('P10 A: trimBazaarP10 does not mutate the input challenge or objects it shares', () => {
  const shared = { sources: [{ name: 'goplus' }, { name: 'dexscreener' }] };
  const ch = {
    resource: { description: 'd' },
    extensions: { bazaar: {
      info: { output: { example: shared } },
      schema: { properties: { input: { type: 'object', properties: {} }, output: { type: 'object', properties: { example: { type: 'object' } } } } }
    } }
  };
  const snapshot = JSON.stringify(ch);
  const out = trimBazaarP10(ch);
  assert.equal(JSON.stringify(ch), snapshot, 'input challenge unchanged');
  assert.equal(shared.sources.length, 2, 'shared object unchanged');
  assert.equal(out.extensions.bazaar.info.output.example.sources.length, 1, 'trimmed copy keeps one item');
});

test('P10 B: a property literally named example or examples survives; example keywords are dropped', () => {
  const ch = {
    resource: { description: 'r' },
    extensions: { bazaar: {
      info: {},
      schema: { properties: {
        input: { type: 'object', properties: { body: { type: 'object', required: ['example'], properties: {
          example: { type: 'string', description: 'a body field literally named example', example: 'x' },
          examples: { type: 'array', description: 'a body field literally named examples', items: { type: 'string', example: 'y' } },
          other: { type: 'string', example: 'x', examples: ['x'] }
        } } } },
        output: { type: 'object', properties: { example: { type: 'object' } } }
      } }
    } }
  };
  const body = trimBazaarP10(ch).extensions.bazaar.schema.properties.input.properties.body;
  assert.ok(body.properties.example, 'property named example kept');
  assert.ok(body.properties.examples, 'property named examples kept');
  assert.deepEqual(body.required, ['example']);
  assert.equal('example' in body.properties.example, false, 'example keyword on that property dropped');
  assert.equal('example' in body.properties.examples.items, false, 'example keyword on items dropped');
  assert.equal('example' in body.properties.other, false);
  assert.equal('examples' in body.properties.other, false);
});
