// バーコード → 商品名・商品画像（インターネット経由）
// Open Food Facts（https://world.openfoodfacts.org）の無料・登録不要のAPIを使います。
// 送るのはバーコードの数字だけです。結果はDBに保存（キャッシュ）して、同じ問い合わせを繰り返さないようにします。
// 日本の商品は登録されていないことも多いので、見つからなければアプリ内のイラストを使います。
const dates = require('./dates');

const API = 'https://world.openfoodfacts.org/api/v2/product/';
const IMAGE_HOST = 'https://images.openfoodfacts.org/';
const RETRY_DAYS = 7; // 見つからなかった商品は7日後に再確認

function createProducts(db) {
  // テーブル（products）は db.js の openDb で作成済み
  const cached = (code) => db.get('SELECT * FROM products WHERE barcode = ?', code);
  const toResult = (r) => (r ? { barcode: r.barcode, found: !!r.found, name: r.name, imageUrl: r.image_url, source: 'Open Food Facts' } : null);

  /** キャッシュだけを見て、バーコード → 画像URL の対応を返す（一覧表示用・通信しない） */
  const imagesFor = async (codes) => {
    const list = [...new Set(codes.filter(Boolean))];
    if (!list.length) return {};
    const rows = await db.all(`SELECT barcode, image_url FROM products WHERE found = 1 AND barcode IN (${list.map(() => '?').join(',')})`, ...list);
    return Object.fromEntries(rows.map((r) => [r.barcode, r.image_url]));
  };

  /** 商品情報を調べる。通信に失敗しても例外にせず { error } を返す */
  const lookup = async (code) => {
    if (!/^\d{8,14}$/.test(String(code || ''))) return { barcode: code, found: false, error: 'バーコードの形式が正しくありません' };
    const c = await cached(code);
    if (c && (c.found || dates.diffDays(c.fetched_at.slice(0, 10), dates.today()) < RETRY_DAYS)) return toResult(c);
    if (process.env.DISABLE_PRODUCT_LOOKUP) return { barcode: code, found: false, error: '商品検索は無効になっています' };
    try {
      const res = await fetch(`${API}${code}.json?fields=product_name,product_name_ja,image_front_small_url,image_front_url`, {
        headers: { 'User-Agent': 'MonsterReizouko/1.0 (student project)' },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const p = data.status === 1 ? data.product || {} : null;
      let image = p ? p.image_front_small_url || p.image_front_url || '' : '';
      if (!image.startsWith(IMAGE_HOST)) image = ''; // 想定外のURLは使わない
      const name = p ? String(p.product_name_ja || p.product_name || '').trim().slice(0, 40) : '';
      const found = !!(p && (image || name));
      await db.run(
        `INSERT INTO products(barcode,found,name,image_url,fetched_at) VALUES (?,?,?,?,?)
         ON CONFLICT(barcode) DO UPDATE SET found=excluded.found, name=excluded.name, image_url=excluded.image_url, fetched_at=excluded.fetched_at`,
        code, found ? 1 : 0, name, image, dates.nowString());
      return toResult(await cached(code));
    } catch (e) {
      return { barcode: code, found: false, error: '商品情報を取得できませんでした（ネット接続を確認してください）' };
    }
  };

  return { lookup, imagesFor };
}

module.exports = { createProducts };
