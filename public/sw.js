// もんすたーれいぞうこ Service Worker
// 画面の部品（HTML・CSS・JS・画像・フォント・読み取りライブラリ）を端末に保存して、2回目以降すぐ開けるようにする。
// データ（/api）は Service Worker では保存しない（利用者のデータを残さないため。表示用の保存は app.js が localStorage で行い、ログアウトで消す）。
const VERSION = 'v10';
const SHELL = `shell-${VERSION}`;
const ASSETS = `assets-${VERSION}`;
const PRECACHE = ['/', '/app.js', '/recognizer.js', '/scan-worker.js', '/ocr-worker.js', '/paddle-ocr.js', '/style.css', '/fonts/fonts.css', '/img/logo.png', '/img/mon-green.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keep = [SHELL, ASSETS]; // 旧版の data-* キャッシュ（APIの応答）はここで消える
    for (const k of await caches.keys()) if (!keep.includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

// 先にキャッシュを返し、裏で新しいものに入れ替える
async function staleWhileRevalidate(req, cacheName, event) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });
  const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
  if (hit) { event.waitUntil(net); return hit; }
  return (await net) || new Response('オフラインです', { status: 503 });
}
async function cacheFirst(req) {
  const cache = await caches.open(ASSETS);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // 商品画像など外部はブラウザに任せる
  if (url.pathname.startsWith('/uploads/')) return;
  if (url.pathname.startsWith('/api/')) return; // データはブラウザに任せる（保存しない）
  if (/^\/(vendor|img|fonts)\//.test(url.pathname)) return e.respondWith(cacheFirst(req));
  if (req.mode === 'navigate') return e.respondWith(staleWhileRevalidate(new Request('/'), SHELL, e));
  if (/\.(js|css)$/.test(url.pathname)) return e.respondWith(staleWhileRevalidate(req, SHELL, e));
});
