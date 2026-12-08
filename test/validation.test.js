// API の入力検証・エラー処理のテスト（PR C）
process.env.APP_TODAY = '2026-12-07';
process.env.DISABLE_PRODUCT_LOOKUP = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monster-val-'));
  const app = await createApp({ dbPath: path.join(dir, 'test.db'), dataDir: dir });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const raw = (method, url, body, type = 'application/json') => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url, headers: body === undefined ? {} : { 'Content-Type': type } }, (res) => {
      let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
  const close = () => { server.close(); app.db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { raw, close };
}

test('不正な入力は4xx（未処理の例外や500にしない）', async () => {
  const t = await setup();
  try {
    const cases = [
      ['POST', '/api/items', 'null', 400],
      ['POST', '/api/items', '[]', 400],
      ['POST', '/api/items', '"x"', 400],
      ['POST', '/api/items', '{bad', 400],
      ['POST', '/api/items', '{"name":"a"}', 415, 'text/plain'],
      ['POST', '/api/items/actions', 'null', 400],
      ['POST', '/api/items/actions', '{"ids":[1],"action":"eat"}', 400],
      ['POST', '/api/items/actions', '{"ids":["x"],"action":"used"}', 400],
      ['POST', '/api/items/actions', '{"ids":[-1],"action":"used"}', 400],
      ['POST', '/api/items/actions', '{"ids":"1","action":"used"}', 400],
      ['POST', '/api/items/bulk', '{"items":null}', 400],
      ['POST', '/api/items/bulk', '{"items":[null]}', 400],
      ['PATCH', '/api/items/1', '{"name":123}', 404],
      ['PUT', '/api/settings', '{"soonDays":"3"}', 400],
      ['PUT', '/api/settings', 'null', 400],
      ['GET', '/api/items?status=zzz', undefined, 400],
      ['GET', '/api/items?q=' + 'a'.repeat(41), undefined, 400],
      ['GET', '/api/%E0%A4%A', undefined, 400],
      ['DELETE', '/api/items', undefined, 405],
      ['GET', '/api/nothing', undefined, 404],
      ['POST', '/api/barcodes/candidates', '{"barcodes":"x","texts":5}', 200],
    ];
    for (const [m, u, b, want, type] of cases) {
      const r = await t.raw(m, u, b, type);
      assert.equal(r.status, want, `${m} ${u} ${b} → ${r.status} ${r.body}`);
      assert.doesNotMatch(r.body, /SQLITE|at \w+ \(|\/Users\/|node:internal/, '内部情報を返さない');
    }
  } finally { t.close(); }
});

test('静的ファイル：フォルダの外・隠しファイルは出さない', async () => {
  const t = await setup();
  try {
    for (const u of ['/../package.json', '/%2e%2e/package.json', '/..%2fsrc%2fserver.js', '/.env', '/img/../../src/db.js', '/uploads/../test.db']) {
      const r = await t.raw('GET', u);
      assert.ok(r.status >= 400 || !/require\(|"dependencies"|CREATE TABLE/.test(r.body), `${u} → ${r.status}`);
    }
  } finally { t.close(); }
});
