// 比較用：改修前（main a828bdb）のスマホ内バーコード・文字読み取り。ベンチマークの Before 計測だけに使う
const localFiles = new Map(); // id → File（元の解像度で読むため。画面更新で消えたら縮小画像で読む）
let zxingLoad = null;
function loadZxing() {
  if (window.ZXing) return Promise.resolve(window.ZXing);
  zxingLoad ||= new Promise((ok, ng) => {
    const s = document.createElement('script');
    s.src = '/vendor/zxing.min.js';
    s.onload = () => ok(window.ZXing);
    s.onerror = () => { zxingLoad = null; ng(new Error('読み取り機能を読み込めませんでした')); };
    document.head.appendChild(s);
  });
  return zxingLoad;
}
async function loadBitmap(src) {
  if (src instanceof Blob && window.createImageBitmap) {
    try { return await createImageBitmap(src, { imageOrientation: 'from-image' }); } catch { /* 下で読む */ }
  }
  const img = new Image();
  img.src = src instanceof Blob ? URL.createObjectURL(src) : src;
  await img.decode();
  return img;
}
function toCanvas(img, max) {
  const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
  const k = Math.min(1, max / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * k); c.height = Math.round(h0 * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}
/** 写真を端末内で縮小して保存用の画像にする */
async function makeLocalPhoto(file) {
  const c = toCanvas(await loadBitmap(file), 900);
  return c.toDataURL('image/jpeg', 0.72);
}
/** 写真の中のバーコードをすべて探す → [{value, box}]（boxは0〜1の比率） */
async function scanBarcodes(src) {
  const canvas = toCanvas(await loadBitmap(src), 1800);
  const W = canvas.width, H = canvas.height;
  const found = new Map();
  const add = (value, x, y, w, h) => {
    if (!value || found.has(value)) return;
    found.set(value, { value, box: { x: Math.max(0, x / W), y: Math.max(0, y / H), w: Math.min(1, w / W), h: Math.min(1, h / H) } });
  };
  // 1) 端末の機能（Android Chrome など）
  if ('BarcodeDetector' in window) {
    try {
      const det = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'] });
      for (const r of await det.detect(canvas)) { const b = r.boundingBox; add(r.rawValue, b.x, b.y, b.width, b.height); }
      if (found.size) return [...found.values()];
    } catch { /* ZXing で読む */ }
  }
  // 2) ZXing（iPhone など）。全体＋重なりのある区画ごとに読み、複数のバーコードを拾う
  const Z = await loadZxing();
  const reader = new Z.MultiFormatReader();
  const hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E, Z.BarcodeFormat.CODE_128]);
  hints.set(Z.DecodeHintType.TRY_HARDER, true);
  reader.setHints(hints);
  const regions = [[0, 0, 1, 1], [0, 0, 1, .55], [0, .45, 1, .55], [0, 0, .6, .6], [.4, 0, .6, .6], [0, .4, .6, .6], [.4, .4, .6, .6], [0, .3, 1, .4]];
  for (const [rx, ry, rw, rh] of regions) {
    const sx = Math.round(rx * W), sy = Math.round(ry * H), sw = Math.round(rw * W), sh = Math.round(rh * H);
    const sub = document.createElement('canvas');
    sub.width = sw; sub.height = sh;
    sub.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    try {
      const r = reader.decode(new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(sub))));
      const pts = r.getResultPoints() || [];
      const xs = pts.map((p) => p.getX()), ys = pts.map((p) => p.getY());
      const x0 = Math.min(...xs), x1 = Math.max(...xs), yc = ys.reduce((a, b) => a + b, 0) / (ys.length || 1);
      const bw = Math.max(x1 - x0, sw * .1);
      add(r.getText(), sx + x0, sy + yc - bw * .3, bw, bw * .6);
    } catch { /* この区画には無い */ }
    reader.reset();
    await new Promise((r) => setTimeout(r, 0)); // 画面を固めない
  }
  return [...found.values()];
}
// 文字読み取り（Tesseract.js・日本語）。初回だけ約6MBを読み込む
let ocrWorker = null;
async function getOcr() {
  if (ocrWorker) return ocrWorker;
  ocrWorker = (async () => {
    if (!window.Tesseract) {
      await new Promise((ok, ng) => {
        const s = document.createElement('script');
        s.src = '/vendor/ocr/tesseract.min.js';
        s.onload = ok; s.onerror = () => ng(new Error('文字読み取りを読み込めませんでした'));
        document.head.appendChild(s);
      });
    }
    return window.Tesseract.createWorker('jpn', 1, {
      workerPath: '/vendor/ocr/worker.min.js', corePath: '/vendor/ocr/core', langPath: '/vendor/ocr/lang', gzip: true,
    });
  })();
  ocrWorker.catch(() => { ocrWorker = null; });
  return ocrWorker;
}
async function readTexts(src) {
  const canvas = toCanvas(await loadBitmap(src), 1600);
  const W = canvas.width, H = canvas.height;
  const worker = await getOcr();
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
  const out = [];
  const push = (ws) => {
    const text = ws.map((w) => w.text).join('').replace(/\s+/g, '');
    if (text.length < 2) return;
    const x0 = Math.min(...ws.map((w) => w.bbox.x0)), y0 = Math.min(...ws.map((w) => w.bbox.y0));
    const x1 = Math.max(...ws.map((w) => w.bbox.x1)), y1 = Math.max(...ws.map((w) => w.bbox.y1));
    const conf = ws.reduce((a, w) => a + (w.confidence || 0), 0) / ws.length / 100;
    out.push({ text, confidence: conf, box: { x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H } });
  };
  for (const b of data.blocks || []) for (const para of b.paragraphs || []) for (const ln of para.lines || []) {
    // 横に離れた文字のかたまりは別のラベルとして分ける（2枚並んだラベルが1行につながらないように）
    const words = (ln.words || []).filter((w) => w.text && w.text.trim()).sort((a, b) => a.bbox.x0 - b.bbox.x0);
    let seg = [];
    for (const w of words) {
      const prev = seg[seg.length - 1];
      const hgt = Math.max(w.bbox.y1 - w.bbox.y0, prev ? prev.bbox.y1 - prev.bbox.y0 : 0);
      if (prev && w.bbox.x0 - prev.bbox.x1 > hgt * 1.6) { push(seg); seg = []; }
      seg.push(w);
    }
    if (seg.length) push(seg);
  }
  return out;
}
async function recognizeLocal(p) {
  const src = localFiles.get(p.id) || p.url;
  const barcodes = await scanBarcodes(src);
  let texts = [];
  try { texts = await readTexts(src); } catch (e) { console.warn('OCR', e); }
  if (!barcodes.length && !texts.length) return { candidates: [], raw: { texts: [], barcodes: [], labels: [] } };
  return api('POST', '/api/barcodes/candidates', { barcodes, texts });
}

