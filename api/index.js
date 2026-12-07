// Vercel 用の入口：/api/* と /uploads/* をここで受けて、src/server.js の処理に渡す
// 注意：Vercel のサーバーは使い捨てなので、/tmp に保存したデータはいずれ消えます（データベース未接続）
// Vercel のサーバーは UTC なので、期限の判定を日本時間にそろえる
process.env.TZ = 'Asia/Tokyo';
const path = require('node:path');
const { createApp } = require('../src/server');

const dataDir = path.join('/tmp', 'monster-data');
let app;
module.exports = (req, res) => {
  if (!app) app = createApp({ dbPath: path.join(dataDir, 'app.db'), dataDir });
  return app.handler(req, res);
};
