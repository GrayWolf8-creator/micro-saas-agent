// x402apis.com provider claim file: free, 200, plain text, exact token, no redirect.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('GET /.well-known/x402apis.txt returns the verification token as free plain text', async (t) => {
  const port = 47000 + Math.floor(Math.random() * 1000);
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  srv.stderr.on('data', d => { err += d; });
  t.after(() => srv.kill());
  await new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('server did not start ' + err.slice(0, 500))), 20000);
    srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } });
  });
  const r = await fetch('http://127.0.0.1:' + port + '/.well-known/x402apis.txt', { redirect: 'manual' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(r.headers.get('location'), null);
  assert.equal(r.headers.get('payment-required'), null);
  assert.equal(await r.text(), 'ZqjCL7ur4yRO-LdeHp7IFQ9OqyIR9X9e');
});
