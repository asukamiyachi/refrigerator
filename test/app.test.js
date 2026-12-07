// 自動テスト（npm test）
// 毎回 OS の一時フォルダに新しいデータベースを作るので、本番の data/app.db には触れません。
process.env.APP_TODAY = '2026-12-07';
process.env.DISABLE_PRODUCT_LOOKUP = '1'; // テストではネットに問い合わせない（下のテストで個別に差し替え） // 「今日」を固定して結果を安定させる

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');
const { findDates, buildCandidates } = require('../src/recognize');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monster-test-'));
  const app = await createApp({ dbPath: path.join(dir, 'test.db'), dataDir: dir });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, type) => {
    const res = await fetch(base() + url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': type || 'application/json' },
      body: body === undefined ? undefined : type ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const close = () => { server.close(); app.db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { call, close, dir, base };
}

const milk = { name: '牛乳', quantity: '1本', storage: 'fridge', location: 'ドアポケット', expiryType: 'best', expiryDate: '2026-12-08' };

test('登録・取得・更新', async () => {
  const t = await setup();
  try {
    const c = await t.call('POST', '/api/items', milk);
    assert.equal(c.status, 201);
    assert.equal(c.body.urgency, 'tomorrow');
    assert.equal(c.body.image, 'food-milk.png');
    const u = await t.call('PATCH', `/api/items/${c.body.id}`, { expiryDate: '2026-12-07', storage: 'freezer' });
    assert.equal(u.status, 200);
    assert.equal(u.body.urgency, 'today');
    assert.equal(u.body.storage, 'freezer');
    assert.equal(u.body.name, '牛乳'); // 指定していない項目は変わらない
    assert.equal((await t.call('GET', '/api/items/9999')).status, 404);
  } finally { t.close(); }
});

test('入力エラー', async () => {
  const t = await setup();
  try {
    const cases = [
      [{ ...milk, name: '  ' }, 'name'],
      [{ ...milk, name: 'あ'.repeat(41) }, 'name'],
      [{ ...milk, storage: 'roof' }, 'storage'],
      [{ ...milk, expiryType: 'x' }, 'expiryType'],
      [{ ...milk, expiryDate: '2026-02-30' }, 'expiryDate'],
      [{ ...milk, expiryDate: '12/8' }, 'expiryDate'],
      [{ ...milk, barcode: '49<script>' }, 'barcode'],
    ];
    for (const [body, field] of cases) {
      const r = await t.call('POST', '/api/items', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.field, field);
    }
    assert.equal((await t.call('PUT', '/api/settings', { soonDays: 99 })).status, 400);
    assert.equal((await t.call('GET', '/api/items?sort=evil')).status, 400);
  } finally { t.close(); }
});

test('まとめて登録は1件でも不正なら全部取り消す', async () => {
  const t = await setup();
  try {
    const r = await t.call('POST', '/api/items/bulk', { items: [milk, { ...milk, name: '' }] });
    assert.equal(r.status, 400);
    assert.equal(r.body.index, 1);
    assert.equal((await t.call('GET', '/api/items')).body.length, 0);
    const ok = await t.call('POST', '/api/items/bulk', { items: [milk, { ...milk, name: 'たまご', expiryDate: '2026-12-20' }] });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.length, 2);
  } finally { t.close(); }
});

test('検索・絞り込み・並び替え', async () => {
  const t = await setup();
  try {
    await t.call('POST', '/api/items/bulk', { items: [
      { ...milk, name: 'ヨーグルト', expiryDate: '2026-12-05' },
      { ...milk, name: '鶏むね肉', expiryDate: '2026-12-07', storage: 'fridge' },
      { ...milk, name: '冷凍うどん', expiryDate: '2027-01-30', storage: 'freezer' },
      { ...milk, name: '牛乳', expiryDate: '2026-12-09' },
      { ...milk, name: '100%ジュース', expiryDate: '2026-12-30', storage: 'pantry' },
    ] });
    const names = async (q) => (await t.call('GET', '/api/items' + q)).body.map((i) => i.name);
    assert.deepEqual(await names('?q=' + encodeURIComponent('うどん')), ['冷凍うどん']);
    assert.deepEqual(await names('?q=%25'), ['100%ジュース']); // % は文字として検索
    assert.deepEqual(await names('?due=expired'), ['ヨーグルト']);
    assert.deepEqual(await names('?due=today'), ['ヨーグルト', '鶏むね肉']);
    assert.deepEqual(await names('?due=soon'), ['ヨーグルト', '鶏むね肉', '牛乳']);
    assert.deepEqual(await names('?storage=freezer'), ['冷凍うどん']);
    assert.deepEqual((await names('?sort=expiryDesc'))[0], '冷凍うどん');
    const s = (await t.call('GET', '/api/summary')).body;
    assert.equal(s.counts.expired, 1);
    assert.equal(s.counts.useToday, 2);
    assert.equal(s.counts.caution, 1);
    assert.deepEqual(s.counts.byStorage, { fridge: 3, freezer: 1, pantry: 1 });
  } finally { t.close(); }
});

test('使い切り・廃棄・戻す・ミッションと今週の集計', async () => {
  const t = await setup();
  try {
    const items = (await t.call('POST', '/api/items/bulk', { items: [
      { ...milk, name: 'トマト', expiryDate: '2026-12-07' },
      { ...milk, name: 'ハム', expiryDate: '2026-12-08' },
      { ...milk, name: 'チーズ', expiryDate: '2026-12-31' },
    ] })).body;
    let s = (await t.call('GET', '/api/summary')).body;
    assert.deepEqual([s.mission.done, s.mission.total], [0, 2]);

    const used = await t.call('POST', '/api/items/actions', { ids: [items[0].id], action: 'used' });
    assert.equal(used.body[0].status, 'used');
    s = (await t.call('GET', '/api/summary')).body;
    assert.deepEqual([s.mission.done, s.mission.total], [1, 2]); // 使い切ってもミッションには残る

    await t.call('POST', '/api/items/actions', { ids: [items[2].id], action: 'discarded' });
    s = (await t.call('GET', '/api/summary')).body;
    assert.deepEqual([s.week.used, s.week.discarded], [1, 1]);
    assert.equal(s.counts.total, 1);

    // 二重に使い切りはできない
    assert.equal((await t.call('POST', '/api/items/actions', { ids: [items[0].id], action: 'used' })).status, 400);
    const back = await t.call('POST', '/api/items/actions', { ids: [items[2].id], action: 'restored' });
    assert.equal(back.body[0].status, 'active');

    const hist = (await t.call('GET', '/api/history')).body.map((h) => h.action);
    assert.deepEqual(hist, ['restored', 'discarded', 'used']);
    assert.equal((await t.call('GET', '/api/items?status=finished')).body.length, 1);

    const moved = await t.call('POST', '/api/items/actions', { ids: [items[1].id, items[2].id], action: 'move', storage: 'freezer' });
    assert.ok(moved.body.every((i) => i.storage === 'freezer'));

    assert.equal((await t.call('DELETE', `/api/items/${items[1].id}`)).status, 200);
    assert.equal((await t.call('GET', `/api/items/${items[1].id}`)).status, 404);
  } finally { t.close(); }
});

test('サーバーを作り直してもデータが残る（永続化）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monster-test-'));
  try {
    const a = await createApp({ dbPath: path.join(dir, 'p.db'), dataDir: dir });
    const created = await a.repo.createItem(milk);
    await a.repo.updateSettings({ soonDays: 5 });
    a.db.close();
    const b = await createApp({ dbPath: path.join(dir, 'p.db'), dataDir: dir });
    assert.equal((await b.repo.getItem(created.id)).name, '牛乳');
    assert.equal((await b.repo.getSettings()).soonDays, 5);
    assert.equal(await b.repo.barcodeName('x'), null);
    b.db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('バーコードと商品名を覚える', async () => {
  const t = await setup();
  try {
    await t.call('POST', '/api/items', { ...milk, barcode: '4902720152341' });
    const raw = { texts: [], labels: [], barcodes: [{ value: '4902720152341', box: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 } }] };
    // サーバーの repo を通さずに lookup を差し込んで確認
    const c = buildCandidates(raw, (code) => (code === '4902720152341' ? '牛乳' : null), '2026-12-07');
    assert.equal(c[0].name, '牛乳');
    assert.equal(c[0].nameSource, 'barcode');
    // 自分で付けた名前（明治おいしい牛乳）は、ラベルの「牛乳」で上書きしない
    const box = { x: 0.1, y: 0.1, w: 0.2, h: 0.1 };
    const raw2 = { barcodes: [{ value: '4902720152341', box }], texts: [{ text: '牛乳', confidence: 0.95, box: { x: 0.1, y: 0.03, w: 0.1, h: 0.05 } }] };
    const c2 = buildCandidates(raw2, () => '明治おいしい牛乳', '2026-12-07');
    assert.equal(c2[0].name, '明治おいしい牛乳');
    assert.ok(!c2[0].warnings.some((w) => w.includes('以前')));
    // 名前が食い違うときは、従来どおり要確認
    const c3 = buildCandidates(raw2, () => 'テストソース', '2026-12-07');
    assert.ok(c3[0].warnings.some((w) => w.includes('以前「テストソース」')));
    // 手入力でバーコードを調べると、前に登録した名前が返る
    const p = (await t.call('GET', '/api/products/4902720152341')).body;
    assert.equal(p.learnedName, milk.name);
  } finally { t.close(); }
});

test('文字から日付を読む', () => {
  const d = (s) => findDates(s, '2026-12-07').map((x) => x.date);
  assert.deepEqual(d('賞味期限 26.12.10'), ['2026-12-10']);
  assert.deepEqual(d('消費期限2026年12月8日'), ['2026-12-08']);
  assert.deepEqual(d('賞味期限 2027/1/5'), ['2027-01-05']);
  assert.deepEqual(d('２０２６．１２．２０'), ['2026-12-20']);
  assert.deepEqual(d('令和9年1月3日'), ['2027-01-03']);
  assert.deepEqual(d('12月9日'), ['2026-12-09']);
  assert.equal(findDates('1.10', '2026-12-07')[0].date, '2027-01-10'); // 年なし→来年と推測
  assert.equal(findDates('1.10', '2026-12-07')[0].yearGuessed, true);
  assert.deepEqual(d('4902720152341'), []); // バーコードの数字は日付にしない
  assert.deepEqual(d('26.02.30'), []); // 存在しない日付
});

test('認識結果の組み立て（文字・日付・バーコードの対応付け）', () => {
  const raw = {
    barcodes: [{ value: '4974502800122', box: { x: 0.55, y: 0.5, w: 0.3, h: 0.2 } }],
    texts: [
      { text: '牛乳', confidence: 1, box: { x: 0.05, y: 0.2, w: 0.1, h: 0.05 } },
      { text: '賞味期限 26.12.10', confidence: 1, box: { x: 0.05, y: 0.3, w: 0.3, h: 0.05 } },
      { text: '鶏むね肉', confidence: 1, box: { x: 0.55, y: 0.2, w: 0.15, h: 0.05 } },
      { text: '消費期限 26.12.06', confidence: 1, box: { x: 0.55, y: 0.3, w: 0.3, h: 0.05 } },
    ],
    labels: [],
  };
  const c = buildCandidates(raw, () => null, '2026-12-07');
  assert.equal(c.length, 2);
  const by = Object.fromEntries(c.map((x) => [x.name, x]));
  assert.deepEqual([by['牛乳'].expiryType, by['牛乳'].expiryDate, by['牛乳'].status], ['best', '2026-12-10', 'auto']);
  assert.deepEqual([by['鶏むね肉'].barcode, by['鶏むね肉'].expiryType, by['鶏むね肉'].expiryDate, by['鶏むね肉'].status], ['4974502800122', 'consume', '2026-12-06', 'check']);
  assert.ok(by['鶏むね肉'].warnings.some((w) => w.includes('消費期限が過ぎています')));
  // 何も読めなければ候補なし（偽の結果を作らない）
  assert.deepEqual(buildCandidates({ barcodes: [], texts: [], labels: [{ label: 'document', confidence: 0.9 }] }), []);
});

test('旧版の写真アップロード・サーバー認識は終了（410）', async () => {
  const t = await setup();
  try {
    const img = fs.readFileSync(path.join(__dirname, 'fixtures', 'photo-lettuce.png'));
    const up = await t.call('POST', '/api/uploads', img, 'image/png');
    assert.equal(up.status, 410);
    assert.match(up.body.error, /再読み込み/);
    assert.equal((await t.call('POST', '/api/uploads/123-abc.jpg/recognize')).status, 410);
    assert.equal(fs.readdirSync(path.join(t.dir, 'uploads')).length, 0); // 写真はサーバーに保存されない
    // 以前に登録した写真は引き続き表示できる
    fs.writeFileSync(path.join(t.dir, 'uploads', '1-old.jpg'), img);
    const res = await fetch(`${t.base()}/uploads/1-old.jpg`);
    assert.equal(res.status, 200);
    const st = await t.call('GET', '/api/status');
    assert.equal(st.body.recognition.mode, 'device');
  } finally { t.close(); }
});

test('バーコードから商品画像を調べる（通信部分は差し替え）', async () => {
  const t = await setup();
  const realFetch = global.fetch;
  let calls = 0;
  global.fetch = async (url, opt) => {
    if (!String(url).startsWith('https://world.openfoodfacts.org/')) return realFetch(url, opt);
    calls++;
    const code = String(url).match(/product\/(\d+)/)[1];
    const body = code === '4901234567894'
      ? { status: 1, product: { product_name: 'テストソース', image_front_small_url: 'https://images.openfoodfacts.org/x.jpg' } }
      : code === '4900000000003'
        ? { status: 1, product: { product_name: '怪しい', image_front_small_url: 'https://evil.example/x.jpg' } }
        : { status: 0 };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  delete process.env.DISABLE_PRODUCT_LOOKUP;
  try {
    const p = (await t.call('GET', '/api/products/4901234567894')).body;
    assert.deepEqual([p.found, p.name, p.imageUrl], [true, 'テストソース', 'https://images.openfoodfacts.org/x.jpg']);
    await t.call('GET', '/api/products/4901234567894');
    assert.equal(calls, 1); // 2回目はキャッシュ
    const evil = (await t.call('GET', '/api/products/4900000000003')).body;
    assert.equal(evil.imageUrl, ''); // 想定外のホストの画像は使わない
    assert.equal((await t.call('GET', '/api/products/4900000000010')).body.found, false);
    assert.equal((await t.call('GET', '/api/products/abc')).status, 404);
    const it = (await t.call('POST', '/api/items', { ...milk, barcode: '4901234567894' })).body;
    assert.equal(it.productImage, 'https://images.openfoodfacts.org/x.jpg');
    global.fetch = async (url, opt) => { if (String(url).includes('openfoodfacts')) throw new Error('offline'); return realFetch(url, opt); };
    const off = (await t.call('GET', '/api/products/4911111111110')).body;
    assert.equal(off.found, false);
    assert.match(off.error, /取得できません/);
  } finally {
    global.fetch = realFetch;
    process.env.DISABLE_PRODUCT_LOOKUP = '1';
    t.close();
  }
});

test('スマホで読んだバーコードから候補を作る', async () => {
  const t = await setup();
  try {
    await t.call('POST', '/api/items', { ...milk, barcode: '4902720152341' });
    const r = await t.call('POST', '/api/barcodes/candidates', { barcodes: [
      { value: '4902720152341', box: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 } },
      { value: '4902720152341' }, // 位置の無いものは使わない
      { value: '4902720152341', box: { x: 0.11, y: 0.2, w: 0.3, h: 0.1 } }, // 同じ位置の読み直しは1つに
      { value: 'bad code!' }, // 不正な値は無視
      { value: '4974502800122', box: { x: 0.6, y: 0.2, w: 0.3, h: 0.1 } },
    ] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.candidates.map((c) => [c.barcode, c.name]), [['4902720152341', '牛乳'], ['4974502800122', '']]);
    assert.equal(r.body.candidates[0].storage, 'fridge');
    // スマホで読んだ文字から期限の日付を対応付ける
    const r2 = await t.call('POST', '/api/barcodes/candidates', {
      barcodes: [{ value: '4974502800122', box: { x: 0.6, y: 0.6, w: 0.3, h: 0.1 } }],
      texts: [
        { text: '鶏むね肉', confidence: 0.9, box: { x: 0.6, y: 0.2, w: 0.2, h: 0.08 } },
        { text: '消費期限2026年12月8日', confidence: 0.9, box: { x: 0.6, y: 0.4, w: 0.3, h: 0.06 } },
      ],
    });
    assert.deepEqual(r2.body.candidates.map((c) => [c.name, c.barcode, c.expiryType, c.expiryDate, c.status]),
      [['鶏むね肉', '4974502800122', 'consume', '2026-12-08', 'auto']]);
  } finally { t.close(); }
});

test('消費期限切れの食材はレシピの材料にしない', () => {
  const { recommend } = require('../src/recipes');
  const ham = { id: 1, name: 'ハム', expiryType: 'consume', urgency: 'expired', daysLeft: -1 };
  const egg = { id: 2, name: 'たまご', expiryType: 'best', urgency: 'expired', daysLeft: -2 };
  const r = recommend([ham, egg]).find((x) => x.id === 'omelette');
  assert.equal(r.ingredients.find((i) => i.name === 'ハム').inStock, false);
  assert.equal(r.ingredients.find((i) => i.name === 'たまご').inStock, true); // 賞味期限切れは残す
});

test('期限の書き方（区切りなし・令和・OCRの誤り）と、期限でない数字の除外', () => {
  const { findDates, validBarcode } = require('../src/recognize');
  const d = (s) => findDates(s, '2026-12-07').filter((x) => x.kind !== 'other').map((x) => x.date);
  assert.deepEqual(d('賞味期限 20261210'), ['2026-12-10']);
  assert.deepEqual(d('消費期限 261210'), ['2026-12-10']);
  assert.deepEqual(d('20261210'), []); // 期限の言葉が無い区切りなしの数字は日付にしない（ロット番号の可能性）
  assert.deepEqual(d('賞味期限 R8.12.10'), ['2026-12-10']);
  assert.deepEqual(d('賞味期限 2O26.l2.1O'), ['2026-12-10']); // O→0、l→1
  assert.deepEqual(d('賞味期限 ２０２６年１２月１０日'), ['2026-12-10']);
  assert.deepEqual(d('製造日 26.12.01'), []); // 製造日は期限ではない
  assert.equal(findDates('製造日 26.12.01 賞味期限 26.12.10', '2026-12-07').find((x) => x.kind === 'expiry').date, '2026-12-10');
  assert.deepEqual(d('LOT 261210'), []);
  assert.deepEqual(d('賞味期限 26ー12ー10'), ['2026-12-10']);
  assert.deepEqual(d('価格 1,280円'), []);
  assert.equal(validBarcode('4902720152341'), true);
  assert.equal(validBarcode('4902720152342'), false); // チェックデジット違い
  assert.equal(validBarcode('49027201'), false);
});

test('対応付け：同じJANの別個体・距離の上限・曖昧なときは要確認', () => {
  const box = (x, y, w = 0.12, h = 0.04) => ({ x, y, w, h });
  // 同じ牛乳（同じJAN）が2本、期限が違う
  // 長音のある食材名（ヨーグルト）も名前として読める
  assert.equal(buildCandidates({ barcodes: [], texts: [{ text: 'ヨーグルト', confidence: 0.9, box: box(0.1, 0.1) }] }, () => null, '2026-12-07')[0].name, 'ヨーグルト');
  const two = buildCandidates({
    barcodes: [{ value: '4902720152341', box: box(0.1, 0.3) }, { value: '4902720152341', box: box(0.6, 0.3) }],
    texts: [
      { text: '牛乳', confidence: 0.95, box: box(0.1, 0.1) }, { text: '賞味期限 26.12.10', confidence: 0.95, box: box(0.1, 0.2) },
      { text: '牛乳', confidence: 0.95, box: box(0.6, 0.1) }, { text: '賞味期限 26.12.20', confidence: 0.95, box: box(0.6, 0.2) },
    ],
  }, () => null, '2026-12-07');
  assert.deepEqual(two.map((c) => [c.barcode, c.expiryDate, c.status]).sort(), [['4902720152341', '2026-12-10', 'auto'], ['4902720152341', '2026-12-20', 'auto']]);
  // 期限が商品から遠い → 結びつけず、名前の無い候補として残す
  const far = buildCandidates({
    barcodes: [{ value: '4902720152341', box: box(0.05, 0.05) }],
    texts: [{ text: '消費期限 26.12.09', confidence: 0.95, box: box(0.8, 0.9) }],
  }, () => null, '2026-12-07');
  assert.equal(far.length, 2);
  assert.equal(far.find((c) => c.barcode).expiryDate, '');
  assert.ok(far.find((c) => !c.barcode).warnings.some((w) => w.includes('どの商品の期限か分かりません')));
  // 2つの商品のちょうど間にある期限 → どちらか分からないので自動確定しない
  const mid = buildCandidates({
    barcodes: [{ value: '4902720152341', box: box(0.1, 0.3) }, { value: '4974502800122', box: box(0.4, 0.3) }],
    texts: [{ text: '牛乳', confidence: 0.95, box: box(0.1, 0.25, 0.1, 0.03) }, { text: '鶏むね肉', confidence: 0.95, box: box(0.4, 0.25, 0.1, 0.03) }, { text: '消費期限 26.12.09', confidence: 0.95, box: box(0.26, 0.36, 0.1, 0.03) }],
  }, () => null, '2026-12-07');
  const dated = mid.filter((c) => c.expiryDate);
  assert.equal(dated.length, 1);
  assert.equal(dated[0].status, 'check');
  assert.ok(dated[0].warnings.some((w) => w.includes('隣の商品')));
  // 期限の言葉が無い日付・製造日しか無い → 自動確定しない／期限にしない
  const mfg = buildCandidates({
    barcodes: [{ value: '4902720152341', box: box(0.1, 0.3) }],
    texts: [{ text: '製造日 26.12.01', confidence: 0.95, box: box(0.1, 0.25) }],
  }, () => null, '2026-12-07');
  assert.equal(mfg[0].expiryDate, '');
  // 末尾の欠けた読み（12月1）と、続きまで読めた読み（12月17）が両方あれば、続きのある方を使う（要確認のまま）
  const cutDay = buildCandidates({
    barcodes: [{ value: '4902720152341', box: box(0.1, 0.3) }],
    texts: [{ text: '消費期限令和8年12月1', confidence: 0.9, box: box(0.1, 0.25) }, { text: '消費期限令和8年12月171', confidence: 0.9, box: box(0.1, 0.24) }],
  }, () => null, '2026-12-07');
  assert.equal(cutDay[0].expiryDate, '2026-12-17');
  assert.equal(cutDay[0].status, 'check');
  // チェックデジットの合わないバーコードは使わない
  assert.deepEqual(buildCandidates({ barcodes: [{ value: '4902720152342', box: box(0.1, 0.1) }], texts: [] }, () => null, '2026-12-07'), []);
});
