// 日付ユーティリティ
// 期限は「YYYY-MM-DD」の文字列で保存し、このMacのローカル日付で判定します。
// （toISOString() は UTC になるため、日本時間の 0〜9 時に日付がずれるので使いません）

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Date をローカル日付の 'YYYY-MM-DD' にする */
function toDateString(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 今日（ローカル）。テスト用に環境変数 APP_TODAY で固定できる */
function today() {
  if (process.env.APP_TODAY) return process.env.APP_TODAY;
  return toDateString(new Date());
}

/** 'YYYY-MM-DD' が実在する日付か */
function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/** 日付に n 日足す */
function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return toDateString(new Date(y, m - 1, d + n));
}

/** a から b まで何日か（b - a） */
function diffDays(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  // 正午同士で比べると夏時間などの影響を受けない
  return Math.round((new Date(y2, m2 - 1, d2, 12) - new Date(y1, m1 - 1, d1, 12)) / 86400000);
}

/** 現在時刻（ローカル）を 'YYYY-MM-DD HH:MM:SS' で。APP_TODAY があれば日付はそれに合わせる */
function nowString() {
  const d = new Date();
  return `${today()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

module.exports = { toDateString, today, isValidDate, addDays, diffDays, nowString };
