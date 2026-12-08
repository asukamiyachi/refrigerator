// ブラウザでの通し試験（E2E）。手元のサーバーを一時的なDBで起動して、スマホの画面サイズで動かす。
// 実機・カメラ・実機のWASM性能は確かめられない（エミュレーション）。
const { defineConfig, devices } = require('@playwright/test');
const os = require('node:os');
const path = require('node:path');

const PORT = 3200;
const DATA_DIR = path.join(os.tmpdir(), `monster-e2e-${process.pid}-${Date.now()}`);

module.exports = defineConfig({
  testDir: 'e2e',
  timeout: 60000,
  retries: process.env.CI ? 1 : 0,
  workers: 1, // 同じDBを使うので順番に
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium-galaxy', use: { ...devices['Galaxy S9+'], browserName: 'chromium', viewport: { width: 360, height: 780 } } },
    { name: 'webkit-iphone', use: { ...devices['iPhone 13'] } },
  ],
  webServer: {
    command: 'node src/server.js',
    url: `http://localhost:${PORT}/api/auth`,
    reuseExistingServer: false,
    env: { PORT: String(PORT), DATA_DIR, APP_PASSWORD: 'e2e-test-pass', SESSION_SECRET: 'e2e-only', DISABLE_PRODUCT_LOOKUP: '1', BENCH: '0' },
  },
});
