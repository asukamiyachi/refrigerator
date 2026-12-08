// バーコード複数読み取りベンチ：1枚に約20個のEAN-13を、大きさ・傾き・ぼけ・照明ムラを変えて合成し、scan-worker で読む
/* global BC */
const BC = (() => {
  function rng(seed) {
    let s = seed >>> 0;
    return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
  const G = L.map((p) => p.split('').reverse().map((b) => (b === '0' ? '1' : '0')).join(''));
  const R = L.map((p) => p.split('').map((b) => (b === '0' ? '1' : '0')).join(''));
  const PAR = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
  const cd = (d) => String((10 - (d.split('').map(Number).reverse().reduce((a, x, i) => a + x * (i % 2 ? 1 : 3), 0) % 10)) % 10);
  function bits(code) {
    let b = '101';
    for (let i = 1; i <= 6; i++) b += (PAR[+code[0]][i - 1] === 'L' ? L : G)[+code[i]];
    b += '01010';
    for (let i = 7; i <= 12; i++) b += R[+code[i]];
    return b + '101';
  }

  // 難しさ: easy（はっきり）/ hard（小さい・傾き・ぼけ・暗い）
  async function photo(seed, level = 'mixed', n = 20, W = 3000, H = 2250) {
    const r = rng(seed);
    const c = new OffscreenCanvas(W, H);
    const g = c.getContext('2d');
    g.fillStyle = '#6b6258'; g.fillRect(0, 0, W, H);
    const cols = 5, rows = 4, cw = W / cols, ch = H / rows;
    const truth = [], meta = [];
    for (let k = 0; k < n; k++) {
      const code12 = '49' + String(Math.floor(r() * 1e10)).padStart(10, '0');
      const code = code12 + cd(code12);
      truth.push(code);
      const hard = level === 'hard' || (level === 'mixed' && r() < 0.5);
      const mod = hard ? 1.4 + r() * 1.0 : 2.2 + r() * 1.6; // 1モジュールの幅(px)
      const bw = 113 * mod, bh = mod * (hard ? 30 : 45);
      const cx = (k % cols + 0.5) * cw + (r() - 0.5) * cw * 0.25;
      const cy = (Math.floor(k / cols) + 0.5) * ch + (r() - 0.5) * ch * 0.25;
      const ang = (hard ? (r() - 0.5) * 70 : (r() - 0.5) * 16) * Math.PI / 180 + (r() < 0.15 ? Math.PI / 2 : 0);
      const m = { code, mod: +mod.toFixed(2), deg: Math.round(ang * 180 / Math.PI), blur: 0, gray: false };
      meta.push(m);
      g.save();
      g.translate(cx, cy); g.rotate(ang);
      // 商品パッケージ
      g.fillStyle = `hsl(${Math.floor(r() * 360)},45%,${40 + r() * 30}%)`;
      g.fillRect(-bw * 0.8, -bh * 1.3, bw * 1.6, bh * 2.6);
      g.fillStyle = '#fff'; g.fillRect(-bw / 2 - 4, -bh / 2 - 4, bw + 8, bh + mod * 12);
      if (hard && r() < 0.6) { m.blur = +(mod * (0.35 + r() * 0.35)).toFixed(2); g.filter = `blur(${m.blur}px)`; }
      const b = bits(code);
      m.gray = hard && r() < 0.4; g.fillStyle = m.gray ? '#3a3a3a' : '#111';
      const x0 = -bw / 2 + 9 * mod;
      for (let i = 0; i < b.length; i++) if (b[i] === '1') g.fillRect(x0 + i * mod, -bh / 2, mod, bh);
      g.filter = 'none';
      g.font = `${Math.round(mod * 9)}px sans-serif`; g.fillStyle = '#111'; g.textBaseline = 'top';
      g.fillText(code, x0, bh / 2 + 1);
      g.restore();
    }
    // 照明ムラ（片側が暗い・テカリ）
    const lg = g.createLinearGradient(0, 0, W, H);
    lg.addColorStop(0, 'rgba(255,255,255,0.18)'); lg.addColorStop(0.6, 'rgba(0,0,0,0)'); lg.addColorStop(1, 'rgba(0,0,0,0.45)');
    g.fillStyle = lg; g.fillRect(0, 0, W, H);
    // ノイズ＋JPEG
    const id = g.getImageData(0, 0, W, H), d = id.data;
    for (let i = 0; i < d.length; i += 4) { const nz = (r() - 0.5) * 18; d[i] += nz; d[i + 1] += nz; d[i + 2] += nz; }
    g.putImageData(id, 0, 0);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
    return { blob, truth, meta };
  }

  let worker = null, seq = 0;
  const wait = new Map();
  function getWorker() {
    if (worker) return worker;
    worker = new Worker('/scan-worker.js');
    worker.onmessage = (e) => { const f = wait.get(e.data.id); if (f) { wait.delete(e.data.id); f(e.data); } };
    return worker;
  }
  async function scan(blob, { tiles, opts, extra } = {}) {
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    c.getContext('2d').drawImage(bmp, 0, 0);
    const image = c.getContext('2d').getImageData(0, 0, bmp.width, bmp.height);
    const id = ++seq;
    const t0 = performance.now();
    const res = await new Promise((ok) => { wait.set(id, ok); getWorker().postMessage({ id, image, tiles, opts, ...extra }, [image.data.buffer]); });
    if (res.error) throw new Error(res.error);
    return { codes: res.codes, ms: Math.round(performance.now() - t0) };
  }

  // アプリと同じ区画（recognizer.js の tilesFor と同じ）
  const APP_TILES = [[0, 0, 0.56, 0.56], [0.44, 0, 0.56, 0.56], [0, 0.44, 0.56, 0.56], [0.44, 0.44, 0.56, 0.56], [0.22, 0.22, 0.56, 0.56]];

  async function run({ seeds = [1, 2, 3, 4, 5, 6], level = 'mixed', variants = { before: { tiles: APP_TILES }, app: { tiles: APP_TILES, extra: { angles: [15, -15, 30, -30] } } } } = {}) {
    const imgs = [];
    for (const s of seeds) imgs.push(await photo(s, level));
    await scan(imgs[0].blob, { tiles: [] }); // 準備
    const out = {};
    for (const [name, v] of Object.entries(variants)) {
      let truth = 0, hit = 0, wrong = 0; const ms = [];
      for (const im of imgs) {
        const { codes, ms: t } = await scan(im.blob, v);
        const got = new Set(codes.map((x) => x.value));
        truth += im.truth.length;
        hit += im.truth.filter((x) => got.has(x)).length;
        wrong += [...got].filter((x) => !im.truth.includes(x)).length;
        ms.push(t);
      }
      ms.sort((a, b) => a - b);
      out[name] = { rate: +(hit / truth * 100).toFixed(1), hit, truth, wrong, p50: ms[ms.length >> 1], max: ms[ms.length - 1] };
    }
    return out;
  }
  return { photo, scan, run, APP_TILES };
})();

document.getElementById('run')?.addEventListener('click', async () => {
  const o = document.getElementById('out');
  o.textContent = '実行中…';
  o.textContent = JSON.stringify(await BC.run(), null, 2);
});
