// データ整合性のテスト（PR B）：冪等性・同時実行・期限の由来・移行・学習済み商品名
process.env.APP_TODAY = '2026-12-07';
process.env.DISABLE_PRODUCT_LOOKUP = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createClient } = require('@libsql/client');
const { createApp } = require('../src/server');
const { openDb, createRepo } = require('../src/db');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monster-int-'));
  const app = await createApp({ dbPath: path.join(dir, 'test.db'), dataDir: dir });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const close = () => { server.close(); app.db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { call, close, repo: app.repo, db: app.db };
}
const item = (o) => ({ name: '牛乳', storage: 'fridge', expiryType: 'best', expiryDate: '2026-12-10', ...o });
const count = async (t) => (await t.call('GET', '/api/items?status=active')).body.length;

test('冪等性：同じキーの再送では二重登録しない（単品・一括）', async () => {
  const t = await setup();
  try {
    const h = { 'Idempotency-Key': 'key-single-0001' };
    const a = await t.call('POST', '/api/items', item(), h);
    const b = await t.call('POST', '/api/items', item(), h);
    assert.equal(a.status, 201); assert.equal(b.status, 201);
    assert.equal(a.body.id, b.body.id);
    const hb = { 'Idempotency-Key': 'key-bulk-0001' };
    const items = [item({ name: 'ハム' }), item({ name: 'ハム' })]; // 同じJANや同じ名前が複数あるのは正常
    const c = await t.call('POST', '/api/items/bulk', { items }, hb);
    const d = await t.call('POST', '/api/items/bulk', { items }, hb);
    assert.deepEqual(c.body.map((x) => x.id), d.body.map((x) => x.id));
    assert.equal(await count(t), 3);
    // キーが無ければ従来どおり毎回登録
    await t.call('POST', '/api/items', item());
    await t.call('POST', '/api/items', item());
    assert.equal(await count(t), 5);
  } finally { t.close(); }
});

test('冪等性：同じキーで違う内容は409、同時送信でも1回だけ', async () => {
  const t = await setup();
  try {
    const h = { 'Idempotency-Key': 'key-conflict-01' };
    assert.equal((await t.call('POST', '/api/items', item(), h)).status, 201);
    assert.equal((await t.call('POST', '/api/items', item({ name: 'ハム' }), h)).status, 409);
    const h2 = { 'Idempotency-Key': 'key-parallel-01' };
    const rs = await Promise.all(Array.from({ length: 6 }, () => t.call('POST', '/api/items/bulk', { items: [item({ name: 'たまご' })] }, h2)));
    assert.ok(rs.every((r) => r.status === 201), JSON.stringify(rs.map((r) => r.status)));
    assert.equal(new Set(rs.map((r) => r.body[0].id)).size, 1);
    assert.equal((await t.call('GET', '/api/items?q=たまご')).body.length, 1);
    assert.equal((await t.call('POST', '/api/items', item(), { 'Idempotency-Key': 'bad key!' })).status, 400);
  } finally { t.close(); }
});

test('同時実行：同じ食材の使い切りと廃棄を同時に送っても片方だけ・履歴も1件', async () => {
  const t = await setup();
  try {
    const it = (await t.call('POST', '/api/items', item())).body;
    const rs = await Promise.all([
      t.call('POST', '/api/items/actions', { ids: [it.id], action: 'used' }),
      t.call('POST', '/api/items/actions', { ids: [it.id], action: 'discarded' }),
      t.call('POST', '/api/items/actions', { ids: [it.id], action: 'used' }),
    ]);
    assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(rs.map((r) => r.status)));
    assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.status === 400 || r.status === 409));
    assert.equal((await t.call('GET', '/api/history')).body.length, 1);
  } finally { t.close(); }
});

test('同時実行：読んだ後に別の操作で状態が変わったら、更新せず409（部分的に成功しない）', async () => {
  const t = await setup();
  try {
    const [a, b] = (await t.call('POST', '/api/items/bulk', { items: [item({ name: 'A' }), item({ name: 'B' })] })).body;
    // 読み取りと書き込みの間に別の端末が B を使い切った状況を、リポジトリを直接呼んで再現
    const repo = t.repo;
    const realBatch = t.db.batch;
    let once = true;
    t.db.batch = async (stmts) => {
      if (once) { once = false; await realBatch([["UPDATE items SET status='used' WHERE id = ?", b.id]]); }
      return realBatch(stmts);
    };
    await assert.rejects(repo.finishItems([a.id, b.id], 'discarded'), (e) => e.status === 409);
    t.db.batch = realBatch;
    assert.equal((await t.call('GET', `/api/items/${a.id}`)).body.status, 'active'); // A も変わっていない
    assert.equal((await t.call('GET', '/api/history')).body.length, 0);
    // 削除と同時の編集
    await t.call('DELETE', `/api/items/${a.id}`);
    assert.equal((await t.call('PATCH', `/api/items/${a.id}`, { name: 'x' })).status, 404);
    assert.equal((await t.call('DELETE', `/api/items/${a.id}`)).status, 404);
  } finally { t.close(); }
});

test('期限の由来：保存・既定値・不正値', async () => {
  const t = await setup();
  try {
    assert.equal((await t.call('POST', '/api/items', item())).body.expirySource, 'unknown'); // 旧画面からは不明として扱う
    const p = (await t.call('POST', '/api/items', item({ expirySource: 'printed', confirmed: true }))).body;
    assert.equal(p.expirySource, 'printed'); assert.ok(p.confirmedAt);
    assert.equal((await t.call('POST', '/api/items', item({ expirySource: 'target' }))).body.expirySource, 'target');
    assert.equal((await t.call('POST', '/api/items', item({ expirySource: 'magic' }))).status, 400);
    const u = (await t.call('PATCH', `/api/items/${p.id}`, { storage: 'freezer' })).body;
    assert.equal(u.expirySource, 'printed'); // 保存場所を変えても由来・期限は変わらない（冷凍で延長しない）
    assert.equal(u.expiryDate, '2026-12-10');
  } finally { t.close(); }
});

test('学習済み商品名：保存場所の変更で古い名前に戻らない', async () => {
  const t = await setup();
  try {
    const old = (await t.call('POST', '/api/items', item({ name: '古い名前', barcode: '4901234567894' }))).body;
    await t.call('POST', '/api/items', item({ name: '新しい名前', barcode: '4901234567894' }));
    await t.call('POST', '/api/items/actions', { ids: [old.id], action: 'move', storage: 'freezer' });
    await t.call('PATCH', `/api/items/${old.id}`, { quantity: '2本' });
    assert.equal((await t.call('GET', '/api/products/4901234567894')).body.learnedName, '新しい名前');
    await t.call('PATCH', `/api/items/${old.id}`, { name: '直した名前' }); // 名前を明示的に変えたときは覚える
    assert.equal((await t.call('GET', '/api/products/4901234567894')).body.learnedName, '直した名前');
  } finally { t.close(); }
});

test('移行：旧スキーマのDBにデータを残したまま列を追加し、2回実行しても壊れない', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monster-mig-'));
  const file = path.join(dir, 'old.db');
  const c = createClient({ url: 'file:' + file });
  await c.executeMultiple(`
    CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, quantity TEXT NOT NULL DEFAULT '', storage TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '', expiry_type TEXT NOT NULL, expiry_date TEXT NOT NULL, barcode TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '', photo TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT);
    INSERT INTO items(name,storage,expiry_type,expiry_date,created_at,updated_at) VALUES ('旧データ','fridge','consume','2026-12-01','2026-11-30 10:00:00','2026-11-30 10:00:00');
    CREATE TABLE barcode_names (barcode TEXT PRIMARY KEY, name TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO barcode_names VALUES ('4900000000001','学習名','2026-11-30 10:00:00');`);
  c.close();
  for (let i = 0; i < 2; i++) {
    const db = await openDb({ path: file });
    const repo = createRepo(db);
    const all = await repo.listItems({ status: 'active' });
    assert.equal(all.length, 1);
    assert.equal(all[0].name, '旧データ');
    assert.equal(all[0].expiryDate, '2026-12-01');
    assert.equal(all[0].expirySource, 'unknown'); // 推測で確定済みにしない
    assert.equal(all[0].confirmedAt, null);
    assert.equal(await repo.barcodeName('4900000000001'), '学習名');
    db.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('本番で永続DBが無いときは保存せずに503（お試しは明示的に許可）', async () => {
  const run = (env) => new Promise((resolve) => {
    const { spawn } = require('node:child_process');
    const code = `
      const h = require(${JSON.stringify(path.join(__dirname, '..', 'api', 'index.js'))});
      const res = { writeHead(s){ this.s = s; }, end(b){ console.log(JSON.stringify({ s: this.s, b: JSON.parse(b) })); } };
      h({ url: '/api/items', method: 'GET', headers: {} }, res);`;
    const p = spawn(process.execPath, ['-e', code], { env: { PATH: process.env.PATH, VERCEL: '1', ...env } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => resolve(out.trim() ? JSON.parse(out.trim().split('\n').pop()) : null));
  });
  const r = await run({ VERCEL_ENV: 'production' });
  assert.equal(r.s, 503);
  assert.match(r.b.error, /TURSO_DATABASE_URL/);
});

test('在庫が500件を超えても件数は正しい（500・501・1000件）', async () => {
  const t = await setup();
  try {
    let n = 0;
    for (const target of [500, 501, 1000]) {
      while (n < target) {
        const k = Math.min(100, target - n);
        const items = Array.from({ length: k }, (_, i) => item({ name: `食材${n + i}`, expiryDate: (n + i) % 2 ? '2026-12-01' : '2026-12-20', expiryType: (n + i) % 4 === 1 ? 'consume' : 'best', storage: (n + i) % 3 ? 'fridge' : 'freezer' }));
        assert.equal((await t.call('POST', '/api/items/bulk', { items })).status, 201);
        n += k;
      }
      const s = (await t.call('GET', '/api/summary')).body;
      assert.equal(s.counts.total, target);
      assert.equal(s.counts.expired, Math.floor(target / 2));
      assert.equal(s.counts.byStorage.fridge + s.counts.byStorage.freezer, target);
      assert.equal(s.counts.expiredConsume, Array.from({ length: target }, (_, i) => i).filter((i) => i % 4 === 1).length);
      assert.ok(s.expired.length <= 50); // 一覧は上限つき（全件を毎回送らない）
      const c = (await t.call('GET', '/api/items/counts?status=active')).body;
      assert.equal(c.fridge + c.freezer + c.pantry, target); // 在庫タブの件数も全件
      const ce = (await t.call('GET', '/api/items/counts?status=active&due=expired')).body;
      assert.equal(ce.fridge + ce.freezer, Math.floor(target / 2));
    }
  } finally { t.close(); }
});
