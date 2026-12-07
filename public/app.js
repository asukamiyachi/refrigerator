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
async function api(method, url, body, isRaw = false) {
  const opt = { method, headers: {} };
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
    throw new Error('サーバーにつながりません。サーバーが起動しているか確認してください');
  }
  let data = null;
  try { data = await res.json(); } catch { /* 空 */ }
  if (!res.ok) {
    const e = new Error(data?.error || `エラーが起きました（${res.status}）`);
    Object.assign(e, { status: res.status, field: data?.field, index: data?.index });
    throw e;
  }
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), isError ? 5000 : 2600);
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
  if (item.urgency === 'expired') return '期限切れ';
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
    case 'expired': return { img: 'mon-red.png', cls: 'brown', tip: '期限が過ぎてるよ！においや見た目を確かめてね' };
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

const pages = { home: renderHome, capture: renderCapture, review: renderReview, stock: renderStock, today: renderToday, settings: renderSettings };

async function route() {
  const [name, query] = location.hash.replace(/^#\/?/, '').split('?');
  const page = pages[name] ? name : 'home';
  const params = new URLSearchParams(query || '');
  const navKey = page === 'review' ? 'capture' : page;
  document.querySelectorAll('[data-nav]').forEach((a) => {
    if (a.dataset.nav === navKey) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const token = (route.token = (route.token || 0) + 1);
  $main.innerHTML = '<div class="loading-page" role="status"><img src="/img/mon-green.png" alt="" width="120"><p>読み込み中…</p></div>';
  try {
    await pages[page](params, () => token === route.token);
  } catch (e) {
    if (token === route.token) $main.innerHTML = renderError(e);
  }
  if (route.lastPage !== page) {
    window.scrollTo(0, 0);
    $main.focus({ preventScroll: true });
  }
  route.lastPage = page;
}
window.addEventListener('hashchange', route);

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
actions.reload = () => // 公開版（Vercel）ではデータが一時的なことを常に表示
api('GET', '/api/status').then((st) => {
  if (!st.temporary) return;
  const b = document.createElement('p');
  b.className = 'temp-banner';
  b.setAttribute('role', 'note');
  b.textContent = 'お試し公開版です：データベース未接続のため、登録したデータはしばらくすると消えます。画像認識も使えません（手入力で登録できます）。';
  document.querySelector('.site-header').after(b);
}).catch(() => {});

route();

// ============ ホーム ============

async function renderHome(_p, alive) {
  const s = await api('GET', '/api/summary');
  if (!alive()) return;
  TODAY = s.today;
  const c = s.counts;
  const picks = [...s.expired, ...s.dueToday, ...s.dueTomorrow, ...s.soon].slice(0, 6);

  const pickHtml = picks.length
    ? `<div class="pick-row">${picks.map((it) => {
        const m = monster(it);
        return `<button class="card pick" data-action="open-item" data-id="${it.id}" aria-label="${esc(it.name)}の詳細（${esc(badgeText(it))}）">
          <span class="badge u-${it.urgency}">${esc(badgeText(it))}</span>
          ${foodImg(it)}
          <h3>${esc(it.name)}</h3>
          <span class="date">${ICON.cal}<span>${EXPIRY_LABEL[it.expiryType]}：${relLabel(it)}<br>（${md(it.expiryDate)}）</span></span>
          <span class="tip"><img src="/img/${m.img}" alt=""><span class="bubble ${m.cls}">${esc(m.tip)}</span></span>
        </button>`;
      }).join('')}</div>`
    : `<div class="card empty"><img src="/img/mon-green.png" alt=""><p>${c.total ? `${s.settings.soonDays}日以内に期限が来る食材はありません。えらい！` : 'まだ食材が登録されていません。<br>写真を選ぶか、手入力で登録しよう！'}</p>
        ${c.total ? '' : '<a class="btn btn-primary" href="#/capture">食材を登録する</a>'}</div>`;

  const recentHtml = s.recent.length
    ? `<div class="card recent">${s.recent.map((it) => `<a href="#" data-action="open-item" data-id="${it.id}">${foodImg(it, '')}<strong>${esc(it.name)}</strong><span>登録：${fmtTime(it.createdAt)}</span>${ICON.chev}</a>`).join('')}</div>`
    : '<div class="card empty"><p>最近登録した食材はありません</p></div>';

  $main.innerHTML = `
    <h1 class="sr-only">ホーム</h1>
    <section class="card stats" aria-label="食材の状況">
      <a class="stat" href="#/today"><span class="stat-label" style="background:var(--red-soft);color:#c23d33">今日使うべき</span>
        <span class="stat-body"><img src="/img/mon-red.png" alt=""><span class="stat-num ${String(c.useToday).length > 1 ? 'long' : ''}" style="color:var(--red)">${c.useToday}</span><span class="stat-unit">品</span></span></a>
      <a class="stat" href="#/stock?due=soon"><span class="stat-label" style="background:var(--yellow-soft);color:#9b6a00">期限注意</span>
        <span class="stat-body"><img src="/img/mon-yellow.png" alt=""><span class="stat-num ${String(c.caution).length > 1 ? 'long' : ''}" style="color:var(--orange)">${c.caution}</span><span class="stat-unit">品</span></span></a>
      <a class="stat" href="#/stock?storage=all"><span class="stat-label" style="background:var(--purple-soft);color:#6b4fcf">登録食材</span>
        <span class="stat-body"><img src="/img/mon-purple.png" alt=""><span class="stat-num ${String(c.total).length > 1 ? 'long' : ''}" style="color:var(--purple)">${c.total}</span><span class="stat-unit">品</span></span></a>
    </section>
    ${c.expired ? `<p class="lead" style="margin-top:8px">※「今日使うべき」には期限切れの ${c.expired}品 を含みます。「期限注意」は明日〜${s.settings.soonDays}日以内です。</p>` : ''}

    <div class="big-actions">
      <a class="big-btn teal" href="#/capture"><img src="/img/mon-camera.png" alt=""><span><strong>一括登録</strong><small>写真を選んで<br>まとめて読み取り</small></span></a>
      <a class="big-btn purple" href="#/stock"><img src="/img/food-generic.png" alt="" style="width:clamp(52px,14vw,76px);margin-left:8px"><span><strong>在庫を見る</strong><small>登録した食材の<br>一覧・期限を確認</small></span></a>
    </div>

    <div class="home-cols">
      <section aria-labelledby="h-pick">
        <div class="section-head">
          <h2 class="section-title" id="h-pick"><span class="ico">${ICON.fork}</span>今日のおすすめ${ICON.spark}</h2>
          <img src="/img/mon-chef-small.png" alt="" style="width:110px;margin:-40px 0 -14px">
        </div>
        <p class="section-sub">期限が近い食材です。早めに使いきりましょう！</p>
        ${pickHtml}
      </section>
      <section aria-labelledby="h-recent">
        <div class="section-head">
          <h2 class="section-title" id="h-recent"><span class="ico">${ICON.list}</span>最近の登録</h2>
          <a class="link-pill" href="#/stock?storage=all&sort=created">すべて見る${ICON.chev}</a>
        </div>
        ${recentHtml}
      </section>
    </div>`;
}

// ============ 一括撮影（画像の選択と認識） ============

// 選んだ写真と認識結果は、画面を更新しても消えないように sessionStorage に保存
const cap = JSON.parse(sessionStorage.getItem('capture') || 'null') || { photos: [], current: 0, review: null };
function saveCap() {
  sessionStorage.setItem('capture', JSON.stringify(cap));
}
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
  const rec = engine?.recognition || { ok: false };
  const busy = photos.some((p) => p.state === 'recognizing' || p.state === 'uploading');
  const recognizedCount = photos.filter((p) => p.state === 'done').length;

  let viewer;
  if (!cur) {
    viewer = `<div class="viewer-empty"><img src="/img/mon-camera-big.png" alt=""><p>食材やラベルの写真を選んでね<br><small>ここにドラッグ＆ドロップもできます</small></p></div>`;
  } else if (cur.state === 'uploading') {
    viewer = `<div class="viewer-empty" role="status"><img src="/img/mon-camera-big.png" alt="" class="bobbing"><p>アップロード中…</p></div>`;
  } else {
    const boxes = (cur.candidates || []).filter((c) => c.box).map((c) => {
      const b = c.box;
      return `<div class="det-box ${c.status === 'auto' ? '' : 'check'}" style="left:${b.x * 100}%;top:${b.y * 100}%;width:${Math.max(b.w * 100, 4)}%;height:${Math.max(b.h * 100, 3)}%"><span class="det-label">${esc(c.name || (c.barcode ? 'バーコード' : '日付'))}${c.barcode ? ' ' + esc(c.barcode) : ''}</span></div>`;
    }).join('');
    viewer = `<div class="photo-wrap"><img src="${esc(cur.url)}" alt="選んだ写真 ${cap.current + 1}枚目">${boxes}</div>`;
  }

  const stateText = { uploading: 'アップ中…', ready: '未読み取り', recognizing: '読み取り中…', done: '読み取り済み', error: '失敗' };
  const thumbs = photos.map((p, i) => `
    <div style="position:relative;flex:none">
      <button class="thumb" data-action="cap-select" data-i="${i}" aria-pressed="${i === cap.current}" aria-label="${i + 1}枚目を表示（${stateText[p.state] || ''}）">
        ${p.url ? `<img src="${esc(p.url)}" alt="">` : ''}<span class="thumb-state">${stateText[p.state] || ''}${p.state === 'done' ? ` ${p.candidates.length}件` : ''}</span>
      </button>
      <button class="thumb-del" data-action="cap-remove" data-i="${i}" aria-label="${i + 1}枚目の写真を削除">${ICON.close}</button>
    </div>`).join('');

  let status = '';
  if (!rec.ok) status = `<div class="error-box" role="alert" style="margin-top:10px"><img src="/img/mon-yellow.png" alt=""><div>画像認識は使えません：${esc(rec.reason)}<br><small>手入力での登録はできます。</small></div></div>`;
  else if (cur?.state === 'error') status = `<div class="error-box" role="alert" style="margin-top:10px"><img src="/img/mon-red.png" alt=""><div>${esc(cur.error)}</div></div>`;
  else if (cur?.state === 'done' && cur.candidates.length === 0) status = `<div class="error-box" role="status" style="margin-top:10px;background:#fff2dc;color:#8a4a00"><img src="/img/mon-yellow.png" alt=""><div>この写真からは食材名・バーコード・日付を見つけられませんでした。<br><small>ラベルが大きく写るように撮った写真を使うか、手入力してください。</small></div></div>`;

  $main.innerHTML = `
    <div class="back-row">
      <a class="back-btn" href="#/home">${ICON.back.replace('<svg', '<svg width="18" height="18" style="fill:none;stroke:currentColor;stroke-width:3"')}戻る</a>
      <h1 class="page-title"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" style="fill:none;stroke:var(--teal);stroke-width:2.2"><path d="M4 8.5h3l1.8-2.5h6.4L17 8.5h3v11H4z"/><circle cx="12" cy="13.5" r="3.4"/></svg>一括登録${ICON.spark}</h1>
    </div>
    <div class="speech purple"><img src="/img/mon-camera-big.png" alt=""><p>まとめて選ぶとラクだよ！</p></div>
    <div class="capture-cols">
      <div>
        <div class="viewer" id="viewer" aria-live="polite">
          <span class="corner c1"></span><span class="corner c2"></span><span class="corner c3"></span><span class="corner c4"></span>
          ${viewer}
          <div class="viewer-note">${ICON.barcode}バーコードと期限ラベルを<mark>${rec.ok ? 'このMacで自動' : '手入力'}</mark>で読み取ります</div>
        </div>
        ${status}
      </div>
      <div>
        <div class="section-head" style="margin-top:14px">
          <h2 class="section-title" style="font-size:19px">${ICON.gallery.replace('<svg', '<svg width="30" height="30" style="fill:none;stroke:var(--teal);stroke-width:2"')}選んだ写真（${photos.length}枚）</h2>
        </div>
        ${photos.length ? `<div class="thumbs">${thumbs}</div>` : '<p class="lead">まだ写真がありません。</p>'}
        <input type="file" id="file-input" accept="image/*" multiple hidden>
        <div class="capture-controls">
          <button class="tool-btn" data-action="cap-pick">${ICON.gallery}写真を選ぶ</button>
          <button class="tool-btn" data-action="manual-add">${ICON.pencil}手入力</button>
          <button class="shutter" data-action="cap-pick" aria-label="写真を選ぶ（カメラ撮影は未対応のため画像ファイルを選びます）">${ICON.camera}</button>
          <button class="tool-btn extra" data-action="cap-clear" ${photos.length ? '' : 'disabled'}>${ICON.trash}全部消す</button>
        </div>
        <div class="bottom-actions">
          <button class="btn btn-primary" data-action="cap-recognize" ${!photos.length || busy || !rec.ok ? 'disabled' : ''}>${busy ? '<span class="spinner"></span>読み取り中…' : 'まとめて読み取る'}</button>
          <button class="btn btn-outline-purple" data-action="cap-review" ${recognizedCount || cap.review?.length ? '' : 'disabled'}>認識結果を見る${ICON.chev}</button>
        </div>
        <p class="fixed-note" style="margin-top:10px">※ カメラの起動・撮影には対応していません。スマホで撮った写真などの画像ファイルを選んでください。写真はこのMacの中だけで処理され、外部には送信しません。</p>
      </div>
    </div>`;

  const input = document.getElementById('file-input');
  input.addEventListener('change', () => { addFiles([...input.files]); input.value = ''; });
  const v = document.getElementById('viewer');
  v.addEventListener('dragover', (e) => { e.preventDefault(); v.classList.add('dragover'); });
  v.addEventListener('dragleave', () => v.classList.remove('dragover'));
  v.addEventListener('drop', (e) => { e.preventDefault(); v.classList.remove('dragover'); addFiles([...e.dataTransfer.files]); });
}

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
      const r = await api('POST', '/api/uploads', f.type ? f : new File([f], f.name, { type: 'image/heic' }), true);
      Object.assign(p, { id: r.id, url: r.url, state: 'ready' });
    } catch (e) {
      cap.photos.splice(cap.photos.indexOf(p), 1);
      toast(`${f.name}：${e.message}`, true);
    }
    saveCap();
    if (location.hash.startsWith('#/capture')) drawCapture();
  }
}

actions['cap-pick'] = () => document.getElementById('file-input').click();
actions['cap-select'] = (el) => { cap.current = Number(el.dataset.i); saveCap(); drawCapture(); };
actions['cap-remove'] = async (el) => {
  const i = Number(el.dataset.i);
  const p = cap.photos[i];
  if (!p) return;
  if (p.id) await api('DELETE', `/api/uploads/${p.id}`).catch(() => {});
  cap.photos.splice(i, 1);
  if (cap.review) cap.review = cap.review.filter((r) => r.photo !== p.id || r.source === 'manual');
  saveCap();
  drawCapture();
  toast('写真を削除しました');
};
actions['cap-clear'] = async () => {
  if (!(await confirmBox('選んだ写真をすべて削除しますか？', '認識結果の確認中の内容も消えます（登録済みの食材は消えません）。', '全部消す'))) return;
  await Promise.all(cap.photos.filter((p) => p.id).map((p) => api('DELETE', `/api/uploads/${p.id}`).catch(() => {})));
  cap.photos = [];
  cap.review = null;
  saveCap();
  drawCapture();
};

actions['cap-recognize'] = async () => {
  const targets = cap.photos.filter((p) => p.id && p.state !== 'done');
  const list = targets.length ? targets : cap.photos.filter((p) => p.id); // 全部済みなら読み直し
  for (const p of list) p.state = 'recognizing';
  drawCapture();
  for (const p of list) {
    try {
      const r = await api('POST', `/api/uploads/${p.id}/recognize`);
      Object.assign(p, { state: 'done', candidates: r.candidates, raw: r.raw, error: null });
    } catch (e) {
      Object.assign(p, { state: 'error', error: `読み取りに失敗しました：${e.message}`, candidates: [] });
      if (e.status === 501) engine = null;
    }
    saveCap();
    if (location.hash.startsWith('#/capture')) drawCapture();
  }
  buildReview();
  const n = cap.review.length;
  toast(n ? `${n}件の候補が見つかりました` : '食材を見つけられませんでした', !n);
  if (n) location.hash = '#/review';
};

/** 認識結果 → 確認用リスト（手入力の行は残す） */
function buildReview() {
  const manual = (cap.review || []).filter((r) => r.source === 'manual');
  const fromPhotos = [];
  cap.photos.forEach((p, pi) => {
    (p.candidates || []).forEach((c, ci) => {
      fromPhotos.push({
        key: `${p.id}-${ci}`, source: 'photo', photo: p.id, photoUrl: p.url, photoIndex: pi,
        name: c.name, barcode: c.barcode, expiryType: c.expiryType, expiryDate: c.expiryDate, storage: c.storage,
        quantity: '', location: '', status: c.status, warnings: c.warnings, nameSource: c.nameSource,
        nameEvidence: c.nameEvidence, dateEvidence: c.dateEvidence, dateSource: c.dateSource, productImage: c.productImage || '',
      });
    });
  });
  cap.review = [...fromPhotos, ...manual];
  saveCap();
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

function drawReview(errors = {}) {
  const rows = cap.review;
  const rawPhotos = cap.photos.filter((p) => p.state === 'done' && p.raw);
  const list = rows.map((r, i) => {
    const img = catalogImage(r.name);
    const chip = r.source === 'manual'
      ? '<span class="status-chip manual">手入力</span>'
      : r.status === 'auto'
        ? `<span class="status-chip auto">${ICON.check}自動認識</span>`
        : `<span class="status-chip check">${ICON.warn}要確認</span>`;
    const past = r.expiryDate && r.expiryDate < TODAY;
    const warns = (r.warnings || []).filter((w) => !(w.startsWith('日付が過去') && !past) && !(w.startsWith('期限の日付が見つかりません') && r.expiryDate));
    if (past && !warns.some((w) => w.startsWith('日付が過去'))) warns.push('日付が過去です。正しい期限か確認してください');
    const err = errors[i];
    const ev = [
      r.nameEvidence && r.nameSource === 'text' ? `名前の根拠：「${r.nameEvidence}」` : r.nameEvidence,
      r.dateEvidence ? `日付の根拠：「${r.dateEvidence}」` : '',
      r.source === 'photo' ? `写真${r.photoIndex + 1}枚目より` : '',
    ].filter(Boolean).join(' ／ ');
    return `
    <article class="card cand ${r.status === 'check' && r.source !== 'manual' ? 'check' : ''} ${err ? 'has-error' : ''}" aria-label="${i + 1}件目 ${esc(r.name || '名前未入力')}">
      ${r.productImage ? `<img class="cand-img product-img" src="${esc(r.productImage)}" alt="商品画像" referrerpolicy="no-referrer">` : img ? `<img class="cand-img" src="/img/${esc(img)}" alt="">` : r.photoUrl ? `<img class="cand-img photo" src="${esc(r.photoUrl)}" alt="元の写真">` : '<img class="cand-img" src="/img/food-generic.png" alt="">'}
      <div>
        <div class="cand-top">${chip}${r.barcode ? `<span class="evidence" style="margin:0">${ICON.barcode} バーコード：${esc(r.barcode)}</span>` : ''}</div>
        <div class="field-grid">
          <label class="field wide"><span>食材名</span>
            <input class="input name" list="food-names" data-k="name" data-i="${i}" value="${esc(r.name)}" maxlength="40" placeholder="例：牛乳" ${err?.field === 'name' ? 'aria-invalid="true"' : ''} required></label>
          <label class="field"><span>期限の種類</span>
            <select class="select" data-k="expiryType" data-i="${i}">
              <option value="best" ${r.expiryType === 'best' ? 'selected' : ''}>賞味期限</option>
              <option value="consume" ${r.expiryType === 'consume' ? 'selected' : ''}>消費期限</option></select></label>
          <label class="field"><span>期限の日付</span>
            <input class="input" type="date" data-k="expiryDate" data-i="${i}" value="${esc(r.expiryDate)}" ${err?.field === 'expiryDate' || past ? 'aria-invalid="true"' : ''} required></label>
          <label class="field"><span>保存場所</span>
            <select class="select" data-k="storage" data-i="${i}">
              ${['fridge', 'freezer', 'pantry'].map((s) => `<option value="${s}" ${r.storage === s ? 'selected' : ''}>${STORAGE_LABEL[s]}</option>`).join('')}</select></label>
          <label class="field"><span>数量（任意）</span>
            <input class="input" data-k="quantity" data-i="${i}" value="${esc(r.quantity)}" maxlength="30" placeholder="例：1本"></label>
        </div>
        ${ev ? `<p class="evidence">${esc(ev)}</p>` : ''}
        ${warns.length || err ? `<ul class="warn-list">${err ? `<li class="err">${ICON.warn}${esc(err.message)}</li>` : ''}${warns.map((w) => `<li class="${w.startsWith('日付が過去') ? 'err' : ''}">${ICON.warn}${esc(w)}</li>`).join('')}</ul>` : ''}
      </div>
      <button class="btn btn-sm btn-danger-outline cand-remove" data-action="rev-remove" data-i="${i}">${ICON.trash}この行を外す</button>
    </article>`;
  }).join('');

  $main.innerHTML = `
    <div class="page-title-row">
      <a class="icon-back" href="#/capture" aria-label="一括登録に戻る">${ICON.back}</a>
      <h1 class="page-title">認識結果の確認${ICON.spark}</h1>
      <span class="count-pill">${rows.length}件</span>
    </div>
    <p class="lead">選んだ写真から、以下の食材を見つけました。内容を確認・修正して、登録しましょう。</p>
    <div class="speech"><img src="/img/mon-camera-big.png" alt=""><p>間違っていたら直してね！</p></div>
    <datalist id="food-names">${(catalog || []).map((c) => `<option value="${esc(c.name)}">`).join('')}</datalist>
    ${rows.length ? `<div class="cand-list">${list}</div>` : `<div class="card empty"><img src="/img/mon-yellow.png" alt=""><p>確認する食材がありません。<br>写真を読み取るか、手入力で追加してください。</p></div>`}
    <button class="btn btn-outline btn-block" data-action="rev-add" style="margin-top:4px">${ICON.pencil}食材を手入力で追加</button>
    ${rawPhotos.length ? `<details class="raw-text" style="margin-top:12px"><summary>写真から読み取った文字をすべて見る（${rawPhotos.length}枚）</summary>
      ${rawPhotos.map((p) => `<pre>【写真${cap.photos.indexOf(p) + 1}】${p.raw.barcodes.length ? `\nバーコード：${esc(p.raw.barcodes.join('、'))}` : ''}\n${esc(p.raw.texts.join(' / ') || '（文字は見つかりませんでした）')}${p.raw.labels.length ? `\n画像分類：${esc(p.raw.labels.map((l) => `${l.label} ${Math.round(l.confidence * 100)}%`).join('、'))}` : ''}</pre>`).join('')}
      <p class="fixed-note">※ 商品名はバーコードだけでは分かりません（商品データベースを使っていないため）。一度登録したバーコードは名前を覚えて、次回から自動で入ります。</p></details>` : ''}
    <div class="card review-footer">
      <img src="/img/mon-purple.png" alt="">
      <span class="cnt">登録する食材 <b>${rows.length}</b>品</span>
      <button class="btn btn-primary" data-action="rev-submit" ${rows.length ? '' : 'disabled'}>登録する${ICON.chev}</button>
    </div>`;

  $main.querySelectorAll('[data-k]').forEach((el) => {
    el.addEventListener('change', () => {
      const r = cap.review[Number(el.dataset.i)];
      r[el.dataset.k] = el.value;
      if (el.dataset.k === 'name') {
        const f = catalog.find((c) => c.name === el.value.trim());
        if (f && r.source === 'manual' && !r.touchedStorage) r.storage = f.storage;
      }
      if (el.dataset.k === 'storage') r.touchedStorage = true;
      saveCap();
      if (el.dataset.k === 'name' || el.dataset.k === 'expiryDate') {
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
  saveCap();
  drawReview();
  const inputs = $main.querySelectorAll('input.name');
  inputs[inputs.length - 1]?.focus();
};
actions['rev-remove'] = (el) => {
  cap.review.splice(Number(el.dataset.i), 1);
  saveCap();
  drawReview();
};
actions['rev-submit'] = async (el) => {
  const rows = cap.review;
  // 画面側でも先にチェック（最終的な検証はサーバーで行う）
  const errors = {};
  rows.forEach((r, i) => {
    if (!r.name.trim()) errors[i] = { field: 'name', message: '食材名を入力してください' };
    else if (!r.expiryDate) errors[i] = { field: 'expiryDate', message: '期限の日付を入力してください' };
  });
  if (Object.keys(errors).length) {
    drawReview(errors);
    toast(`${Object.keys(errors).length}件に入力もれがあります`, true);
    $main.querySelector('[aria-invalid="true"]')?.focus();
    return;
  }
  const past = rows.filter((r) => r.expiryDate < TODAY).length;
  if (past && !(await confirmBox(`期限が過去の食材が${past}件あります`, '日付が正しいか確認しましたか？このまま登録すると「期限切れ」として表示されます。', 'このまま登録'))) return;
  el.disabled = true;
  el.innerHTML = '<span class="spinner"></span>登録中…';
  try {
    const items = rows.map((r) => ({ name: r.name, quantity: r.quantity, storage: r.storage, location: r.location, expiryType: r.expiryType, expiryDate: r.expiryDate, barcode: r.barcode, note: '', photo: r.photo || '' }));
    const created = await api('POST', '/api/items/bulk', { items });
    cap.photos = [];
    cap.review = null;
    saveCap();
    toast(`${created.length}品を登録しました！`);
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

async function drawStock(alive = () => true) {
  const st = stockState;
  const isActive = st.view === 'active';
  const q = new URLSearchParams({ status: isActive ? 'active' : 'finished', sort: isActive ? st.sort : 'finished' });
  if (st.q) q.set('q', st.q);
  if (st.due && isActive) q.set('due', st.due);
  const [all, list, s] = await Promise.all([
    api('GET', '/api/items?status=active' + (st.q ? '&q=' + encodeURIComponent(st.q) : '') + (st.due ? '&due=' + st.due : '')),
    api('GET', '/api/items?' + q + (st.storage && isActive ? '&storage=' + st.storage : '')),
    api('GET', '/api/settings'),
  ]);
  if (!alive()) return;
  const counts = { fridge: 0, freezer: 0, pantry: 0 };
  all.forEach((i) => counts[i.storage]++);
  for (const id of [...st.selected]) if (!list.some((i) => i.id === id)) st.selected.delete(id);

  const focusSearch = document.activeElement?.id === 'stock-q';
  const caret = focusSearch ? document.activeElement.selectionStart : null;

  const tabMon = { fridge: 'mon-camera.png', freezer: 'mon-purple.png', pantry: 'mon-yellow.png' };
  const tabIcon = { fridge: ICON.fridge, freezer: ICON.snow, pantry: ICON.box };
  const tabs = ['fridge', 'freezer', 'pantry'].map((k) => `
    <button role="tab" class="storage-tab ${k}" aria-selected="${st.storage === k}" data-action="stock-storage" data-v="${k}">
      <img class="tab-mon" src="/img/${tabMon[k]}" alt="" style="${k === 'fridge' ? 'width:96px' : k === 'freezer' ? 'width:60px' : 'width:54px'}">
      ${tabIcon[k]}${STORAGE_LABEL[k]}<span class="num">${counts[k]}品</span></button>`).join('');

  const label = !isActive ? '使い切り・廃棄した食材' : st.storage ? `${{ fridge: '冷蔵庫', freezer: '冷凍庫', pantry: '常温' }[st.storage]}の食材` : 'すべての食材';
  const rows = list.map((it) => {
    const m = monster(it);
    const sel = st.selected.has(it.id);
    const finished = !isActive;
    return `<button class="item-row ${st.selecting ? 'selecting' : ''} ${sel ? 'selected' : ''}" data-action="${st.selecting ? 'stock-toggle' : 'open-item'}" data-id="${it.id}"
        ${st.selecting ? `role="checkbox" aria-checked="${sel}"` : ''} aria-label="${esc(it.name)}、${finished ? (it.status === 'used' ? '使い切り済み' : '廃棄済み') : esc(badgeText(it))}、${EXPIRY_LABEL[it.expiryType]} ${md(it.expiryDate)}">
      ${st.selecting ? `<span class="check-box">${sel ? ICON.check : ''}</span>` : ''}
      ${foodImg(it, 'food')}
      <span class="item-meta"><h3>${esc(it.name)}</h3>
        ${it.quantity ? `<span>${esc(it.quantity)}</span>` : ''}
        <span class="loc-chip ${it.storage}">${STORAGE_LABEL[it.storage]}${it.location ? `（${esc(it.location)}）` : ''}</span></span>
      <span class="item-due">
        ${finished
          ? `<span class="badge u-${it.status}">${it.status === 'used' ? '使い切り' : '廃棄'}</span><span>${fmtTime(it.finishedAt)}</span>`
          : `<span class="due-top"><img src="/img/${m.img}" alt=""><span class="badge u-${it.urgency}">${esc(badgeText(it))}</span></span>
             <span>${EXPIRY_LABEL[it.expiryType]}：<br><span class="date">${relLabel(it)}（${md(it.expiryDate)}）</span></span>`}
      </span>
      ${st.selecting ? '' : ICON.chev}
    </button>`;
  }).join('');

  const emptyMsg = st.q || st.due
    ? `条件に合う食材はありません。<br><button class="btn btn-sm btn-soft" data-action="stock-clear" style="margin-top:8px">条件をクリア</button>`
    : isActive ? 'この場所に食材はありません。' : 'まだ使い切り・廃棄の記録はありません。';

  $main.innerHTML = `
    <div class="today-hero stock-hero" style="min-height:auto;padding-right:110px">
      <h1 class="page-title"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICON.list.replace(/<\/?svg[^>]*>/g, '')}</svg>在庫一覧${ICON.spark}</h1>
      <p class="lead">登録している食材の在庫と期限を確認できます</p>
      <img class="chef" src="/img/mon-chef-small.png" alt="">
    </div>
    <div class="search">${ICON.search}<label class="sr-only" for="stock-q">食材名で検索</label>
      <input id="stock-q" type="search" placeholder="食材名で検索（例：たまご、牛乳）" value="${esc(st.q)}" autocomplete="off"></div>
    <div class="chips" role="group" aria-label="絞り込みと並び替え">
      <button class="chip brown" data-action="stock-due" data-v="expired" aria-pressed="${st.due === 'expired'}">期限切れ</button>
      <button class="chip red" data-action="stock-due" data-v="today" aria-pressed="${st.due === 'today'}">今日まで</button>
      <button class="chip yellow" data-action="stock-due" data-v="soon" aria-pressed="${st.due === 'soon'}">${s.soonDays}日以内</button>
      <span class="chip-sep"></span>
      <button class="chip gray" data-action="stock-storage" data-v="" aria-pressed="${!st.storage}">すべての場所</button>
      <label class="sr-only" for="stock-sort">並び替え</label>
      <select id="stock-sort" class="select sort-select" ${isActive ? '' : 'disabled'}>
        <option value="expiry" ${st.sort === 'expiry' ? 'selected' : ''}>期限が近い順</option>
        <option value="expiryDesc" ${st.sort === 'expiryDesc' ? 'selected' : ''}>期限が遠い順</option>
        <option value="created" ${st.sort === 'created' ? 'selected' : ''}>登録が新しい順</option>
        <option value="name" ${st.sort === 'name' ? 'selected' : ''}>名前順</option>
      </select>
    </div>
    <p class="fixed-note" style="margin:0 4px">${st.due ? `「${{ expired: '期限切れ', today: '今日まで（期限切れを含む）', soon: `${s.soonDays}日以内（期限切れを含む）` }[st.due]}」で絞り込み中・` : ''}${st.q ? `「${esc(st.q)}」で検索中・` : ''}${list.length}件</p>
    ${isActive ? `<div class="storage-tabs" role="tablist" aria-label="保存場所">${tabs}</div>` : ''}
    <section class="stock-panel ${isActive && st.storage ? '' : 'all'}" ${!isActive ? 'style="margin-top:14px"' : ''}>
      <div class="panel-head">
        <h2>${label}（${list.length}品）</h2>
        <div class="view-switch" role="group" aria-label="表示する食材">
          <button data-action="stock-view" data-v="active" aria-pressed="${isActive}">在庫</button>
          <button data-action="stock-view" data-v="finished" aria-pressed="${!isActive}">記録</button>
        </div>
        ${isActive && list.length ? `<button class="link-pill" data-action="stock-selecting" aria-pressed="${st.selecting}">${st.selecting ? 'やめる' : `${ICON.check.replace('<svg', '<svg width="16" height="16" style="fill:none;stroke:currentColor;stroke-width:2.6"')}まとめて管理`}</button>` : ''}
      </div>
      ${list.length ? `<div class="stock-list">${rows}</div>` : `<div class="empty"><img src="/img/mon-green.png" alt=""><p>${emptyMsg}</p></div>`}
      ${st.selecting ? `<div class="select-bar" role="region" aria-label="まとめて管理">
        <span class="n">${st.selected.size}品を選択中</span>
        <button class="btn btn-sm btn-soft" data-action="stock-all">${st.selected.size === list.length ? '全解除' : '全選択'}</button>
        <button class="btn btn-sm btn-primary" data-action="stock-bulk" data-v="used" ${st.selected.size ? '' : 'disabled'}>使い切った</button>
        <button class="btn btn-sm btn-danger-outline" data-action="stock-bulk" data-v="discarded" ${st.selected.size ? '' : 'disabled'}>廃棄</button>
        <label class="sr-only" for="bulk-move">保存場所を移動</label>
        <select id="bulk-move" class="select" style="width:auto;min-height:36px;font-size:14px" ${st.selected.size ? '' : 'disabled'}>
          <option value="">場所を移動…</option><option value="fridge">冷蔵へ</option><option value="freezer">冷凍へ</option><option value="pantry">常温へ</option></select>
      </div>` : ''}
    </section>
    ${isActive && !st.selecting ? `<a class="fab" href="#/capture">${ICON.camera}撮影して<br>登録</a>` : ''}
    <div style="margin-top:14px;text-align:center"><button class="btn btn-outline" data-action="manual-add">${ICON.pencil}手入力で1品登録</button></div>`;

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

  const missionHtml = mi.total
    ? `<div class="mission-items">${mi.items.map((it) => {
        const done = it.status === 'used';
        return `<button class="m-item ${done ? 'done' : ''}" data-action="open-item" data-id="${it.id}" style="border:0;cursor:pointer" aria-label="${esc(it.name)} ${done ? 'クリア済み' : esc(badgeText(it))}">
          ${done ? '<span class="stamp">クリア！</span>' : ''}${foodImg(it, '')}<b>${esc(it.name)}</b>
          <span class="badge u-${done ? 'used' : it.urgency}">${done ? '使い切り' : esc(badgeText(it))}</span></button>`;
      }).join('')}</div>
      <div class="mission-progress"><span>達成</span><div class="progress" role="progressbar" aria-label="ミッション達成率" aria-valuemin="0" aria-valuemax="${mi.total}" aria-valuenow="${mi.done}"><div style="width:${pct}%"></div></div><span>${mi.done} / ${mi.total}</span></div>`
    : `<div class="empty" style="padding:10px"><p>今日〜明日が期限の食材はありません。ミッションはお休み！</p></div>`;

  const dueCard = (it) => {
    const m = monster(it);
    const tips = { today: '今日中に使おう！', tomorrow: '明日まで！早めに使ってね', expired: '期限切れ。食べられるか確かめて、ダメなら廃棄してね' };
    return `<article class="card due-card ${it.urgency}">
      <div class="due-main">
        <button class="due-img" data-action="open-item" data-id="${it.id}" aria-label="${esc(it.name)}の詳細">${foodImg(it)}</button>
        <div><span class="badge u-${it.urgency}">${esc(badgeText(it))}</span><h3>${esc(it.name)}</h3>
          <span class="date">${EXPIRY_LABEL[it.expiryType]}：${relLabel(it)}（${md(it.expiryDate)}）</span></div>
      </div>
      <span class="tip"><img src="/img/${m.img}" alt=""><span class="bubble ${m.cls}">${esc(tips[it.urgency] || m.tip)}</span></span>
      <div class="acts">
        <button class="btn btn-sm btn-primary" data-action="item-finish" data-id="${it.id}" data-v="used">使い切った</button>
        <button class="btn btn-sm btn-danger-outline" data-action="item-finish" data-id="${it.id}" data-v="discarded">廃棄</button>
      </div></article>`;
  };
  const section = (id, icon, title, items, more, empty) => `
    <section aria-labelledby="${id}">
      <div class="section-head"><h2 class="section-title" id="${id}"><span class="ico">${icon}</span>${title}${ICON.spark}</h2>${more}</div>
      ${items.length ? `<div class="due-grid">${items.map(dueCard).join('')}</div>` : `<p class="lead">${empty}</p>`}
    </section>`;

  const recipeHtml = s.recipes.map((r) => `
    <article class="card recipe">
      <span class="time">約${r.minutes}分</span>
      <img class="dish" src="/img/${esc(r.image)}" alt="">
      <h3>${esc(r.name)}</h3>
      <div class="ing" aria-label="使う食材">${r.ingredients.map((g) => g.inStock
        ? `<span class="have ${['expired', 'today', 'tomorrow'].includes(g.urgency) ? 'urgent' : ''}" title="在庫あり（${md(g.expiryDate)}まで）">${esc(g.name)}</span>`
        : `<span class="missing" title="在庫なし">${esc(g.name)}<span class="sr-only">（在庫なし）</span></span>`).join('<span aria-hidden="true" style="padding:0;font-weight:800">＋</span>')}</div>
      <p class="fixed-note" style="margin:0">在庫 ${r.have}/${r.ingredients.length}${r.urgentUse ? `・期限間近 ${r.urgentUse}品を使える` : ''}</p>
      <div class="tip"><img src="/img/${esc(r.monster)}" alt=""><p>${esc(r.comment)}</p></div>
    </article>`).join('');

  const w = s.week;
  const finished = w.used + w.discarded;
  const rate = finished ? Math.round((w.used / finished) * 100) : 0;

  $main.innerHTML = `
    <div class="today-hero">
      <h1 class="page-title"><span class="ico">${ICON.fork}</span>今日使うべき${ICON.spark}</h1>
      <p class="lead">期限が近い食材から、<br>今日のうちに使い切りましょう！</p>
      <img class="chef" src="/img/mon-chef.png" alt="">
    </div>
    <section class="mission" aria-labelledby="h-mission">
      <h2 id="h-mission">${ICON.target}今日の使い切りミッション</h2>
      <p class="fixed-note" style="margin:2px 0 0">期限が今日・明日の食材を使い切ろう！「使い切った」にするとクリアになります。</p>
      ${missionHtml}
    </section>
    ${s.expired.length ? section('h-exp', ICON.warn.replace('width="16" height="16"', 'width="34" height="34"'), `期限切れ（${s.expired.length}品）`, s.expired, '<a class="link-pill" href="#/stock?storage=all&due=expired">一覧で見る' + ICON.chev + '</a>', '') : ''}
    ${section('h-today', ICON.clock, '今日中に使いたい', s.dueToday, '<a class="link-pill" href="#/stock?storage=all&due=today">すべて見る' + ICON.chev + '</a>', '今日が期限の食材はありません。')}
    ${section('h-tmr', ICON.calendarRed, '明日まで', s.dueTomorrow, '', '明日が期限の食材はありません。')}
    <section aria-labelledby="h-recipe">
      <div class="section-head"><h2 class="section-title" id="h-recipe"><span class="ico">${ICON.hat}</span>おすすめレシピ${ICON.spark}</h2></div>
      <p class="section-sub">今使いたい食材でつくれる、かんたんレシピ♪ <span class="fixed-note">（アプリに入っている固定レシピ${s.recipes.length}品を、在庫と照らし合わせて並べています。<span style="background:var(--red);color:#fff;border-radius:999px;padding:0 6px">赤</span>＝期限間近の在庫、<s>灰色</s>＝在庫なし）</span></p>
      <div class="recipes">${recipeHtml}</div>
    </section>
    <div class="eco">
      <div class="eco-card"><h3 style="display:flex;align-items:center;gap:6px">${ICON.recycle}フードロス削減</h3><p>食材を使い切って、ムダをへらそう！</p><img src="/img/mon-earth.png" alt=""></div>
      <div class="card week-card">
        <h3>今週の使い切り率</h3><span class="pct">${finished ? rate + '%' : '—'}</span>
        <div class="progress" role="progressbar" aria-label="今週の使い切り率" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${rate}"><div style="width:${rate}%"></div></div>
        <small>${finished ? `使い切った食材：${w.used}品 ／ 使い切り＋廃棄：${finished}品` : '今週（7日間）の使い切り・廃棄の記録はまだありません'}</small>
      </div>
    </div>`;
}

actions['item-finish'] = async (el) => {
  const id = Number(el.dataset.id);
  const action = el.dataset.v;
  if (action === 'discarded' && !(await confirmBox('この食材を廃棄しますか？', '廃棄の記録が残ります。間違えた場合は在庫一覧の「記録」から戻せます。', '廃棄する', true))) return;
  try {
    const [it] = await api('POST', '/api/items/actions', { ids: [id], action });
    toast(action === 'used' ? `${it.name}を使い切りました！` : `${it.name}を廃棄しました`);
    // 公開版（Vercel）ではデータが一時的なことを常に表示
api('GET', '/api/status').then((st) => {
  if (!st.temporary) return;
  const b = document.createElement('p');
  b.className = 'temp-banner';
  b.setAttribute('role', 'note');
  b.textContent = 'お試し公開版です：データベース未接続のため、登録したデータはしばらくすると消えます。画像認識も使えません（手入力で登録できます）。';
  document.querySelector('.site-header').after(b);
}).catch(() => {});

route();
  } catch (e) { toast(e.message, true); }
};

// ============ 設定 ============

async function renderSettings(_p, alive) {
  const [s, st, hist] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/status'), api('GET', '/api/history?limit=30')]);
  if (!alive()) return;
  TODAY = st.today;
  const act = { used: ['使い切り', 'u-used'], discarded: ['廃棄', 'u-discarded'], restored: ['在庫に戻す', 'u-soon'] };
  $main.innerHTML = `
    <h1 class="page-title" style="margin:8px 0 12px">設定</h1>
    <form class="card settings-card" id="settings-form">
      <h2>期限注意の日数</h2>
      <p>期限まで何日以内の食材を「期限注意」として数えるかを決めます（ホームの件数・在庫の絞り込みに反映）。</p>
      <label class="field" style="max-width:220px;margin-top:8px"><span>日数（2〜14日）</span>
        <input class="input" type="number" name="soonDays" min="2" max="14" step="1" value="${s.soonDays}" required></label>
      <p class="form-error" id="settings-err" role="alert"></p>
      <button class="btn btn-primary" type="submit">保存する</button>
    </form>
    <section class="card settings-card">
      <h2>画像認識の状態</h2>
      ${st.recognition.ok
        ? '<p class="ok-text">使用可能（macOS の Vision フレームワーク）</p><p>文字（日本語・英語）・バーコード（JAN/EAN など）・写真の分類を、このMacの中だけで処理します。外部サービスへの送信や課金はありません。</p>'
        : `<p class="ng-text">使用できません</p><p>${esc(st.recognition.reason)}</p><p>手入力での登録は使えます。</p>`}
      <p>今日の日付（このMacの時計）：<strong>${esc(st.today)}</strong></p>
    </section>
    <section class="card settings-card">
      <h2>使い切り・廃棄の記録（最新30件）</h2>
      ${hist.length ? `<ul class="hist">${hist.map((h) => `<li><span class="badge ${act[h.action][1]}">${act[h.action][0]}</span>${esc(h.itemName)}<time>${fmtTime(h.at)}</time></li>`).join('')}</ul>` : '<p>まだ記録はありません。</p>'}
    </section>
    <section class="card settings-card">
      <h2>データの保存場所</h2>
      <p>バーコードを登録すると、ネットの商品データベース <a href="https://world.openfoodfacts.org" target="_blank" rel="noopener">Open Food Facts</a>（CC BY-SA）で商品名と画像を調べます。送るのはバーコードの数字だけです。日本の商品は登録されていないことも多く、その場合はアプリ内のイラストを表示します。</p>
      <p>食材・履歴はアプリフォルダの <code>data/app.db</code>（SQLite）に、選んだ写真は <code>data/uploads/</code> に保存されます。バックアップしたいときは <code>data</code> フォルダごとコピーしてください。</p>
    </section>`;
  document.getElementById('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = document.getElementById('settings-err');
    err.textContent = '';
    const v = Number(e.target.soonDays.value);
    try {
      await api('PUT', '/api/settings', { soonDays: v });
      toast('設定を保存しました');
    } catch (ex) { err.textContent = ex.message; }
  });
}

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
  return `
    <form id="item-form" novalidate>
      <div class="field-grid">
        <label class="field wide"><span>食材名（必須）</span><input class="input name" name="name" list="dlg-food-names" maxlength="40" value="${esc(it.name)}" required ${isNew ? 'autofocus' : ''}></label>
        <label class="field"><span>期限の種類</span><select class="select" name="expiryType">
          <option value="best" ${it.expiryType !== 'consume' ? 'selected' : ''}>賞味期限</option><option value="consume" ${it.expiryType === 'consume' ? 'selected' : ''}>消費期限</option></select></label>
        <label class="field"><span>期限の日付（必須）</span><input class="input" type="date" name="expiryDate" value="${esc(d)}" required></label>
        <div class="field wide" role="group" aria-label="日付をすばやく入力"><span>かんたん入力</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap">${[0, 1, 3, 7, 14, 30].map((n) => `<button type="button" class="chip gray" data-quick="${n}">${n === 0 ? '今日' : n === 1 ? '明日' : `${n}日後`}</button>`).join('')}</div></div>
        <label class="field"><span>保存場所</span><select class="select" name="storage">
          ${['fridge', 'freezer', 'pantry'].map((s) => `<option value="${s}" ${it.storage === s ? 'selected' : ''}>${STORAGE_LABEL[s]}</option>`).join('')}</select></label>
        <label class="field"><span>場所の詳細（任意）</span><input class="input" name="location" maxlength="30" value="${esc(it.location)}" placeholder="例：野菜室"></label>
        <label class="field"><span>数量（任意）</span><input class="input" name="quantity" maxlength="30" value="${esc(it.quantity)}" placeholder="例：1パック"></label>
        <div class="field"><label for="f-barcode"><span>バーコード（任意）</span></label>
          <div style="display:flex;gap:6px"><input class="input" id="f-barcode" name="barcode" maxlength="20" inputmode="numeric" value="${esc(it.barcode)}" placeholder="例：4901234567894">
          <button type="button" class="btn btn-sm btn-outline" data-lookup style="flex:none">商品を調べる</button></div></div>
        <div class="field wide" id="product-result" aria-live="polite"></div>
        <label class="field wide"><span>メモ（任意）</span><input class="input" name="note" maxlength="200" value="${esc(it.note)}"></label>
      </div>
      <p class="form-error" id="form-err" role="alert"></p>
    </form>`;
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
      if (p.error) out.innerHTML = `<p class="form-error">${esc(p.error)}</p>`;
      else if (!p.found) out.innerHTML = '<p class="fixed-note">商品データベースに登録がありませんでした（アプリ内のイラストを表示します）。</p>';
      else {
        out.innerHTML = `<div class="product-found">${p.imageUrl ? `<img src="${esc(p.imageUrl)}" alt="商品画像" referrerpolicy="no-referrer">` : ''}<div><b>${esc(p.name || '（商品名の登録なし）')}</b><p class="fixed-note">出典：Open Food Facts（CC BY-SA）。保存すると一覧にこの画像が表示されます。</p>
          ${p.name ? '<button type="button" class="btn btn-sm btn-soft" data-use-name>この名前を使う</button>' : ''}</div></div>`;
        out.querySelector('[data-use-name]')?.addEventListener('click', () => { f.name.value = p.name; f.name.focus(); });
      }
    } catch (e) { out.innerHTML = `<p class="form-error">${esc(e.message)}</p>`; }
    ev.target.disabled = false;
  });
  f.querySelectorAll('[data-quick]').forEach((b) => b.addEventListener('click', () => { f.expiryDate.value = addDays(TODAY, Number(b.dataset.quick)); }));
  return f;
}
function formData(f) {
  return { name: f.name.value, expiryType: f.expiryType.value, expiryDate: f.expiryDate.value, storage: f.storage.value, location: f.location.value, quantity: f.quantity.value, barcode: f.barcode.value, note: f.note.value };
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
  let it;
  try {
    [it] = await Promise.all([api('GET', `/api/items/${id}`), getCatalog()]);
  } catch (e) { return toast(e.message, true); }
  const active = it.status === 'active';
  const m = monster(it);
  openDialog(`<div class="sheet-inner">
    <div class="sheet-head">${foodImg(it, '')}<div><h2 id="dlg-title">${esc(it.name)}</h2>
      ${active ? `<span class="badge u-${it.urgency}">${esc(badgeText(it))}</span>` : `<span class="badge u-${it.status}">${it.status === 'used' ? '使い切り済み' : '廃棄済み'}</span>`}
      <p class="fixed-note" style="margin:4px 0 0">登録：${fmtTime(it.createdAt)}${it.finishedAt ? `・${it.status === 'used' ? '使い切り' : '廃棄'}：${fmtTime(it.finishedAt)}` : ''}</p></div>
      <button class="sheet-close" data-action="close-dialog" aria-label="閉じる">${ICON.close}</button></div>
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
    <div class="sheet-head"><img src="/img/mon-camera.png" alt=""><h2 id="dlg-title">手入力で登録</h2>
      <button class="sheet-close" data-action="close-dialog" aria-label="閉じる">${ICON.close}</button></div>
    <datalist id="dlg-food-names">${(catalog || []).map((c) => `<option value="${esc(c.name)}">`).join('')}</datalist>
    ${itemForm({ name: '', expiryType: 'best', storage: 'fridge', location: '', quantity: '', barcode: '', note: '' }, true)}
    <div class="sheet-actions"><button class="btn btn-soft" data-action="close-dialog">キャンセル</button><button class="btn btn-primary" id="dlg-create">登録する</button></div></div>`);
  $dialog.setAttribute('aria-labelledby', 'dlg-title');
  const f = bindItemForm();
  f.name.addEventListener('change', () => {
    const c = catalog?.find((x) => x.name === f.name.value.trim());
    if (c) { f.storage.value = c.storage; f.expiryType.value = c.expiryType; }
  });
  document.getElementById('dlg-create').onclick = async () => {
    const data = formData(f);
    const ce = clientCheck(data);
    if (ce) return showFormError(f, ce);
    try {
      const it = await api('POST', '/api/items', data);
      closeDialog();
      toast(`${it.name}を登録しました！`);
      // 公開版（Vercel）ではデータが一時的なことを常に表示
api('GET', '/api/status').then((st) => {
  if (!st.temporary) return;
  const b = document.createElement('p');
  b.className = 'temp-banner';
  b.setAttribute('role', 'note');
  b.textContent = 'お試し公開版です：データベース未接続のため、登録したデータはしばらくすると消えます。画像認識も使えません（手入力で登録できます）。';
  document.querySelector('.site-header').after(b);
}).catch(() => {});

route();
    } catch (e) { showFormError(f, e); }
  };
};

// 公開版（Vercel）ではデータが一時的なことを常に表示
api('GET', '/api/status').then((st) => {
  if (!st.temporary) return;
  const b = document.createElement('p');
  b.className = 'temp-banner';
  b.setAttribute('role', 'note');
  b.textContent = 'お試し公開版です：データベース未接続のため、登録したデータはしばらくすると消えます。画像認識も使えません（手入力で登録できます）。';
  document.querySelector('.site-header').after(b);
}).catch(() => {});

route();
