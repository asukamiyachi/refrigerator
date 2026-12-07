// 画像認識の結果から「食材の候補」を組み立てる
// 写真そのものはスマホのブラウザの中で読み取り（バーコード: zxing-wasm / BarcodeDetector、文字: Tesseract.js）、
// サーバーには「読めたバーコードの値と位置」「読めた文字と位置」だけが届きます。写真は送られません。
// ここでは次のことをします。
//   1. バーコードのチェックデジット検証と、位置の重なりによる重複除去（同じJANでも位置が違えば別の商品）
//   2. 文字から期限の日付と種類（賞味／消費）を探す（製造日・ロット・価格などは除外）
//   3. 商品（バーコード・商品名）と期限を、距離の上限つきで一対一に対応付ける
//   4. 曖昧なものは推測で確定せず「要確認」にする
const dates = require('./dates');
const { FOODS, findFood } = require('./foods');

// ---------- 文字の正規化 ----------

/** 全角数字・記号を半角に */
function normalize(s) {
  return String(s)
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[．。・･]/g, '.')
    .replace(/[／]/g, '/')
    .replace(/[－―‐−]/g, '-')
    .replace(/(?<=\d)\s*ー\s*(?=\d)/g, '-') // 長音「ー」は数字に挟まれたときだけ区切り（ヨーグルトの「ー」は残す）
    .replace(/[：]/g, ':')
    .replace(/\s+/g, ' ');
}

/** 数字の並びの中に混ざった、OCRがよく間違える文字を数字に直す（O→0、l/I/|→1、S→5、B→8 など） */
function fixDigits(s) {
  const map = { O: '0', o: '0', D: '0', Q: '0', l: '1', I: '1', '|': '1', i: '1', S: '5', s: '5', B: '8', Z: '2', z: '2', G: '6', b: '6', g: '9', q: '9' };
  return s.replace(/[\dOoDQlI|iSsBZzGbgq][\dOoDQlI|iSsBZzGbgq./\-年月日 ]*[\dOoDQlI|iSsBZzGbgq]/g, (run) => {
    const digits = (run.match(/\d/g) || []).length;
    const letters = (run.match(/[OoDQlI|iSsBZzGbgq]/g) || []).length;
    if (digits < 3 || letters > digits) return run; // 数字が少ない＝ただの英単語
    return run.replace(/[OoDQlI|iSsBZzGbgq]/g, (c) => map[c]);
  });
}

// 期限ではない日付・数字を示す言葉
const NOT_EXPIRY = /製造|製年月日|加工日|加工年月日|包装日|包装年月日|採卵|産卵|ロット|LOT|Lot|lot|No\.|NO\.|製番|価格|円|¥|￥|kcal|税込|税抜|TEL|Tel|tel|電話|〒/;
const EXPIRY_WORD = /賞味期限|消費期限|賞味|消費|期限|品質保持|BEST BEFORE|Best before|best before|EXP|Exp|exp|USE BY|Use by/;

function expiryTypeIn(text) {
  const t = normalize(text);
  if (/消費期限|消費|USE BY|Use by|use by/.test(t)) return 'consume';
  if (/賞味期限|賞味|品質保持|BEST BEFORE|Best before|best before/.test(t)) return 'best';
  return null;
}

/**
 * テキストから期限らしい日付をすべて取り出す
 * 対応: 2026/12/10 2026.12.10 2026-12-10 26.12.10 20261210 261210（期限の言葉があるときだけ）
 *      2026年12月10日 令和8年12月10日 R8.12.10 12月10日 12.10（年なし→推測・要確認） 全角数字
 * 返り値: [{ date, raw, yearGuessed, compact, kind: 'expiry' | 'other' | 'unknown' }]
 *   kind=other … 製造日・ロット・価格など期限ではないと分かる数字（候補にしない）
 */
function findDates(text, today = dates.today()) {
  const s = fixDigits(normalize(text));
  const hasExpiryWord = EXPIRY_WORD.test(s);
  const hasNotWord = NOT_EXPIRY.test(s);
  const found = [];
  const used = [];
  const kindAt = (start) => {
    // 日付の直前（同じ行の前の方）にある言葉で、その日付が何の日付かを判断する
    const before = s.slice(Math.max(0, start - 14), start);
    const lastIdx = (re) => { let k = -1; for (const m of before.matchAll(new RegExp(re.source, 'g'))) k = m.index; return k; };
    const e = lastIdx(/賞味|消費|期限|品質保持|BEST|Best|best|EXP|Exp|exp|USE|Use/);
    const n = lastIdx(NOT_EXPIRY);
    if (n >= 0 && n > e) return 'other';
    if (e >= 0) return 'expiry';
    if (hasExpiryWord && !hasNotWord) return 'expiry';
    if (hasNotWord && !hasExpiryWord) return 'other';
    return 'unknown';
  };
  const push = (y, m, d, raw, start, opt = {}) => {
    const ds = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (!dates.isValidDate(ds) || y < 2000 || y > 2100) return false;
    // 末尾が欠けた読み取り（26.12.2 ← 26.12.25、2026年12月2 ← 2026年12月25日）を見分ける：
    // 区切り数字の日付は日が1桁なら普通0を付ける（26.12.02）。年月日の表記は「日」で終わる
    const r = raw.trim();
    const truncated = (/[.\/-]\s*\d$/.test(r) && /\d{2}\s*[.\/-]\s*\d{2}\s*[.\/-]\s*\d$/.test(r) && s.slice(start + raw.length).trim() === '') || (/月\s*\d{1,2}$/.test(r) && !/日/.test(s.slice(start + raw.length, start + raw.length + 2)));
    found.push({ date: ds, raw: r, yearGuessed: !!opt.yearGuessed, compact: !!opt.compact, truncated, kind: kindAt(start) });
    return true;
  };
  const take = (re, fn) => {
    for (const m of s.matchAll(re)) {
      const start = m.index, end = m.index + m[0].length;
      if (used.some(([a, b]) => start < b && end > a)) continue;
      if (fn(m, start) !== false) used.push([start, end]);
    }
  };
  // 13桁・8桁のバーコードや長い数字の中は日付として読まない
  take(/\d{9,}/g, () => true);
  take(/(?:令和|R)\s*(\d{1,2})\s*[年.\/-]\s*(\d{1,2})\s*[月.\/-]\s*(\d{1,2})\s*日?/g, (m, i) => push(2018 + Number(m[1]), +m[2], +m[3], m[0], i));
  take(/(20\d{2})\s*[.\/\-年]\s*(\d{1,2})\s*[.\/\-月]\s*(\d{1,2})\s*日?/g, (m, i) => push(+m[1], +m[2], +m[3], m[0], i));
  take(/(?<![\d.\/])(\d{2})\s*[.\/\-]\s*(\d{1,2})\s*[.\/\-]\s*(\d{1,2})(?![\d.\/])/g, (m, i) => push(2000 + Number(m[1]), +m[2], +m[3], m[0], i));
  // 区切りの無い 20261210 / 261210：ロット番号などと見分けにくいので、期限の言葉が同じ行にあるときだけ
  take(/(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/g, (m, i) => (hasExpiryWord ? push(+m[1], +m[2], +m[3], m[0], i, { compact: true }) : false));
  take(/(?<!\d)(\d{2})(\d{2})(\d{2})(?!\d)/g, (m, i) => (hasExpiryWord ? push(2000 + Number(m[1]), +m[2], +m[3], m[0], i, { compact: true }) : false));
  // 年なし（月日だけ）：今日から見て近い将来の年とみなす（＝推測なので必ず要確認）
  const ty = Number(today.slice(0, 4));
  const guess = (mo, d, raw, i) => {
    let y = ty;
    const ds = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (dates.isValidDate(ds) && dates.diffDays(today, ds) < -60) y += 1; // 2か月以上前なら来年
    return push(y, mo, d, raw, i, { yearGuessed: true });
  };
  take(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日/g, (m, i) => guess(+m[1], +m[2], m[0], i));
  take(/(?<![\d.\/:])(\d{1,2})\s*[.\/]\s*(\d{1,2})(?![\d.\/:])/g, (m, i) => {
    if (!(+m[1] >= 1 && +m[1] <= 12)) return false;
    return guess(+m[1], +m[2], m[0], i);
  });
  return found;
}

// ---------- バーコード ----------

/** EAN-13 / EAN-8 / UPC-A のチェックデジットが正しいか */
function validBarcode(value) {
  const v = String(value);
  if (!/^\d+$/.test(v)) return /^[0-9A-Za-z]{4,32}$/.test(v); // CODE128 など数字以外は形式だけ確認
  if (![8, 12, 13].includes(v.length)) return false;
  const digits = v.split('').map(Number);
  const check = digits.pop();
  // 右から数えて奇数番目に3を掛ける
  const sum = digits.reverse().reduce((a, d, i) => a + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

const area = (b) => Math.max(0, b.w) * Math.max(0, b.h);
/** 2つの枠の重なり具合（小さい方に対する割合） */
function overlap(a, b) {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const small = Math.min(area(a), area(b));
  return small > 0 ? inter / small : 0;
}

// ---------- 位置 ----------

const center = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
// 期限の印字はバーコードや商品名の上下に並ぶことが多いので、横方向のずれを重く見た距離
function dist(a, b) {
  const p = center(a), q = center(b);
  return Math.hypot((p.x - q.x) * 1.6, p.y - q.y);
}
/** 2つの枠の「すき間」の距離（中心ではなく縁どうし）。大きなバーコードと小さな印字の組でも公平に比べる */
function gap(a, b) {
  const dx = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w));
  const dy = Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h));
  return Math.hypot(dx * 1.6, dy);
}

/**
 * 同じ位置で複数回読まれたもの（BarcodeDetector と zxing、全体と区画）を1つにまとめる。位置が違えば同じJANでも別の商品。
 * 同じ位置で違う値が読まれたら多数決（端末の BarcodeDetector は2票）。負けた値は altValues に残して「要確認」にする
 */
function dedupeBarcodes(list) {
  const groups = [];
  for (const b of list) {
    const g = groups.find((gr) => gr.reads.some((o) => overlap(o.box, b.box) > 0.3 || (o.value === b.value && dist(o.box, b.box) < Math.max(o.box.w, b.box.w, 0.04) * 0.6)));
    if (g) g.reads.push(b); else groups.push({ reads: [b] });
  }
  return groups.map(({ reads }) => {
    const votes = new Map();
    for (const r of reads) votes.set(r.value, (votes.get(r.value) || 0) + (r.engine === 'BarcodeDetector' ? 2 : 1));
    const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const [value] = ranked[0];
    const best = reads.find((r) => r.value === value);
    return {
      ...best,
      engines: [...new Set(reads.filter((r) => r.value === value).map((r) => r.engine).filter(Boolean))],
      altValues: ranked.slice(1).map(([v]) => v),
    };
  });
}

// 商品と期限を結びつけてよい最大の距離（写真の幅・高さに対する割合、縁どうし）。これより遠い日付は「どの商品か分からない」とする
const MAX_LINK = 0.2;
// 2番目に近い商品との差がこれより小さいと「どちらの商品の期限か曖昧」
const AMBIGUOUS_RATIO = 1.35;
// 商品名の文字とバーコードを同じ商品とみなす最大の距離
const NAME_LINK = 0.18;

/** 横方向の重なり（a の幅に対する割合が ratio 以上か、または中心が離れていないか） */
function xOverlap(a, b, ratio) {
  const o = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  return o / Math.max(1e-6, Math.min(a.w, b.w)) >= ratio || Math.abs(center(a).x - center(b).x) < Math.max(a.w, b.w) * 0.8;
}

/** カタログの食材名をテキスト中から探す（長い名前を優先） */
/** OCRがカタカナを似た漢字に読み違えたものを直す（八ム→ハム、力レー→カレー など。カタカナの隣にあるときだけ） */
function fixKana(s) {
  const map = { 八: 'ハ', 力: 'カ', 工: 'エ', 口: 'ロ', 夕: 'タ', 卜: 'ト', 二: 'ニ', 一: 'ー', 才: 'オ', 千: 'チ', 三: 'ミ' };
  return s.replace(/[八力工口夕卜二一才千三](?=[\u30a0-\u30ff])|(?<=[\u30a0-\u30ff])[八力工口夕卜二一才千三]/g, (c) => map[c]);
}
const noBar = (s) => s.replace(/[ー-]/g, '');
function findFoodNames(text) {
  const hits = [];
  text = fixKana(text);
  for (const f of FOODS) {
    // 長音の抜け（ヨグルト）も同じとみなす
    const alias = [...f.names].sort((a, b) => b.length - a.length).find((a) => a.length >= 2 && (text.includes(a) || (noBar(a).length >= 3 && noBar(text).includes(noBar(a)))));
    if (alias) hits.push({ food: f, alias });
  }
  return hits;
}

/**
 * 読み取り結果 → 食材候補
 * raw = { barcodes: [{value, box, format?, engine?}], texts: [{text, confidence, box}] }
 * lookupBarcode(code) で、過去に登録したバーコードの商品名を引く
 */
function buildCandidates(raw, lookupBarcode = () => null, today = dates.today()) {
  const texts = (raw.texts || []).filter((t) => t.text && t.text.trim() && t.box);

  // 1) バーコード：チェックデジットを確かめ、同じ位置の重複だけをまとめる
  const codes = dedupeBarcodes((raw.barcodes || []).filter((b) => b.box && validBarcode(b.value)));

  // 2) 商品（＝1個の実物）を作る。バーコード1本＝商品1個
  const items = codes.map((b) => {
    const learned = lookupBarcode(b.value);
    return {
      food: findFood(learned), name: learned || '', nameSource: learned ? 'barcode' : null,
      nameEvidence: learned ? `登録済みバーコード ${b.value}` : '', box: b.box, barcode: b.value,
      barcodeFormat: b.format || '', engines: b.engines, altValues: b.altValues || [],
    };
  });

  // 前に登録した名前（例「明治おいしい牛乳」）が、ラベルの食材名（例「牛乳」）を含むなら、登録した名前のまま使う
  const keepLearned = (it, n) => {
    if (it.nameSource !== 'barcode' || !it.name) return false;
    const a = normalize(it.name).replace(/\s/g, ''), b = normalize(n.food.name).replace(/\s/g, '');
    if (!a.includes(b) && !(it.food && it.food === n.food)) return false;
    it.food = it.food || n.food; it.nameBox = n.box;
    return true;
  };

  // 3) 文字の中の食材名：近くのバーコード商品に名前として付ける。近くに無ければ名前だけの商品にする
  const names = [];
  for (const t of texts) {
    for (const h of findFoodNames(normalize(t.text))) {
      if (names.some((n) => n.food === h.food && (overlap(n.box, t.box) > 0.3 || dist(n.box, t.box) < 0.05))) continue; // 同じ文字の読み直し
      names.push({ food: h.food, text: t.text, box: t.box, confidence: t.confidence });
    }
  }
  const pairs = [];
  names.forEach((n, ni) => items.forEach((it, ii) => { const d = gap(n.box, it.box); if (d < NAME_LINK) pairs.push([d, ni, ii]); }));
  pairs.sort((a, b) => a[0] - b[0]);
  const nameUsed = new Set(), itemNamed = new Set();
  for (const [, ni, ii] of pairs) {
    if (nameUsed.has(ni) || itemNamed.has(ii)) continue;
    nameUsed.add(ni); itemNamed.add(ii);
    const it = items[ii], n = names[ni];
    // 別の商品（バーコード）もほぼ同じ近さにある名前は、どちらの名前か分からない
    const mine = gap(n.box, it.box);
    if (items.some((o, k) => k !== ii && o.barcode && gap(n.box, o.box) < Math.max(mine, 0.015) * AMBIGUOUS_RATIO)) it.nameAmbiguous = true;
    if (keepLearned(it, n)) continue;
    if (it.name && it.name !== n.food.name) it.barcodeConflict = it.name; // 覚えている名前と写っている文字が違う
    it.food = n.food; it.name = n.food.name; it.nameSource = 'text'; it.nameEvidence = n.text;
    it.nameBox = n.box;
  }
  // 2回目：縦に並んだラベル（上に商品名、下にバーコード）は少し離れていても同じ商品。横位置が重なっているものだけ
  const xo = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) / Math.max(1e-6, Math.min(a.w, b.w));
  const pairs2 = [];
  names.forEach((n, ni) => items.forEach((it, ii) => {
    if (nameUsed.has(ni) || itemNamed.has(ii) || !it.barcode) return;
    const d = gap(n.box, it.box);
    if (d < 0.48 && xo(n.box, it.box) > 0.5) pairs2.push([d, ni, ii]); // 横位置が重なる縦並びだけ、遠くても結ぶ
  }));
  pairs2.sort((a, b) => a[0] - b[0]);
  for (const [, ni, ii] of pairs2) {
    if (nameUsed.has(ni) || itemNamed.has(ii)) continue;
    // 間に別の商品（バーコード）が挟まっていたら結ばない
    const n = names[ni], it = items[ii];
    const lo = Math.min(n.box.y, it.box.y), hi = Math.max(n.box.y, it.box.y);
    if (items.some((o, k) => k !== ii && o.barcode && o.box.y > lo && o.box.y < hi && xo(o.box, it.box) > 0.3)) continue;
    nameUsed.add(ni); itemNamed.add(ii);
    if (keepLearned(it, n)) continue;
    if (it.name && it.name !== n.food.name) it.barcodeConflict = it.name;
    it.food = n.food; it.name = n.food.name; it.nameSource = 'text'; it.nameEvidence = n.text;
    it.nameBox = n.box;
  }
  // 3回目：カタログに無い商品名（豆腐・ウインナーなど）。バーコードの上にある一番大きな文字を「名前の候補」にする（必ず要確認）
  for (const it of items) {
    if (it.name || !it.barcode) continue;
    const cands = texts.filter((t) => {
      const s = normalize(t.text).trim();
      if ((t.confidence ?? 0) < 0.8 || s.length < 2 || s.length > 20) return false;
      if (EXPIRY_WORD.test(s) || NOT_EXPIRY.test(s) || /\d{2}/.test(s)) return false; // 期限・製造日・数字の行は名前にしない
      if (!/[\u3040-\u30ff\u4e00-\u9fff]{2}/.test(s)) return false; // 日本語の文字が2つ以上
      return gap(t.box, it.box) < NAME_LINK && center(t.box).y < it.box.y;
    });
    // 他の商品のほうが近い文字は使わない
    const mine = cands.filter((t) => !items.some((o) => o !== it && o.barcode && gap(t.box, o.box) < gap(t.box, it.box)));
    const best = mine.sort((a, b) => b.box.h - a.box.h)[0];
    if (best) { it.name = fixKana(normalize(best.text).trim()); it.nameSource = 'label'; it.nameEvidence = best.text; it.nameBox = best.box; }
  }
  names.forEach((n, ni) => {
    if (nameUsed.has(ni)) return;
    items.push({ food: n.food, name: n.food.name, nameSource: 'text', nameEvidence: n.text, box: n.box, barcode: '' });
  });

  // 4) 期限の日付を集める（同じ日付の読み直しはまとめる）
  const dateHits = [];
  texts.forEach((t, i) => {
    // 「消費期限」などの言葉は同じ行か、すぐ上（または左）の行にあることが多い
    const near = texts.filter((u, j) => j !== i && gap(u.box, t.box) < Math.max(t.box.h, 0.015) * 1.6 && center(u.box).y <= center(t.box).y + t.box.h * 0.3);
    // 一番近い行の言葉を優先する（「製造日」の行と「賞味期限」の行が両方上にあるとき、すぐ上の「賞味期限」を採る）
    near.sort((a, b) => gap(a.box, t.box) - gap(b.box, t.box));
    const closest = near.find((u) => EXPIRY_WORD.test(normalize(u.text)) || NOT_EXPIRY.test(normalize(u.text)));
    const nearWord = !!closest && EXPIRY_WORD.test(normalize(closest.text));
    const nearNot = !!closest && !nearWord;
    const nearType = (nearWord && expiryTypeIn(closest.text)) || null;
    // 「賞味期限」が上の行にあり、この行が日付だけ（20270102 など）のときは、言葉が同じ行にあるものとして読む
    const parsed = nearWord && !nearNot && !EXPIRY_WORD.test(normalize(t.text)) ? findDates(`期限 ${t.text}`, today) : findDates(t.text, today);
    for (const d of parsed) {
      let kind = d.kind;
      if (kind === 'unknown' && nearWord && !nearNot) kind = 'expiry';
      if (kind === 'unknown' && nearNot) kind = 'other';
      if (kind === 'other') continue; // 製造日・ロット・価格は期限にしない
      if ((d.compact || d.yearGuessed) && kind !== 'expiry') continue; // 区切り無し・年なしは期限の言葉が近くにあるときだけ
      const hit = { ...d, kind, box: t.box, line: t.text, confidence: t.confidence ?? 1, expiryType: expiryTypeIn(t.text) || nearType };
      const dup = dateHits.find((h) => h.date === d.date && (overlap(h.box, t.box) > 0.3 || dist(h.box, t.box) < 0.04));
      if (dup) {
        const type = dup.expiryType || hit.expiryType;
        if (hit.confidence > dup.confidence) Object.assign(dup, hit);
        dup.expiryType = type;
        continue;
      }
      dateHits.push(hit);
    }
  });

  // 5) 日付と商品を一対一に対応付ける：近い組から順に決め、距離の上限を超える組は結ばない
  const cost = [];
  dateHits.forEach((d, di) => items.forEach((it, ii) => {
    const c = Math.min(gap(d.box, it.box), it.nameBox ? gap(d.box, it.nameBox) : Infinity);
    if (c < MAX_LINK) cost.push([c, di, ii]);
  }));
  cost.sort((a, b) => a[0] - b[0]);
  const dateUsed = new Set();
  const itemDated = new Set();
  for (const [c, di, ii] of cost) {
    if (dateUsed.has(di) || itemDated.has(ii)) continue;
    dateUsed.add(di); itemDated.add(ii);
    items[ii].date = dateHits[di];
    // 別の商品もほぼ同じ近さにある → どちらの期限か分からない
    const second = Math.min(...cost.filter(([, d2, i2]) => d2 === di && i2 !== ii).map(([c2]) => c2), Infinity);
    if (second < Math.max(c, 0.015) * AMBIGUOUS_RATIO) items[ii].linkAmbiguous = true;
  }
  // 結ばれなかった日付
  dateHits.forEach((d, di) => {
    if (dateUsed.has(di)) return;
    const near = cost.filter(([, d2]) => d2 === di)[0];
    if (near) {
      // 近くの商品がすでに別の日付を持っている → 候補が2つ。安全のため早い方を採用して要確認
      const it = items[near[2]];
      if (it.date && it.date.date !== d.date) {
        // 片方が末尾の欠けた読み（26.12.2）で、もう片方がその続きを含む完全な読み（26.12.25）なら、完全な方を使う
        const cut = (a, b) => a.truncated && (!b.truncated || String(+b.date.slice(8)).length > String(+a.date.slice(8)).length) && a.date.slice(0, 8) === b.date.slice(0, 8) && String(+b.date.slice(8)).startsWith(String(+a.date.slice(8)));
        if (cut(it.date, d)) { it.date = d; return; }
        if (cut(d, it.date)) return;
        if (d.date < it.date.date) { it.altDates = [...(it.altDates || []), it.date]; it.date = d; }
        else it.altDates = [...(it.altDates || []), d];
      }
      return;
    }
    // どの商品からも遠い日付は、名前の無い候補として残す（勝手に他の商品へ付けない）
    items.push({ food: null, name: '', nameSource: null, box: d.box, barcode: '', date: d, orphanDate: true });
  });

  // 文字もバーコードも無い場合は候補なし（写っていない情報を作らない）
  return items.map((c) => shape(c, today));
}

/** 画面用に整形し、自動で確定してよいか（auto）を決める */
function shape(c, today) {
  const warnings = [];
  if (!c.name) warnings.push(c.barcode ? 'バーコードは読めましたが商品名が分かりません（初回は手入力してください。次回から自動で入ります）' : '食材名を読み取れませんでした');
  if (c.nameAmbiguous) warnings.push('商品名が隣の商品のものかもしれません。確認してください');
  if (c.nameSource === 'label') warnings.push(`商品名はラベルの文字「${c.nameEvidence}」から入れました。合っているか確認してください`);
  if (c.barcodeConflict) warnings.push(`このバーコードは以前「${c.barcodeConflict}」で登録されています`);
  if (c.altValues?.length) warnings.push(`バーコードが別の数字（${c.altValues.join('、')}）にも読めました。数字を確認してください`);
  let expiryDate = '';
  let expiryType = c.food?.expiryType || 'best';
  let expiryTypeSource = 'default';
  let dateSource = null;
  let risky = false;
  if (c.date) {
    expiryDate = c.date.date;
    dateSource = 'ocr';
    if (c.date.expiryType) { expiryType = c.date.expiryType; expiryTypeSource = 'ocr'; }
    if (c.date.yearGuessed) { warnings.push(`「${c.date.raw}」には年が無いため、${expiryDate.slice(0, 4)}年と推測しました`); risky = true; }
    if (c.date.truncated) { warnings.push(`「${c.date.raw}」は末尾が欠けている可能性があります`); risky = true; }
    if (c.date.compact) { warnings.push(`「${c.date.raw}」を日付として読みました。合っているか確認してください`); risky = true; }
    if (c.date.kind !== 'expiry') { warnings.push('期限を示す言葉が見つかりません（製造日などの可能性があります）'); risky = true; }
    if ((c.date.confidence ?? 1) < 0.6) { warnings.push('日付の読み取りが不確かです'); risky = true; }
    if (c.linkAmbiguous) { warnings.push('隣の商品の期限かもしれません。どの商品の期限か確認してください'); risky = true; }
    if (c.altDates?.length) { warnings.push(`近くに別の日付（${c.altDates.map((d) => d.date).join('、')}）もあります。早い方を入れています`); risky = true; }
    if (c.orphanDate) warnings.push('どの商品の期限か分かりませんでした');
    if (expiryDate < today) warnings.push(expiryType === 'consume' ? '消費期限が過ぎています。食べないでください' : '日付が過去です。正しい期限か確認してください');
  } else {
    warnings.push('期限の日付が見つかりませんでした（入力してください）');
  }
  if (expiryTypeSource === 'default') warnings.push('期限の種類（消費／賞味）は読み取れなかったため初期値です');
  const certain = !!c.name && c.nameSource !== 'label' && !c.nameAmbiguous && dateSource === 'ocr' && !risky && !c.altValues?.length && expiryTypeSource === 'ocr' && !c.barcodeConflict && expiryDate >= today;
  return {
    name: c.name,
    nameSource: c.nameSource,
    nameEvidence: c.nameEvidence || '',
    barcode: c.barcode,
    barcodeFormat: c.barcodeFormat || '',
    engines: c.engines || [],
    expiryType,
    expiryTypeSource,
    expiryDate,
    dateSource,
    dateEvidence: c.date ? c.date.line : '',
    dateBox: c.date ? c.date.box : null,
    storage: c.food?.storage || 'fridge',
    box: c.box,
    status: certain ? 'auto' : 'check',
    warnings,
  };
}

module.exports = { buildCandidates, findDates, normalize, fixDigits, validBarcode, dedupeBarcodes, expiryTypeIn, overlap, MAX_LINK };
