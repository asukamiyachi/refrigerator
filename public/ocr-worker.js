// 文字の読み取り（PaddleOCR）を画面とは別のスレッドで動かす
/* global Paddle */
importScripts('/vendor/paddle/ort/ort.wasm.min.js', '/paddle-ocr.js');

self.onmessage = async (e) => {
  const { id, bitmap, detSide, warm } = e.data;
  try {
    if (warm) { const loadMs = await Paddle.load(); self.postMessage({ id, ok: true, loadMs }); return; }
    const r = await Paddle.readTexts(bitmap, { detSide });
    self.postMessage({ id, ok: true, texts: r.texts, timings: r.timings });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  } finally {
    if (bitmap) bitmap.close();
  }
};
