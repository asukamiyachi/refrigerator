// 認証・CSRF・食品期限の安全性のテスト（PR A）
process.env.APP_TODAY = '2026-12-07';
process.env.DISABLE_PRODUCT_LOOKUP = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');
const { createAuth } = require('../src/auth');

async function setup(authOpts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monster-safety-'));
  const app = await createApp({ dbPath: path.join(dir, 'test.db'), dataDir: dir, auth: createAuth(authOpts) });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = () => `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(origin() + url, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null), cookie: res.headers.get('set-cookie') };
  };
  const close = () => { server.close(); app.db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { call, close, origin };
}

const item = (o) => ({ name: '牛乳', storage: 'fridge', expiryType: 'best', expiryDate: '2026-12-10', ...o });

test('合言葉未設定なら従来どおり使える（既存の利用者を締め出さない）', async () => {
  const t = await setup({ password: '' });
  try {
    assert.deepEqual((await t.call('GET', '/api/auth')).body, { enabled: false, loggedIn: true });
    assert.equal((await t.call('POST', '/api/items', item())).status, 201);
    assert.equal((await t.call('GET', '/api/items')).status, 200);
  } finally { t.close(); }
});

test('合言葉設定時：未ログインは利用者のデータに触れない', async () => {
  const t = await setup({ password: 'correct horse battery', secret: 's' });
  try {
    const o = { Origin: t.origin() };
    for (const [m, u, b] of [
      ['GET', '/api/items'], ['GET', '/api/summary'], ['GET', '/api/settings'], ['GET', '/api/history'],
      ['GET', '/api/items/1'], ['GET', '/api/products/4901234567894'], ['POST', '/api/items', item()],
      ['POST', '/api/items/bulk', { items: [item()] }], ['POST', '/api/items/actions', { ids: [1], action: 'used' }],
      ['PATCH', '/api/items/1', { name: 'x' }], ['DELETE', '/api/items/1'], ['PUT', '/api/settings', { soonDays: 3 }],
      ['POST', '/api/barcodes/candidates', { barcodes: [], texts: [] }], ['GET', '/uploads/a.jpg'],
    ]) {
      const r = await t.call(m, u, b, o);
      assert.equal(r.status, 401, `${m} ${u}`);
    }
    assert.deepEqual((await t.call('GET', '/api/auth')).body, { enabled: true, loggedIn: false });
  } finally { t.close(); }
});

test('ログイン・Cookie属性・ログアウト', async () => {
  const t = await setup({ password: 'correct horse battery', secret: 's', secure: true });
  try {
    const o = { Origin: t.origin() };
    assert.equal((await t.call('POST', '/api/login', { password: 'wrong' }, o)).status, 401);
    assert.equal((await t.call('POST', '/api/login', { password: 123 }, o)).status, 401);
    const ok = await t.call('POST', '/api/login', { password: 'correct horse battery' }, o);
    assert.equal(ok.status, 200);
    assert.match(ok.cookie, /HttpOnly/);
    assert.match(ok.cookie, /SameSite=Lax/);
    assert.match(ok.cookie, /Secure/);
    assert.match(ok.cookie, /Max-Age=2592000/);
    const cookie = ok.cookie.split(';')[0];
    assert.equal((await t.call('GET', '/api/items', undefined, { Cookie: cookie })).status, 200);
    assert.equal((await t.call('POST', '/api/items', item(), { Cookie: cookie, Origin: t.origin() })).status, 201);
    // 改ざんしたCookieは無効
    const bad = cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    assert.equal((await t.call('GET', '/api/items', undefined, { Cookie: bad })).status, 401);
    const out = await t.call('POST', '/api/logout', {}, { Cookie: cookie, Origin: t.origin() });
    assert.match(out.cookie, /Max-Age=0/);
  } finally { t.close(); }
});

test('ログインの有効期限切れ', async () => {
  let now = Date.now();
  const t = await setup({ password: 'pw-pw-pw', secret: 's', now: () => now });
  try {
    const ok = await t.call('POST', '/api/login', { password: 'pw-pw-pw' }, { Origin: t.origin() });
    const cookie = ok.cookie.split(';')[0];
    assert.equal((await t.call('GET', '/api/items', undefined, { Cookie: cookie })).status, 200);
    now += 31 * 24 * 3600 * 1000;
    assert.equal((await t.call('GET', '/api/items', undefined, { Cookie: cookie })).status, 401);
  } finally { t.close(); }
});

test('CSRF：別サイトからの書き込みは拒否', async () => {
  const t = await setup({ password: 'pw-pw-pw', secret: 's' });
  try {
    const ok = await t.call('POST', '/api/login', { password: 'pw-pw-pw' }, { Origin: t.origin() });
    const cookie = ok.cookie.split(';')[0];
    assert.equal((await t.call('POST', '/api/items', item(), { Cookie: cookie, Origin: 'https://evil.example' })).status, 403);
    assert.equal((await t.call('POST', '/api/items', item(), { Cookie: cookie })).status, 403); // Origin も Referer も無い
    assert.equal((await t.call('POST', '/api/login', { password: 'pw-pw-pw' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await t.call('GET', '/api/items?status=active&sort=expiry', undefined, { Cookie: cookie })).body.length, 0);
  } finally { t.close(); }
});

test('合言葉の総当たりは一定回数で止める', async () => {
  const t = await setup({ password: 'pw-pw-pw', secret: 's' });
  try {
    const o = { Origin: t.origin() };
    for (let i = 0; i < 10; i++) assert.equal((await t.call('POST', '/api/login', { password: 'x' + i }, o)).status, 401);
    assert.equal((await t.call('POST', '/api/login', { password: 'pw-pw-pw' }, o)).status, 429);
  } finally { t.close(); }
});

test('消費期限切れは「今日使うべき」「早めに使いたい」・レシピに入れない', async () => {
  const t = await setup({ password: '' });
  try {
    const r = (await t.call('POST', '/api/items/bulk', { items: [
      item({ name: '鶏むね肉', expiryType: 'consume', expiryDate: '2026-12-06' }), // 消費期限切れ
      item({ name: 'ハム', expiryType: 'best', expiryDate: '2026-12-06' }), // 賞味期限切れ
      item({ name: 'たまご', expiryType: 'consume', expiryDate: '2026-12-07' }), // 消費期限 当日
      item({ name: 'ヨーグルト', expiryType: 'best', expiryDate: '2026-12-08' }), // 翌日
      item({ name: '冷凍鶏もも', storage: 'freezer', expiryType: 'consume', expiryDate: '2026-12-05' }), // 冷凍でも延長しない
    ] } )).body;
    assert.equal(r.length, 5);
    const s = (await t.call('GET', '/api/summary')).body;
    assert.equal(s.counts.expired, 3);
    assert.equal(s.counts.expiredConsume, 2);
    assert.equal(s.counts.expiredBest, 1);
    assert.equal(s.counts.useToday, 2); // ハム（賞味期限切れ）＋たまご（当日）
    assert.deepEqual(s.expiredBest.map((i) => i.name), ['ハム']);
    assert.deepEqual(s.expiredConsume.map((i) => i.name).sort(), ['冷凍鶏もも', '鶏むね肉'].sort());
    const frozen = s.expiredConsume.find((i) => i.name === '冷凍鶏もも');
    assert.equal(frozen.expiryDate, '2026-12-05'); // 冷凍しても期限は変わらない
    assert.equal(frozen.urgency, 'expired');
    // ミッションは今日・明日まで（期限切れは入れない）
    assert.deepEqual(s.mission.items.map((i) => i.name).sort(), ['たまご', 'ヨーグルト'].sort());
    // レシピの材料に消費期限切れを使わない
    const usedIds = s.recipes.flatMap((x) => x.ingredients.map((g) => g.itemId)).filter(Boolean);
    const bad = r.filter((i) => i.expiryType === 'consume' && i.expiryDate < '2026-12-07').map((i) => i.id);
    assert.equal(usedIds.filter((id) => bad.includes(id)).length, 0);
  } finally { t.close(); }
});
