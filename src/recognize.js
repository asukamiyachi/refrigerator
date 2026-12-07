// 画像認識
// macOS の Vision フレームワーク（vision/vision.swift をコンパイルしたもの）を呼び出し、
// その結果（バーコード・文字・画像分類）から「食材の候補」を組み立てます。
// すべてこのMacの中で処理され、画像を外部に送信しません。
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const dates = require('./dates');
const { FOODS, findFood } = require('./foods');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'vision', 'vision');
const SRC = path.join(ROOT, 'vision', 'vision.swift');

/** 認識エンジンが使えるか。無ければコンパイルを試みる */
let availability = null;
function ensureEngine() {
  if (availability) return availability;
  availability = new Promise((resolve) => {
    if (process.env.DISABLE_VISION) return resolve({ ok: false, reason: '画像認識をオフにしています' });
    if (process.platform !== 'darwin') return resolve({ ok: false, reason: 'macOS以外では画像認識に対応していません' });
    if (fs.existsSync(BIN) && fs.statSync(BIN).mtimeMs >= fs.statSync(SRC).mtimeMs) return resolve({ ok: true });
    execFile('swiftc', ['-O', SRC, '-o', BIN], { timeout: 180000 }, (err, _o, stderr) => {
      if (err) resolve({ ok: false, reason: '認識エンジンをコンパイルできませんでした（Xcode Command Line Tools が必要です）: ' + String(stderr || err.message).slice(0, 200) });
      else resolve({ ok: true });
    });
  });
  return availability;
}

/** Vision を実行して生の結果を得る */
async function runVision(imagePath) {
  const eng = await ensureEngine();
  if (!eng.ok) {
    const e = new Error(eng.reason);
    e.status = 501;
    throw e;
  }
  return new Promise((resolve, reject) => {
    execFile(BIN, ['recognize', imagePath], { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error('画像認識に失敗しました: ' + String(stderr || err.message).slice(0, 200)));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('画像認識の結果を読み取れませんでした'));
      }
    });
  });
}

// ---------- 文字列から日付を探す ----------

/** 全角数字・記号を半角に */
function normalize(s) {
  return s
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[．。・]/g, '.')
    .replace(/[／]/g, '/')
    .replace(/[－ー―‐]/g, '-')
    .replace(/\s+/g, ' ');
}

/**
 * テキストから期限らしい日付をすべて取り出す
 * 対応: 2025.01.21 / 2025/1/21 / 2025-01-21 / 2025年1月21日 / 25.01.21 / 令和7年1月21日 / 1月21日 / 01.21（年なし）
 */
function findDates(text, today = dates.today()) {
  const s = normalize(text);
  const found = [];
  const push = (y, m, d, raw, yearGuessed) => {
    const ds = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (dates.isValidDate(ds) && y >= 2000 && y <= 2100) found.push({ date: ds, raw, yearGuessed });
  };
  const used = [];
  const take = (re, fn) => {
    for (const m of s.matchAll(re)) {
      const start = m.index, end = m.index + m[0].length;
      if (used.some(([a, b]) => start < b && end > a)) continue;
      used.push([start, end]);
      fn(m);
    }
  };
  take(/令和\s*(\d{1,2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/g, (m) => push(2018 + Number(m[1]), +m[2], +m[3], m[0], false));
  take(/(20\d{2})\s*[.\/\-年]\s*(\d{1,2})\s*[.\/\-月]\s*(\d{1,2})\s*日?/g, (m) => push(+m[1], +m[2], +m[3], m[0], false));
  take(/(?<!\d)(\d{2})\s*[.\/\-]\s*(\d{1,2})\s*[.\/\-]\s*(\d{1,2})(?!\d)/g, (m) => push(2000 + Number(m[1]), +m[2], +m[3], m[0], false));
  // 年なし（月日だけ）：今日から見て近い将来の年とみなす（＝推測なので要確認扱い）
  const ty = Number(today.slice(0, 4));
  const guess = (mo, d, raw) => {
    let y = ty;
    const ds = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (dates.isValidDate(ds) && dates.diffDays(today, ds) < -60) y += 1; // 2か月以上前なら来年
    push(y, mo, d, raw, true);
  };
  take(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日/g, (m) => guess(+m[1], +m[2], m[0]));
  take(/(?<![\d.\/])(\d{1,2})\s*[.\/]\s*(\d{1,2})(?![\d.\/])/g, (m) => {
    if (+m[1] >= 1 && +m[1] <= 12) guess(+m[1], +m[2], m[0]);
  });
  return found;
}

function expiryTypeIn(text) {
  if (/消費期限|消費/.test(text)) return 'consume';
  if (/賞味期限|賞味|品質保持/.test(text)) return 'best';
  return null;
}

/** カタログの食材名をテキスト中から探す（長い名前を優先） */
function findFoodNames(text) {
  const hits = [];
  for (const f of FOODS) {
    const alias = [...f.names].sort((a, b) => b.length - a.length).find((a) => a.length >= 2 && text.includes(a));
    if (alias) hits.push({ food: f, alias });
  }
  return hits;
}

const center = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
// ラベルは縦長に並ぶことが多いので、横方向のずれを重く見た距離
const dist = (a, b) => {
  const p = center(a), q = center(b);
  return Math.hypot((p.x - q.x) * 2, p.y - q.y);
};

/**
 * Vision の生結果 → 食材候補
 * lookupBarcode(code) で、過去に登録したバーコードの商品名を引く
 */
function buildCandidates(raw, lookupBarcode = () => null, today = dates.today()) {
  const texts = (raw.texts || []).filter((t) => t.text && t.text.trim());
  const candidates = [];

  // 1) 文字から食材名を見つける
  for (const t of texts) {
    for (const h of findFoodNames(t.text)) {
      // 同じ食材が近くで重複して見つかったら1つにまとめる
      if (candidates.some((c) => c.food === h.food && dist(c.box, t.box) < 0.15)) continue;
      candidates.push({ food: h.food, name: h.food.name, nameSource: 'text', nameEvidence: t.text, box: t.box, barcode: '', confidence: t.confidence });
    }
  }

  // 2) バーコード：近くの食材候補に付ける。無ければ単独の候補にする
  for (const b of raw.barcodes || []) {
    const learned = lookupBarcode(b.value);
    let target = null;
    let best = 0.8;
    for (const c of candidates) {
      if (c.barcode) continue;
      const d = dist(c.box, b.box);
      if (d < best) { best = d; target = c; }
    }
    if (target) {
      target.barcode = b.value;
      if (learned && learned !== target.name) target.barcodeConflict = learned;
    } else {
      candidates.push({
        food: findFood(learned), name: learned || '', nameSource: learned ? 'barcode' : null,
        nameEvidence: learned ? `登録済みバーコード ${b.value}` : '', box: b.box, barcode: b.value, confidence: 1,
      });
    }
  }

  // 3) 日付：一番近い候補に割り当てる
  const dateHits = [];
  texts.forEach((t, i) => {
    for (const d of findDates(t.text, today)) {
      // 「消費期限」などの文字は同じ行か、すぐ上の行にあることが多い
      const prev = texts.find((u, j) => j !== i && Math.abs(center(u.box).x - center(t.box).x) < 0.25 && t.box.y - (u.box.y + u.box.h) < 0.05 && t.box.y - u.box.y > 0);
      if (dateHits.some((h) => h.date === d.date && dist(h.box, t.box) < 0.15)) continue; // 分割認識による重複
      dateHits.push({ ...d, box: t.box, line: t.text, confidence: t.confidence, expiryType: expiryTypeIn(t.text) || (prev && expiryTypeIn(prev.text)) });
    }
  });
  for (const d of dateHits) {
    let target = null;
    let best = Infinity;
    for (const c of candidates) {
      const dd = dist(c.box, d.box);
      if (dd < best) { best = dd; target = c; }
    }
    if (target && !target.date) target.date = d;
    else if (target && target.date.date === d.date) continue;
    else candidates.push({ food: null, name: '', nameSource: null, box: d.box, barcode: '', date: d });
  }

  // 4) 文字もバーコードも無い場合だけ、画像分類（写っている物の推定）を使う
  let classification = null;
  if (candidates.length === 0) {
    for (const l of raw.labels || []) {
      const f = FOODS.find((ff) => ff.labels.includes(l.label));
      if (f && l.confidence >= 0.3) {
        classification = { food: f, label: l.label, confidence: l.confidence };
        break;
      }
    }
    if (classification) {
      candidates.push({ food: classification.food, name: classification.food.name, nameSource: 'classify', nameEvidence: `画像分類「${classification.label}」 信頼度${Math.round(classification.confidence * 100)}%`, box: null, barcode: '', confidence: classification.confidence });
    }
  }

  // 画面用に整形
  return candidates.map((c) => {
    const warnings = [];
    if (!c.name) warnings.push(c.barcode ? 'バーコードは読めましたが商品名が分かりません（初回は手入力してください。次回から自動で入ります）' : '食材名を読み取れませんでした');
    if (c.nameSource === 'classify') warnings.push('食材名は写真の見た目からの推定です');
    if (c.barcodeConflict) warnings.push(`このバーコードは以前「${c.barcodeConflict}」で登録されています`);
    let expiryDate = '';
    let expiryType = c.food?.expiryType || 'best';
    let expiryTypeSource = 'default';
    let dateSource = null;
    if (c.date) {
      expiryDate = c.date.date;
      dateSource = 'ocr';
      if (c.date.expiryType) { expiryType = c.date.expiryType; expiryTypeSource = 'ocr'; }
      if (c.date.yearGuessed) warnings.push(`「${c.date.raw}」には年が無いため、${expiryDate.slice(0, 4)}年と推測しました`);
      if (c.date.confidence < 0.5) warnings.push('日付の読み取りが不確かです');
      if (expiryDate < today) warnings.push('日付が過去です。正しい期限か確認してください');
    } else {
      warnings.push('期限の日付が見つかりませんでした（入力してください）');
    }
    if (expiryTypeSource === 'default') warnings.push('期限の種類（消費／賞味）は読み取れなかったため初期値です');
    const certain = c.name && c.nameSource !== 'classify' && dateSource === 'ocr' && !c.date.yearGuessed && c.date.confidence >= 0.5 && expiryDate >= today;
    return {
      name: c.name,
      nameSource: c.nameSource,
      nameEvidence: c.nameEvidence || '',
      barcode: c.barcode,
      expiryType,
      expiryTypeSource,
      expiryDate,
      dateSource,
      dateEvidence: c.date ? c.date.line : '',
      storage: c.food?.storage || 'fridge',
      box: c.box,
      status: certain ? 'auto' : 'check',
      warnings,
    };
  });
}

async function recognizeImage(imagePath, lookupBarcode, today) {
  const raw = await runVision(imagePath);
  // 覚えているバーコード名を先に（非同期で）まとめて引いておく
  const known = {};
  for (const b of raw.barcodes) known[b.value] = await lookupBarcode(b.value);
  return {
    candidates: buildCandidates(raw, (code) => known[code] || null, today),
    raw: { texts: raw.texts.map((t) => t.text), barcodes: raw.barcodes.map((b) => b.value), labels: raw.labels.slice(0, 5) },
  };
}

module.exports = { ensureEngine, recognizeImage, buildCandidates, findDates, normalize };
