// スマホのブラウザの中で写真を読み取る（写真はサーバーに送らない）
//   バーコード: zxing-wasm（Web Worker 内）＋ 端末の BarcodeDetector（Android Chrome などにあれば併用）
//   文字:       Tesseract.js（日本語、Web Worker 内）。期限らしい行だけ高解像度で切り出して読み直す
// 使い方: const r = await Recognizer.recognize(fileOrUrl, { onStep, signal })
//   → { barcodes:[{value,format,box,engine}], texts:[{text,confidence,box,pass}], timings:{...}, size:{w,h} }
(function () {
  'use strict';

  const now = () => performance.now();
  // 端末の性能に合わせて解像度を決める（メモリの少ない端末で固まらないように）
  const LOW_END = (navigator.deviceMemory && navigator.deviceMemory <= 3) || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4);
  const SCAN_MAX = LOW_END ? 2200 : 3000; // バーコードを探す解像度（長辺）
  const OCR_MAX = LOW_END ? 1600 : 2000; // 文字を読む解像度（長辺）
  // 斜めに写ったバーコード用に、写真を回して読み直す角度（合成20個ベンチで読み取り率 58%→75%、+0.5秒）
  const SCAN_ANGLES = LOW_END ? [20, -20] : [15, -15, 30, -30];
  const REFINE_MAX = LOW_END ? 4 : 8; // 読み直す行の数の上限
  // 1回目の読み取りのページ分割方式。写真のあちこちにラベルが散らばるので「自動」(3) を使う（11・12 と精度は同じで速い。6 は散らばったラベルを読めない）
  let FIRST_PSM = '3';

  class Cancelled extends Error { constructor() { super('中止しました'); this.name = 'Cancelled'; } }
  const check = (signal) => { if (signal && signal.aborted) throw new Cancelled(); };

  // ---------- 画像 ----------
  async function decode(src) {
    if (src instanceof Blob && window.createImageBitmap) {
      try { return await createImageBitmap(src, { imageOrientation: 'from-image' }); } catch { /* 下で読む */ }
    }
    const img = new Image();
    const url = src instanceof Blob ? URL.createObjectURL(src) : src;
    img.src = url;
    try { await img.decode(); } finally { if (src instanceof Blob) setTimeout(() => URL.revokeObjectURL(url), 0); }
    return img;
  }
  function draw(img, max) {
    const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
    const k = Math.min(1, max / Math.max(w0, h0));
    const c = document.createElement('canvas');
    c.width = Math.round(w0 * k); c.height = Math.round(h0 * k);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  }
  const release = (c) => { if (c) { c.width = 0; c.height = 0; } };

  // ---------- バーコード ----------
  let scanWorker = null;
  let seq = 0;
  const waiting = new Map();
  function getScanWorker() {
    if (scanWorker) return scanWorker;
    scanWorker = new Worker('/scan-worker.js');
    scanWorker.onmessage = (e) => { const w = waiting.get(e.data.id); if (w) { waiting.delete(e.data.id); w(e.data); } };
    scanWorker.onerror = (e) => resetScanWorker(e.message || '読み取り機能を読み込めませんでした');
    scanWorker.onmessageerror = () => resetScanWorker('読み取り結果を受け取れませんでした');
    return scanWorker;
  }
  /** Worker を作り直す。待っている読み取りはすべて失敗として返す（いつまでも待たせない） */
  function resetScanWorker(msg) {
    for (const w of waiting.values()) w({ error: msg });
    waiting.clear();
    if (scanWorker) { try { scanWorker.terminate(); } catch { /* 無視 */ } }
    scanWorker = null;
  }
  const SCAN_TIMEOUT = LOW_END ? 45000 : 30000;
  /**
   * Worker に頼んで、返事か「時間切れ」か「中止」のどれかを待つ。
   * 中止しても Worker の中の計算は止まらないので、結果を使わないだけにする（時間切れのときは Worker ごと作り直す）
   */
  function askWorker(map, post, { timeout, signal, onTimeout }) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      let timer = null;
      const done = (fn, v) => { clearTimeout(timer); map.delete(id); signal?.removeEventListener('abort', onAbort); fn(v); };
      const onAbort = () => done(reject, new Cancelled());
      if (signal?.aborted) return reject(new Cancelled());
      map.set(id, (data) => done(resolve, data));
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => { done(reject, new Error('読み取りに時間がかかりすぎたので止めました')); onTimeout?.(); }, timeout);
      try { post(id); } catch (e) { done(reject, e); }
    });
  }
  function tilesFor(W, H) {
    const long = Math.max(W, H);
    if (long < 1400) return [];
    // 重なりのある 2×2 の区画（区画の境目にあるバーコードも読めるように）
    const t = [[0, 0, 0.56, 0.56], [0.44, 0, 0.56, 0.56], [0, 0.44, 0.56, 0.56], [0.44, 0.44, 0.56, 0.56]];
    if (long >= 2600 && !LOW_END) t.push([0.22, 0.22, 0.56, 0.56]); // 中央
    return t;
  }
  async function zxingScan(canvas, signal) {
    const W = canvas.width, H = canvas.height;
    const image = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H);
    const res = await askWorker(waiting, (id) => getScanWorker().postMessage({ id, image, tiles: tilesFor(W, H), angles: SCAN_ANGLES }, [image.data.buffer]), {
      timeout: SCAN_TIMEOUT, signal, onTimeout: () => resetScanWorker('時間切れ'),
    });
    if (res.error) throw new Error(res.error);
    return res.codes;
  }
  async function nativeScan(canvas) {
    if (!('BarcodeDetector' in window)) return [];
    try {
      const det = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a'] });
      const W = canvas.width, H = canvas.height;
      return (await det.detect(canvas)).map((r) => {
        const b = r.boundingBox;
        const quad = (r.cornerPoints || []).length === 4 ? r.cornerPoints.map((p) => ({ x: p.x / W, y: p.y / H })) : null;
        return { value: r.rawValue, format: r.format, engine: 'BarcodeDetector', pass: 'full', quad, box: { x: b.x / W, y: b.y / H, w: b.width / W, h: b.height / H } };
      });
    } catch { return []; }
  }
  async function scanBarcodes(canvas, signal) {
    // 端末の機能と zxing-wasm を両方使う（片方で見つかっても、もう片方の探索を省略しない）
    const [nat, zx] = await Promise.all([
      nativeScan(canvas),
      zxingScan(canvas, signal).catch((e) => { if (e instanceof Cancelled) throw e; console.warn('zxing-wasm', e); return null; }),
    ]);
    return { codes: [...nat, ...(zx || [])], zxingOk: zx !== null };
  }

  // ---------- 文字 ----------
  let ocr = null;
  let ocrBusy = Promise.resolve();
  function getOcr() {
    if (ocr) return ocr;
    ocr = (async () => {
      if (!window.Tesseract) {
        await new Promise((ok, ng) => {
          const s = document.createElement('script');
          s.src = '/vendor/ocr/tesseract.min.js';
          s.onload = ok; s.onerror = () => ng(new Error('文字読み取りを読み込めませんでした'));
          document.head.appendChild(s);
        });
      }
      const w = await window.Tesseract.createWorker('jpn', 1, {
        workerPath: '/vendor/ocr/worker.min.js', corePath: '/vendor/ocr/core', langPath: '/vendor/ocr/lang', gzip: true,
      });
      await w.setParameters({ tessedit_pageseg_mode: FIRST_PSM, preserve_interword_spaces: '1' });
      return w;
    })();
    ocr.catch(() => { ocr = null; });
    return ocr;
  }
  // 同じ Worker の設定（ページ分割の方式）を切り替えるので、読み取りは1つずつ順番に
  function exclusive(fn) {
    const run = ocrBusy.then(fn, fn);
    ocrBusy = run.catch(() => {});
    return run;
  }

  /** Tesseract の結果 → 行（横に離れた文字のかたまりは別のラベルとして分ける） */
  function lines(data, W, H, ox = 0, oy = 0, scale = 1, pass = 'full', mapPt = null) {
    const out = [];
    const push = (ws) => {
      const text = ws.map((w) => w.text).join('').replace(/\s+/g, '');
      if (text.length < 2) return;
      const x0 = Math.min(...ws.map((w) => w.bbox.x0)), y0 = Math.min(...ws.map((w) => w.bbox.y0));
      const x1 = Math.max(...ws.map((w) => w.bbox.x1)), y1 = Math.max(...ws.map((w) => w.bbox.y1));
      const conf = ws.reduce((a, w) => a + (w.confidence || 0), 0) / ws.length / 100;
      let box;
      if (mapPt) {
        // 傾きを直した切り出し画像の座標 → 元の写真の座標（四隅を戻して外接する枠）
        const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => mapPt(x, y));
        const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
        const bx = Math.max(0, Math.min(...xs)), by = Math.max(0, Math.min(...ys));
        box = { x: bx / W, y: by / H, w: (Math.min(W, Math.max(...xs)) - bx) / W, h: (Math.min(H, Math.max(...ys)) - by) / H };
      } else {
        box = { x: (ox + x0 / scale) / W, y: (oy + y0 / scale) / H, w: (x1 - x0) / scale / W, h: (y1 - y0) / scale / H };
      }
      out.push({ text, confidence: conf, pass, box });
    };
    for (const b of data.blocks || []) for (const para of b.paragraphs || []) for (const ln of para.lines || []) {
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

  const EXPIRY = /賞味|消費|期限|品質保持/;
  const DATEISH = /\d{1,4}\s*[.\/年\-]\s*\d{1,2}|\d{6,8}/;
  const NOISE = /[OolI|SB]/;

  /** 読み直す行を選ぶ：期限の言葉がある行、日付らしい数字があって自信が低い行 */
  function pickRefine(texts) {
    const picks = [];
    for (const t of texts) {
      const exp = EXPIRY.test(t.text);
      const dateish = DATEISH.test(t.text) || (NOISE.test(t.text) && /\d{2}/.test(t.text));
      if (exp || (dateish && t.confidence < 0.85)) {
        // 期限の言葉だけの行（日付が別の行・右側にある）なら、右と下も含めて切り出す
        const b = { ...t.box };
        if (exp && !DATEISH.test(t.text)) { b.w = Math.min(1 - b.x, b.w * 4); b.h = Math.min(1 - b.y, b.h * 2.6); }
        picks.push({ box: b, score: (exp ? 2 : 0) + (1 - t.confidence) });
      }
    }
    return picks.sort((a, b) => b.score - a.score).slice(0, REFINE_MAX);
  }

  /** 切り出した部分をグレースケール＋コントラストの引き伸ばし（必要なら二値化）にする */
  function preprocess(src, sx, sy, sw, sh, scale, binarize) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sw * scale)); c.height = Math.max(1, Math.round(sh * scale));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
    const img = ctx.getImageData(0, 0, c.width, c.height), d = img.data;
    const hist = new Uint32Array(256);
    const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) { const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000 | 0; d[i] = g; hist[g]++; }
    // 明るさの 2%〜98% を 0〜255 に広げる（暗い写真・かすれた印字向け）
    let lo = 0, hi = 255, acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * 0.02) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > n * 0.02) { hi = v; break; } }
    const span = Math.max(1, hi - lo);
    let thr = 128;
    if (binarize) { // 大津の方法でしきい値を決める
      let sum = 0; for (let v = 0; v < 256; v++) sum += v * hist[v];
      let sumB = 0, wB = 0, best = 0;
      for (let v = 0; v < 256; v++) {
        wB += hist[v]; if (!wB) continue; const wF = n - wB; if (!wF) break;
        sumB += v * hist[v];
        const mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) ** 2;
        if (between > best) { best = between; thr = v; }
      }
    }
    for (let i = 0; i < d.length; i += 4) {
      let g = d[i];
      g = binarize ? (g > thr ? 255 : 0) : Math.max(0, Math.min(255, ((g - lo) * 255) / span));
      d[i] = d[i + 1] = d[i + 2] = g;
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  /** 1つの canvas を、グレースケール＋コントラスト調整して返す（preprocess の全体版） */
  function enhance(c) {
    const out = preprocess(c, 0, 0, c.width, c.height, 1, false);
    release(c);
    return out;
  }

  /**
   * バーコードの位置と向きから、その商品のラベル部分を切り出し、傾きを直して読み直す。
   * バーコードの幅に合わせて拡大・縮小するので、遠くの小さいラベルも、近くの大きいラベルも読みやすい大きさになる
   */
  const REGION_MAX = LOW_END ? 5 : 10;
  async function readRegions(full, codes, firstTexts, signal, timings) {
    const worker = await getOcr();
    const W = full.width, H = full.height;
    // 同じ場所のバーコードは1つにまとめる
    const spots = [];
    for (const c of codes) {
      if (!c.quad) continue;
      const cx = c.box.x + c.box.w / 2, cy = c.box.y + c.box.h / 2;
      if (spots.some((s) => Math.abs(s.cx - cx) < c.box.w * 0.5 && Math.abs(s.cy - cy) < c.box.h * 0.5)) continue;
      spots.push({ cx, cy, code: c });
    }
    const t = now();
    const out = [];
    let n = 0;
    for (const sp of spots) {
      if (n >= REGION_MAX) break;
      check(signal);
      const q = sp.code.quad.map((p) => ({ x: p.x * W, y: p.y * H }));
      let ux = q[1].x - q[0].x, uy = q[1].y - q[0].y;
      const bw = Math.hypot(ux, uy);
      if (bw < 20) continue;
      ux /= bw; uy /= bw;
      const vx = -uy, vy = ux; // バーコードの「下」向き
      const angle = Math.abs(Math.atan2(uy, ux) * 180 / Math.PI);
      // 1回目の読み取りで、このバーコードの近くに期限らしい行があり、傾いてもいなければ読み直さない
      const rx = sp.code.box.w * 1.8, ry = sp.code.box.h * 3.5;
      const near = firstTexts.some((tx) => DATEISH.test(tx.text) && tx.confidence > 0.75
        && Math.abs(tx.box.x + tx.box.w / 2 - sp.cx) < rx && Math.abs(tx.box.y + tx.box.h / 2 - sp.cy) < ry);
      if (near && angle < 6) continue;
      n++;
      // バーコードの中心から見た、ラベルの範囲（バーコード幅の倍数）。文字は上や左にあることが多いので上を広めに
      const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
      const L = 1.45, R = 1.45, U = 2.3, D = 0.7;
      const k0 = Math.max(0.3, Math.min(3, 300 / bw)); // バーコード幅 ≒ 300px に（文字が 25〜40px 程度になる）
      // 文字の大きさはラベルによって違うので、期限が読めなければ半分の大きさでもう一度
      let r = [];
      const scales = [k0];
      for (let a = 0; a < scales.length && a < 2; a++) {
        const k = scales[a];
        const cw = Math.round((L + R) * bw * k), ch = Math.round((U + D) * bw * k);
        const c = document.createElement('canvas');
        c.width = cw; c.height = ch;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
        ctx.imageSmoothingQuality = 'high';
        // 写真の点 P → 切り出し画像の点：X = k((P-c)・u + L·bw)、Y = k((P-c)・v + U·bw)
        ctx.setTransform(k * ux, k * vx, k * uy, k * vy, k * (L * bw - (cx * ux + cy * uy)), k * (U * bw - (cx * vx + cy * vy)));
        ctx.drawImage(full, 0, 0);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        const mapPt = (X, Y) => { const a = X / k - L * bw, b = Y / k - U * bw; return { x: cx + a * ux + b * vx, y: cy + a * uy + b * vy }; };
        const img = enhance(c);
        if (window.__regionDebug) window.__regionDebug.push(img.toDataURL('image/jpeg', 0.6));
        const got = await exclusive(async () => {
          await worker.setParameters({ tessedit_pageseg_mode: '3' });
          try {
            const { data } = await worker.recognize(img, {}, { blocks: true, text: false });
            return lines(data, W, H, 0, 0, 1, 'region', mapPt);
          } finally { await worker.setParameters({ tessedit_pageseg_mode: FIRST_PSM }); }
        });
        release(img);
        r = r.concat(got);
        // ほぼ何も読めなかった → 文字が大きすぎる可能性があるので縮小して再挑戦
        // 文字は読めたが日付が無い → 日付の印字が小さい可能性があるので拡大して再挑戦（期限の無いラベルでは1回余計にかかる）
        if (!got.some((x) => x.confidence > 0.7 && x.text.length >= 2)) scales.push(k * 0.5);
        else if (!got.some((x) => DATEISH.test(x.text))) scales.push(Math.min(3, k * 1.7));
        check(signal);
      }
      out.push(...r);
    }
    timings.region = Math.round(now() - t);
    timings.regionCount = n;
    return out;
  }

  // ---- 文字の読み取り：PaddleOCR（PP-OCRv5 mobile）を Worker で。読み込めない端末では Tesseract に切り替える ----
  const DET_SIDE = 960; // 文字を探す解像度（長辺）。1600 は少し精度が上がるが約1.7倍遅い（bench 実測）
  let paddle = null, paddleBroken = false;
  // 一時的な失敗（時間切れ・メモリ不足など）で、ずっと低性能な方式に固定しない：
  // 失敗したら少し休んで再挑戦し、3回続けて失敗したら、この画面を開いている間は Tesseract を使う
  let paddleFails = 0, paddleRetryAt = 0;
  const PADDLE_LOAD_TIMEOUT = 90000, PADDLE_READ_TIMEOUT = LOW_END ? 45000 : 30000;
  const paddleWait = new Map();
  let paddleWarm = false;
  function paddleFailed(why) {
    console.warn('Paddle 失敗', why);
    paddleFails++;
    paddleWarm = false; // 作り直した Worker はモデルを読み直す
    if (paddle) { try { paddle.terminate(); } catch { /* 無視 */ } paddle = null; }
    for (const w of paddleWait.values()) w({ ok: false, error: why });
    paddleWait.clear();
    if (paddleFails >= 3) paddleBroken = true;
    else paddleRetryAt = Date.now() + 30000 * paddleFails;
  }
  const paddleUsable = () => !paddleBroken && Date.now() >= paddleRetryAt;
  function getPaddle() {
    if (!paddleUsable()) return null;
    if (paddle) return paddle;
    try {
      paddle = new Worker('/ocr-worker.js');
    } catch (e) { console.warn('Paddle worker', e); paddleBroken = true; return null; }
    const me = paddle;
    paddle.onmessage = (e) => { const w = paddleWait.get(e.data.id); if (w) { paddleWait.delete(e.data.id); w(e.data); } };
    paddle.onerror = (e) => { if (paddle === me) paddleFailed('worker error: ' + (e.message || '')); };
    paddle.onmessageerror = () => { if (paddle === me) paddleFailed('messageerror'); };
    return paddle;
  }
  function askPaddle(msg, transfer = [], { signal, timeout = PADDLE_READ_TIMEOUT } = {}) {
    const w = getPaddle();
    if (!w) { for (const t of transfer) t.close?.(); return Promise.resolve({ ok: false, error: 'unavailable', skip: true }); }
    return askWorker(paddleWait, (id) => w.postMessage({ ...msg, id }, transfer), {
      timeout, signal, onTimeout: () => { if (paddle === w) paddleFailed('timeout'); },
    }).catch((e) => { if (e instanceof Cancelled) throw e; return { ok: false, error: e.message }; });
  }
  async function readPaddle(full, timings, signal) {
    const bitmap = await createImageBitmap(full);
    // 初回はモデルの読み込みも含むので長めに待つ
    const r = await askPaddle({ bitmap, detSide: DET_SIDE }, [bitmap], { signal, timeout: paddleWarm ? PADDLE_READ_TIMEOUT : PADDLE_LOAD_TIMEOUT });
    if (!r.ok) {
      if (!r.skip && paddle) paddleFailed(r.error || 'paddle failed');
      throw new Error(r.error || 'paddle failed');
    }
    paddleFails = 0; paddleWarm = true;
    Object.assign(timings, { ocr: r.timings.ocr, det: r.timings.det, rec: r.timings.rec, ocrLines: r.timings.lines, ocrEngine: 'paddle' });
    return r.texts;
  }

  async function readTexts(full, signal, timings) {
    const worker = await getOcr();
    check(signal);
    const W = full.width, H = full.height;
    const small = draw(full, OCR_MAX);
    const k = small.width / W;
    let t = now();
    const first = await exclusive(async () => {
      await worker.setParameters({ tessedit_pageseg_mode: FIRST_PSM });
      const { data } = await worker.recognize(small, {}, { blocks: true, text: false });
      return lines(data, W, H, 0, 0, k, 'full');
    });
    release(small);
    timings.ocr = Math.round(now() - t);
    check(signal);

    // 2回目：期限らしい行だけ、元の解像度から切り出し・前処理して1行として読み直す
    t = now();
    const extra = [];
    const picks = pickRefine(first);
    for (const p of picks) {
      check(signal);
      const padY = p.box.h * 0.45, padX = p.box.h * 0.6;
      const sx = Math.max(0, Math.floor((p.box.x - padX) * W)), sy = Math.max(0, Math.floor((p.box.y - padY) * H));
      const sw = Math.min(W - sx, Math.ceil((p.box.w + padX * 2) * W)), sh = Math.min(H - sy, Math.ceil((p.box.h + padY * 2) * H));
      if (sw < 8 || sh < 8) continue;
      // 文字の高さが 36〜48px 程度になるように拡大
      const scale = Math.max(1, Math.min(4, 44 / Math.max(1, p.box.h * H)));
      const multi = sh * scale > 44 * 2.2; // 2行以上入っている
      const variant = async (bin) => {
        const c = preprocess(full, sx, sy, sw, sh, scale, bin);
        const r = await exclusive(async () => {
          await worker.setParameters({ tessedit_pageseg_mode: multi ? '6' : '7' });
          try {
            const { data } = await worker.recognize(c, {}, { blocks: true, text: false });
            return lines(data, W, H, sx, sy, scale, bin ? 'refine-bin' : 'refine');
          } finally { await worker.setParameters({ tessedit_pageseg_mode: FIRST_PSM }); }
        });
        release(c);
        return r;
      };
      let r = await variant(false);
      // 自信が低いときだけ二値化も試す（すべての前処理を毎回はしない）
      const conf = r.length ? Math.min(...r.map((x) => x.confidence)) : 0;
      if (conf < 0.6) {
        const rb = await variant(true);
        const confB = rb.length ? Math.min(...rb.map((x) => x.confidence)) : 0;
        if (confB > conf) r = rb;
      }
      extra.push(...r);
    }
    timings.refine = Math.round(now() - t);
    timings.refineLines = picks.length;
    return [...first, ...extra];
  }

  /**
   * 写真1枚を読み取る。opts.onStep(name) で進み具合、opts.signal で中止。
   * opts.ocr === false で文字を読まない、opts.refine === false で読み直しをしない（比較用）
   */
  async function recognize(src, opts = {}) {
    const { signal, onStep = () => {} } = opts;
    const timings = {};
    const t0 = now();
    let t = now();
    onStep('decode');
    const img = await decode(src);
    timings.decode = Math.round(now() - t);
    check(signal);
    t = now();
    const full = draw(img, SCAN_MAX);
    if (img.close) img.close();
    timings.draw = Math.round(now() - t);
    const size = { w: full.width, h: full.height };
    try {
      onStep('scan');
      // バーコード（Worker）と文字（Tesseract の Worker）は別のスレッドなので並列に動かす
      const tb = now();
      const barcodeJob = scanBarcodes(full, signal).then((r) => { timings.barcode = Math.round(now() - tb); return r; });
      const usePaddle = opts.engine !== 'tesseract' && paddleUsable() && opts.ocr !== false;
      const tesseract = () => readTexts(full, signal, timings).then((r) => { timings.ocrEngine = 'tesseract'; return r; });
      const textJob = opts.ocr === false ? Promise.resolve([])
        : (usePaddle ? readPaddle(full, timings, signal).catch((e) => { if (e instanceof Cancelled) throw e; console.warn('Paddle → Tesseract', e); timings.paddleError = String(e.message || e); return tesseract(); }) : tesseract())
          .catch((e) => { if (e instanceof Cancelled) throw e; console.warn('OCR', e); timings.ocrError = String(e.message || e); return []; });
      const [bc, firstTexts] = await Promise.all([barcodeJob, textJob]);
      check(signal);
      // バーコードの周りのラベルを、傾きと大きさを直して読み直す
      let texts = firstTexts;
      // PaddleOCR は傾きや大きさに強く、読み直しは不要（bench 実測）。Tesseract のときだけ行う
      if (timings.ocrEngine === 'tesseract' && opts.ocr !== false && opts.region !== false && bc.codes.length) {
        try { texts = texts.concat(await readRegions(full, bc.codes, firstTexts, signal, timings)); } catch (e) { if (e instanceof Cancelled) throw e; console.warn('region OCR', e); }
      }
      timings.total = Math.round(now() - t0);
      return { barcodes: bc.codes, zxingOk: bc.zxingOk, texts, timings, size };
    } finally {
      release(full);
    }
  }

  /** 撮影画面を開いたときに、読み取り機能を先に読み込んでおく */
  function warm() {
    try { getScanWorker().postMessage({ id: 0, image: new ImageData(1, 1), tiles: [] }); } catch { /* 無視 */ }
    if (!paddleUsable()) return getOcr().catch(() => {});
    return askPaddle({ warm: true }, [], { timeout: PADDLE_LOAD_TIMEOUT }).then((r) => {
      if (!r.ok) { if (!r.skip) paddleFailed(r.error || 'warm failed'); return getOcr().catch(() => {}); }
      paddleWarm = true; paddleFails = 0;
      return r;
    });
  }

  window.Recognizer = { recognize, warm, getOcr, Cancelled, engine: () => (paddleUsable() ? 'paddle' : 'tesseract'), LOW_END, SCAN_MAX, OCR_MAX, setPsm: (v) => { FIRST_PSM = String(v); } };
})();
