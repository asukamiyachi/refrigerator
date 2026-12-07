// HTTPサーバー（API と画面ファイルの配信）
// 外部ライブラリは使わず、Node.js 標準の http モジュールだけで書いています。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { openDb, createRepo, ValidationError } = require('./db');
const { recognizeImage, ensureEngine, buildCandidates } = require('./recognize');
const { recommend } = require('./recipes');
const { FOODS } = require('./foods');
const dates = require('./dates');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon',
};
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp', 'image/gif', 'image/tiff'];
const MAX_UPLOAD = 20 * 1024 * 1024;

async function createApp({ dbPath, dataDir, dbUrl, dbAuthToken }) {
  const db = await openDb(dbUrl ? { url: dbUrl, authToken: dbAuthToken } : { path: dbPath });
  const repo = createRepo(db);
  const uploadDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  // 起動時：どの食材にも使われていない1日以上前のアップロード画像を片付ける
  for (const f of fs.readdirSync(uploadDir)) {
    const p = path.join(uploadDir, f);
    if (Date.now() - fs.statSync(p).mtimeMs > 86400000 && !(await repo.photoInUse(f))) fs.rmSync(p, { force: true });
  }

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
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

  const readJson = async (req) => {
    const buf = await readBody(req, 1024 * 1024);
    try {
      return JSON.parse(buf.toString('utf8') || '{}');
    } catch {
      throw new ValidationError('JSONの形式が正しくありません');
    }
  };

  /** アップロード画像を sips（macOS標準）で JPEG・最大2400pxに揃える。失敗したら元のまま */
  const normalizeImage = (src, dest, type) =>
    new Promise((resolve) => {
      if (process.platform !== 'darwin') {
        // macOS 以外（Vercel など）では変換できないので、そのまま保存する
        fs.copyFileSync(src, dest);
        return resolve(true);
      }
      execFile('sips', ['-s', 'format', 'jpeg', '-Z', '2400', src, '--out', dest], { timeout: 30000 }, (err) => {
        if (!err && fs.existsSync(dest)) return resolve(true);
        if (type === 'image/jpeg') { fs.copyFileSync(src, dest); return resolve(true); }
        resolve(false);
      });
    });

  const uploadPath = (id) => {
    if (!/^[a-z0-9-]+\.jpg$/.test(id)) throw new ValidationError('画像の指定が正しくありません');
    const p = path.join(uploadDir, id);
    if (!fs.existsSync(p)) throw Object.assign(new Error('画像が見つかりません'), { status: 404 });
    return p;
  };

  // ---------- ルーティング ----------
  const routes = [
    ['GET', /^\/api\/summary$/, async () => {
      const s = await repo.summary();
      return { ...s, recipes: recommend(await repo.listItems({ status: 'active' })) };
    }],
    ['GET', /^\/api\/items$/, (_req, _m, url) => repo.listItems(Object.fromEntries(url.searchParams))],
    ['POST', /^\/api\/items$/, async (req) => repo.createItem(await readJson(req)), 201],
    ['POST', /^\/api\/items\/bulk$/, async (req) => repo.createItems((await readJson(req)).items), 201],
    ['POST', /^\/api\/items\/actions$/, async (req) => {
      const b = await readJson(req);
      if (b.action === 'move') return repo.moveItems(b.ids, b.storage);
      return repo.finishItems(b.ids, b.action);
    }],
    ['GET', /^\/api\/items\/(\d+)$/, (_r, m) => repo.getItem(m[1])],
    ['PATCH', /^\/api\/items\/(\d+)$/, async (req, m) => repo.updateItem(m[1], await readJson(req))],
    ['DELETE', /^\/api\/items\/(\d+)$/, (_r, m) => repo.deleteItem(m[1])],
    ['GET', /^\/api\/products\/(\d{8,14})$/, (_r, m) => repo.products.lookup(m[1])],
    ['GET', /^\/api\/history$/, (_r, _m, url) => repo.history(url.searchParams.get('limit'))],
    ['GET', /^\/api\/settings$/, () => repo.getSettings()],
    ['PUT', /^\/api\/settings$/, async (req) => repo.updateSettings(await readJson(req))],
    ['GET', /^\/api\/catalog$/, () => FOODS.map(({ name, image, storage, expiryType, days }) => ({ name, image, storage, expiryType, days }))],
    ['GET', /^\/api\/status$/, async () => ({ today: dates.today(), recognition: await ensureEngine(), temporary: !!process.env.VERCEL && !process.env.TURSO_DATABASE_URL })],
    ['POST', /^\/api\/uploads$/, async (req) => {
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!IMAGE_TYPES.includes(type)) throw new ValidationError('画像ファイル（JPEG・PNG・HEIC・WebP）を選んでください');
      const buf = await readBody(req, MAX_UPLOAD);
      if (buf.length === 0) throw new ValidationError('空のファイルです');
      const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const tmp = path.join(uploadDir, id + '.upload');
      fs.writeFileSync(tmp, buf);
      const ok = await normalizeImage(tmp, path.join(uploadDir, id + '.jpg'), type);
      fs.rmSync(tmp, { force: true });
      if (!ok) throw new ValidationError('この画像は読み込めませんでした（壊れているか、未対応の形式です）');
      return { id: id + '.jpg', url: `/uploads/${id}.jpg` };
    }, 201],
    ['DELETE', /^\/api\/uploads\/([a-z0-9-]+\.jpg)$/, async (_r, m) => {
      const p = uploadPath(m[1]);
      if (await repo.photoInUse(m[1])) return { id: m[1], kept: true }; // 登録済み食材の写真は消さない
      fs.rmSync(p, { force: true });
      return { id: m[1], deleted: true };
    }],
    ['POST', /^\/api\/uploads\/([a-z0-9-]+\.jpg)\/recognize$/, async (_r, m) =>
    {
      return enrich(await recognizeImage(uploadPath(m[1]), (code) => repo.barcodeName(code), dates.today()));
    }],
    // スマホのブラウザ内で読んだバーコード・文字から候補を作る（サーバーの画像認識が無い環境用）
    ['POST', /^\/api\/barcodes\/candidates$/, async (req) => {
      const body = await readJson(req);
      const list = Array.isArray(body.barcodes) ? body.barcodes.slice(0, 20) : [];
      const barcodes = [];
      for (const b of list) {
        const value = String(b?.value || '');
        if (!/^[0-9A-Za-z]{4,32}$/.test(value) || barcodes.some((x) => x.value === value)) continue;
        const bx = b.box || {};
        const n = (v) => Math.min(1, Math.max(0, Number(v) || 0));
        barcodes.push({ value, box: { x: n(bx.x), y: n(bx.y), w: n(bx.w), h: n(bx.h) } });
      }
      // スマホで読んだ文字（期限の日付・食材名を探す）
      const texts = [];
      for (const t of Array.isArray(body.texts) ? body.texts.slice(0, 300) : []) {
        const text = String(t?.text || '').slice(0, 200).trim();
        if (!text) continue;
        const bx = t.box || {};
        const n = (v) => Math.min(1, Math.max(0, Number(v) || 0));
        texts.push({ text, confidence: n(t.confidence), box: { x: n(bx.x), y: n(bx.y), w: n(bx.w), h: n(bx.h) } });
      }
      const known = {};
      for (const b of barcodes) known[b.value] = await repo.barcodeName(b.value);
      return enrich({
        candidates: buildCandidates({ texts, barcodes, labels: [] }, (c) => known[c] || null, dates.today()),
        raw: { texts: texts.map((t) => t.text), barcodes: barcodes.map((b) => b.value), labels: [] },
      });
    }],
  ];

  async function enrich(r) {
      // バーコードがあれば、ネットの商品データベースで名前と画像を調べる
      await Promise.all(r.candidates.filter((c) => c.barcode).map(async (c) => {
        const p = await repo.products.lookup(c.barcode);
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
      return r;
  }

  const serveStatic = (res, file, base) => {
    const p = path.normalize(path.join(base, file));
    if (!p.startsWith(base) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return false;
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(p).pipe(res);
    return true;
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    try {
      if (pathname.startsWith('/api/')) {
        const pathMatched = routes.filter(([, re]) => re.test(pathname));
        const route = pathMatched.find(([m]) => m === req.method);
        if (!route) return send(res, pathMatched.length ? 405 : 404, { error: pathMatched.length ? '許可されていない操作です' : 'APIが見つかりません' });
        const result = await route[2](req, pathname.match(route[1]), url);
        return send(res, route[3] || 200, result);
      }
      if (pathname.startsWith('/uploads/')) {
        if (serveStatic(res, pathname.slice('/uploads/'.length), uploadDir)) return;
        return send(res, 404, { error: '画像が見つかりません' });
      }
      if (serveStatic(res, pathname === '/' ? 'index.html' : pathname, PUBLIC)) return;
      // 画面のURL（/stock など）は index.html を返して、画面側で切り替える
      if (!path.extname(pathname)) return serveStatic(res, 'index.html', PUBLIC);
      send(res, 404, { error: 'ファイルが見つかりません' });
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e);
      send(res, status, { error: status >= 500 && !e.message ? 'サーバーでエラーが起きました' : e.message, field: e.field, index: e.index });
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
    ensureEngine().then((r) => console.log(r.ok ? '画像認識: 使用可能（macOS Vision）' : '画像認識: 使用不可 - ' + r.reason));
  });
  });
}

module.exports = { createApp };
