// HTTPサーバー（API と画面ファイルの配信）
// 外部ライブラリは使わず、Node.js 標準の http モジュールだけで書いています。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { openDb, createRepo, ValidationError } = require('./db');
const { buildCandidates } = require('./recognize');
const { recommend } = require('./recipes');
const { FOODS } = require('./foods');
const dates = require('./dates');
const { createAuth } = require('./auth');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
// 評価ページを出すか（開発時だけ。Vercel や BENCH=0 では出さない）
const BENCH = !process.env.VERCEL && process.env.NODE_ENV !== 'production' && process.env.BENCH !== '0';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon',
  '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm',
};

async function createApp({ dbPath, dataDir, dbUrl, dbAuthToken, auth = createAuth() }) {
  const db = await openDb(dbUrl ? { url: dbUrl, authToken: dbAuthToken } : { path: dbPath });
  const repo = createRepo(db);
  const uploadDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  // 起動時：どの食材にも使われていない1日以上前のアップロード画像を片付ける
  for (const f of fs.readdirSync(uploadDir)) {
    const p = path.join(uploadDir, f);
    if (Date.now() - fs.statSync(p).mtimeMs > 86400000 && !(await repo.photoInUse(f))) fs.rmSync(p, { force: true });
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };

  const readBody = (req, limit) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(Object.assign(new Error(`ファイルが大きすぎます（${Math.round(limit / 1024 / 1024)}MBまで）`), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

  /** 本文（JSON のオブジェクト）を読む。Content-Type・形・大きさを確かめる */
  const readJson = async (req) => {
    const type = String(req.headers['content-type'] || '');
    if (!/^application\/json\b/i.test(type)) throw Object.assign(new ValidationError('Content-Type は application/json にしてください'), { status: 415 });
    const buf = await readBody(req, 1024 * 1024);
    let v;
    try {
      v = JSON.parse(buf.toString('utf8') || '{}');
    } catch {
      throw new ValidationError('JSONの形式が正しくありません');
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ValidationError('データの形式が正しくありません');
    return v;
  };

  const uploadPath = (id) => {
    if (!/^[a-z0-9-]+\.jpg$/.test(id)) throw new ValidationError('画像の指定が正しくありません');
    const p = path.join(uploadDir, id);
    if (!fs.existsSync(p)) throw Object.assign(new Error('画像が見つかりません'), { status: 404 });
    return p;
  };

  // ---------- ルーティング ----------
  const routes = [
    ['GET', /^\/api\/summary$/, async () => {
      const { active, ...s } = await repo.summary();
      return { ...s, recipes: recommend(active) };
    }],
    ['GET', /^\/api\/items\/counts$/, (_req, _m, url) => repo.countItems(Object.fromEntries(url.searchParams))],
    ['GET', /^\/api\/items$/, (_req, _m, url) => repo.listItems(Object.fromEntries(url.searchParams))],
    ['POST', /^\/api\/items$/, async (req) => repo.createItem(await readJson(req), req.headers['idempotency-key']), 201],
    ['POST', /^\/api\/items\/bulk$/, async (req) => repo.createItems((await readJson(req))?.items, req.headers['idempotency-key']), 201],
    ['POST', /^\/api\/items\/actions$/, async (req) => {
      const b = await readJson(req);
      if (b.action === 'move') return repo.moveItems(b.ids, b.storage);
      return repo.finishItems(b.ids, b.action);
    }],
    ['GET', /^\/api\/items\/(\d+)$/, (_r, m) => repo.getItem(m[1])],
    ['PATCH', /^\/api\/items\/(\d+)$/, async (req, m) => repo.updateItem(m[1], await readJson(req))],
    ['DELETE', /^\/api\/items\/(\d+)$/, (_r, m) => repo.deleteItem(m[1])],
    ['GET', /^\/api\/products\/(\d{8,14})$/, async (_r, m) => {
      // 前にこのアプリで登録した名前があれば一緒に返す（ネットの商品データベースより優先して使う）
      const [p, learnedName] = await Promise.all([repo.products.lookup(m[1]), repo.barcodeName(m[1])]);
      return { ...p, learnedName };
    }],
    ['GET', /^\/api\/history$/, (_r, _m, url) => repo.history(url.searchParams.get('limit'))],
    ['GET', /^\/api\/settings$/, () => repo.getSettings()],
    ['PUT', /^\/api\/settings$/, async (req) => repo.updateSettings(await readJson(req))],
    ['GET', /^\/api\/catalog$/, () => FOODS.map(({ name, image, storage, expiryType, days }) => ({ name, image, storage, expiryType, days }))],
    ['GET', /^\/api\/status$/, async () => ({ today: dates.today(), recognition: { ok: false, mode: 'device', reason: '写真はスマホの中で読み取ります' }, temporary: !!process.env.VERCEL && !process.env.TURSO_DATABASE_URL })],
    // 旧版（Macで画像認識していた頃）の画面からの写真アップロード。今は写真をサーバーに送らない
    ['POST', /^\/api\/uploads$/, () => { throw Object.assign(new Error('写真のアップロードは終了しました。画面を再読み込みしてください（写真はスマホの中で読み取ります）'), { status: 410 }); }],
    ['DELETE', /^\/api\/uploads\/([a-z0-9-]+\.jpg)$/, async (_r, m) => {
      const p = uploadPath(m[1]);
      if (await repo.photoInUse(m[1])) return { id: m[1], kept: true }; // 登録済み食材の写真は消さない
      fs.rmSync(p, { force: true });
      return { id: m[1], deleted: true };
    }],
    ['POST', /^\/api\/uploads\/([a-z0-9-]+\.jpg)\/recognize$/, () => { throw Object.assign(new Error('サーバーでの画像認識は終了しました。画面を再読み込みしてください'), { status: 410 }); }],
    // スマホのブラウザ内で読んだバーコード・文字から候補を作る（写真そのものは受け取らない）
    ['POST', /^\/api\/barcodes\/candidates$/, async (req) => {
      const body = await readJson(req);
      const n = (v) => Math.min(1, Math.max(0, Number(v) || 0));
      const box = (bx) => { bx = bx || {}; const x = n(bx.x), y = n(bx.y); return { x, y, w: Math.min(n(bx.w), 1 - x), h: Math.min(n(bx.h), 1 - y) }; };
      const label = (v) => String(v || '').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 20);
      // 同じJANでも位置が違えば別の商品なので、値だけで重複を消さない（位置の重なりでまとめるのは buildCandidates）
      const barcodes = [];
      for (const b of Array.isArray(body.barcodes) ? body.barcodes.slice(0, 60) : []) {
        const value = String(b?.value || '');
        if (!/^[0-9A-Za-z]{4,32}$/.test(value) || !b.box) continue; // 位置の無いものは対応付けできないので使わない
        barcodes.push({ value, box: box(b.box), format: label(b.format), engine: label(b.engine) });
      }
      // スマホで読んだ文字（期限の日付・食材名を探す）
      const texts = [];
      for (const t of Array.isArray(body.texts) ? body.texts.slice(0, 400) : []) {
        const text = String(t?.text || '').slice(0, 200).trim();
        if (!text) continue;
        texts.push({ text, confidence: n(t.confidence), box: box(t.box) });
      }
      const known = {};
      for (const v of new Set(barcodes.map((b) => b.value))) known[v] = await repo.barcodeName(v);
      return enrich({
        fast: true,
        candidates: buildCandidates({ texts, barcodes }, (c) => known[c] || null, dates.today()),
        raw: { texts: texts.map((t) => t.text), barcodes: [...new Set(barcodes.map((b) => b.value))] },
      });
    }],
  ];

  async function enrich(r) {
      // バーコードがあれば、ネットの商品データベースで名前と画像を調べる
      // 同じJANの商品が複数あっても、問い合わせは1回だけ
      const once = new Map();
      await Promise.all(r.candidates.filter((c) => c.barcode).map(async (c) => {
        // 外部の商品データベースは遅いことがあるので、0.3秒で待つのをやめる（問い合わせ自体は続き、結果は保存される。
        // 画面は後から /api/products/:code で取り直す）
        if (!once.has(c.barcode)) {
          const job = repo.products.lookup(c.barcode).catch(() => ({ found: false }));
          once.set(c.barcode, r.fast ? Promise.race([job, new Promise((ok) => setTimeout(() => ok({ found: false, pending: true }), 300))]) : job);
        }
        const p = await once.get(c.barcode);
        if (p.found) {
          c.productImage = p.imageUrl;
          if (!c.name && p.name) {
            c.name = p.name;
            c.nameSource = 'product';
            c.nameEvidence = `Open Food Facts の商品名（${c.barcode}）`;
            c.warnings = c.warnings.filter((w) => !w.startsWith('バーコードは読めました')).concat('商品名はネットの商品データベースから取得しました。必要なら短く直してください');
          }
        }
      }));
      delete r.fast;
      return r;
  }

  // 評価用：生成した画像や読み取り結果を bench/ の下に保存する（開発環境だけ）
  const saveBench = (buf, url) => {
    const rel = String(url.searchParams.get('path') || '');
    if (!/^(data|results)\/[a-z0-9_-]+(\/[a-z0-9_-]+)?\.(png|jpg|json)$/.test(rel)) throw new ValidationError('保存先が正しくありません');
    const dest = path.join(ROOT, 'bench', rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    return { saved: rel, bytes: buf.length };
  };

  const serveStatic = (res, file, base) => {
    const p = path.resolve(base, '.' + path.sep + file);
    // 配信するフォルダの外（../ や、名前が似た隣のフォルダ）と、隠しファイル（.env など）は出さない
    if (!p.startsWith(base + path.sep) || p.split(path.sep).some((seg) => seg.startsWith('.')) || !fs.existsSync(p) || !fs.statSync(p).isFile()) return false;
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(p).pipe(res);
    return true;
  };

  const handler = async (req, res) => {
    let url, pathname;
    try {
      url = new URL(req.url, 'http://localhost');
      pathname = decodeURIComponent(url.pathname);
      if (pathname.includes('\0')) throw new Error('nul');
    } catch {
      return send(res, 400, { error: 'URLの形式が正しくありません' });
    }
    try {
      if (pathname.startsWith('/api/')) {
        // ---- ログイン（APP_PASSWORD が設定されているときだけ有効） ----
        if (req.method !== 'GET' && req.method !== 'HEAD' && !auth.sameOrigin(req)) return send(res, 403, { error: 'このページからの操作ではないため受け付けませんでした。アプリを開き直してください' });
        if (pathname === '/api/auth' && req.method === 'GET') return send(res, 200, { enabled: auth.enabled, loggedIn: auth.loggedIn(req) });
        if (pathname === '/api/login' && req.method === 'POST') {
          // Vercel では x-forwarded-for を Vercel が付ける。それ以外では偽装できるので接続元を使う
          const ip = process.env.VERCEL ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : String(req.socket.remoteAddress || '');
          if (auth.tooMany(ip)) return send(res, 429, { error: '何度も間違えたので、10分ほど待ってからもう一度試してください' });
          const cookie = auth.login((await readJson(req)).password);
          if (!cookie) { auth.failed(ip); return send(res, 401, { error: '合言葉が違います' }); }
          auth.succeeded(ip);
          return send(res, 200, { loggedIn: true }, { 'Set-Cookie': cookie });
        }
        if (pathname === '/api/logout' && req.method === 'POST') return send(res, 200, { loggedIn: false }, { 'Set-Cookie': auth.logoutCookie() });
        if (!auth.loggedIn(req)) return send(res, 401, { error: 'ログインしてください', auth: true });
        const pathMatched = routes.filter(([, re]) => re.test(pathname));
        const route = pathMatched.find(([m]) => m === req.method);
        if (!route) return send(res, pathMatched.length ? 405 : 404, { error: pathMatched.length ? '許可されていない操作です' : 'APIが見つかりません' });
        const result = await route[2](req, pathname.match(route[1]), url);
        return send(res, route[3] || 200, result);
      }
      if (pathname.startsWith('/uploads/')) {
        if (!auth.loggedIn(req)) return send(res, 401, { error: 'ログインしてください', auth: true });
        if (serveStatic(res, pathname.slice('/uploads/'.length), uploadDir)) return;
        return send(res, 404, { error: '画像が見つかりません' });
      }
      // 認識精度の評価ページ（開発用。公開版 Vercel では使わない）
      if (BENCH && pathname.startsWith('/bench/')) {
        if (req.method === 'POST' && pathname === '/bench/api/save') return send(res, 200, saveBench(await readBody(req, 30 * 1024 * 1024), url));
        if (pathname.startsWith('/bench/fixtures/') && serveStatic(res, pathname.slice('/bench/fixtures/'.length), path.join(ROOT, 'test', 'fixtures'))) return;
        if (serveStatic(res, pathname.slice('/bench/'.length) || 'index.html', path.join(ROOT, 'bench'))) return;
        return send(res, 404, { error: 'ファイルが見つかりません' });
      }
      if (serveStatic(res, pathname === '/' ? 'index.html' : pathname, PUBLIC)) return;
      // 画面のURL（/stock など）は index.html を返して、画面側で切り替える
      if (!path.extname(pathname)) return serveStatic(res, 'index.html', PUBLIC);
      send(res, 404, { error: 'ファイルが見つかりません' });
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e);
      // 500 番台は中身（DBのエラー文・パス等）を返さない
      send(res, status, status >= 500 ? { error: 'サーバーでエラーが起きました。少し待ってからもう一度試してください' } : { error: e.message, field: e.field, index: e.index });
    }
  };

  return { handler, db, repo };
}

if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(ROOT, 'data');
  const dbPath = process.env.DB_PATH || path.join(dataDir, 'app.db');
  const port = Number(process.env.PORT || 3000);
  createApp({ dbPath, dataDir, dbUrl: process.env.TURSO_DATABASE_URL, dbAuthToken: process.env.TURSO_AUTH_TOKEN }).then(({ handler }) => {
  // 127.0.0.1 だけで待ち受ける＝このMacからしか開けない（外部公開しない）
  http.createServer(handler).listen(port, '127.0.0.1', () => {
    console.log(`もんすたーれいぞうこ: http://localhost:${port}`);
    console.log(`データ: ${process.env.TURSO_DATABASE_URL ? 'Turso（' + process.env.TURSO_DATABASE_URL + '）' : dbPath}`);
  });
  });
}

module.exports = { createApp };
