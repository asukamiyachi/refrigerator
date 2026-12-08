// PaddleOCR（PP-OCRv5 mobile）をスマホのブラウザ内で動かす（ocr-worker.js から使う。ベンチでも同じものを使う）
// 文字の場所を探す det と、1行ずつ読む rec の2つのモデルを onnxruntime-web で動かす。
// 出力は Recognizer と同じ { text, confidence, box(0〜1) } の形にして、同じ対応付け・採点にかけられるようにする。
/* global ort */
(function () {
  const BASE = '/vendor/paddle/';
  const MEAN = [0.485, 0.456, 0.406];
  const STD = [0.229, 0.224, 0.225];
  let det, rec, dict, loadMs = null;
  let loading = null; // 読み込み中の Promise（先読みと読み取りが同時に始まっても、モデルは1回だけ読む）

  function load() {
    if (det) return Promise.resolve(loadMs);
    if (loading) return loading;
    loading = (async () => {
      const t0 = performance.now();
      ort.env.wasm.wasmPaths = BASE + 'ort/';
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
      const opt = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
      const made = [];
      const make = (f) => ort.InferenceSession.create(BASE + f, opt).then((s) => { made.push(s); return s; });
      try {
        const [d, r, k] = await Promise.all([make('det.onnx'), make('rec.onnx'), fetch(BASE + 'dict.json').then((x) => { if (!x.ok) throw new Error('dict ' + x.status); return x.json(); })]);
        [det, rec, dict] = [d, r, k];
      } catch (e) {
        // 途中まで作ったセッションを解放してから失敗を返す（次の呼び出しでやり直せる）
        for (const s of made) { try { await s.release(); } catch { /* 無視 */ } }
        throw e;
      } finally {
        loading = null;
      }
      loadMs = Math.round(performance.now() - t0);
      return loadMs;
    })();
    return loading;
  }

  // 画像 → det 入力（長辺 maxSide、32の倍数、BGR、平均・分散で正規化）
  function detInput(src, maxSide) {
    const W = src.width, H = src.height;
    const r = Math.min(1, maxSide / Math.max(W, H));
    const w = Math.max(32, Math.round((W * r) / 32) * 32), h = Math.max(32, Math.round((H * r) / 32) * 32);
    const c = new OffscreenCanvas(w, h); const g = c.getContext('2d');
    g.drawImage(src, 0, 0, w, h);
    const px = g.getImageData(0, 0, w, h).data;
    const n = w * h, f = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) {
      // BGR の順。mean/std も BGR の並びで当てる（PaddleOCR の前処理と同じ）
      f[i] = (px[i * 4 + 2] / 255 - MEAN[0]) / STD[0];
      f[n + i] = (px[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
      f[2 * n + i] = (px[i * 4] / 255 - MEAN[2]) / STD[2];
    }
    return { tensor: new ort.Tensor('float32', f, [1, 3, h, w]), w, h, sx: W / w, sy: H / h };
  }

  // DB の後処理：二値化 → 連結成分 → 主軸の向きで回転した長方形 → 少し広げる（unclip 1.5）
  function boxes(prob, w, h, { thresh = 0.3, boxThresh = 0.6, unclip = 1.5 } = {}) {
    const seen = new Uint8Array(w * h), out = [];
    const stack = new Int32Array(w * h);
    for (let s = 0; s < w * h; s++) {
      if (seen[s] || prob[s] <= thresh) continue;
      let top = 0, n = 0, sum = 0, mx = 0, my = 0, mxx = 0, myy = 0, mxy = 0;
      const pts = [];
      stack[top++] = s; seen[s] = 1;
      while (top) {
        const p = stack[--top]; const x = p % w, y = (p - x) / w;
        n++; sum += prob[p]; mx += x; my += y; mxx += x * x; myy += y * y; mxy += x * y; pts.push(x, y);
        if (x > 0 && !seen[p - 1] && prob[p - 1] > thresh) { seen[p - 1] = 1; stack[top++] = p - 1; }
        if (x < w - 1 && !seen[p + 1] && prob[p + 1] > thresh) { seen[p + 1] = 1; stack[top++] = p + 1; }
        if (y > 0 && !seen[p - w] && prob[p - w] > thresh) { seen[p - w] = 1; stack[top++] = p - w; }
        if (y < h - 1 && !seen[p + w] && prob[p + w] > thresh) { seen[p + w] = 1; stack[top++] = p + w; }
      }
      if (n < 12 || sum / n < boxThresh) continue;
      mx /= n; my /= n;
      const cxx = mxx / n - mx * mx, cyy = myy / n - my * my, cxy = mxy / n - mx * my;
      const ang = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      const ux = Math.cos(ang), uy = Math.sin(ang), vx = -uy, vy = ux;
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (let i = 0; i < pts.length; i += 2) {
        const dx = pts[i] - mx, dy = pts[i + 1] - my;
        const a = dx * ux + dy * uy, b = dx * vx + dy * vy;
        if (a < a0) a0 = a; if (a > a1) a1 = a; if (b < b0) b0 = b; if (b > b1) b1 = b;
      }
      let bw = a1 - a0 + 1, bh = b1 - b0 + 1;
      if (Math.min(bw, bh) < 3) continue;
      const d = (bw * bh * unclip) / (2 * (bw + bh));
      const ca = (a0 + a1) / 2, cb = (b0 + b1) / 2;
      bw += 2 * d; bh += 2 * d;
      out.push({ cx: mx + ca * ux + cb * vx, cy: my + ca * uy + cb * vy, w: bw, h: bh, ux, uy, score: sum / n });
    }
    return out;
  }

  // 回転した長方形を切り出して、高さ48の横長画像にする（縦長なら縦書きとみなして90度回す）
  function recInput(src, b) {
    let { w, h, ux, uy } = b;
    if (h > w * 1.5) { [w, h] = [h, w]; [ux, uy] = [-uy, ux]; }
    // 文字が逆さにならないよう、向きは右向き寄りにそろえる
    if (ux < 0) { ux = -ux; uy = -uy; }
    const H = 48, Wd = Math.max(16, Math.min(3200, Math.round((H * w) / h)));
    const c = new OffscreenCanvas(Wd, H); const g = c.getContext('2d');
    const k = H / h, vx = -uy, vy = ux;
    g.setTransform(k * ux, k * vx, k * uy, k * vy, 0, 0);
    // 長方形の左上が出力の原点に来るよう平行移動
    const ox = b.cx - (w / 2) * ux - (h / 2) * vx, oy = b.cy - (w / 2) * uy - (h / 2) * vy;
    g.setTransform(k * ux, k * vx, k * uy, k * vy, -k * (ox * ux + oy * uy), -k * (ox * vx + oy * vy));
    g.drawImage(src, 0, 0);
    const px = g.getImageData(0, 0, Wd, H).data;
    const n = Wd * H, f = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) {
      f[i] = (px[i * 4 + 2] / 255 - 0.5) / 0.5;
      f[n + i] = (px[i * 4 + 1] / 255 - 0.5) / 0.5;
      f[2 * n + i] = (px[i * 4] / 255 - 0.5) / 0.5;
    }
    return new ort.Tensor('float32', f, [1, 3, H, Wd]);
  }

  function ctc(data, T, C) {
    let text = '', last = -1, conf = 0, cnt = 0;
    for (let t = 0; t < T; t++) {
      let bi = 0, bv = -Infinity;
      for (let c = 0; c < C; c++) { const v = data[t * C + c]; if (v > bv) { bv = v; bi = c; } }
      if (bi !== 0 && bi !== last) {
        const ch = bi - 1 < dict.length ? dict[bi - 1] : ' ';
        text += ch; conf += bv; cnt++;
      }
      last = bi;
    }
    return { text, confidence: cnt ? conf / cnt : 0 };
  }

  /** 画像（Blob か ImageBitmap）を読み、{ texts, timings } を返す。detSide は det に入れる長辺の画素数 */
  async function readTexts(src, { detSide = 960 } = {}) {
    await load();
    const t0 = performance.now();
    const own = !(src instanceof ImageBitmap);
    const bmp = own ? await createImageBitmap(src) : src;
    const W = bmp.width, H = bmp.height;
    const di = detInput(bmp, detSide);
    const t1 = performance.now();
    const dout = await det.run({ [det.inputNames[0]]: di.tensor });
    const prob = dout[det.outputNames[0]].data;
    const bx = boxes(prob, di.w, di.h).map((b) => ({ ...b, cx: b.cx * di.sx, cy: b.cy * di.sy, w: b.w * di.sx, h: b.h * di.sy }));
    const t2 = performance.now();
    const texts = [];
    for (const b of bx) {
      const r = await rec.run({ [rec.inputNames[0]]: recInput(bmp, b) });
      const o = r[rec.outputNames[0]];
      const { text, confidence } = ctc(o.data, o.dims[1], o.dims[2]);
      if (!text.trim()) continue;
      const hw = Math.abs(b.w / 2 * b.ux) + Math.abs(b.h / 2 * b.uy), hh = Math.abs(b.w / 2 * b.uy) + Math.abs(b.h / 2 * b.ux);
      texts.push({ text, confidence, pass: 'paddle', box: { x: (b.cx - hw) / W, y: (b.cy - hh) / H, w: (2 * hw) / W, h: (2 * hh) / H } });
    }
    const t3 = performance.now();
    if (own) bmp.close();
    return { texts, timings: { prep: Math.round(t1 - t0), det: Math.round(t2 - t1), rec: Math.round(t3 - t2), lines: bx.length, ocr: Math.round(t3 - t0) } };
  }

  self.Paddle = { load, readTexts };
})();
