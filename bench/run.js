// 認識ベンチマークの採点（npm run bench）
// bench/results/{engine}-{set}.json（ブラウザで読み取った生の結果）を、
// 改修前／改修後の対応付け処理にかけて、正解データ（bench/data/{set}/truth.json）と比べる。
//   node bench/run.js [set]   set = eval（既定）| dev
process.env.APP_TODAY ||= '2026-12-07';
const fs = require('node:fs');
const path = require('node:path');
const current = require('../src/recognize');
const legacy = require('./legacy/recognize-legacy');

const set = process.argv[2] || 'eval';
const DIR = __dirname;
const truthAll = JSON.parse(fs.readFileSync(path.join(DIR, 'data', set, 'truth.json'), 'utf8'));

// 比べる組み合わせ（読み取り × 対応付け）
const RUNS = [
  { label: 'Before（改修前の読み取り＋改修前の対応付け）', engine: 'legacy', match: legacy },
  { label: 'After（改修後の読み取り＋改修後の対応付け）', engine: 'new', match: current },
  { label: '参考：改修前の読み取り＋改修後の対応付け', engine: 'legacy', match: current },
  // 文字読み取りだけ PaddleOCR（PP-OCRv5 mobile）に差し替えたもの。バーコードは After と同じ結果を使う
  { label: 'アプリ既定（PaddleOCR を Worker で＋改修後の対応付け、実際のアプリと同じ処理）', engine: 'app', match: current, optional: true },
  { label: '比較：PaddleOCR（det 長辺960）＋改修後の対応付け', engine: 'paddle960', match: current, optional: true },
  { label: '比較：PaddleOCR（det 長辺1600）＋改修後の対応付け', engine: 'paddle1600', match: current, optional: true },
];

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '—');
const q = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };

/** 多重集合として一致数を数える（同じJANが3つ写っていれば3つまで数える） */
function matchCount(truthKeys, predKeys) {
  const pool = new Map();
  for (const k of truthKeys) pool.set(k, (pool.get(k) || 0) + 1);
  let hit = 0;
  for (const k of predKeys) { const n = pool.get(k) || 0; if (n > 0) { hit++; pool.set(k, n - 1); } }
  return hit;
}

function score(run, results) {
  const m = {
    images: 0, barcodeTruth: 0, barcodeHit: 0, barcodeFalse: 0,
    dateTruth: 0, dateHit: 0, dateFalse: 0,
    pairPred: 0, pairCorrect: 0, pairWrong: 0,
    itemsTruth: 0, itemsMissed: 0,
    nameOk: 0, nameBad: 0, nameNone: 0,
    auto: 0, autoWrong: 0, autoLonger: 0, unreadableAuto: 0,
    times: [], perScenario: {},
  };
  for (const t of truthAll) {
    const r = results.find((x) => x.file === t.file);
    if (!r) continue;
    m.images++;
    const cands = run.match.buildCandidates({ barcodes: r.barcodes, texts: r.texts, labels: [] }, () => null, t.base);
    const sc = (m.perScenario[t.scenario] ||= { pairs: 0, correct: 0, truth: 0, dateHit: 0, dateTruth: 0, bcHit: 0, bcTruth: 0, autoWrong: 0, ms: [] });
    if (r.timings?.total) { m.times.push(r.timings.total); sc.ms.push(r.timings.total); }

    // バーコード
    const tb = t.items.filter((i) => i.barcode).map((i) => i.barcode);
    const pb = cands.filter((c) => c.barcode).map((c) => c.barcode);
    const bh = matchCount(tb, pb);
    m.barcodeTruth += tb.length; m.barcodeHit += bh; m.barcodeFalse += pb.length - bh;
    sc.bcTruth += tb.length; sc.bcHit += bh;

    // 期限（日付が完全一致した数。どの商品に付いたかは問わない）
    const td = t.items.filter((i) => i.date).map((i) => i.date);
    const pd = cands.filter((c) => c.expiryDate && c.dateSource === 'ocr').map((c) => c.expiryDate);
    const dh = matchCount(td, pd);
    m.dateTruth += td.length; m.dateHit += dh; m.dateFalse += pd.length - dh;
    sc.dateTruth += td.length; sc.dateHit += dh;

    // 対応付け：商品（JAN。無ければ名前）と期限の組が正解にあるか
    const key = (id, d) => `${id}|${d}`;
    const truthPairs = t.items.filter((i) => i.date && (i.barcode || i.name)).map((i) => key(i.barcode || i.name, i.date));
    const truthPairsByName = t.items.filter((i) => i.date).map((i) => key(i.name, i.date));
    const predPairs = cands.filter((c) => c.expiryDate && c.dateSource === 'ocr' && (c.barcode || c.name));
    const pool = new Map();
    for (const k of truthPairs) pool.set(k, (pool.get(k) || 0) + 1);
    const poolN = new Map();
    for (const k of truthPairsByName) poolN.set(k, (poolN.get(k) || 0) + 1);
    let correct = 0;
    for (const c of predPairs) {
      const k = c.barcode ? key(c.barcode, c.expiryDate) : key(c.name, c.expiryDate);
      const p = c.barcode ? pool : poolN;
      if ((p.get(k) || 0) > 0) { correct++; p.set(k, p.get(k) - 1); }
    }
    m.pairPred += predPairs.length; m.pairCorrect += correct; m.pairWrong += predPairs.length - correct;
    sc.pairs += predPairs.length; sc.correct += correct; sc.truth += truthPairs.length;

    // 商品名（バーコードで正解の商品と結びつく候補について）
    for (const c of cands.filter((x) => x.barcode)) {
      const i = t.items.find((x) => x.barcode === c.barcode);
      if (!i) continue;
      if (!c.name) m.nameNone++; else if (c.name === i.name) m.nameOk++; else m.nameBad++;
    }

    // 未認識：JANも期限も取れなかった商品
    m.itemsTruth += t.items.length;
    const found = matchCount(t.items.map((i) => i.barcode || i.name), cands.map((c) => c.barcode || c.name));
    m.itemsMissed += t.items.length - found;

    // 自動確定（status=auto）の正しさ：JAN/名前・期限・種類がすべて正解と一致するか
    const truthFull = new Map();
    for (const i of t.items) { const k = `${i.barcode || ''}|${i.date}|${i.type}`; truthFull.set(k, (truthFull.get(k) || 0) + 1); }
    for (const c of cands.filter((x) => x.status === 'auto')) {
      m.auto++;
      if (t.unreadable) m.unreadableAuto++;
      // 名前だけの商品は JAN が空
      let k = `${c.barcode || ''}|${c.expiryDate}|${c.expiryType}`;
      if (!c.barcode) {
        const i = t.items.find((x) => x.name === c.name && x.date === c.expiryDate && x.type === c.expiryType);
        k = i ? `${i.barcode || ''}|${i.date}|${i.type}` : 'x';
      }
      if ((truthFull.get(k) || 0) > 0) truthFull.set(k, truthFull.get(k) - 1);
      else {
        m.autoWrong++; sc.autoWrong++;
        // 正解より長い期限で自動確定した（最も危険）
        const same = t.items.find((x) => (c.barcode ? x.barcode === c.barcode : x.name === c.name) && x.date);
        if (same && c.expiryDate > same.date) m.autoLonger++;
      }
    }
  }
  return m;
}

function report() {
  const lines = [];
  lines.push(`# 認識ベンチマーク（${set}）`, '');
  lines.push(`正解データ: bench/data/${set}/truth.json（${truthAll.length}枚、合成画像）`, '');
  const out = {};
  for (const run of RUNS) {
    const file = path.join(DIR, 'results', `${run.engine}-${set}.json`);
    if (!fs.existsSync(file)) {
      if (run.optional) continue; lines.push(`## ${run.label}`, '', `結果ファイルがありません: ${path.relative(process.cwd(), file)}`, ''); continue; }
    const { meta, results } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const m = score(run, results);
    out[run.label] = m;
    lines.push(`## ${run.label}`, '');
    lines.push(`実行環境: ${meta.ua.replace(/\s+/g, ' ').slice(0, 120)} / コア${meta.cores} / 低性能モード ${meta.lowEnd ? 'あり' : 'なし'} / ${meta.at}`, '');
    lines.push('| 指標 | 値 |', '| --- | --- |');
    lines.push(`| バーコード認識率 | ${pct(m.barcodeHit, m.barcodeTruth)}（${m.barcodeHit}/${m.barcodeTruth}） |`);
    const ok = Object.entries(m.perScenario).filter(([k]) => k !== 'unreadable').reduce((a, [, x]) => [a[0] + x.bcHit, a[1] + x.bcTruth], [0, 0]);
    lines.push(`| バーコード認識率（強いぼかしの画像を除く） | ${pct(ok[0], ok[1])}（${ok[0]}/${ok[1]}） |`);
    lines.push(`| バーコード誤認識（正解に無い値） | ${m.barcodeFalse}件 |`);
    lines.push(`| 期限 完全一致率 | ${pct(m.dateHit, m.dateTruth)}（${m.dateHit}/${m.dateTruth}） |`);
    lines.push(`| 期限 誤読（正解に無い日付） | ${m.dateFalse}件 |`);
    lines.push(`| 商品と期限の対応付け正解率 | ${pct(m.pairCorrect, m.pairPred)}（${m.pairCorrect}/${m.pairPred}） |`);
    lines.push(`| 誤った対応付け | ${m.pairWrong}件 |`);
    lines.push(`| 商品名 正解 / 誤り / 空欄 | ${m.nameOk} / ${m.nameBad} / ${m.nameNone}（名前の誤りはすべて「要確認」） |`);
    lines.push(`| 未認識率（JAN・名前とも取れなかった商品） | ${pct(m.itemsMissed, m.itemsTruth)}（${m.itemsMissed}/${m.itemsTruth}） |`);
    lines.push(`| 自動確定の件数 | ${m.auto}件 |`);
    lines.push(`| 誤った自動確定（無根拠な自動確定） | ${m.autoWrong}件（うち正解より長い期限 ${m.autoLonger}件、読めない画像での自動確定 ${m.unreadableAuto}件） |`);
    lines.push(`| 処理時間 P50 / P95（ウォーム、1枚） | ${q(m.times, 0.5)}ms / ${q(m.times, 0.95)}ms |`);
    const ocr = results.map((r) => r.timings.ocr + (r.timings.refine || 0) + (r.timings.region || 0)).filter((x) => x >= 0);
    lines.push(`| 文字読み取りだけの時間 P50 / P95 | ${q(ocr, 0.5)}ms / ${q(ocr, 0.95)}ms |`);
    if (meta.loadMs != null) lines.push(`| モデル読み込み（初回） | ${meta.loadMs}ms（スレッド${meta.threads}） |`);
    lines.push('');
    lines.push('| 条件 | バーコード | 期限一致 | 対応付け | 誤った自動確定 | P50時間 |', '| --- | --- | --- | --- | --- | --- |');
    for (const [k, s] of Object.entries(m.perScenario)) {
      lines.push(`| ${k} | ${pct(s.bcHit, s.bcTruth)} | ${pct(s.dateHit, s.dateTruth)} | ${pct(s.correct, s.pairs)}（${s.correct}/${s.pairs}） | ${s.autoWrong} | ${q(s.ms, 0.5)}ms |`);
    }
    lines.push('');
  }
  const text = lines.join('\n');
  fs.mkdirSync(path.join(DIR, 'results'), { recursive: true });
  fs.writeFileSync(path.join(DIR, 'results', `report-${set}.md`), text + '\n');
  console.log(text);
  return out;
}

report();
