// Vercel 用の入口：/api/* と /uploads/* をここで受けて、src/server.js の処理に渡す
// Vercel のサーバーは UTC なので、期限の判定を日本時間にそろえる
process.env.TZ = 'Asia/Tokyo';
const path = require('node:path');
const { createApp } = require('../src/server');

// 保存先の決め方
// - TURSO_DATABASE_URL があれば Turso（正式運用。データが残る）
// - 無いとき：本番（VERCEL_ENV=production）は保存しないでエラーを返す（一時保存で「保存できた」と誤解させない）
//   お試し（プレビュー環境、または ALLOW_TEMPORARY_DB=1）だけ /tmp に一時保存する
const dataDir = path.join('/tmp', 'monster-data');
const hasDb = !!process.env.TURSO_DATABASE_URL;
const allowTemp = process.env.ALLOW_TEMPORARY_DB === '1' || process.env.VERCEL_ENV !== 'production';

let appPromise;
module.exports = async (req, res) => {
  if (!hasDb && !allowTemp) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ error: 'データベースに接続できないため、保存を止めています。管理者は Vercel の環境変数 TURSO_DATABASE_URL / TURSO_AUTH_TOKEN を確認してください（お試し運用なら ALLOW_TEMPORARY_DB=1）' }));
  }
  if (!appPromise) {
    appPromise = createApp({
      dbPath: path.join(dataDir, 'app.db'), dataDir,
      dbUrl: process.env.TURSO_DATABASE_URL, dbAuthToken: process.env.TURSO_AUTH_TOKEN,
    }).catch((e) => { appPromise = null; throw e; });
  }
  let app;
  try {
    app = await appPromise;
  } catch (e) {
    console.error('DB接続エラー', e && e.code);
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ error: 'データベースにつながりません。少し待ってからもう一度試してください' }));
  }
  return app.handler(req, res);
};
