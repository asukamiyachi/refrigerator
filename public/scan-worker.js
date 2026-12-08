// バーコード読み取り用の Web Worker（画面を固めないよう、重い処理はこちらで行う）
// エンジン: zxing-wasm（ZXing-C++ を WebAssembly にしたもの、MIT / Apache-2.0）。Android Chrome・iOS Safari の両方で動く。
// 1枚の写真から複数のバーコードを、回転・小さいもの・反転も含めて探す。
// 受け取る: { id, image: ImageData, tiles: [[x,y,w,h] 0〜1] }
// 返す:     { id, codes: [{ value, format, box:{x,y,w,h}(0〜1), engine, pass }], ms }
/* global ZXingWASM */
importScripts('/vendor/zxing-wasm/zxing-reader.js');

let ready = null;
function prepare() {
  ready ||= ZXingWASM.prepareZXingModule({
    // 既定では CDN から読み込むので、必ず自分のサーバーの wasm を使う
    overrides: { locateFile: (p, prefix) => (p.endsWith('.wasm') ? '/vendor/zxing-wasm/zxing_reader.wasm' : prefix + p) },
    fireImmediately: true,
  });
  return ready;
}

// UPC-E は日本の食品にはほぼ無く、誤読の原因になるので読まない
const FORMATS = ['EAN13', 'EAN8', 'UPCA'];
const OPTS = { formats: FORMATS, tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 40 };

function crop(img, x, y, w, h) {
  const out = new ImageData(w, h);
  const src = img.data, dst = out.data, W = img.width;
  for (let r = 0; r < h; r++) {
    const s = ((y + r) * W + x) * 4;
    dst.set(src.subarray(s, s + w * 4), r * w * 4);
  }
  return out;
}

function toBox(pos, ox, oy, W, H) {
  const pts = [pos.topLeft, pos.topRight, pos.bottomRight, pos.bottomLeft];
  const xs = pts.map((p) => p.x + ox), ys = pts.map((p) => p.y + oy);
  let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  // 1次元バーコードは位置が「線」で返ることがあるので、幅に合わせて高さを持たせる
  if (y1 - y0 < (x1 - x0) * 0.25) { const c = (y0 + y1) / 2, h = (x1 - x0) * 0.35; y0 = c - h; y1 = c + h; }
  if (x1 - x0 < (y1 - y0) * 0.25) { const c = (x0 + x1) / 2, w = (y1 - y0) * 0.35; x0 = c - w; x1 = c + w; }
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W, x1); y1 = Math.min(H, y1);
  return { x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H };
}

/** ぼけを少し戻す（アンシャープマスク：自分×5 − 上下左右） */
function sharpenImage(img) {
  const { width: w, height: h, data: s } = img;
  const out = new ImageData(w, h), d = out.data;
  d.set(s);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const v = 5 * s[i + c] - s[i + c - 4] - s[i + c + 4] - s[i + c - w * 4] - s[i + c + w * 4];
        d[i + c] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
  }
  return out;
}

self.onmessage = async (e) => {
  const { id, image, tiles = [], angles = [], sharpen = false, opts = {} } = e.data;
  const o = { ...OPTS, ...opts };
  const t0 = performance.now();
  try {
    await prepare();
    const W = image.width, H = image.height;
    const codes = [];
    const add = (results, ox, oy, pass) => {
      for (const r of results) {
        if (!r.isValid || !r.text) continue; // チェックデジットが合わないものは捨てる
        const q = r.position;
        // 四隅（向きつき）。ラベルの傾きを直して文字を読み直すのに使う
        const quad = [q.topLeft, q.topRight, q.bottomRight, q.bottomLeft].map((p) => ({ x: (p.x + ox) / W, y: (p.y + oy) / H }));
        codes.push({ value: r.text, format: r.format, box: toBox(q, ox, oy, W, H), quad, engine: 'zxing-wasm', pass });
      }
    };
    // 1) 写真全体
    add(await ZXingWASM.readBarcodes(image, o), 0, 0, 'full');
    // 2) 区画ごと（小さいバーコードを高い解像度のまま探す）
    for (const [rx, ry, rw, rh] of tiles) {
      const x = Math.round(rx * W), y = Math.round(ry * H);
      const w = Math.min(W - x, Math.round(rw * W)), h = Math.min(H - y, Math.round(rh * H));
      if (w < 40 || h < 40) continue;
      add(await ZXingWASM.readBarcodes(crop(image, x, y, w, h), o), x, y, 'tile');
    }
    // 3) 斜めに写ったもの：写真を回して読み直す（ZXing は横向き・縦向きしか探さないため）
    if (angles.length) {
      const found = new Set(codes.map((c) => c.value));
      const bmp = await createImageBitmap(image);
      const extra = new Map(); // 値 → { code, n }
      for (const deg of angles) {
        const a = (deg * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
        const nw = Math.ceil(Math.abs(W * cos) + Math.abs(H * sin)), nh = Math.ceil(Math.abs(W * sin) + Math.abs(H * cos));
        const cv = new OffscreenCanvas(nw, nh);
        const g = cv.getContext('2d', { willReadFrequently: true });
        g.fillStyle = '#808080'; g.fillRect(0, 0, nw, nh);
        g.translate(nw / 2, nh / 2); g.rotate(a); g.drawImage(bmp, -W / 2, -H / 2);
        let img = g.getImageData(0, 0, nw, nh);
        if (sharpen) img = sharpenImage(img);
        // 回した画像の座標 → 元の写真の座標
        const back = (p) => { const dx = p.x - nw / 2, dy = p.y - nh / 2; return { x: dx * cos + dy * sin + W / 2, y: -dx * sin + dy * cos + H / 2 }; };
        for (const r of await ZXingWASM.readBarcodes(img, o)) {
          if (!r.isValid || !r.text || found.has(r.text)) continue;
          if (extra.has(r.text)) { extra.get(r.text).n++; continue; }
          const q = r.position;
          const pts = { topLeft: back(q.topLeft), topRight: back(q.topRight), bottomRight: back(q.bottomRight), bottomLeft: back(q.bottomLeft) };
          const quad = [pts.topLeft, pts.topRight, pts.bottomRight, pts.bottomLeft].map((p) => ({ x: p.x / W, y: p.y / H }));
          extra.set(r.text, { n: 1, code: { value: r.text, format: r.format, box: toBox(pts, 0, 0, W, H), quad, engine: 'zxing-wasm', pass: `rot${deg}` } });
        }
      }
      bmp.close();
      // 回して読めたものは誤読が混ざりやすいので、日本の商品（45/49 始まり）か、2つ以上の角度で同じ値が読めたものだけ採用
      for (const [v, { n, code }] of extra) if (n >= 2 || /^4[59]/.test(v)) codes.push(code);
    }
    self.postMessage({ id, codes, ms: Math.round(performance.now() - t0) });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err), ms: Math.round(performance.now() - t0) });
  }
};
