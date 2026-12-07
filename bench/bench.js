// ベンチマークの実行（ブラウザ側）。画像の生成・読み取り・結果の保存だけを行い、採点は Node 側（bench/run.js）で行う
/* global Gen, Recognizer, Legacy, Paddle */
const $log = document.getElementById('log');
const log = (s) => { $log.textContent += s + '\n'; $log.scrollTop = 1e9; };
const save = (path, body) => fetch(`/bench/api/save?path=${encodeURIComponent(path)}`, { method: 'POST', body }).then((r) => r.json());

// 開発用（処理の調整に使う）と評価用（数値の報告に使う）は seed を分けて、混ざらないようにする
const SETS = { dev: [1, 2], eval: [1001, 1002, 1003, 1004] };

async function generate(set) {
  const truth = [];
  for (const seed of SETS[set]) {
    for (const name of Object.keys(Gen.SCENARIOS)) {
      const { blob, truth: t } = await Gen.photo(name, seed);
      const file = `${name}-${seed}`;
      await save(`data/${set}/${file}.jpg`, blob);
      truth.push({ file, ...t });
      log(`作成 ${set}/${file}.jpg (${Math.round(blob.size / 1024)}KB)`);
    }
  }
  await save(`data/${set}/truth.json`, JSON.stringify(truth, null, 1));
  log(`正解データ ${truth.length}件を保存`);
  return truth.length;
}

async function runLegacy(blob) {
  const t0 = performance.now();
  const barcodes = await Legacy.scanBarcodes(blob);
  const t1 = performance.now();
  let texts = [];
  try { texts = await Legacy.readTexts(blob); } catch (e) { console.warn(e); }
  const t2 = performance.now();
  // 改修前は バーコード → 文字 の順に直列で処理していた
  return { barcodes, texts, timings: { barcode: Math.round(t1 - t0), ocr: Math.round(t2 - t1), total: Math.round(t2 - t0) } };
}

async function run(engine, set) {
  const truth = await fetch(`data/${set}/truth.json`).then((r) => r.json());
  // ウォーム状態で測る：読み取り機能を先に読み込み、1枚空読みしておく
  const warmBlob = await fetch(`data/${set}/${truth[0].file}.jpg`).then((r) => r.blob());
  log(`${engine}: 準備中…`);
  // new = Tesseract の読み取り（PR #1 時点）、app = アプリの既定（PaddleOCR）
  const rec = (b) => Recognizer.recognize(b, engine === 'new' ? { engine: 'tesseract' } : {});
  if (engine === 'legacy') { await Legacy.getOcr(); await runLegacy(warmBlob); } else { if (engine === 'new') await Recognizer.getOcr(); else await Recognizer.warm(); await rec(warmBlob); }
  const out = [];
  for (const t of truth) {
    const blob = await fetch(`data/${set}/${t.file}.jpg`).then((r) => r.blob());
    const r = engine === 'legacy' ? await runLegacy(blob) : await rec(blob);
    out.push({ file: t.file, barcodes: r.barcodes, texts: r.texts, timings: r.timings });
    log(`${engine} ${t.file}: バーコード${r.barcodes.length} 文字${r.texts.length}行 ${r.timings.total}ms`);
  }
  const meta = { engine, set, ua: navigator.userAgent, lowEnd: Recognizer.LOW_END, cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory || null, at: new Date().toISOString() };
  await save(`results/${engine}-${set}.json`, JSON.stringify({ meta, results: out }));
  log(`保存 results/${engine}-${set}.json`);
  return out.length;
}

// PaddleOCR との比較：バーコードは改修後（new）の結果をそのまま使い、文字読み取りだけを差し替える
async function runPaddle(set, detSide = 960) {
  const engine = `paddle${detSide}`;
  const truth = await fetch(`data/${set}/truth.json`).then((r) => r.json());
  const base = await fetch(`results/new-${set}.json`).then((r) => r.json());
  log(`${engine}: モデル読み込み中…`);
  const loadMs = await Paddle.load();
  log(`${engine}: 読み込み ${loadMs}ms`);
  await Paddle.readTexts(await fetch(`data/${set}/${truth[0].file}.jpg`).then((r) => r.blob()), { detSide });
  const out = [];
  for (const t of truth) {
    const blob = await fetch(`data/${set}/${t.file}.jpg`).then((r) => r.blob());
    const nb = base.results.find((x) => x.file === t.file);
    const r = await Paddle.readTexts(blob, { detSide });
    // 合計時間は「バーコード（new の実測）＋ PaddleOCR」。new は両者を並行して進めるので、こちらは不利め（直列）の見積もり
    const timings = { ...r.timings, barcode: nb.timings.barcode, total: nb.timings.barcode + r.timings.ocr };
    out.push({ file: t.file, barcodes: nb.barcodes, texts: r.texts, timings });
    log(`${engine} ${t.file}: 文字${r.texts.length}行 det${r.timings.det}ms rec${r.timings.rec}ms`);
  }
  const meta = { engine, set, detSide, loadMs, threads: ort.env.wasm.numThreads, ua: navigator.userAgent, cores: navigator.hardwareConcurrency, at: new Date().toISOString() };
  await save(`results/${engine}-${set}.json`, JSON.stringify({ meta, results: out }));
  log(`保存 results/${engine}-${set}.json`);
  return out.length;
}

document.getElementById('run-app').onclick = () => run('app', 'eval');
document.getElementById('run-paddle').onclick = () => runPaddle('eval');
document.getElementById('gen-dev').onclick = () => generate('dev');
document.getElementById('gen-eval').onclick = () => generate('eval');
document.getElementById('run-new').onclick = () => run('new', 'eval');
document.getElementById('run-legacy').onclick = () => run('legacy', 'eval');
document.getElementById('run-new-dev').onclick = () => run('new', 'dev');
window.Bench = { generate, run, runPaddle };
