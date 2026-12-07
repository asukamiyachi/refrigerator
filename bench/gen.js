// 評価用の写真（合成画像）を作る。正解データ（どの商品に、どのJAN・期限が付いているか）も同時に作る
// 実物の写真ではないので「実機・実写での精度」とは別物。条件をそろえて改修前後を比べるためのもの
/* exported Gen */
const Gen = (() => {
  // 再現できる乱数（seed が同じなら同じ画像）
  function rng(seed) {
    let s = seed >>> 0;
    return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }

  // ---------- EAN-13 を描く ----------
  const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
  const G = L.map((p) => p.split('').reverse().map((b) => (b === '0' ? '1' : '0')).join(''));
  const R = L.map((p) => p.split('').map((b) => (b === '0' ? '1' : '0')).join(''));
  const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
  function checkDigit(d12) {
    const s = d12.split('').map(Number).reverse().reduce((a, d, i) => a + d * (i % 2 === 0 ? 3 : 1), 0);
    return String((10 - (s % 10)) % 10);
  }
  function ean13(d12) {
    const code = d12 + checkDigit(d12);
    const par = PARITY[+code[0]];
    let bits = '101';
    for (let i = 1; i <= 6; i++) bits += (par[i - 1] === 'L' ? L : G)[+code[i]];
    bits += '01010';
    for (let i = 7; i <= 12; i++) bits += R[+code[i]];
    bits += '101';
    return { code, bits };
  }
  function drawEan(ctx, code12, x, y, module, h) {
    const { code, bits } = ean13(code12);
    ctx.fillStyle = '#111';
    for (let i = 0; i < bits.length; i++) if (bits[i] === '1') ctx.fillRect(x + (i + 9) * module, y, module, h);
    ctx.font = `${Math.round(module * 9)}px "Helvetica", sans-serif`;
    ctx.textBaseline = 'top';
    ctx.fillText(code[0], x + module * 2, y + h + 2);
    ctx.fillText(code.slice(1, 7), x + module * 14, y + h + 2);
    ctx.fillText(code.slice(7), x + module * 60, y + h + 2);
    return { code, w: (bits.length + 18) * module, h: h + module * 11 };
  }

  // ---------- 期限の書き方 ----------
  const pad = (n) => String(n).padStart(2, '0');
  const zen = (s) => s.replace(/[0-9]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  const FORMATS = [
    (y, m, d) => `${y}.${pad(m)}.${pad(d)}`,
    (y, m, d) => `${String(y).slice(2)}.${pad(m)}.${pad(d)}`,
    (y, m, d) => `${y}/${pad(m)}/${pad(d)}`,
    (y, m, d) => `${y}年${m}月${d}日`,
    (y, m, d) => `令和${y - 2018}年${m}月${d}日`,
    (y, m, d) => `${y}${pad(m)}${pad(d)}`,
    (y, m, d) => zen(`${String(y).slice(2)}.${pad(m)}.${pad(d)}`),
  ];
  const PRODUCTS = [
    { name: '牛乳', type: 'best' }, { name: '鶏むね肉', type: 'consume' }, { name: 'ヨーグルト', type: 'best' }, { name: 'ハム', type: 'best' },
    { name: 'たまご', type: 'best' }, { name: '食パン', type: 'best' }, { name: '豆腐', type: 'consume' }, { name: '納豆', type: 'best' },
    { name: '豚こま', type: 'consume' }, { name: 'スライスチーズ', type: 'best' }, { name: '鮭', type: 'consume' }, { name: 'ウインナー', type: 'best' },
  ];
  function addDays(base, n) { const d = new Date(base + 'T12:00:00'); d.setDate(d.getDate() + n); return d; }
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  function randomCode(r) { let s = '49'; for (let i = 0; i < 10; i++) s += Math.floor(r() * 10); return s; }

  /** ラベル1枚を描く → { canvas, truth } */
  function label(r, p, opt) {
    const sc = opt.scale;
    const W = Math.round(420 * sc), H = Math.round(300 * sc);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = opt.paper || '#fbfaf5';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = '#ccc'; ctx.lineWidth = 2 * sc; ctx.strokeRect(1, 1, W - 2, H - 2);
    ctx.fillStyle = '#222';
    ctx.textBaseline = 'top';
    const font = '"Hiragino Sans", "Noto Sans JP", "Yu Gothic", sans-serif';
    let y = 16 * sc;
    ctx.font = `700 ${Math.round(40 * sc)}px ${font}`;
    ctx.fillText(p.name, 18 * sc, y);
    y += 56 * sc;
    const truth = { name: p.name, barcode: null, date: null, type: null };
    const dateFont = Math.round((opt.smallDate ? 15 : 24) * sc);
    const lines = [];
    if (opt.date) {
      const d = opt.date;
      truth.date = iso(d); truth.type = p.type;
      const word = p.type === 'consume' ? '消費期限' : '賞味期限';
      const text = FORMATS[opt.format](d.getFullYear(), d.getMonth() + 1, d.getDate());
      if (opt.splitWord) { lines.push([word, dateFont]); lines.push([text, dateFont]); } else lines.push([`${word} ${text}`, dateFont]);
    }
    if (opt.mfg) {
      const m = addDays(opt.base, -Math.floor(2 + r() * 5));
      const t = `製造日 ${String(m.getFullYear()).slice(2)}.${pad(m.getMonth() + 1)}.${pad(m.getDate())}`;
      if (r() < 0.5) lines.unshift([t, Math.round(18 * sc)]); else lines.push([t, Math.round(18 * sc)]);
      lines.push([`LOT ${Math.floor(r() * 900000 + 100000)}`, Math.round(16 * sc)]);
    }
    for (const [t, f] of lines) {
      ctx.font = `500 ${f}px ${font}`;
      ctx.fillText(t, 18 * sc, y);
      y += f * 1.35;
    }
    if (opt.barcode) {
      const module = 2.3 * sc * (opt.smallBarcode ? 0.62 : 1);
      const bh = 70 * sc * (opt.smallBarcode ? 0.7 : 1);
      const b = drawEan(ctx, opt.code12, W - (113 * module) - 8 * sc, H - bh - module * 12 - 8 * sc, module, bh);
      truth.barcode = b.code;
    }
    return { canvas: c, truth };
  }

  const SCENARIOS = {
    n1: { count: 1 }, n3: { count: 3 }, n5: { count: 5 }, n10: { count: 10 },
    'dup-same': { count: 3, sameCode: true, sameDate: true },
    'dup-diffdate': { count: 3, sameCode: true },
    overlap: { count: 5, overlap: true },
    dark: { count: 5, dark: 0.42 },
    glare: { count: 5, glare: true },
    'small-date': { count: 5, smallDate: true },
    rotated: { count: 5, rotate: 25 },
    'barcode-only': { count: 3, noDate: true },
    'date-only': { count: 3, noBarcode: true },
    'mfg-mixed': { count: 5, mfg: true },
    unreadable: { count: 3, blur: 14 },
  };

  /** 1枚の写真を作る → { blob, truth } */
  async function photo(name, seed, base = '2026-12-07') {
    const sc = SCENARIOS[name];
    const r = rng(seed * 7919 + name.length * 131 + [...name].reduce((a, c) => a + c.charCodeAt(0), 0));
    const W = 3000, H = 2250;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    // 背景（冷蔵庫の棚・テーブルのような色と、ざらつき）
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#d9d4cb'); g.addColorStop(1, '#b9b2a6');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    for (let i = 0; i < 2500; i++) { ctx.fillStyle = `rgba(0,0,0,${r() * 0.06})`; ctx.fillRect(r() * W, r() * H, 3 + r() * 6, 3 + r() * 6); }

    const n = sc.count;
    const cols = Math.ceil(Math.sqrt(n * W / H)), rows = Math.ceil(n / cols);
    const cellW = W / cols, cellH = H / rows;
    const scale = Math.min(cellW / 420, cellH / 300) * (sc.overlap ? 0.95 : 0.78);
    const sharedCode = randomCode(r);
    const sharedDate = addDays(base, 3 + Math.floor(r() * 20));
    const items = [];
    const usedCodes = new Set();
    for (let i = 0; i < n; i++) {
      const p = sc.sameCode ? PRODUCTS[0] : PRODUCTS[(Math.floor(r() * 1000) + i) % PRODUCTS.length];
      let code12 = sc.sameCode ? sharedCode : randomCode(r);
      while (!sc.sameCode && usedCodes.has(code12)) code12 = randomCode(r);
      usedCodes.add(code12);
      const date = sc.noDate ? null : sc.sameDate ? sharedDate : addDays(base, 1 + Math.floor(r() * 30) + (sc.sameCode ? i * 2 : 0));
      const { canvas, truth } = label(r, p, {
        scale, date, format: Math.floor(r() * FORMATS.length), splitWord: r() < 0.25, mfg: sc.mfg, base,
        barcode: !sc.noBarcode, code12, smallDate: sc.smallDate, smallBarcode: sc.smallDate && r() < 0.5,
      });
      const cx = (i % cols + 0.5) * cellW + (r() - 0.5) * cellW * (sc.overlap ? 0.5 : 0.12);
      const cy = (Math.floor(i / cols) + 0.5) * cellH + (r() - 0.5) * cellH * (sc.overlap ? 0.5 : 0.12);
      const rot = ((sc.rotate ? (r() - 0.5) * 2 * sc.rotate : (r() - 0.5) * 6) * Math.PI) / 180;
      ctx.save();
      ctx.translate(cx, cy); ctx.rotate(rot);
      ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = 18; ctx.shadowOffsetY = 6;
      ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
      ctx.restore();
      items.push({ ...truth, center: { x: cx / W, y: cy / H } });
    }
    if (sc.glare) {
      for (let i = 0; i < 3; i++) {
        const gx = r() * W, gy = r() * H, gr = 250 + r() * 300;
        const gg = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
        gg.addColorStop(0, 'rgba(255,255,255,.85)'); gg.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = gg; ctx.fillRect(gx - gr, gy - gr, gr * 2, gr * 2);
      }
    }
    let out = cv;
    if (sc.dark || sc.blur) {
      out = document.createElement('canvas');
      out.width = W; out.height = H;
      const o = out.getContext('2d');
      o.filter = `${sc.dark ? `brightness(${sc.dark}) contrast(0.85)` : ''} ${sc.blur ? `blur(${sc.blur}px)` : ''}`.trim();
      o.drawImage(cv, 0, 0);
    }
    const blob = await new Promise((ok) => out.toBlob(ok, 'image/jpeg', 0.86));
    // 正解：読めない条件（強いぼかし）では「何も自動確定しない」ことが正解
    return { blob, truth: { scenario: name, seed, base, unreadable: !!sc.blur, items } };
  }

  return { photo, SCENARIOS, ean13, checkDigit };
})();
