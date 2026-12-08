// もんすたーれいぞうこ 画面側のプログラム
// フレームワークを使わず、URLの「#/〜」で画面を切り替えるシンプルな作りです。
'use strict';

const $main = document.getElementById('main');
const $dialog = document.getElementById('dialog');

// ============ 共通ユーティリティ ============

/** HTMLに文字を埋め込むときは必ずエスケープ（XSS対策） */
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** API呼び出し。失敗したら message 付きの Error を投げる */
// GET の結果を覚えておき、タブ移動ではまずそれで即表示 → 裏で最新を取り直す（stale-while-revalidate）
// 端末（localStorage）にも保存して、アプリを開き直した直後も前回の内容ですぐ表示する。
// ・保存するのは表示用のデータだけ（ログアウト・401 で消す。Service Worker には API の応答を保存しない）
// ・日付が変わったら全部捨てる（「今日まで」などの判定が古くなるため）。24時間より古いものも使わない
// ・書き込みの最中や後に返ってきた古い GET の結果は保存しない（世代番号で判定）
// ・ほかのタブで書き込んだら、このタブの保存分も捨てる（storage イベント）
const CACHE_KEY = 'apiCache.v2';
const CACHE_TTL = 24 * 3600 * 1000;
const CACHE_MAX = 40;
const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const apiCache = new Map(); // url → { data, at, pending }
let apiGen = 0; // 書き込みのたびに増える
let writing = 0; // 進行中の書き込みの数
try {
  localStorage.removeItem('apiCache.v1'); // 旧形式
  const saved = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
  if (saved && saved.day === localDay()) {
    for (const [u, data, at] of saved.list || []) if (Date.now() - at < CACHE_TTL) apiCache.set(u, { data, at, pending: null });
  }
} catch { /* 壊れていたら使わない */ }
function saveApiCache() {
  clearTimeout(saveApiCache.t);
  saveApiCache.t = setTimeout(() => {
    try {
      const list = [...apiCache].filter(([u]) => !u.startsWith('/api/products/')).sort((a, b) => b[1].at - a[1].at).slice(0, CACHE_MAX).map(([u, h]) => [u, h.data, h.at]);
      const json = JSON.stringify({ day: localDay(), list });
      if (json.length > 1.5e6) return localStorage.removeItem(CACHE_KEY); // 大きすぎるものは保存しない
      localStorage.setItem(CACHE_KEY, json);
    } catch { try { localStorage.removeItem(CACHE_KEY); } catch { /* 無視 */ } }
  }, 300);
}
function dropApiCache() { apiCache.clear(); saveApiCache(); }
// 日付が変わった・ほかのタブで書き込まれた
let cacheDay = localDay();
function checkDay() { if (cacheDay !== localDay()) { cacheDay = localDay(); dropApiCache(); return true; } return false; }
addEventListener('storage', (e) => { if (e.key === 'apiCache.bump') { apiGen++; apiCache.clear(); api.onStale?.(); } });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && checkDay()) api.onStale?.(); });

// 在庫を変えない POST（候補づくり・ログイン）では保存分を捨てない
const READ_ONLY_POST = /^\/api\/(barcodes\/candidates|login|logout)$/;

async function api(method, url, body, isRaw = false, headers = {}) {
  checkDay();
  if (method === 'GET') {
    const hit = apiCache.get(url);
    if (hit && !api.fresh && Date.now() - hit.at < CACHE_TTL) {
      if (!hit.pending) {
        const gen = apiGen;
        hit.pending = apiFetch(method, url).then((d) => {
          hit.pending = null;
          if (gen !== apiGen || writing) return; // 取り直しの間に書き込みがあった → この結果は古いかもしれない
          const changed = JSON.stringify(d) !== JSON.stringify(hit.data);
          Object.assign(hit, { data: d, at: Date.now(), failed: false });
          saveApiCache();
          if (changed) api.onStale?.();
        }).catch((e) => {
          hit.pending = null;
          if (e.offline && !hit.failed) { hit.failed = true; api.onOffline?.(hit.at); }
        });
      }
      return hit.data;
    }
    const gen = apiGen;
    const data = await apiFetch(method, url, body, isRaw, headers);
    if (gen === apiGen && !writing) { apiCache.set(url, { data, at: Date.now(), pending: null }); saveApiCache(); }
    return data;
  }
  if (READ_ONLY_POST.test(url)) return apiFetch(method, url, body, isRaw, headers);
  // 書き込み：前後で世代を進めて、途中で返ってきた GET を保存させない
  writing++; apiGen++; dropApiCache();
  try {
    return await apiFetch(method, url, body, isRaw, headers);
  } finally {
    writing--; apiGen++; dropApiCache();
    try { localStorage.setItem('apiCache.bump', String(Date.now())); } catch { /* 無視 */ }
  }
}
api.onOffline = (at) => {
  const t = new Date(at);
  toast(`通信できないため、${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')} 時点の内容を表示しています`, true);
};

async function apiFetch(method, url, body, isRaw = false, headers = {}) {
  const opt = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (isRaw) {
      opt.body = body;
      opt.headers['Content-Type'] = body.type || 'application/octet-stream';
    } else {
      opt.body = JSON.stringify(body);
      opt.headers['Content-Type'] = 'application/json';
    }
  }
  let res;
  try {
    res = await fetch(url, opt);
  } catch {
    throw Object.assign(new Error('サーバーにつながりません。通信できる場所でもう一度試してください'), { offline: true });
  }
  let data = null;
  try { data = await res.json(); } catch { /* 空 */ }
  if (res.status === 401 && data?.auth) { needLogin(); }
  if (!res.ok) {
    const e = new Error(data?.error || `エラーが起きました（${res.status}）`);
    Object.assign(e, { status: res.status, field: data?.field, index: data?.index });
    throw e;
  }
  return data;
}

let toastTimer;
/** 下に出る通知。undo を渡すと「元に戻す」ボタン付き */
function toast(msg, isError = false, undo = null) {
  const t = document.getElementById('toast');
  t.innerHTML = `<span>${esc(msg)}</span>${undo ? `<button type="button">${esc(undo.label)}</button>` : ''}`;
  t.className = 'toast' + (isError ? ' error' : '');
  void t.offsetWidth; // アニメーションをやり直す
  t.classList.add('show');
  if (undo) t.querySelector('button').onclick = () => { t.className = 'toast'; undo.run().catch((e) => toast(e.message, true)); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), isError ? 5000 : undo ? 5000 : 2400);
}

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

/** 要素をふわっと縮めて消す */
function vanish(el) {
  if (!el || reduceMotion) return Promise.resolve();
  return el.animate([{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(.6) translateY(-12px)', opacity: 0 }], { duration: 280, easing: 'cubic-bezier(.5,0,.75,0)', fill: 'forwards' }).finished;
}

/** 使い切ったときの小さな紙吹雪 */
function celebrate(el) {
  if (reduceMotion) return;
  const r = el.getBoundingClientRect();
  const colors = ['#23977a', '#f7c948', '#e5534b', '#8f6fdc', '#7fd3b4'];
  for (let i = 0; i < 18; i++) {
    const p = document.createElement('i');
    p.className = 'confetti';
    p.style.cssText = `left:${r.left + r.width / 2}px;top:${r.top + r.height / 3}px;background:${colors[i % 5]}`;
    document.body.appendChild(p);
    const a = (Math.PI * 2 * i) / 18, d = 50 + Math.random() * 50;
    p.animate([{ transform: 'translate(0,0) rotate(0)', opacity: 1 }, { transform: `translate(${Math.cos(a) * d}px,${Math.sin(a) * d - 30}px) rotate(${Math.random() * 540}deg)`, opacity: 0 }],
      { duration: 700 + Math.random() * 300, easing: 'cubic-bezier(.2,.7,.3,1)' }).finished.then(() => p.remove());
  }
}

/** 数字をカウントアップ表示 */
function countUp(root) {
  root.querySelectorAll('[data-count]').forEach((el) => {
    const to = Number(el.dataset.count);
    if (reduceMotion || to === 0) { el.textContent = to; return; }
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / 650);
      el.textContent = Math.round(to * (1 - Math.pow(1 - k, 3)));
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/** 画面が切り替わったときの登場アニメーション（子要素を少しずつずらして表示） */
function enter(root) {
  [...root.children].forEach((el, i) => el.style.setProperty('--i', i));
  root.querySelectorAll('.rail > *').forEach((el, i) => el.style.setProperty('--j', Math.min(i, 8)));
  root.classList.remove('enter');
  void root.offsetWidth;
  root.classList.add('enter');
  clearTimeout(enter.t);
  enter.t = setTimeout(() => root.classList.remove('enter'), 1400); // 同じ画面の描き直しでは登場アニメを繰り返さない
  countUp(root);
}


/** 目を閉じている絵のモンスターに、開いた目を重ねて描く（まばたき付き）。位置は絵ごとの割合 */
const MON_EYES = {
  'mon-chef.png': { c: '#fdc5bb', w: 11, h: 12, l: [36, 44], r: [60, 44] },
  'mon-earth.png': { c: '#eff6f1', w: 14, h: 11, l: [37.9, 47.5], r: [61.4, 44.2], pw: '36%', ph: '68%' },
  'mon-camera-big.png': { c: '#fcf7ea', w: 11.5, h: 11, l: [40, 44.1], r: [66, 36.6] },
  'mon-camera.png': { c: '#fbf7ee', w: 11, h: 11, l: [38.2, 44.1], r: [62.9, 38.6] },
};
function monImg(file, cls = '') {
  const e = MON_EYES[file];
  if (!e) return `<img class="${cls}" src="/img/${file}" alt="">`;
  const eye = (side, [x, y]) => `<i class="eye ${side}" style="--x:${x}%;--y:${y}%;--w:${e.w}%;--h:${e.h}%;--c:${e.c};${e.pw ? `--pw:${e.pw};--ph:${e.ph};` : ''}"></i>`;
  return `<span class="mon-eyes ${cls}"><img src="/img/${file}" alt="">${eye('l', e.l)}${eye('r', e.r)}</span>`;
}

const STORAGE_LABEL = { fridge: '冷蔵', freezer: '冷凍', pantry: '常温' };
const EXPIRY_LABEL = { consume: '消費期限', best: '賞味期限' };
const URGENCY_LABEL = { expired: '期限切れ', today: '今日まで', tomorrow: '明日まで', soon: 'もうすぐ', ok: '余裕あり' };

let TODAY = '';
function md(d) {
  if (!d) return '';
  const [, m, dd] = d.split('-');
  return `${Number(m)}/${Number(dd)}`;
}
function relLabel(item) {
  const n = item.daysLeft;
  if (n < 0) return `${-n}日超過`;
  if (n === 0) return '今日';
  if (n === 1) return '明日';
  return `あと${n}日`;
}
function badgeText(item) {
  if (item.urgency === 'expired') return item.expiryType === 'consume' ? '消費期限切れ' : '賞味期限切れ';
  if (item.urgency === 'soon') return `あと${item.daysLeft}日`;
  return URGENCY_LABEL[item.urgency];
}
function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d + n);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
function fmtTime(s) {
  if (!s) return '';
  const day = s.slice(0, 10);
  const time = s.slice(11, 16);
  if (day === TODAY) return `今日 ${time}`;
  if (day === addDays(TODAY, -1)) return `昨日 ${time}`;
  return `${md(day)} ${time}`;
}

/** 期限の状態ごとのモンスターとひとこと */
function monster(item) {
  switch (item.urgency) {
    case 'expired': return item.expiryType === 'consume'
      ? { img: 'mon-red.png', cls: 'brown', tip: '消費期限が過ぎています。食べずに処分してね' }
      : { img: 'mon-red.png', cls: 'brown', tip: '賞味期限が過ぎています。おいしく食べられる目安を過ぎたので、保存状態が分からないときは無理に食べないでね' };
    case 'today': return { img: 'mon-red.png', cls: '', tip: '今日中に使おう！' };
    case 'tomorrow': return { img: 'mon-yellow.png', cls: 'yellow', tip: item.expiryType === 'best' ? '早めに食べきろう！' : '早めに使いきろう！' };
    case 'soon': return { img: 'mon-purple.png', cls: 'purple', tip: `あと${item.daysLeft}日。献立に入れよう！` };
    default: return { img: 'mon-green.png', cls: 'green', tip: 'まだ余裕があるよ' };
  }
}

const ICON = {
  chev: '<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 3 10 10M13 3 3 13"/></svg>',
  check: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8.5 3.2 3L13 4.5"/></svg>',
  cal: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style="fill:none;stroke:#e0a85a;stroke-width:2;flex:none"><rect x="4" y="5.5" width="16" height="15" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4M9 15l2 2 4-4"/></svg>',
  camera: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5h3l1.8-2.5h6.4L17 8.5h3v11H4z"/><circle cx="12" cy="13.5" r="3.4"/></svg>',
  gallery: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="9.5" r="1.8"/><path d="m4 17 5-5 4 4 2.5-2.5L20 18"/></svg>',
  pencil: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/></svg>',
  list: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3.5" width="16" height="18" rx="3" fill="#23977a" stroke="none"/><rect x="8" y="2" width="8" height="4" rx="1.5" fill="#fff" stroke="#23977a" stroke-width="1.6"/><path d="M8 11h8M8 15h8M8 18.5h5" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>',
  fridge: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5.5" y="3" width="13" height="18" rx="2.5"/><path d="M5.5 10h13M9 6v2M9 13v3"/></svg>',
  snow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5v19M3.8 7.2l16.4 9.6M3.8 16.8l16.4-9.6M9.5 4l2.5 2 2.5-2M9.5 20l2.5-2 2.5 2"/></svg>',
  box: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3.5 7.5 8.5-4 8.5 4v9l-8.5 4-8.5-4z"/><path d="m3.5 7.5 8.5 4 8.5-4M12 11.5v9"/></svg>',
  fork: '<svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="22" fill="#f6a08f"/><path d="M17 12v10a4 4 0 0 0 8 0V12M21 12v24M31 12c-3 2-4 6-4 10h4v14" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  target: '<svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="19" cy="21" r="15" fill="#fff" stroke="#ec5b6e" stroke-width="3.5"/><circle cx="19" cy="21" r="9" fill="none" stroke="#ec5b6e" stroke-width="3.5"/><circle cx="19" cy="21" r="3" fill="#ec5b6e"/><path d="M19 21 34 6M30 4h5v5" stroke="#4a3426" stroke-width="2.5" fill="none" stroke-linecap="round"/></svg>',
  clock: '<svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="22" r="13" fill="#fff" stroke="#e5534b" stroke-width="3.5"/><path d="M20 15v8l5 3M8 9l5-4M32 9l-5-4" stroke="#e5534b" stroke-width="3.5" fill="none" stroke-linecap="round"/></svg>',
  calendarRed: '<svg viewBox="0 0 40 40" aria-hidden="true"><rect x="6" y="8" width="28" height="26" rx="5" fill="#fff" stroke="#e5534b" stroke-width="3.5"/><path d="M6 16h28M13 4v7M27 4v7M12 23h16M12 28h10" stroke="#e5534b" stroke-width="3" stroke-linecap="round"/></svg>',
  hat: '<svg viewBox="0 0 40 40" aria-hidden="true"><path d="M10 30V22a8 8 0 1 1 6-13 8 8 0 0 1 14 3 7 7 0 0 1 0 10v8z" fill="#fff" stroke="#e5534b" stroke-width="3" stroke-linejoin="round"/><path d="M10 30h20v4H10z" fill="#fff" stroke="#e5534b" stroke-width="3"/></svg>',
  recycle: '<svg viewBox="0 0 40 40" aria-hidden="true" style="width:34px;height:34px;flex:none"><path d="M14 9l5-5 5 5M19 4v10M30 22l3 7-7 2M33 29l-9-5M10 31l-7-2 2-7M3 29l9-5" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  spark: '<svg class="spark" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 14 2 16M8 8 6 4M14 6l2-4" stroke="#f2b531" stroke-width="2.6" stroke-linecap="round"/></svg>',
  info: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" style="fill:none;stroke:currentColor;stroke-width:2;flex:none"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>',
  barcode: '<svg viewBox="0 0 24 16" width="22" height="14" aria-hidden="true" style="flex:none"><path d="M1 1v14M4 1v14M6 1v14M9 1v14M12 1v14M14 1v14M17 1v14M20 1v14M23 1v14" stroke="#4a3426" stroke-width="1.6"/></svg>',
  warn: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" style="flex:none;margin-top:2px"><path d="M12 3 2 21h20z" fill="#e5534b"/><path d="M12 10v5M12 17.5v.5" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/></svg>',
};

/** 食材の画像：バーコードから商品画像が見つかっていればそれを、無ければアプリ内のイラストを表示 */
function foodImg(item, cls = 'food-img', size = '') {
  const local = `/img/${esc(item.image || 'food-generic.png')}`;
  if (item.productImage) {
    return `<img src="${esc(item.productImage)}" alt="" class="${cls} product-img" loading="lazy" referrerpolicy="no-referrer" ${size} onerror="this.onerror=null;this.classList.remove('product-img');this.src='${local}'">`;
  }
  return `<img src="${local}" alt="" class="${cls}" loading="lazy" ${size}>`;
}

function renderError(e, retry = true) {
  return `<div class="error-box" role="alert"><img src="/img/mon-red.png" alt=""><div>${esc(e.message)}${retry ? '<br><button class="btn btn-sm btn-soft" data-action="reload" style="margin-top:8px">もう一度読み込む</button>' : ''}</div></div>`;
}

// ============ ルーター ============

let authInfo = { enabled: false, loggedIn: true }; // ログイン状態（合言葉が設定されているときだけ使う）
const pages = { home: renderHome, capture: renderCapture, review: renderReview, stock: renderStock, today: renderToday, settings: renderSettings };

async function route() {
  if (authInfo.enabled && !authInfo.loggedIn) return renderLogin();
  const [name, query] = location.hash.replace(/^#\/?/, '').split('?');
  const page = pages[name] ? name : 'home';
  const params = new URLSearchParams(query || '');
  const navKey = page === 'review' ? 'capture' : page;
  document.documentElement.classList.toggle('lock-scroll', page === 'capture'); // 撮影画面はスクロールさせない
  document.querySelectorAll('[data-nav]').forEach((a) => {
    if (a.dataset.nav === navKey) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const token = (route.token = (route.token || 0) + 1);
  // 読み込みが遅いときだけ「読み込み中」を出す（ちらつき防止）
  const slow = setTimeout(() => { if (token === route.token) $main.innerHTML = '<div class="loading-page" role="status"><img src="/img/mon-green.png" alt="" width="110"><p>読み込み中…</p></div>'; }, 300);
  try {
    await pages[page](params, () => token === route.token);
    if (token === route.token && route.lastPage !== page) enter($main);
    else if (token === route.token) countUp($main);
  } catch (e) {
    if (token === route.token) $main.innerHTML = renderError(e);
  }
  clearTimeout(slow);
  if (route.lastPage !== page) {
    window.scrollTo(0, 0); $main.scrollTo(0, 0);
    $main.focus({ preventScroll: true });
  }
  route.lastPage = page;
}
window.addEventListener('hashchange', route);
// 裏で取り直した最新データが変わっていたら、入力中でなければ今の画面を描き直す
api.onStale = () => {
  clearTimeout(api.staleTimer);
  api.staleTimer = setTimeout(() => {
    if (!['home', 'stock', 'today'].includes(route.lastPage)) return;
    const a = document.activeElement;
    if (a && $main.contains(a) && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return;
    if (document.querySelector('dialog[open]')) return;
    route();
  }, 150);
};

// クリック操作は data-action でまとめて処理
const actions = {};
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const fn = actions[el.dataset.action];
  if (fn) {
    ev.preventDefault();
    fn(el, ev);
  }
});
actions.reload = () => route();

// ============ ホーム ============

/** 食材カード（写真のように大きく見せる。急ぎ度で背景色が変わる） */
function foodCard(it, opts = {}) {
  const urgent = it.status === 'active' || !it.status ? it.urgency : 'done';
  return `<button class="fcard tone-${urgent} ${opts.cls || ''}" data-action="${opts.action || 'open-item'}" data-id="${it.id}" ${opts.attrs || ''}
      aria-label="${esc(it.name)}、${esc(opts.badge || badgeText(it))}">
    <span class="fcard-photo">${foodImg(it, 'fcard-img')}<span class="badge u-${opts.badgeCls || it.urgency}">${esc(opts.badge || badgeText(it))}</span></span>
    <span class="fcard-name">${esc(it.name)}</span>
    <span class="fcard-sub">${opts.sub ?? md(it.expiryDate)}</span>
  </button>`;
}

async function renderHome(_p, alive) {
  const s = await api('GET', '/api/summary');
  if (!alive()) return;
  TODAY = s.today;
  const c = s.counts;
  // 消費期限切れは「使う」候補に出さない（期限切れの欄から処分を促す）
  const picks = [...(s.expiredBest || s.expired.filter((i) => i.expiryType !== 'consume')), ...s.dueToday, ...s.dueTomorrow, ...s.soon].slice(0, 8);

  const hour = new Date().getHours();
  const hello = hour < 5 ? 'こんばんは' : hour < 11 ? 'おはよう' : hour < 18 ? 'こんにちは' : 'こんばんは';
  const urgentN = c.useToday;
  const mood = urgentN || c.expired ? 'mon-chef.png' : 'mon-earth.png';
  const line = !c.total ? '冷蔵庫はからっぽ' : urgentN ? '' : '急ぐ食材はないよ';

  $main.innerHTML = `
    <h1 class="sr-only">ホーム</h1>
    <a class="hhero ${urgentN ? 'warm' : 'calm'}" href="#/today">
      <div class="hhero-txt">
        <p class="hhero-hi">${hello}！</p>
        <p class="hhero-msg">${line || `今日使うのは<br><b data-count="${urgentN}">0</b>品`}</p>
        <span class="hhero-go">${urgentN ? 'ミッションへ' : '今日の画面'}${ICON.chev}</span>
      </div>
      ${monImg(mood, 'hhero-mon')}
    </a>

    <div class="hstats">
      <a href="#/stock?due=soon" class="hs soon"><b data-count="${c.caution}">0</b><small>もうすぐ</small></a>
      <a href="#/stock?storage=all&due=expired" class="hs exp"><b data-count="${c.expired}">0</b><small>期限切れ</small></a>
      <a href="#/stock?storage=all" class="hs all"><b data-count="${c.total}">0</b><small>在庫</small></a>
    </div>

    <div class="hacts">
      <a class="cap-main" href="#/capture">${ICON.camera}撮って登録</a>
      <button class="round-btn" data-action="manual-add" aria-label="手入力">${ICON.pencil}<span>手入力</span></button>
    </div>

    ${!c.total ? `<a class="hstart" href="#/capture">
      ${monImg('mon-camera-big.png', 'hstart-mon')}
      <div><b>まずは1品、撮ってみよう</b><small>バーコードと期限ラベルを写すだけ</small></div>${ICON.chev}
    </a>` : ''}
    ${picks.length ? `<h2 class="sgroup tgroup">早めに使いたい<a href="#/stock?storage=all">在庫${ICON.chev}</a></h2>
      <div class="rail hrail">${picks.map((it) => foodCard(it)).join('')}</div>` : ''}

    ${s.recent.length ? `<h2 class="sgroup tgroup">最近の登録<a href="#/stock?storage=all&sort=created">すべて${ICON.chev}</a></h2>
      <div class="rail rail-sm hrail">${s.recent.map((it) => foodCard(it, { cls: 'sm', badge: STORAGE_LABEL[it.storage], badgeCls: 'store', sub: fmtTime(it.createdAt).replace('今日 ', '') })).join('')}</div>` : ''}
    <div style="height:90px"></div>`;
}

// ============ 一括撮影（画像の選択と認識） ============

// 選んだ写真と認識結果は、画面を更新しても消えないように sessionStorage に保存
const cap = JSON.parse(sessionStorage.getItem('capture') || 'null') || { photos: [], current: 0, review: null };
function saveCapQuiet() { try { saveCap(); } catch { /* 知らせ済み */ } }
function saveCap() {
  try {
    // 写真は IndexedDB に置き、ここには画面表示用の一時URL（blob:）を保存しない。旧版の data: URL はそのまま残す
    sessionStorage.setItem('capture', JSON.stringify(cap, (k, v) => (k === 'url' && typeof v === 'string' && v.startsWith('blob:') ? undefined : v)));
  } catch (e) {
    // 容量不足：画面の内容は残したまま、保存できなかったことだけ知らせる
    if (!saveCap.warned) { saveCap.warned = true; toast('写真が多くて一時保存できません。画面を閉じると消えるので、先に登録するか写真を減らしてね', true); }
    throw e;
  }
}
// ============ 撮影した写真の保存（IndexedDB。端末の中だけ。サーバーには送らない） ============
// 元の写真（読み取り用）と縮小画像（表示用）を Blob で保存し、cap.photos には写真IDだけを持つ。
// 保持期間：登録・削除・クリアで消す。放置された写真は24時間で消す。容量が足りなければメモリだけで扱う
const PhotoStore = (() => {
  const TTL = 24 * 3600 * 1000;
  let dbp = null;
  const open = () => (dbp ||= new Promise((ok, ng) => {
    if (!window.indexedDB) return ng(new Error('no indexedDB'));
    const r = indexedDB.open('monster-photos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ng(r.error);
  }).catch((e) => { dbp = null; throw e; }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((ok, ng) => {
      const t = db.transaction('photos', mode);
      const req = fn(t.objectStore('photos'));
      t.oncomplete = () => ok(req?.result);
      t.onerror = t.onabort = () => ng(t.error || new Error('IndexedDB'));
    });
  };
  return {
    put: (id, file, thumb) => tx('readwrite', (st) => st.put({ id, file, thumb, at: Date.now() })),
    get: (id) => tx('readonly', (st) => st.get(id)).catch(() => null),
    del: (id) => tx('readwrite', (st) => st.delete(id)).catch(() => {}),
    /** 使われていない・古い写真を消す（壊れたデータもここで片付く） */
    async sweep(keep) {
      try {
        const all = await tx('readonly', (st) => st.getAll());
        for (const r of all || []) if (!keep.has(r.id) || Date.now() - (r.at || 0) > TTL) await this.del(r.id);
      } catch { /* IndexedDB が使えない端末では何もしない */ }
    },
  };
})();
const photoUrls = new Map(); // 写真ID → 表示用の blob: URL（不要になったら revoke）
function forgetPhoto(id) {
  const u = photoUrls.get(id);
  if (u) URL.revokeObjectURL(u);
  photoUrls.delete(id);
  localFiles.delete(id);
  PhotoStore.del(id);
}
/** 再読み込み後：保存した縮小画像から表示用URLを作り直す。見つからない写真はエラー表示 */
async function restorePhotos() {
  let changed = false;
  for (const p of cap.photos) {
    if (!p.id || (p.url && p.url.startsWith('data:'))) continue;
    const rec = await PhotoStore.get(p.id);
    if (rec?.thumb) {
      const u = URL.createObjectURL(rec.thumb);
      photoUrls.set(p.id, u); p.url = u;
      if (rec.file) localFiles.set(p.id, rec.file);
    } else if (p.state !== 'error') {
      Object.assign(p, { state: 'error', error: '保存していた写真が見つかりません（時間がたったか、端末の容量が足りなかった可能性があります）。消して撮り直してください' });
    }
    changed = true;
  }
  PhotoStore.sweep(new Set(cap.photos.map((p) => p.id)));
  if (changed && /^#\/(capture|review)/.test(location.hash)) { if (location.hash.startsWith('#/capture')) drawCapture(); else drawReview(); }
}

// 再読み込みで「読み取り中」「準備中」のまま止まらないようにする（読み取りの続きは、写真が残っていれば押し直せる）
for (const p of cap.photos) {
  if (p.state === 'recognizing') p.state = p.id ? 'ready' : 'error';
  if (p.state === 'uploading') p.state = 'error', p.error = '写真の準備中に画面が閉じられました。もう一度選んでください';
}
cap.removed ||= [];
cap.session ||= 1;
let engine = null;

async function renderCapture(_p, alive) {
  if (!engine) engine = await api('GET', '/api/status').catch(() => ({ recognition: { ok: false, reason: '状態を確認できませんでした' } }));
  if (!alive()) return;
  TODAY = engine.today || TODAY;
  drawCapture();
}

function drawCapture() {
  const photos = cap.photos;
  if (cap.current >= photos.length) cap.current = Math.max(0, photos.length - 1);
  const cur = photos[cap.current];
  const busy = photos.some((p) => p.state === 'recognizing' || p.state === 'uploading');
  const ready = photos.filter((p) => p.state === 'ready').length;
  const found = photos.filter((p) => p.state === 'done').reduce((n, p) => n + p.candidates.length, 0);
  const hasReview = found || cap.review?.length;

  let stage;
  if (!cur) {
    stage = `<button class="stage-empty" data-action="cap-shoot">
        <span class="stage-glow"></span>
        ${monImg('mon-camera-big.png', 'bobbing')}
        <b>ラベルを撮ろう</b>
        <small>バーコードから自動で登録</small>
      </button>`;
  } else if (cur.state === 'uploading') {
    stage = `<div class="stage-empty" role="status">${monImg('mon-camera-big.png', 'bobbing')}<b>写真を準備中…</b></div>`;
  } else {
    const boxes = (cur.candidates || []).filter((c) => c.box).map((c, k) => {
      const b = c.box;
      const d = c.dateBox;
      // 商品（バーコード・名前）の枠と、その商品に結びつけた期限の枠を同じ番号で示す
      return `<div class="det-box ${c.status === 'auto' ? '' : 'check'}" style="--k:${k};left:${b.x * 100}%;top:${b.y * 100}%;width:${Math.max(b.w * 100, 4)}%;height:${Math.max(b.h * 100, 3)}%"><span class="det-label" aria-label="${k + 1}番 ${esc(c.name || (c.barcode ? 'バーコード' : '日付'))}"><i>${k + 1}</i><em>${esc(c.name || (c.barcode ? 'バーコード' : '日付'))}</em></span></div>`
        + (d && d !== b && (d.x !== b.x || d.y !== b.y) ? `<div class="det-box date ${c.status === 'auto' ? '' : 'check'}" style="--k:${k};left:${d.x * 100}%;top:${d.y * 100}%;width:${Math.max(d.w * 100, 4)}%;height:${Math.max(d.h * 100, 2.5)}%"><span class="det-label" aria-label="${k + 1}番の期限"><i>${k + 1}</i></span></div>` : '');
    }).join('');
    stage = `<div class="photo-wrap ${cur.state === 'recognizing' ? 'scanning' : ''} ${(cur.candidates || []).length > 2 ? 'many' : ''}"><img src="${esc(cur.url)}" alt="選んだ写真 ${cap.current + 1}枚目">${boxes}<span class="scanline"></span></div>`;
  }

  const dot = { uploading: 'wait', ready: '', recognizing: 'wait', done: 'ok', error: 'ng' };
  const thumbs = photos.map((p, i) => `
    <div class="thumb-cell">
      <button class="thumb" data-action="cap-select" data-i="${i}" aria-pressed="${i === cap.current}" aria-label="${i + 1}枚目">
        ${p.url ? `<img src="${esc(p.url)}" alt="">` : ''}
        ${p.state === 'done' ? `<span class="thumb-n">${p.candidates.length}</span>` : `<span class="thumb-dot ${dot[p.state] || ''}"></span>`}
      </button>
      <button class="thumb-del" data-action="cap-remove" data-i="${i}" aria-label="${i + 1}枚目を削除">${ICON.close}</button>
    </div>`).join('');

  let note = '';
  if (cur?.state === 'error') note = `<p class="cap-note ng">${ICON.warn}${esc(cur.error)}</p>`;
  else if (cur?.state === 'done' && !cur.candidates.length) note = `<p class="cap-note">${ICON.warn}見つからなかった…大きく撮るか手入力でね</p>`;

  let main;
  if (busy) main = `<button class="cap-main busy" data-action="cap-cancel" aria-label="読み取りを中止"><span class="spinner"></span><span class="cap-step">読み取り中</span><small>やめる</small></button>`;
  else if (ready) main = `<button class="cap-main" data-action="cap-recognize">${ICON.barcode}${ready}枚を読み取る</button>`;
  else if (hasReview) main = `<button class="cap-main purple" data-action="cap-review">確認へ<b>${found || cap.review.length}</b>${ICON.chev}</button>`;
  else main = `<button class="cap-main" data-action="cap-shoot">${ICON.camera}写真を撮る</button>`;

  $main.innerHTML = `
    <div class="cap-head">
      <h1 class="page-title">撮影</h1>
      ${photos.length ? `<button class="text-btn" data-action="cap-clear">クリア</button>` : ''}
    </div>
    <div class="capture-cols">
      <div class="stage" id="viewer" aria-live="polite">
        <span class="corner c1"></span><span class="corner c2"></span><span class="corner c3"></span><span class="corner c4"></span>
        ${stage}
      </div>
      <div class="cap-side">
        ${note}
        <div class="thumbs">${thumbs}
          ${photos.length ? `<button class="thumb add" data-action="cap-shoot" aria-label="写真を追加">＋</button>` : ''}
        </div>
        <input type="file" id="file-input" accept="image/*" multiple hidden><input type="file" id="cam-input" accept="image/*" capture="environment" hidden>
        <div class="cap-bar">
          <button class="round-btn" data-action="manual-add" aria-label="手入力">${ICON.pencil}<span>手入力</span></button>
          ${main}
          <button class="round-btn" data-action="cap-pick" aria-label="写真を追加">${ICON.gallery}<span>追加</span></button>
        </div>
      </div>
    </div>`;

  fitStage();
  for (const id of ['file-input', 'cam-input']) {
    const input = document.getElementById(id);
    input.addEventListener('change', () => { addFiles([...input.files]); input.value = ''; });
  }
  const v = document.getElementById('viewer');
  v.addEventListener('dragover', (e) => { e.preventDefault(); v.classList.add('dragover'); });
  v.addEventListener('dragleave', () => v.classList.remove('dragover'));
  v.addEventListener('drop', (e) => { e.preventDefault(); v.classList.remove('dragover'); addFiles([...e.dataTransfer.files]); });
}

// ============ スマホの中での読み取り（recognizer.js）。写真はサーバーに送らない ============
const localFiles = new Map(); // id → File（元の解像度で読むため。画面更新で消えたら縮小画像で読む）
function toCanvas(img, max) {
  const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
  const k = Math.min(1, max / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * k); c.height = Math.round(h0 * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}
/** 写真を端末内で縮小して、画面表示用の画像（Blob）にする */
async function makeLocalPhoto(file) {
  let img;
  try { img = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch {
    img = new Image(); const u = URL.createObjectURL(file); img.src = u; await img.decode(); URL.revokeObjectURL(u);
  }
  const c = toCanvas(img, 900);
  if (img.close) img.close();
  const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.72));
  c.width = c.height = 0;
  if (!blob) throw new Error('写真を開けませんでした');
  return blob;
}
let recognizeCtl = null; // 読み取りの中止用
async function recognizeLocal(p, signal) {
  const src = localFiles.get(p.id) || p.url;
  const r = await Recognizer.recognize(src, { signal, onStep: (s) => { p.step = s; } });
  p.timings = r.timings;
  if (!r.barcodes.length && !r.texts.length) return { candidates: [], raw: { texts: [], barcodes: [] }, scanError: r.zxingOk ? null : 'zxing' };
  p.step = 'match';
  const t = performance.now();
  const res = await api('POST', '/api/barcodes/candidates', { barcodes: r.barcodes, texts: r.texts });
  p.timings.match = Math.round(performance.now() - t);
  console.info('読み取り時間(ms)', p.timings);
  return res;
}

/** 撮影画面：ボタンがタブバーに隠れないよう、写真枠の高さを画面の空きに合わせる */
function fitStage() {
  const stage = document.getElementById('viewer');
  const bar = $main.querySelector('.cap-bar');
  const nav = document.querySelector('nav');
  if (!stage || !bar || !nav || innerWidth >= 900) { if (stage) stage.style.height = ''; return; }
  stage.style.height = '';
  const limit = nav.getBoundingClientRect().top - 12;
  const over = bar.getBoundingClientRect().bottom - limit;
  const h = Math.max(160, stage.getBoundingClientRect().height - over);
  stage.style.height = h + 'px';
  const img = stage.querySelector('.photo-wrap > img');
  if (img) img.style.maxHeight = (h - 40) + 'px';
}
addEventListener('resize', () => { if (location.hash.startsWith('#/capture')) fitStage(); });

async function addFiles(files) {
  const imgs = files.filter((f) => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
  if (files.length && !imgs.length) return toast('画像ファイルを選んでください', true);
  if (cap.photos.length + imgs.length > 20) return toast('写真は20枚までです', true);
  for (const f of imgs) {
    const p = { state: 'uploading', name: f.name, candidates: [] };
    cap.photos.push(p);
    cap.current = cap.photos.length - 1;
    drawCapture();
    try {
      // 写真はサーバーに送らず、端末の中で読む
      const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      localFiles.set(id, f);
      const thumb = await makeLocalPhoto(f);
      const url = URL.createObjectURL(thumb);
      photoUrls.set(id, url);
      Object.assign(p, { id, local: true, url, state: 'ready' });
      // 画面を閉じても続きができるよう端末に保存（容量不足なら、この画面を開いている間だけ使える）
      PhotoStore.put(id, f, thumb).catch(() => { if (!addFiles.warned) { addFiles.warned = true; toast('端末の容量が足りないため、写真は画面を閉じると消えます', true); } });
    } catch (e) {
      cap.photos.splice(cap.photos.indexOf(p), 1);
      toast(`${f.name}：${e.message}`, true);
    }
    saveCapQuiet();
    if (location.hash.startsWith('#/capture')) drawCapture();
  }
  if (imgs.length && cap.photos.some((p) => p.state === 'ready')) actions['cap-recognize']({ auto: true });
}

actions['cap-pick'] = () => document.getElementById('file-input').click();
actions['cap-shoot'] = () => document.getElementById('cam-input').click();
actions['cap-select'] = (el) => { cap.current = Number(el.dataset.i); saveCapQuiet(); drawCapture(); };
actions['cap-remove'] = async (el) => {
  const i = Number(el.dataset.i);
  const p = cap.photos[i];
  if (!p) return;
  if (p.state === 'recognizing' && recognizeCtl) recognizeCtl.abort();
  forgetPhoto(p.id);
  cap.photos.splice(i, 1);
  if (cap.review) cap.review = cap.review.filter((r) => r.photo !== p.id || r.source === 'manual');
  saveCapQuiet();
  drawCapture();
  toast('写真を削除しました');
};
actions['cap-clear'] = async () => {
  if (!(await confirmBox('選んだ写真をすべて削除しますか？', '認識結果の確認中の内容も消えます（登録済みの食材は消えません）。', '全部消す'))) return;
  if (recognizeCtl) recognizeCtl.abort();
  cap.session++;
  for (const p of cap.photos) forgetPhoto(p.id);
  cap.photos = [];
  cap.review = null;
  cap.removed = [];
  saveCapQuiet();
  drawCapture();
};

actions['cap-recognize'] = async (opt = {}) => {
  if (recognizeCtl) return; // 読み取り中
  const auto = opt.auto === true;
  const targets = cap.photos.filter((p) => p.id && p.state !== 'done');
  const list = targets.length ? targets : cap.photos.filter((p) => p.id); // 全部済みなら読み直し
  for (const p of list) { p.state = 'recognizing'; p.step = 'wait'; }
  const ctl = recognizeCtl = new AbortController();
  const session = cap.session;
  drawCapture();
  // 進み具合の表示を更新（読み取り中は画面を作り直さず、文字だけ書き換える）
  const tick = setInterval(() => {
    const el = document.querySelector('.cap-main .cap-step');
    const cur = list.find((p) => p.state === 'recognizing');
    if (el && cur) el.textContent = `${list.indexOf(cur) + 1}/${list.length}枚 ${({ wait: '準備中', decode: '写真を開く', scan: '読み取り中', match: '照らし合わせ' })[cur.step] || '読み取り中'}`;
  }, 250);
  try {
    for (const p of list) {
      if (ctl.signal.aborted) { p.state = 'ready'; continue; }
      try {
        const r = await recognizeLocal(p, ctl.signal);
        if (session !== cap.session || !cap.photos.includes(p)) continue; // 読み取り中に消された写真・クリアされた後の結果は使わない
        Object.assign(p, { state: 'done', candidates: r.candidates, raw: r.raw, error: null });
      } catch (e) {
        if (e.name === 'Cancelled') p.state = 'ready';
        else Object.assign(p, { state: 'error', error: `読み取りに失敗しました：${e.message}`, candidates: [] });
      }
      saveCapQuiet();
      if (location.hash.startsWith('#/capture')) drawCapture();
    }
  } finally {
    clearInterval(tick);
    recognizeCtl = null;
  }
  if (session !== cap.session) return;
  if (ctl.signal.aborted) { for (const p of list) if (p.state === 'recognizing') p.state = 'ready'; saveCapQuiet(); if (location.hash.startsWith('#/capture')) drawCapture(); toast('読み取りを中止しました'); return; }
  // 読み取り中に追加された写真があれば、続けて読む
  if (cap.photos.some((p) => p.state === 'ready')) return actions['cap-recognize']({ auto });
  buildReview();
  fillProducts(); // 商品データベースの結果は後から（待たずに先へ進む）
  const n = cap.review.length;
  if (!location.hash.startsWith('#/capture')) return;
  if (auto) { if (n) toast(`${n}品 見つかったよ`); return; }
  toast(n ? `${n}品 見つかったよ` : 'バーコードも期限も見つからなかった…', !n);
  if (n) location.hash = '#/review';
};
/** 同じ登録操作の再送で二重登録しないための操作番号 */
function newOpKey() {
  return (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, '');
}

/** 名前の分からないバーコードを、裏で商品データベースに問い合わせて埋める（同じJANは1回だけ） */
async function fillProducts() {
  const rows = (cap.review || []).filter((r) => r.source === 'photo' && r.barcode && !r.productImage);
  const codes = [...new Set(rows.map((r) => r.barcode))].filter((c) => /^\d{8,14}$/.test(c));
  let changed = false;
  await Promise.all(codes.map(async (code) => {
    const p = await api('GET', `/api/products/${code}`).catch(() => null);
    if (!p?.found) return;
    for (const r of (cap.review || []).filter((x) => x.barcode === code)) {
      r.productImage ||= p.imageUrl || '';
      if (!r.name && p.name && !r.edited?.name) {
        r.name = p.name;
        r.nameSource = 'product';
        r.status = 'check';
        r.confirmed = false; // 自動で名前が変わったので、もう一度確認してもらう
        r.warnings = (r.warnings || []).filter((w) => !w.startsWith('バーコードは読めました')).concat('商品名はネットの商品データベースから取得しました。必要なら短く直してください');
      }
      changed = true;
    }
  }));
  if (!changed) return;
  saveCapQuiet();
  // 入力中に画面を作り直すと文字が消えるので、入力中でなければ反映する
  if (location.hash.startsWith('#/review') && !document.activeElement?.matches('input, select, textarea')) drawReview();
}
actions['cap-cancel'] = () => { if (recognizeCtl) recognizeCtl.abort(); };

/** 認識結果 → 確認用リスト。
 * - 手入力の行は残す
 * - 写真の行は「写真ID＋バーコード（無ければ名前）＋写真上の位置」で同じ候補とみなし、利用者が直した項目・確認済みを引き継ぐ
 * - 利用者が外した候補は、写真を追加・読み直しても戻さない（「外した候補を戻す」で明示的に戻せる）
 */
function candKey(p, c) {
  const b = c.box || {};
  return `${p.id}:${c.barcode || c.name || '?'}:${Math.round((b.x || 0) * 40)}:${Math.round((b.y || 0) * 40)}`;
}
function buildReview() {
  const prev = new Map((cap.review || []).filter((r) => r.source === 'photo').map((r) => [r.key, r]));
  const manual = (cap.review || []).filter((r) => r.source === 'manual');
  const removed = new Set(cap.removed || []);
  const fromPhotos = [];
  const seen = new Set();
  cap.photos.forEach((p, pi) => {
    (p.candidates || []).forEach((c) => {
      let key = candKey(p, c);
      while (seen.has(key)) key += '+'; // 同じ位置に同じ商品が2つ（まれ）
      seen.add(key);
      if (removed.has(key)) return;
      const row = {
        key, source: 'photo', photo: p.id, photoIndex: pi,
        name: c.name, barcode: c.barcode, expiryType: c.expiryType, expiryDate: c.expiryDate, storage: c.storage,
        quantity: '', location: '', status: c.status, warnings: c.warnings, nameSource: c.nameSource,
        nameEvidence: c.nameEvidence, dateEvidence: c.dateEvidence, dateSource: c.dateSource, productImage: c.productImage || '',
        box: c.box || null, dateBox: c.dateBox || null, confirmed: false,
      };
      const old = prev.get(key);
      if (old) {
        // 利用者が直した項目はそのまま。読み取り結果が前と同じなら確認済みも引き継ぐ
        for (const k of Object.keys(old.edited || {})) row[k] = old[k];
        for (const k of ['quantity', 'location', 'touchedStorage', 'dateOrigin', 'edited']) if (old[k] !== undefined) row[k] = old[k];
        const same = old.status === row.status && JSON.stringify(old.warnings) === JSON.stringify(row.warnings);
        if (old.confirmed && same) row.confirmed = true;
        if (old.productImage && !row.productImage) row.productImage = old.productImage;
        if (!row.name && old.name && old.nameSource === 'product') Object.assign(row, { name: old.name, nameSource: 'product', status: 'check' });
      }
      fromPhotos.push(row);
    });
  });
  // 別の写真に同じ商品（同じJANと同じ期限、またはJANが無く同じ名前と期限）があれば、同じ物を2回撮った可能性があるので要確認にする
  // （同じ写真の中で別の位置にあるものは、別の個体として扱う）
  fromPhotos.forEach((r, i) => {
    const id = r.barcode || (r.name ? `name:${r.name}` : '');
    if (!id || !r.expiryDate) return;
    const same = fromPhotos.find((o, j) => j < i && o.photo !== r.photo && (o.barcode || (o.name ? `name:${o.name}` : '')) === id && o.expiryDate === r.expiryDate);
    if (same) {
      r.status = 'check';
      const w = `${same.photoIndex + 1}枚目の写真にも同じ商品・同じ期限があります。同じ物なら片方を外してください`;
      if (!(r.warnings || []).includes(w)) r.warnings = [...(r.warnings || []), w];
    }
  });
  cap.review = [...fromPhotos, ...manual];
  saveCapQuiet();
}
actions['cap-review'] = () => {
  if (!cap.review) buildReview();
  location.hash = '#/review';
};

// ============ 認識結果の確認 ============

let catalog = null;
async function getCatalog() {
  if (!catalog) catalog = await api('GET', '/api/catalog');
  return catalog;
}
function catalogImage(name) {
  const f = catalog?.find((c) => c.name === name) || catalog?.find((c) => name && name.includes(c.name));
  return f ? f.image : null;
}

async function renderReview(_p, alive) {
  await getCatalog();
  if (!engine) engine = await api('GET', '/api/status').catch(() => null);
  if (!alive()) return;
  if (engine) TODAY = engine.today;
  if (!cap.review) buildReview();
  drawReview();
}

/** 確認画面の1行の状態：missing（入力不足）/ check（要確認・未確認）/ confirmed（確認済み）/ auto（自動認識）/ manual（手入力） */
function reviewWarnings(r) {
  const past = r.expiryDate && r.expiryDate < TODAY;
  const warns = (r.warnings || []).filter((w) => !(w.startsWith('日付が過去') && !past) && !(w.startsWith('消費期限が過ぎています') && !past) && !(w.startsWith('期限の日付が見つかりません') && r.expiryDate));
  if (past && !warns.some((w) => w.startsWith('日付が過去') || w.startsWith('消費期限が過ぎています'))) warns.push(r.expiryType === 'consume' ? '消費期限が過ぎています。食べないでください' : '日付が過去です。正しい期限か確認してください');
  return warns;
}
/** 確認画面の行の期限の由来：写真で読んだ日付を確かめたもの＝印字、目安ボタン＝使い切り目安、手で打った＝利用者入力 */
function reviewExpirySource(r) {
  if (r.dateOrigin) return r.dateOrigin;
  if (r.source === 'photo' && r.dateSource === 'ocr' && r.expiryDate) return 'printed';
  return 'user';
}
function reviewState(r) {
  if (!r.name?.trim() || !r.expiryDate) return 'missing';
  const needs = r.source === 'photo' ? (r.status !== 'auto' || reviewWarnings(r).length > 0) : (r.expiryDate < TODAY);
  if (needs) return r.confirmed ? 'confirmed' : 'check';
  return r.source === 'manual' ? 'manual' : 'auto';
}
/** 写真の中で、この商品（バーコード・名前）と期限がどこにあったかを示す */
function reviewPhoto(r) {
  const p = cap.photos.find((x) => x.id === r.photo);
  if (!p?.url || !r.box) return '';
  const bx = (b, cls, label) => b ? `<span class="rp-box ${cls}" style="left:${b.x * 100}%;top:${b.y * 100}%;width:${Math.max(b.w * 100, 3)}%;height:${Math.max(b.h * 100, 2.5)}%"><i>${label}</i></span>` : '';
  return `<figure class="rphoto"><div class="rphoto-in"><img src="${esc(p.url)}" alt="${r.photoIndex + 1}枚目の写真">${bx(r.box, 'item', '商品')}${r.dateBox && r.dateBox !== r.box ? bx(r.dateBox, 'date', '期限') : ''}</div>
    <figcaption>緑＝商品、オレンジ＝期限として読んだ場所。違う組み合わせなら直してください</figcaption></figure>`;
}

function drawReview(errors = {}) {
  const rows = cap.review;
  const rawPhotos = cap.photos.filter((p) => p.state === 'done' && p.raw);
  let okCount = 0;
  const list = rows.map((r, i) => {
    const state = reviewState(r);
    const img = catalogImage(r.name);
    const chip = r.source === 'manual'
      ? '<span class="status-chip manual">手入力</span>'
      : state === 'confirmed' ? `<span class="status-chip auto">${ICON.check}確認済み</span>`
        : state === 'auto' ? `<span class="status-chip auto">${ICON.check}自動認識</span>`
          : `<span class="status-chip check">${ICON.warn}要確認</span>`;
    const past = r.expiryDate && r.expiryDate < TODAY;
    const warns = reviewWarnings(r);
    const err = errors[i];
    const ev = [
      r.nameEvidence && r.nameSource === 'text' ? `名前の根拠：「${r.nameEvidence}」` : r.nameEvidence,
      r.dateEvidence ? `日付の根拠：「${r.dateEvidence}」` : '',
      r.source === 'photo' ? `写真${r.photoIndex + 1}枚目より` : '',
    ].filter(Boolean).join(' ／ ');
    const short = [];
    if (err) short.push(err.message);
    if (!r.name) short.push('名前を入れてね');
    if (!r.expiryDate) short.push('期限を入れてね');
    else if (past) short.push('期限が過ぎてるかも');
    if ((r.warnings || []).some((w) => w.includes('以前「'))) short.push(r.warnings.find((w) => w.includes('以前「')).replace(/^このバーコードは/, ''));
    const thumb = r.productImage ? `<img src="${esc(r.productImage)}" alt="" referrerpolicy="no-referrer" onerror="this.src='/img/food-generic.png'">`
      : img ? `<img src="/img/${esc(img)}" alt="">` : '<img src="/img/food-generic.png" alt="">';
    const quick = [[3, '3日'], [7, '1週間'], [30, '1か月']].map(([d, l]) => `<button type="button" class="qchip" data-action="rev-date" data-i="${i}" data-d="${d}">${l}</button>`).join('');
    const hard = state === 'missing' || state === 'check' || !!err;
    if (!hard) okCount++;
    if (!hard && !revOpen.has(r.key)) {
      return `
    <button class="rsum" style="--i:${i}" data-action="rev-open" data-k="${esc(r.key)}" aria-label="${esc(r.name)}を編集">
      <span class="rcard-img tone-${r.storage}">${thumb}<span class="rok">${ICON.check}</span></span>
      <span class="smeta"><b>${esc(r.name)}</b><small>${EXPIRY_LABEL[r.expiryType]} ${md(r.expiryDate)}・${STORAGE_LABEL[r.storage]}${state === 'confirmed' ? '・確認済み' : ''}</small></span>
      <span class="redit">${ICON.pencil}</span>
    </button>`;
    }
    return `
    <article class="rcard ${hard ? 'need' : 'ok'}" style="--i:${i}" aria-label="${i + 1}件目 ${esc(r.name || '名前未入力')}">
      <div class="rcard-top">
        <span class="rcard-img tone-${r.storage}">${thumb}</span>
        <input class="rname" list="food-names" data-k="name" data-i="${i}" value="${esc(r.name)}" maxlength="40" placeholder="食材の名前" aria-label="食材名" ${err?.field === 'name' || !r.name ? 'aria-invalid="true"' : ''}>
        <button class="rdel" data-action="rev-remove" data-i="${i}" aria-label="外す">${ICON.close}</button>
      </div>
      <div class="rrow">
        <select class="rsel" data-k="expiryType" data-i="${i}" aria-label="期限の種類">
          <option value="best" ${r.expiryType === 'best' ? 'selected' : ''}>賞味</option>
          <option value="consume" ${r.expiryType === 'consume' ? 'selected' : ''}>消費</option></select>
        <input class="rdate" type="date" data-k="expiryDate" data-i="${i}" value="${esc(r.expiryDate)}" aria-label="期限の日付" ${err?.field === 'expiryDate' || past || !r.expiryDate ? 'aria-invalid="true"' : ''}>
      </div>
      <div class="rrow">
        <div class="qchips">${quick}</div>
        <div class="seg" role="group" aria-label="保存場所">${['fridge', 'freezer', 'pantry'].map((st) => `<button type="button" data-action="rev-set" data-i="${i}" data-k="storage" data-v="${st}" aria-pressed="${r.storage === st}">${STORAGE_LABEL[st]}</button>`).join('')}</div>
      </div>
      <div class="rrow rrow-code"><label class="rcode">${ICON.barcode}<input data-k="barcode" data-i="${i}" value="${esc(r.barcode || '')}" inputmode="numeric" maxlength="20" placeholder="バーコード（無ければ空）" aria-label="バーコード"></label>${chip}</div>
      ${short.length ? `<p class="rwarn">${ICON.warn}${esc(short.join('・'))}</p>` : ''}
      ${warns.length ? `<ul class="rwarns">${warns.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      ${ev ? `<p class="rev-ev">${esc(ev)}</p>` : ''}
      ${state === 'check' || state === 'confirmed' ? reviewPhoto(r) : ''}
      ${state === 'check' ? `<button class="rdone rconfirm" data-action="rev-confirm" data-i="${i}">${ICON.check}写真とラベルを見て確認した</button>`
        : !hard ? `<button class="rdone" data-action="rev-open" data-k="${esc(r.key)}">${ICON.check}OK</button>` : ''}
    </article>`;
  }).join('');

  $main.innerHTML = `
    <div class="rv-top">
      <a class="icon-back" href="#/capture" aria-label="撮影に戻る">${ICON.back}</a>
      <div><h1 class="page-title">確認</h1><p class="rv-sub">${rows.length - okCount ? `<b>${rows.length - okCount}品</b> 入力・確認してね` : 'ぜんぶOK！'}</p></div>
      <div class="rv-prog" style="--p:${rows.length ? (okCount / rows.length) * 100 : 0}"><span>${okCount}<small>/${rows.length}</small></span></div>
    </div>
    <datalist id="food-names">${(catalog || []).map((c) => `<option value="${esc(c.name)}">`).join('')}</datalist>
    ${rows.length ? `<div class="rlist">${list}</div>` : `<div class="card empty"><img src="/img/mon-yellow.png" alt=""><p>確認する食材がありません。<br>写真を読み取るか、手入力で追加してください。</p></div>`}
    <button class="radd" data-action="rev-add">＋ 手で追加</button>
    ${cap.removed?.length ? `<button class="text-btn rrestore" data-action="rev-restore">外した候補（${cap.removed.length}件）を戻す</button>` : ''}
    ${rows.length ? `<div class="rv-bar"><button class="cap-main ${okCount === rows.length ? '' : 'wait'}" data-action="rev-submit">${ICON.check}${rows.length}品を登録</button></div>` : ''}`;

  $main.querySelectorAll('[data-k]').forEach((el) => {
    el.addEventListener('change', () => {
      const r = cap.review[Number(el.dataset.i)];
      r[el.dataset.k] = el.dataset.k === 'barcode' ? el.value.replace(/\s/g, '') : el.value;
      (r.edited ||= {})[el.dataset.k] = true; // 利用者が直した項目（自動の処理で上書きしない）
      if (el.dataset.k === 'expiryDate') r.dateOrigin = 'user';
      revOpen.add(r.key); // 入力中のカードは勝手に閉じない
      if (el.dataset.k === 'name') {
        const f = catalog.find((c) => c.name === el.value.trim());
        if (f && r.source === 'manual' && !r.touchedStorage) r.storage = f.storage;
      }
      if (el.dataset.k === 'storage') r.touchedStorage = true;
      saveCapQuiet();
      if (['name', 'expiryDate', 'expiryType', 'barcode'].includes(el.dataset.k)) {
        const focusKey = document.activeElement?.dataset?.k;
        const focusI = document.activeElement?.dataset?.i;
        drawReview();
        if (focusKey) $main.querySelector(`[data-k="${focusKey}"][data-i="${focusI}"]`)?.focus();
      }
    });
  });
}

actions['rev-add'] = () => {
  cap.review = cap.review || [];
  cap.review.push({ key: 'm' + Date.now(), source: 'manual', name: '', barcode: '', expiryType: 'best', expiryDate: '', storage: 'fridge', quantity: '', location: '', status: 'manual', warnings: [] });
  saveCapQuiet();
  drawReview();
  const inputs = $main.querySelectorAll('input.rname');
  inputs[inputs.length - 1]?.focus();
};
const revOpen = new Set();
actions['rev-open'] = (el) => { const k = el.dataset.k; if (revOpen.has(k)) revOpen.delete(k); else revOpen.add(k); drawReview(); };
actions['rev-set'] = (el) => {
  const r = cap.review[Number(el.dataset.i)];
  r[el.dataset.k] = el.dataset.v;
  (r.edited ||= {})[el.dataset.k] = true; // 作り直しても利用者の選択を残す
  if (el.dataset.k === 'storage') r.touchedStorage = true;
  saveCapQuiet(); drawReview();
};
actions['rev-date'] = (el) => {
  const r = cap.review[Number(el.dataset.i)];
  revOpen.add(r.key);
  const d = new Date(TODAY + 'T00:00:00'); d.setDate(d.getDate() + Number(el.dataset.d));
  r.expiryDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  r.dateOrigin = 'target'; // 印字ではなく「使い切りの目安」
  (r.edited ||= {}).expiryDate = true;
  saveCapQuiet(); drawReview();
};
actions['rev-restore'] = () => { cap.removed = []; buildReview(); drawReview(); };
actions['rev-confirm'] = (el) => {
  const r = cap.review[Number(el.dataset.i)];
  if (!r || reviewState(r) === 'missing') return;
  r.confirmed = true;
  saveCapQuiet(); drawReview();
};
actions['rev-remove'] = (el) => {
  const [r] = cap.review.splice(Number(el.dataset.i), 1);
  if (r?.source === 'photo') cap.removed = [...new Set([...(cap.removed || []), r.key])];
  saveCapQuiet();
  drawReview();
};
actions['rev-submit'] = async (el) => {
  if (el.disabled) return; // 連続タップ
  const rows = cap.review;
  // 画面側でも先にチェック（最終的な検証はサーバーで行う）
  const errors = {};
  rows.forEach((r, i) => {
    if (!r.name.trim()) errors[i] = { field: 'name', message: '食材名を入力してください' };
    else if (!r.expiryDate) errors[i] = { field: 'expiryDate', message: '期限の日付を入力してください' };
    else if (r.barcode && !/^[0-9A-Za-z-]{1,20}$/.test(r.barcode)) errors[i] = { field: 'barcode', message: 'バーコードは英数字で入力してください' };
    else if (reviewState(r) === 'check') errors[i] = { field: 'confirm', message: '要確認です。注意の内容を見て「確認した」を押してください' };
  });
  if (Object.keys(errors).length) {
    drawReview(errors);
    toast(`${Object.keys(errors).length}件が入力もれ・未確認です`, true);
    ($main.querySelector('[aria-invalid="true"]') || $main.querySelector('.rconfirm'))?.focus();
    return;
  }
  const past = rows.filter((r) => r.expiryDate < TODAY).length;
  if (past && !(await confirmBox(`期限が過去の食材が${past}件あります`, '日付が正しいか確認しましたか？このまま登録すると「期限切れ」として表示されます。', 'このまま登録'))) return;
  el.disabled = true;
  el.innerHTML = '<span class="spinner"></span>登録中…';
  try {
    const items = rows.map((r) => ({
      name: r.name, quantity: r.quantity, storage: r.storage, location: r.location, expiryType: r.expiryType, expiryDate: r.expiryDate, barcode: r.barcode, note: '',
      photo: r.photo && !String(r.photo).startsWith('local-') ? r.photo : '',
      expirySource: reviewExpirySource(r), confirmed: r.confirmed === true, // 利用者が「確認した」を押した行だけ
    }));
    // 通信が切れて再送しても二重登録しないよう、同じ確認内容には同じ操作番号を使う（内容を変えたら新しい番号）
    const sig = JSON.stringify(items);
    if (cap.submitSig !== sig) { cap.submitSig = sig; cap.submitKey = newOpKey(); saveCapQuiet(); }
    const created = await api('POST', '/api/items/bulk', { items }, false, { 'Idempotency-Key': cap.submitKey });
    for (const p of cap.photos) forgetPhoto(p.id); // 登録したら写真は消す（元の写真への参照も手放す）
    cap.photos = [];
    cap.review = null;
    cap.removed = [];
    cap.session++;
    cap.submitKey = cap.submitSig = null;
    saveCapQuiet();
    toast(`${created.length}品を登録しました！`); haptic('success');
    location.hash = '#/stock?storage=all&sort=created';
  } catch (e) {
    if (e.index !== undefined && e.index !== null) drawReview({ [e.index]: { field: e.field, message: e.message } });
    else { el.disabled = false; el.textContent = '登録する'; }
    toast('登録できませんでした：' + e.message, true);
  }
};

// ============ 在庫一覧 ============

const stockState = { storage: 'fridge', due: '', q: '', sort: 'expiry', view: 'active', selecting: false, selected: new Set() };

async function renderStock(params, alive) {
  if (params.has('storage')) stockState.storage = params.get('storage') === 'all' ? '' : params.get('storage');
  if (params.has('due')) stockState.due = params.get('due');
  if (params.has('sort')) stockState.sort = params.get('sort');
  if (params.toString()) {
    stockState.view = 'active';
    history.replaceState(null, '', '#/stock');
  }
  await drawStock(alive);
}

/** 在庫画面が使う GET の URL（先読みでも使う） */
function stockUrls(st = stockState) {
  const isActive = st.view === 'active';
  const q = new URLSearchParams({ status: isActive ? 'active' : 'finished', sort: isActive ? st.sort : 'finished' });
  if (st.q) q.set('q', st.q);
  if (st.due && isActive) q.set('due', st.due);
  return [
    '/api/items/counts?status=active' + (st.q ? '&q=' + encodeURIComponent(st.q) : '') + (st.due ? '&due=' + st.due : ''),
    '/api/items?' + q + (st.storage && isActive ? '&storage=' + st.storage : ''),
    '/api/settings',
  ];
}

async function drawStock(alive = () => true) {
  const st = stockState;
  const isActive = st.view === 'active';
  const q = new URLSearchParams({ status: isActive ? 'active' : 'finished', sort: isActive ? st.sort : 'finished' });
  if (st.q) q.set('q', st.q);
  if (st.due && isActive) q.set('due', st.due);
  // 検索条件を続けて変えたり、別の画面へ移ったりしたときに、遅れて返った古い結果で描き直さない
  const my = (drawStock.gen = (drawStock.gen || 0) + 1);
  const tok = route.token;
  const [cnt, list, s] = await Promise.all(stockUrls().map((u) => api('GET', u)));
  if (!alive() || my !== drawStock.gen || tok !== route.token) return;
  const counts = { fridge: 0, freezer: 0, pantry: 0, ...cnt }; // サーバーで全件を数えた件数
  for (const id of [...st.selected]) if (!list.some((i) => i.id === id)) st.selected.delete(id);

  const focusSearch = document.activeElement?.id === 'stock-q';
  const caret = focusSearch ? document.activeElement.selectionStart : null;

  const total = counts.fridge + counts.freezer + counts.pantry;
  const segs = [['', 'すべて', total], ['fridge', '冷蔵', counts.fridge], ['freezer', '冷凍', counts.freezer], ['pantry', '常温', counts.pantry]]
    .map(([k, l, n]) => `<button role="tab" aria-selected="${st.storage === k}" data-action="stock-storage" data-v="${k}">${l}<span>${n}</span></button>`).join('');

  const dayText = (it) => {
    const d = it.daysLeft;
    if (d < 0) return `<b>${-d}</b><small>日過ぎ</small>`;
    if (d === 0) return '<b class="w">今日</b>';
    if (d === 1) return '<b class="w">明日</b>';
    return `<small>あと</small><b>${d}</b><small>日</small>`;
  };
  const row = (it, k) => {
    const sel = st.selected.has(it.id);
    const finished = !isActive;
    const sub = [st.storage ? '' : STORAGE_LABEL[it.storage], it.location, it.quantity].filter(Boolean).map(esc).join('・');
    return `<button class="srow u-${finished ? 'done' : it.urgency} ${sel ? 'selected' : ''}" style="--i:${k}" data-action="${st.selecting ? 'stock-toggle' : 'open-item'}" data-id="${it.id}"
        ${st.selecting ? `role="checkbox" aria-checked="${sel}"` : ''} aria-label="${esc(it.name)}、${finished ? (it.status === 'used' ? '使い切り済み' : '廃棄済み') : esc(badgeText(it))}、${EXPIRY_LABEL[it.expiryType]} ${md(it.expiryDate)}">
      ${st.selecting ? `<span class="sck">${sel ? ICON.check : ''}</span>` : ''}
      <span class="sphoto">${foodImg(it, 'food')}</span>
      <span class="smeta"><b>${esc(it.name)}</b><small>${sub || EXPIRY_LABEL[it.expiryType]}</small></span>
      <span class="sdue">${finished
        ? `<em class="${it.status}">${it.status === 'used' ? '使い切り' : '廃棄'}</em><small>${fmtTime(it.finishedAt)}</small>`
        : `<span class="dn">${dayText(it)}</span><small>${md(it.expiryDate)}</small>`}</span>
    </button>`;
  };
  // 期限順のときは「期限切れ／今日・明日／1週間以内／余裕あり」でまとめる
  let body = '';
  if (isActive && st.sort === 'expiry' && !st.due) {
    const groups = [['期限切れ', (i) => i.daysLeft < 0], ['今日・明日', (i) => i.daysLeft >= 0 && i.daysLeft <= 1], ['1週間以内', (i) => i.daysLeft > 1 && i.daysLeft <= 7], ['余裕あり', (i) => i.daysLeft > 7]];
    let k = 0;
    for (const [g, f] of groups) {
      const xs = list.filter(f);
      if (xs.length) body += `<h3 class="sgroup">${g}<span>${xs.length}</span></h3>` + xs.map((it) => row(it, k++)).join('');
    }
  } else body = list.map(row).join('');

  const emptyMsg = st.q || st.due
    ? `見つかりません<br><button class="btn btn-sm btn-soft" data-action="stock-clear" style="margin-top:8px">条件をクリア</button>`
    : isActive ? 'ここは空っぽ' : 'まだ記録はありません';

  $main.innerHTML = `
    <div class="stock-top">
      <h1 class="page-title">${isActive ? '在庫' : '記録'}<span class="pt-n">${list.length}</span></h1>
      <div class="stock-acts">
        ${isActive && list.length ? `<button class="pill-btn" data-action="stock-selecting" aria-pressed="${st.selecting}">${st.selecting ? '完了' : '選択'}</button>` : ''}
        <button class="pill-btn" data-action="stock-view" data-v="${isActive ? 'finished' : 'active'}">${isActive ? '記録' : '在庫へ'}</button>
      </div>
    </div>
    <div class="stock-tools">
      <div class="search">${ICON.search}<label class="sr-only" for="stock-q">食材名で検索</label>
        <input id="stock-q" type="search" placeholder="さがす" value="${esc(st.q)}" autocomplete="off"></div>
      <label class="sr-only" for="stock-sort">並び替え</label>
      <select id="stock-sort" class="sort-pill" ${isActive ? '' : 'disabled'}>
        <option value="expiry" ${st.sort === 'expiry' ? 'selected' : ''}>期限順</option>
        <option value="expiryDesc" ${st.sort === 'expiryDesc' ? 'selected' : ''}>遠い順</option>
        <option value="created" ${st.sort === 'created' ? 'selected' : ''}>新しい順</option>
        <option value="name" ${st.sort === 'name' ? 'selected' : ''}>名前順</option>
      </select>
    </div>
    ${isActive ? `<div class="sseg" role="tablist" aria-label="保存場所">${segs}</div>
    <div class="sfilters" role="group" aria-label="絞り込み">
      <button data-action="stock-due" data-v="expired" class="f-ex" aria-pressed="${st.due === 'expired'}">期限切れ</button>
      <button data-action="stock-due" data-v="today" class="f-td" aria-pressed="${st.due === 'today'}">今日まで</button>
      <button data-action="stock-due" data-v="soon" class="f-sn" aria-pressed="${st.due === 'soon'}">${s.soonDays}日以内</button>
    </div>` : ''}
    ${list.length ? `<div class="slist">${body}</div>` : `<div class="empty"><img src="/img/mon-green.png" alt=""><p>${emptyMsg}</p></div>`}
    ${st.selecting ? `<div class="sbar" role="region" aria-label="まとめて管理">
      <button class="sbar-all" data-action="stock-all"><b>${st.selected.size}</b>品${st.selected.size === list.length ? '・全解除' : '・全選択'}</button>
      <button class="sbar-b used" data-action="stock-bulk" data-v="used" ${st.selected.size ? '' : 'disabled'}>使い切り</button>
      <button class="sbar-b disc" data-action="stock-bulk" data-v="discarded" ${st.selected.size ? '' : 'disabled'}>廃棄</button>
      <label class="sr-only" for="bulk-move">保存場所を移動</label>
      <select id="bulk-move" class="sbar-b" ${st.selected.size ? '' : 'disabled'}>
        <option value="">移動</option><option value="fridge">冷蔵へ</option><option value="freezer">冷凍へ</option><option value="pantry">常温へ</option></select>
    </div>` : ''}
    ${isActive && !st.selecting ? `<button class="fab" data-action="manual-add" aria-label="手入力で登録"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>` : ''}`;

  const qInput = document.getElementById('stock-q');
  let timer;
  qInput.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { st.q = qInput.value.trim(); drawStock(); }, 250);
  });
  if (focusSearch) { qInput.focus(); qInput.setSelectionRange(caret, caret); }
  document.getElementById('stock-sort').addEventListener('change', (e) => { st.sort = e.target.value; drawStock(); });
  document.getElementById('bulk-move')?.addEventListener('change', async (e) => {
    const storage = e.target.value;
    if (!storage) return;
    try {
      await api('POST', '/api/items/actions', { ids: [...st.selected], action: 'move', storage });
      toast(`${st.selected.size}品を${STORAGE_LABEL[storage]}に移動しました`);
      st.selected.clear();
      drawStock();
    } catch (err) { toast(err.message, true); }
  });
}

actions['stock-storage'] = (el) => { stockState.storage = el.dataset.v; stockState.view = 'active'; drawStock(); };
actions['stock-due'] = (el) => { stockState.due = stockState.due === el.dataset.v ? '' : el.dataset.v; drawStock(); };
actions['stock-view'] = (el) => { stockState.view = el.dataset.v; stockState.selecting = false; stockState.selected.clear(); drawStock(); };
actions['stock-clear'] = () => { stockState.q = ''; stockState.due = ''; drawStock(); };
actions['stock-selecting'] = () => { stockState.selecting = !stockState.selecting; stockState.selected.clear(); drawStock(); };
actions['stock-toggle'] = (el) => {
  const id = Number(el.dataset.id);
  if (stockState.selected.has(id)) stockState.selected.delete(id); else stockState.selected.add(id);
  drawStock().then(() => $main.querySelector(`[data-id="${id}"]`)?.focus());
};
actions['stock-all'] = () => {
  const ids = [...$main.querySelectorAll('.item-row')].map((r) => Number(r.dataset.id));
  if (stockState.selected.size === ids.length) stockState.selected.clear(); else ids.forEach((i) => stockState.selected.add(i));
  drawStock();
};
actions['stock-bulk'] = async (el) => {
  const action = el.dataset.v;
  const n = stockState.selected.size;
  if (action === 'discarded' && !(await confirmBox(`${n}品を廃棄しますか？`, '廃棄の記録が残ります。間違えた場合は「記録」から在庫に戻せます。', '廃棄する', true))) return;
  try {
    await api('POST', '/api/items/actions', { ids: [...stockState.selected], action });
    toast(action === 'used' ? `${n}品を使い切りにしました！` : `${n}品を廃棄しました`);
    stockState.selected.clear();
    stockState.selecting = false;
    drawStock();
  } catch (e) { toast(e.message, true); }
};

// ============ 今日使うべき ============

async function renderToday(_p, alive) {
  const s = await api('GET', '/api/summary');
  if (!alive()) return;
  TODAY = s.today;
  const mi = s.mission;
  const pct = mi.total ? Math.round((mi.done / mi.total) * 100) : 0;
  const w = s.week;
  const finished = w.used + w.discarded;
  const rate = finished ? Math.round((w.used / finished) * 100) : null;
  const urgent = [...s.expired, ...s.dueToday, ...s.dueTomorrow];

  const left = mi.total - mi.done;
  const dueWord = (it) => it.daysLeft < 0 ? `${-it.daysLeft}日過ぎ` : it.daysLeft === 0 ? '今日まで' : it.daysLeft === 1 ? '明日まで' : `あと${it.daysLeft}日`;
  const todo = mi.items.filter((it) => it.status !== 'used');
  const done = mi.items.filter((it) => it.status === 'used');
  const mrow = (it, k, isDone) => `
    <div class="trow ${isDone ? 'done' : 'u-' + it.urgency}" style="--i:${k}">
      <button class="trow-main" data-action="open-item" data-id="${it.id}" aria-label="${esc(it.name)}の詳細">
        <span class="sphoto">${foodImg(it, 'food')}</span>
        <span class="smeta"><b>${esc(it.name)}</b><small>${isDone ? '使い切り！' : dueWord(it)}</small></span>
      </button>
      ${isDone ? `<span class="tcheck on" aria-label="使い切り済み">${ICON.check}</span>`
        : `<button class="tcheck" data-action="item-finish" data-v="used" data-keep="1" data-id="${it.id}" aria-label="${esc(it.name)}を使い切った">${ICON.check}</button>`}
    </div>`;
  const xrow = (it, k) => `
    <div class="trow u-expired" style="--i:${k}">
      <button class="trow-main" data-action="open-item" data-id="${it.id}" aria-label="${esc(it.name)}の詳細">
        <span class="sphoto">${foodImg(it, 'food')}</span>
        <span class="smeta"><b>${esc(it.name)}</b><small>${dueWord(it)}</small></span>
      </button>
      <button class="tbin" data-action="item-discard" data-id="${it.id}" aria-label="${esc(it.name)}を廃棄">${ICON.trash}</button>
    </div>`;

  lastRecipes = s.recipes;
  const recipeHtml = s.recipes.map((r) => {
    const have = r.ingredients.filter((g) => g.inStock).length;
    return `<button class="tre" data-action="recipe-open" data-id="${esc(r.id)}" aria-label="${esc(r.name)}の作り方">
      <img src="/img/${esc(r.image)}" alt="">
      <div><b>${esc(r.name)}</b><small>${r.minutes}分・材料 ${have}/${r.ingredients.length}</small></div>
    </button>`;
  }).join('');

  setTimeout(() => { window.lastPct = pct; }, 0);
  const msg = !mi.total ? 'お休みの日' : left === 0 ? 'ぜんぶクリア！' : `あと<b>${left}</b>品`;
  $main.innerHTML = `
    <section class="thero ${left === 0 ? 'clear' : ''}" aria-labelledby="h-mission">
      <div class="ring big" style="--p:${mi.total ? pct : 100};--from:${window.lastPct ?? 0}" role="img" aria-label="ミッション達成 ${mi.done}/${mi.total}"><span>${mi.total ? `${mi.done}<small>/${mi.total}</small>` : `<i class="ring-ok">${ICON.check}</i>`}</span></div>
      <div class="thero-txt">
        <h1 id="h-mission">今日のミッション</h1>
        <p class="thero-msg">${msg}</p>
        ${rate !== null ? `<span class="thero-week" title="今週の使い切り率">今週 ${rate}%</span>` : ''}
      </div>
      ${monImg('mon-chef.png', 'thero-mon')}
    </section>

    ${mi.total ? `<div class="tlist">${todo.map((it, k) => mrow(it, k, false)).join('')}${done.map((it, k) => mrow(it, todo.length + k, true)).join('')}</div>`
      : `<div class="tempty"><img src="/img/mon-green.png" alt=""><p>今日・明日が期限の食材はありません</p></div>`}

    ${s.expired.length ? `<h2 class="sgroup tgroup">期限切れ<span>${s.counts.expired}</span><a href="#/stock?storage=all&due=expired">一覧${ICON.chev}</a></h2>
      <div class="tlist">${s.expired.slice(0, 3).map(xrow).join('')}</div>` : ''}

    ${s.recipes.length ? `<h2 class="sgroup tgroup">作れそうなレシピ</h2>
      <div class="trecipes">${recipeHtml}</div>` : ''}`;
  void urgent;
}

let lastRecipes = [];
actions['recipe-open'] = (el) => {
  const r = lastRecipes.find((x) => x.id === el.dataset.id);
  if (!r) return;
  const urgentWord = { expired: '期限切れ', today: '今日まで', tomorrow: '明日まで', soon: 'もうすぐ' };
  openDialog(`
    <div class="rsheet">
      <button class="rsheet-close" data-action="close-dialog" aria-label="閉じる">${ICON.close}</button>
      <div class="rsheet-hero"><img src="/img/${esc(r.image)}" alt=""></div>
      <h2>${esc(r.name)}</h2>
      <p class="rsheet-meta"><span>⏱ ${r.minutes}分</span><span>${r.serves || 1}人分</span><span>在庫で ${r.have}/${r.ingredients.length}</span></p>
      <h3>材料</h3>
      <ul class="ring-list">
        ${r.ingredients.map((g) => `<li class="${g.inStock ? 'have' : 'miss'}"><b>${esc(g.name)}</b><span>${esc(r.amounts?.[g.name] || '')}</span>${g.inStock ? `<em class="${g.urgency}">${urgentWord[g.urgency] || 'ある'}</em>` : '<em class="miss">ない</em>'}</li>`).join('')}
        ${(r.extras || []).map((x) => `<li class="extra"><b>${esc(x.split(' ')[0])}</b><span>${esc(x.split(' ').slice(1).join(' '))}</span></li>`).join('')}
      </ul>
      <h3>作り方</h3>
      <ol class="rsteps">${(r.steps || []).map((st) => `<li>${esc(st)}</li>`).join('')}</ol>
    </div>`);
};
actions['item-discard'] = (el) => { el.dataset.v = 'discarded'; actions['item-finish'](el); };

actions['item-finish'] = async (el) => {
  const id = Number(el.dataset.id);
  const action = el.dataset.v;
  if (action === 'discarded' && !(await confirmBox('廃棄しますか？', '「記録」から戻せます', '廃棄する', true))) return;
  try {
    const [it] = await api('POST', '/api/items/actions', { ids: [id], action });
    if (el.dataset.keep) { el.classList.add('on'); el.closest('.trow')?.classList.add('done'); await new Promise((r) => setTimeout(r, 450)); }
    else await vanish(el);
    toast(action === 'used' ? `${it.name} 使い切り！` : `${it.name} を廃棄`, false, { label: '元に戻す', run: async () => {
      await api('POST', '/api/items/actions', { ids: [id], action: 'restored' });
      route();
    } });
    if (action === 'used') { celebrate(el); haptic('success'); } else haptic('warn');
    route();
  } catch (e) { toast(e.message, true); }
};

// ============ 設定 ============

async function renderSettings(_p, alive) {
  const [s, sum, hist] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/summary'), api('GET', '/api/history?limit=20'), getCatalog()]);
  if (!alive()) return;
  TODAY = sum.today;
  const w = sum.week;
  const all = w.used + w.discarded;
  const rate = all ? Math.round((w.used / all) * 100) : null;
  const mon = rate === null ? 'mon-green.png' : rate >= 70 ? 'mon-green.png' : rate >= 40 ? 'mon-yellow.png' : 'mon-red.png';
  const word = rate === null ? 'まだ記録がないよ' : rate >= 70 ? 'いい感じ！' : rate >= 40 ? 'もう少し！' : '使い切ろう…';
  const act = { used: ['使い切り', 'used'], discarded: ['廃棄', 'disc'], restored: ['戻した', 'back'] };
  const rows = hist.map((h, k) => `
    <li class="hrow" style="--i:${k}">
      <span class="hphoto ${act[h.action][1]}"><img src="/img/${esc(catalogImage(h.itemName) || 'food-generic.png')}" alt=""></span>
      <span class="hmeta"><b>${esc(h.itemName)}</b><small>${fmtTime(h.at)}</small></span>
      <em class="hact ${act[h.action][1]}">${act[h.action][0]}</em>
    </li>`).join('');

  $main.innerHTML = `
    <h1 class="page-title set-title">設定</h1>
    <section class="sweek">
      <div class="sweek-txt">
        <h2>今週のきろく</h2>
        <p class="sweek-rate">${rate === null ? '—' : `<b data-count="${rate}">${rate}</b>%`}<small>${word}</small></p>
        <div class="sweek-bar" aria-hidden="true"><span style="--w:${all ? (w.used / all) * 100 : 0}%"></span></div>
        <div class="sweek-n"><span class="u">使い切り <b>${w.used}</b></span><span class="d">廃棄 <b>${w.discarded}</b></span></div>
      </div>
      <img class="sweek-mon" src="/img/${mon}" alt="">
    </section>

    <h2 class="sgroup tgroup">注意の目安</h2>
    <section class="sgroup-card">
      <div class="srow-set">
        <span class="sico">${ICON.warn}</span>
        <span class="hmeta"><b>注意する日数</b><small>あと何日で注意する</small></span>
        <div class="stepper"><button data-action="soon-step" data-d="-1" aria-label="減らす">−</button><b id="soon-v">${s.soonDays}</b><button data-action="soon-step" data-d="1" aria-label="増やす">＋</button></div>
      </div>
    </section>

    ${authInfo.enabled ? `<h2 class="sgroup tgroup">アカウント</h2>
    <section class="sgroup-card"><button class="srow-set srow-btn" data-action="logout"><span class="sico">${ICON.close}</span><span class="hmeta"><b>ログアウト</b><small>この端末のデータも消します</small></span></button></section>` : ''}

    <h2 class="sgroup tgroup">最近の記録</h2>
    ${hist.length ? `<ul class="sgroup-card hlist">${rows}</ul>` : '<div class="tempty"><img src="/img/mon-green.png" alt=""><p>まだ記録はありません</p></div>'}
    <div style="height:96px"></div>`;
}
let soonTimer;
actions['soon-step'] = (el) => {
  const v = document.getElementById('soon-v');
  const n = Math.min(14, Math.max(2, Number(v.textContent) + Number(el.dataset.d)));
  if (n === Number(v.textContent)) return;
  v.textContent = n;
  v.animate?.([{ transform: 'scale(1.35)' }, { transform: 'scale(1)' }], { duration: 260, easing: 'cubic-bezier(.3,1.6,.5,1)' });
  clearTimeout(soonTimer);
  soonTimer = setTimeout(() => api('PUT', '/api/settings', { soonDays: n }).then(() => toast(`${n}日にしました`), (e) => toast(e.message, true)), 600);
};

// ============ ダイアログ（詳細・編集・新規・確認） ============

function openDialog(html) {
  $dialog.innerHTML = html;
  if (!$dialog.open) $dialog.showModal();
  $dialog.querySelector('[autofocus]')?.focus();
}
function closeDialog() { if ($dialog.open) $dialog.close(); }
$dialog.addEventListener('click', (e) => { if (e.target === $dialog) closeDialog(); }); // 背景クリックで閉じる
actions['close-dialog'] = closeDialog;

/** 確認ダイアログ。OKなら true */
function confirmBox(title, body, okLabel, danger = false) {
  return new Promise((resolve) => {
    openDialog(`<div class="sheet-inner" style="text-align:center">
      <img class="confirm-mon" src="/img/${danger ? 'mon-red.png' : 'mon-yellow.png'}" alt="">
      <h2 style="font-size:20px">${esc(title)}</h2><p style="font-weight:600;color:var(--ink-2)">${esc(body)}</p>
      <div class="sheet-actions"><button class="btn btn-soft" id="cf-no" autofocus>キャンセル</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="cf-yes">${esc(okLabel)}</button></div></div>`);
    const done = (v) => { $dialog.removeEventListener('close', onClose); closeDialog(); resolve(v); };
    const onClose = () => resolve(false);
    $dialog.addEventListener('close', onClose, { once: true });
    document.getElementById('cf-no').onclick = () => done(false);
    document.getElementById('cf-yes').onclick = () => done(true);
  });
}

function itemForm(it, isNew) {
  const d = it.expiryDate || '';
  const img = catalogImage(it.name) || 'food-generic.png';
  const picks = isNew && catalog?.length ? `<div class="ipicks" role="group" aria-label="よく使う食材">${catalog.map((c) => `
      <button type="button" class="ipick" data-pick="${esc(c.name)}"><span><img src="/img/${esc(c.image)}" alt=""></span>${esc(c.name)}</button>`).join('')}</div>` : '';
  const quick = [[0, '今日'], [1, '明日'], [3, '3日'], [7, '1週間'], [14, '2週間'], [30, '1か月']];
  return `
    <form id="item-form" class="iform" novalidate data-new="${isNew ? 1 : ''}">
      <input type="hidden" name="expirySource" value="${esc(it.expirySource || 'user')}">
      ${picks}
      <label class="iname"><span class="iphoto"><img id="f-photo" src="/img/${esc(img)}" alt=""></span>
        <input class="rname" name="name" list="dlg-food-names" maxlength="40" value="${esc(it.name)}" placeholder="食材の名前" aria-label="食材名" required></label>
      <input type="hidden" name="expiryType" value="${it.expiryType === 'consume' ? 'consume' : 'best'}">
      <input type="hidden" name="storage" value="${esc(it.storage || 'fridge')}">
      <section class="isec">
        <h3>期限</h3>
        <div class="rrow">
          <div class="seg" data-seg="expiryType" role="group" aria-label="期限の種類">
            <button type="button" data-v="best">賞味</button><button type="button" data-v="consume">消費</button></div>
          <input class="rdate" type="date" name="expiryDate" value="${esc(d)}" aria-label="期限の日付" required>
        </div>
        <div class="iquick">${quick.map(([n, l]) => `<button type="button" class="qchip" data-quick="${n}">${l}</button>`).join('')}</div>
      </section>
      <section class="isec">
        <h3>保存場所</h3>
        <div class="seg iseg3" data-seg="storage" role="group" aria-label="保存場所">
          <button type="button" data-v="fridge">${ICON.fridge}冷蔵</button><button type="button" data-v="freezer">${ICON.snow}冷凍</button><button type="button" data-v="pantry">${ICON.box}常温</button></div>
      </section>
      <section class="isec itwo">
        <label><h3>数量</h3><input class="iinput" name="quantity" maxlength="30" value="${esc(it.quantity)}" placeholder="1パック"></label>
        <label><h3>場所</h3><input class="iinput" name="location" maxlength="30" value="${esc(it.location)}" placeholder="野菜室"></label>
      </section>
      <details class="imore" ${it.barcode || it.note ? 'open' : ''}><summary>バーコード・メモ</summary>
        <div class="ibar"><input class="iinput" id="f-barcode" name="barcode" maxlength="20" inputmode="numeric" value="${esc(it.barcode)}" placeholder="4901234567894" aria-label="バーコード">
          <button type="button" class="pill-btn" data-lookup>調べる</button></div>
        <div id="product-result" aria-live="polite"></div>
        <input class="iinput" name="note" maxlength="200" value="${esc(it.note)}" placeholder="メモ" aria-label="メモ">
      </details>
      <p class="form-error" id="form-err" role="alert"></p>
    </form>`;
}
function syncItemForm(f) {
  f.querySelectorAll('[data-seg]').forEach((g) => g.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(f[g.dataset.seg].value === b.dataset.v))));
  f.querySelectorAll('[data-quick]').forEach((b) => b.setAttribute('aria-pressed', String(!!TODAY && f.expiryDate.value === addDays(TODAY, Number(b.dataset.quick)))));
  const ph = document.getElementById('f-photo');
  const img = catalogImage(f.name.value.trim()) || 'food-generic.png';
  if (ph && !ph.src.endsWith('/' + img)) { ph.src = '/img/' + img; ph.animate?.([{ transform: 'scale(.6)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }], { duration: 320, easing: 'cubic-bezier(.3,1.6,.5,1)' }); }
  f.querySelectorAll('[data-pick]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pick === f.name.value.trim())));
}
function bindItemForm() {
  const f = document.getElementById('item-form');
  const out = document.getElementById('product-result');
  f.querySelector('[data-lookup]').addEventListener('click', async (ev) => {
    const code = f.barcode.value.trim();
    if (!/^\d{8,14}$/.test(code)) { out.innerHTML = '<p class="form-error">8〜14桁の数字のバーコードを入力してください</p>'; return; }
    ev.target.disabled = true;
    out.innerHTML = '<p class="fixed-note">ネットの商品データベースで調べています…</p>';
    try {
      const p = await api('GET', `/api/products/${code}`);
      if (p.learnedName) {
        out.innerHTML = `<div class="product-found"><div><b>${esc(p.learnedName)}</b><p class="fixed-note">前にこのバーコードで登録した名前です。</p>
          <button type="button" class="btn btn-sm btn-soft" data-use-name>この名前を使う</button></div></div>`;
        out.querySelector('[data-use-name]').addEventListener('click', () => { f.name.value = p.learnedName; f.name.focus(); syncItemForm(f); });
        if (!f.name.value.trim()) { f.name.value = p.learnedName; syncItemForm(f); }
      } else if (p.error) out.innerHTML = `<p class="form-error">${esc(p.error)}</p>`;
      else if (!p.found) out.innerHTML = '<p class="fixed-note">商品データベースに登録がありませんでした（アプリ内のイラストを表示します）。</p>';
      else {
        out.innerHTML = `<div class="product-found">${p.imageUrl ? `<img src="${esc(p.imageUrl)}" alt="商品画像" referrerpolicy="no-referrer">` : ''}<div><b>${esc(p.name || '（商品名の登録なし）')}</b><p class="fixed-note">出典：Open Food Facts（CC BY-SA）。保存すると一覧にこの画像が表示されます。</p>
          ${p.name ? '<button type="button" class="btn btn-sm btn-soft" data-use-name>この名前を使う</button>' : ''}</div></div>`;
        out.querySelector('[data-use-name]')?.addEventListener('click', () => { f.name.value = p.name; f.name.focus(); });
      }
    } catch (e) { out.innerHTML = `<p class="form-error">${esc(e.message)}</p>`; }
    ev.target.disabled = false;
  });
  const setSource = (v) => { f.expirySource.value = v; f.dataset.dateTouched = '1'; };
  f.querySelectorAll('[data-quick]').forEach((b) => b.addEventListener('click', () => { f.expiryDate.value = addDays(TODAY, Number(b.dataset.quick)); setSource('target'); syncItemForm(f); }));
  f.querySelectorAll('[data-seg] button').forEach((b) => b.addEventListener('click', () => { f[b.parentElement.dataset.seg].value = b.dataset.v; syncItemForm(f); }));
  f.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => {
    const c = catalog.find((x) => x.name === b.dataset.pick);
    f.name.value = c.name; f.storage.value = c.storage; f.expiryType.value = c.expiryType;
    if (TODAY && c.days) { f.expiryDate.value = addDays(TODAY, c.days); setSource('catalog'); }
    syncItemForm(f);
  }));
  f.name.addEventListener('input', () => syncItemForm(f));
  f.expiryDate.addEventListener('input', () => setSource('user'));
  f.expiryDate.addEventListener('change', () => syncItemForm(f));
  syncItemForm(f);
  return f;
}
function formData(f) {
  const d = { name: f.name.value, expiryType: f.expiryType.value, expiryDate: f.expiryDate.value, storage: f.storage.value, location: f.location.value, quantity: f.quantity.value, barcode: f.barcode.value, note: f.note.value };
  // 期限の由来は、新規か日付を触ったときだけ送る（編集で保存場所だけ変えても由来は変えない）
  if (f.dataset.new || f.dataset.dateTouched) d.expirySource = f.expirySource.value;
  return d;
}
function showFormError(f, e) {
  document.getElementById('form-err').textContent = e.message;
  f.querySelectorAll('[aria-invalid]').forEach((x) => x.removeAttribute('aria-invalid'));
  if (e.field && f[e.field]) { f[e.field].setAttribute('aria-invalid', 'true'); f[e.field].focus(); }
}
function clientCheck(data) {
  if (!data.name.trim()) return { message: '食材名を入力してください', field: 'name' };
  if (!data.expiryDate) return { message: '期限の日付を入力してください', field: 'expiryDate' };
  return null;
}

actions['open-item'] = async (el) => {
  const id = el.dataset.id;
  const tok = route.token, my = (actions['open-item'].gen = (actions['open-item'].gen || 0) + 1);
  let it;
  try {
    [it] = await Promise.all([api('GET', `/api/items/${id}`), getCatalog()]);
  } catch (e) { return toast(e.message, true); }
  if (tok !== route.token || my !== actions['open-item'].gen) return; // その間に画面を移った・別の食材を開いた
  const active = it.status === 'active';
  const m = monster(it);
  openDialog(`<div class="sheet-inner">
    <div class="sheet-head">${foodImg(it, '')}<div><h2 id="dlg-title">${esc(it.name)}</h2>
      ${active ? `<span class="badge u-${it.urgency}">${esc(badgeText(it))}</span>` : `<span class="badge u-${it.status}">${it.status === 'used' ? '使い切り済み' : '廃棄済み'}</span>`}
      <p class="fixed-note" style="margin:4px 0 0">登録：${fmtTime(it.createdAt)}${it.finishedAt ? `・${it.status === 'used' ? '使い切り' : '廃棄'}：${fmtTime(it.finishedAt)}` : ''}</p></div>
      <button class="sheet-close" data-action="close-dialog" aria-label="閉じる">${ICON.close}</button></div>
    ${['target', 'catalog'].includes(it.expirySource) ? `<p class="fixed-note src-note">${ICON.info}この日付は${it.expirySource === 'target' ? '使い切りの目安' : '食材の種類からの推定'}です。印字された期限ではありません。</p>` : ''}
    ${active ? `<div class="tip" style="margin:6px 0 10px"><img src="/img/${m.img}" alt=""><span class="bubble ${m.cls}">${esc(m.tip)}</span></div>` : ''}
    <datalist id="dlg-food-names">${catalog.map((c) => `<option value="${esc(c.name)}">`).join('')}</datalist>
    ${itemForm(it, false)}
    ${it.photo ? `<details><summary class="fixed-note" style="cursor:pointer">登録に使った写真を見る</summary><a class="photo-link" href="/uploads/${esc(it.photo)}" target="_blank" rel="noopener"><img src="/uploads/${esc(it.photo)}" alt="登録に使った写真"></a></details>` : ''}
    <div class="sheet-actions">
      <button class="btn btn-primary" id="dlg-save">変更を保存</button>
      ${active
        ? `<button class="btn btn-purple" id="dlg-used">使い切った！</button><button class="btn btn-danger-outline" id="dlg-discard">廃棄する</button>`
        : '<button class="btn btn-outline" id="dlg-restore">在庫に戻す</button>'}
      <button class="btn btn-soft" id="dlg-delete">${ICON.trash}登録を取り消す</button>
    </div></div>`);
  $dialog.setAttribute('aria-labelledby', 'dlg-title');
  const f = bindItemForm();
  const after = (msg) => { closeDialog(); toast(msg); route(); };
  const finish = async (action, msg) => {
    try { await api('POST', '/api/items/actions', { ids: [it.id], action }); after(msg); } catch (e) { showFormError(f, e); }
  };
  document.getElementById('dlg-save').onclick = async () => {
    const data = formData(f);
    const ce = clientCheck(data);
    if (ce) return showFormError(f, ce);
    try { await api('PATCH', `/api/items/${it.id}`, data); after('保存しました'); } catch (e) { showFormError(f, e); }
  };
  document.getElementById('dlg-used')?.addEventListener('click', () => finish('used', `${it.name}を使い切りました！`));
  document.getElementById('dlg-restore')?.addEventListener('click', () => finish('restored', `${it.name}を在庫に戻しました`));
  document.getElementById('dlg-discard')?.addEventListener('click', async () => {
    if (await confirmBox(`${it.name}を廃棄しますか？`, '廃棄の記録が残ります。間違えた場合は「記録」から在庫に戻せます。', '廃棄する', true)) {
      try { await api('POST', '/api/items/actions', { ids: [it.id], action: 'discarded' }); toast(`${it.name}を廃棄しました`); route(); } catch (e) { toast(e.message, true); }
    }
  });
  document.getElementById('dlg-delete').onclick = async () => {
    if (await confirmBox(`「${it.name}」の登録を取り消しますか？`, '間違えて登録したとき用です。食材のデータは完全に削除され、元に戻せません（使い切り・廃棄の記録は残ります）。', '完全に削除する', true)) {
      try { await api('DELETE', `/api/items/${it.id}`); toast('登録を取り消しました'); route(); } catch (e) { toast(e.message, true); }
    }
  };
};

actions['manual-add'] = async () => {
  await getCatalog().catch(() => {});
  if (!TODAY) TODAY = (await api('GET', '/api/status').catch(() => ({}))).today || '';
  openDialog(`<div class="sheet-inner">
    <div class="sheet-head">${monImg('mon-camera.png')}<h2 id="dlg-title">手入力</h2>
      <button class="sheet-close" data-action="close-dialog" aria-label="閉じる">${ICON.close}</button></div>
    <datalist id="dlg-food-names">${(catalog || []).map((c) => `<option value="${esc(c.name)}">`).join('')}</datalist>
    ${itemForm({ name: '', expiryType: 'best', storage: 'fridge', location: '', quantity: '', barcode: '', note: '' }, true)}
    <div class="isubmit"><button class="cap-main" id="dlg-create">${ICON.check}登録する</button></div></div>`);
  $dialog.setAttribute('aria-labelledby', 'dlg-title');
  const f = bindItemForm();
  f.name.addEventListener('change', () => {
    const c = catalog?.find((x) => x.name === f.name.value.trim());
    if (c) { f.storage.value = c.storage; f.expiryType.value = c.expiryType; syncItemForm(f); }
  });
  let opKey = null, opSig = null;
  document.getElementById('dlg-create').onclick = async (ev) => {
    const btn = ev.currentTarget;
    if (btn.disabled) return; // 連続タップ
    const data = formData(f);
    const ce = clientCheck(data);
    if (ce) return showFormError(f, ce);
    const sig = JSON.stringify(data);
    if (sig !== opSig) { opSig = sig; opKey = newOpKey(); }
    btn.disabled = true;
    try {
      const it = await api('POST', '/api/items', data, false, { 'Idempotency-Key': opKey });
      closeDialog();
      toast(`${it.name}を登録しました！`); haptic('success');
      route();
    } catch (e) { btn.disabled = false; showFormError(f, e); }
  };
};

// 公開版（Vercel）でデータが一時的なときだけ表示
function showTempBanner() {
  api('GET', '/api/status').then((st) => {
    if (!st.temporary || document.querySelector('.temp-banner')) return;
    const b = document.createElement('p');
    b.className = 'temp-banner';
    b.setAttribute('role', 'note');
    b.textContent = 'お試し版：データは一時的です';
    document.querySelector('.site-header').after(b);
  }).catch(() => {});
}

// ============ ログイン（合言葉が設定されているときだけ） ============
/** 端末に残した利用者のデータ（表示用キャッシュ・撮影中の内容）を消す */
function clearUserData() {
  apiCache.clear();
  try { localStorage.removeItem(CACHE_KEY); sessionStorage.removeItem('capture'); } catch { /* 無視 */ }
  PhotoStore.sweep(new Set()); // 撮影中の写真も消す
}
function needLogin() {
  authInfo.loggedIn = false;
  if (needLogin.shown) return;
  needLogin.shown = true;
  clearUserData();
  renderLogin();
}
function renderLogin(msg = '') {
  route.token = (route.token || 0) + 1; // 読み込み中の画面の結果を反映しない
  document.documentElement.classList.add('need-login');
  $main.innerHTML = `
    <section class="login card" aria-labelledby="h-login">
      <img src="/img/mon-green.png" alt="" width="120" class="login-mon">
      <h1 id="h-login" class="page-title">合言葉を入れてね</h1>
      <p class="login-sub">この冷蔵庫のデータは、合言葉を知っている人だけが見られます。</p>
      <form id="login-form" class="login-form">
        <input type="password" name="password" autocomplete="current-password" required maxlength="200" aria-label="合言葉" placeholder="合言葉">
        <p class="login-err" role="alert">${esc(msg)}</p>
        <button class="cap-main" type="submit">${ICON.check}はじめる</button>
      </form>
    </section>`;
  const f = document.getElementById('login-form');
  f.password.focus();
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = f.querySelector('button');
    btn.disabled = true;
    try {
      await apiFetch('POST', '/api/login', { password: f.password.value });
      authInfo.loggedIn = true;
      needLogin.shown = false;
      document.documentElement.classList.remove('need-login');
      startApp();
    } catch (err) {
      btn.disabled = false;
      f.querySelector('.login-err').textContent = err.message;
      f.password.select();
    }
  });
}
actions.logout = async () => {
  if (!(await confirmBox('ログアウトしますか？', 'この端末に残っている表示用のデータと、撮影中の内容も消えます（登録済みの食材は消えません）。', 'ログアウト'))) return;
  try { await apiFetch('POST', '/api/logout', {}); } catch { /* 通信できなくても端末側は消す */ }
  clearUserData();
  location.hash = '#/home';
  location.reload();
};

function startApp() {
  restorePhotos();
  showTempBanner();
  route();
  // 最初の画面が出たら、ほかのタブのデータも裏で取っておく（初めて開くタブもすぐ出る）
  (window.requestIdleCallback || setTimeout)(() => {
    const urls = ['/api/summary', ...stockUrls(), '/api/history?limit=20', '/api/catalog'];
    for (const u of urls) if (!apiCache.has(u)) api('GET', u).catch(() => {});
  }, { timeout: 2000 });
}

(async () => {
  try {
    authInfo = await apiFetch('GET', '/api/auth');
  } catch { /* 古いサーバーや圏外のときは従来どおり */ }
  if (authInfo.enabled && !authInfo.loggedIn) needLogin();
  else startApp();
})();

// 画面の部品を端末に保存して、次から速く開く（Service Worker）
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
// 撮影画面を開いたら、文字読み取りの準備を裏で始めておく（初回の待ち時間を減らす）
window.addEventListener('hashchange', () => {
  if (location.hash.startsWith('#/capture')) (window.requestIdleCallback || setTimeout)(() => Recognizer.warm());
});
if (location.hash.startsWith('#/capture')) setTimeout(() => Recognizer.warm(), 1500);
// スクロールしたらヘッダーに薄い影をつける
addEventListener('scroll', () => document.documentElement.classList.toggle('scrolled', scrollY > 4), { passive: true });
// スマホでは本文（main）だけがスクロールする
$main.addEventListener('scroll', () => document.documentElement.classList.toggle('scrolled', $main.scrollTop > 4), { passive: true });

// ============ 触覚フィードバックと、押したときのモーション ============
const hapticSwitch = (() => {
  // iPhone（iOS 18以降の Safari）は vibrate が無いので、スイッチ型チェックボックスの切り替えで軽い振動を出す
  const label = document.createElement('label');
  label.setAttribute('aria-hidden', 'true');
  label.style.cssText = 'position:fixed;left:-99px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
  label.innerHTML = '<input type="checkbox" switch tabindex="-1">';
  document.body.appendChild(label);
  return label;
})();
function haptic(kind = 'light') {
  try {
    if (navigator.vibrate) navigator.vibrate(kind === 'success' ? [12, 60, 18] : kind === 'warn' ? [30, 40, 30] : 8);
    else hapticSwitch.click();
  } catch { /* 振動できない端末 */ }
}
const PRESSABLE = 'button, a[href], [data-action], .srow, .rsum, .trow-main, summary';
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest(PRESSABLE);
  if (!el || el.disabled || e.button > 0) return;
  haptic('light');
  if (reduceMotion) return;
  // 指の位置から広がるリング
  const ring = document.createElement('span');
  ring.className = 'tap-ring';
  ring.style.left = e.clientX + 'px';
  ring.style.top = e.clientY + 'px';
  document.body.appendChild(ring);
  ring.addEventListener('animationend', () => ring.remove());
  // ぷにっと縮んで戻る
  el.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(.94)', offset: .35 }, { transform: 'scale(1.015)', offset: .75 }, { transform: 'scale(1)' }],
    { duration: 420, easing: 'cubic-bezier(.3,.7,.4,1)', composite: 'add' });
}, { passive: true });
