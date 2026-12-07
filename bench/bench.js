// ベンチマークの実行（ブラウザ側）。画像の生成・読み取り・結果の保存だけを行い、採点は Node 側（bench/run.js）で行う
/* global Gen, Recognizer, Legacy */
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
  if (engine === 'new') { await Recognizer.warm(); await Recognizer.recognize(warmBlob); } else { await Legacy.getOcr(); await runLegacy(warmBlob); }
  const out = [];
  for (const t of truth) {
    const blob = await fetch(`data/${set}/${t.file}.jpg`).then((r) => r.blob());
    const r = engine === 'new' ? await Recognizer.recognize(blob) : await runLegacy(blob);
    out.push({ file: t.file, barcodes: r.barcodes, texts: r.texts, timings: r.timings });
    log(`${engine} ${t.file}: バーコード${r.barcodes.length} 文字${r.texts.length}行 ${r.timings.total}ms`);
  }
  const meta = { engine, set, ua: navigator.userAgent, lowEnd: Recognizer.LOW_END, cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory || null, at: new Date().toISOString() };
  await save(`results/${engine}-${set}.json`, JSON.stringify({ meta, results: out }));
  log(`保存 results/${engine}-${set}.json`);
  return out.length;
}

document.getElementById('gen-dev').onclick = () => generate('dev');
document.getElementById('gen-eval').onclick = () => generate('eval');
document.getElementById('run-new').onclick = () => run('new', 'eval');
document.getElementById('run-legacy').onclick = () => run('legacy', 'eval');
document.getElementById('run-new-dev').onclick = () => run('new', 'dev');
window.Bench = { generate, run };
