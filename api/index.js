// Vercel 用の入口：/api/* と /uploads/* をここで受けて、src/server.js の処理に渡す
// データは Turso に保存します（環境変数が無いときだけ /tmp に一時保存）
// Vercel のサーバーは UTC なので、期限の判定を日本時間にそろえる
process.env.TZ = 'Asia/Tokyo';
const path = require('node:path');
const { createApp } = require('../src/server');

const dataDir = path.join('/tmp', 'monster-data');
let appPromise;
module.exports = async (req, res) => {
  // TURSO_DATABASE_URL が設定されていれば Turso に保存（データが残る）。無ければ /tmp（一時的）
  if (!appPromise) {
    appPromise = createApp({
      dbPath: path.join(dataDir, 'app.db'), dataDir,
      dbUrl: process.env.TURSO_DATABASE_URL, dbAuthToken: process.env.TURSO_AUTH_TOKEN,
    }).catch((e) => { appPromise = null; throw e; });
  }
  const app = await appPromise;
  return app.handler(req, res);
};
