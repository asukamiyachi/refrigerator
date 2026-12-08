// ログイン（合言葉）とCSRF対策
// - 環境変数 APP_PASSWORD を設定すると、合言葉を知っている人だけがデータを見たり変えたりできる。
//   未設定なら今までどおり誰でも使える（既存の利用者を急に締め出さないため。本番では設定を推奨）。
// - ログイン状態は署名付きの Cookie（HttpOnly・SameSite=Lax・本番は Secure）に入れる。localStorage には保存しない。
// - 署名の鍵は SESSION_SECRET（無ければ APP_PASSWORD から作る）。合言葉か鍵を変えると全員ログアウトになる。
// - 書き込み（GET 以外）は Origin / Referer が自分のサイトのときだけ受け付ける（CSRF 対策）。
const crypto = require('node:crypto');

const COOKIE = 'mr_session';
const MAX_AGE = 30 * 24 * 3600; // 30日

function createAuth({ password = process.env.APP_PASSWORD || '', secret = process.env.SESSION_SECRET || '', secure = !!process.env.VERCEL, now = () => Date.now() } = {}) {
  const enabled = !!password;
  const key = crypto.createHash('sha256').update(`monster-reizouko:${secret || password}`).digest();
  const sign = (s) => crypto.createHmac('sha256', key).update(s).digest('base64url');
  const safeEq = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p.length === 2));

  /** 有効なログインCookieがあるか */
  const loggedIn = (req) => {
    if (!enabled) return true;
    const v = cookies(req)[COOKIE];
    if (!v) return false;
    const [exp, sig] = v.split('.');
    if (!/^\d+$/.test(exp || '') || !sig) return false;
    if (Number(exp) * 1000 < now()) return false;
    return safeEq(sig, sign(exp));
  };

  const cookieHeader = (value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

  /** 合言葉を確かめて Set-Cookie を返す（違えば null） */
  const login = (pass) => {
    if (!enabled) return null;
    if (typeof pass !== 'string' || !safeEq(crypto.createHash('sha256').update(pass).digest('hex'), crypto.createHash('sha256').update(password).digest('hex'))) return null;
    const exp = String(Math.floor(now() / 1000) + MAX_AGE);
    return cookieHeader(`${exp}.${sign(exp)}`, MAX_AGE);
  };
  const logoutCookie = () => cookieHeader('', 0);

  /** 書き込みのリクエストが自分のサイトから来たか（CSRF 対策） */
  const sameOrigin = (req) => {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const from = req.headers.origin || req.headers.referer;
    if (!from) return !enabled; // 合言葉なしの運用では、curl 等の Origin 無しも従来どおり許す
    try { return new URL(from).host === host; } catch { return false; }
  };

  // 合言葉の総当たりを遅くする（同じサーバーの中だけ。複数台では効果が弱いので、強い合言葉を使うこと）
  const fails = new Map();
  const tooMany = (ip) => {
    const f = fails.get(ip);
    return !!f && f.n >= 10 && now() - f.t < 10 * 60 * 1000;
  };
  const failed = (ip) => {
    const f = fails.get(ip);
    if (!f || now() - f.t > 10 * 60 * 1000) fails.set(ip, { n: 1, t: now() });
    else f.n++;
    if (fails.size > 5000) fails.clear();
  };
  const succeeded = (ip) => fails.delete(ip);

  return { enabled, loggedIn, login, logoutCookie, sameOrigin, tooMany, failed, succeeded };
}

module.exports = { createAuth, COOKIE };
