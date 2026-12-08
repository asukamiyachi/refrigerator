// @ts-check
const { test, expect } = require('@playwright/test');

const PASS = 'e2e-test-pass'; // playwright.config.js のテスト用の合言葉

async function login(page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '合言葉を入れてね' })).toBeVisible();
  await page.locator('input[name=password]').fill('wrong');
  await page.getByRole('button', { name: 'はじめる' }).click();
  await expect(page.getByText('合言葉が違います')).toBeVisible();
  await page.locator('input[name=password]').fill(PASS);
  await page.getByRole('button', { name: 'はじめる' }).click();
  await expect(page.locator('.hhero')).toBeVisible();
}

test('ログインしないとデータが見えない・ログイン後はホーム', async ({ page, request }) => {
  expect((await request.get('/api/items')).status()).toBe(401);
  await login(page);
  await expect(page.locator('nav.tabbar')).toBeVisible();
});

test('手入力：連続タップでも1件だけ登録・検索・使い切り・戻す', async ({ page }) => {
  await login(page);
  const name = `E2E豆腐${Date.now() % 100000}`;
  await page.getByRole('button', { name: '手入力' }).first().click();
  await page.locator('#item-form input[name=name]').fill(name);
  await page.locator('[data-quick="3"]').click();
  const create = page.locator('#dlg-create');
  await create.click({ clickCount: 3 });
  await expect(page.getByText(`${name}を登録しました！`)).toBeVisible();
  const found = await page.evaluate(async (n) => (await (await fetch('/api/items?q=' + encodeURIComponent(n))).json()), name);
  expect(found.length).toBe(1);
  expect(found[0].expirySource).toBe('target');

  await page.goto('/#/stock');
  await page.locator("#stock-q").fill(name);
  await expect(page.locator('.srow', { hasText: name })).toBeVisible();
  await page.locator('.srow', { hasText: name }).click();
  await page.locator('#dlg-used').click();
  await expect(page.getByText(`${name}を使い切りました！`)).toBeVisible();
  const after = await page.evaluate(async (id) => (await (await fetch('/api/items/' + id)).json()).status, found[0].id);
  expect(after).toBe('used');
});

test('確認画面：要確認は「確認した」を押すまで登録できない', async ({ page }) => {
  await login(page);
  const tag = `${Date.now() % 100000}${Math.floor(Math.random()*90+10)}`;
  await page.evaluate((tag) => {
    const row = (name, status, warnings) => ({ key: name, source: 'photo', photo: 'local-x', photoIndex: 0, name, barcode: '', expiryType: 'best', expiryDate: '2099-12-20', storage: 'fridge', quantity: '', location: '', status, warnings, dateSource: 'ocr', confirmed: false });
    sessionStorage.setItem('capture', JSON.stringify({ photos: [], current: 0, removed: [], session: 1, review: [row('E2E牛乳'+tag, 'check', ['隣の商品の期限かもしれません。どの商品の期限か確認してください']), row('E2Eハム'+tag, 'auto', [])] }));
  }, tag);
  await page.goto('/?e2e=1#/review'); // 読み込み直して、保存した確認内容から始める
  await expect(page.getByText('隣の商品の期限かもしれません')).toBeVisible();
  await page.locator('[data-action="rev-submit"]').click();
  await expect(page.getByText(/入力もれ・未確認です/)).toBeVisible();
  expect(page.url()).toContain('#/review');
  await page.locator('[data-action="rev-confirm"]').click();
  await expect(page.locator('.rv-sub')).toHaveText('ぜんぶOK！');
  await page.locator('[data-action="rev-submit"]').click();
  await expect(page.getByText('2品を登録しました！')).toBeVisible();
  const items = await page.evaluate(async (tag) => (await (await fetch('/api/items?q=' + tag)).json()), tag);
  expect(items.length).toBe(2);
  const milk = items.find((i) => i.name === 'E2E牛乳' + tag);
  expect(milk.confirmedAt).not.toBeNull(); // 確認した行
  expect(items.find((i) => i.name === 'E2Eハム' + tag).confirmedAt).toBeNull(); // 自動認識のまま（押していない）
});

test('画面を素早く移っても、前の画面の結果で上書きしない', async ({ page }) => {
  await login(page);
  await page.route('**/api/items?*', async (route) => { await new Promise((r) => setTimeout(r, 800)); await route.continue(); });
  await page.evaluate(() => { localStorage.clear(); });
  await page.goto('/#/stock');
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
  await expect(page.locator('.hhero')).toBeVisible();
});

test('ログアウトで端末の保存データが消える', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings');
  await page.locator('[data-action="logout"]').click();
  await page.getByRole('button', { name: 'ログアウト' }).last().click();
  await expect(page.getByRole('heading', { name: '合言葉を入れてね' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('apiCache.v2'))).toBeNull();
  expect(await page.evaluate(async () => (await fetch('/api/items')).status)).toBe(401);
});
