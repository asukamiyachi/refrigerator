// データベース（SQLite / Turso）
// @libsql/client は、手元のファイル（file:〜）にも Turso（libsql://〜）にも同じ書き方でつなげます。
// ネット越しの Turso に合わせて、すべての操作は非同期（await）です。
const { createClient } = require('@libsql/client');
const fs = require('node:fs');
const path = require('node:path');
const dates = require('./dates');
const { imageFor } = require('./foods');
const { createProducts } = require('./products');

const STORAGES = ['fridge', 'freezer', 'pantry'];
const EXPIRY_TYPES = ['consume', 'best']; // 消費期限 / 賞味期限
const STATUSES = ['active', 'used', 'discarded'];

const DEFAULT_SETTINGS = {
  soonDays: 3, // 「期限注意」とみなす日数
};

/** 入力エラー（400 で返す） */
class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.field = field;
    this.status = 400;
  }
}
class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.status = 404;
  }
}


/**
 * データベースを開く
 * - url が libsql:// なら Turso（authToken が必要）
 * - それ以外はファイルのパスとして扱う（手元・テスト用）
 */
async function openDb({ url, authToken, path: filePath }) {
  let client;
  if (url) client = createClient({ url, authToken });
  else {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    client = createClient({ url: 'file:' + filePath });
  }
  const db = wrap(client);
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS items (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
      quantity     TEXT    NOT NULL DEFAULT '',
      storage      TEXT    NOT NULL CHECK (storage IN ('fridge','freezer','pantry')),
      location     TEXT    NOT NULL DEFAULT '',
      expiry_type  TEXT    NOT NULL CHECK (expiry_type IN ('consume','best')),
      expiry_date  TEXT    NOT NULL,
      barcode      TEXT    NOT NULL DEFAULT '',
      note         TEXT    NOT NULL DEFAULT '',
      photo        TEXT    NOT NULL DEFAULT '',
      status       TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','used','discarded')),
      created_at   TEXT    NOT NULL,
      updated_at   TEXT    NOT NULL,
      finished_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_items_status_expiry ON items(status, expiry_date);

    -- 使い切り・廃棄・戻すの履歴（食材を消しても履歴は残るように名前も保存）
    CREATE TABLE IF NOT EXISTS history (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id    INTEGER REFERENCES items(id) ON DELETE SET NULL,
      item_name  TEXT    NOT NULL,
      action     TEXT    NOT NULL CHECK (action IN ('used','discarded','restored')),
      at         TEXT    NOT NULL
    );

    -- バーコードと商品名の対応（登録時に覚えて、次回の認識で使う）
    CREATE TABLE IF NOT EXISTS barcode_names (
      barcode    TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      barcode    TEXT PRIMARY KEY,
      found      INTEGER NOT NULL,
      name       TEXT NOT NULL DEFAULT '',
      image_url  TEXT NOT NULL DEFAULT '',
      fetched_at TEXT NOT NULL
    );
  `);
  return db;
}

/** 結果の行を普通のオブジェクト（{列名: 値}）にする */
function toObjects(rs) {
  return rs.rows.map((row) => Object.fromEntries(rs.columns.map((c, i) => [c, row[i]])));
}

/** よく使う形にまとめた小さなラッパー */
function wrap(client) {
  return {
    client,
    all: async (sql, ...args) => toObjects(await client.execute({ sql, args })),
    get: async (sql, ...args) => toObjects(await client.execute({ sql, args }))[0],
    run: async (sql, ...args) => {
      const r = await client.execute({ sql, args });
      return { lastInsertRowid: Number(r.lastInsertRowid), changes: r.rowsAffected };
    },
    /** 複数の書き込みを1つのトランザクションでまとめて実行（途中で失敗したら全部取り消し） */
    batch: async (stmts) => client.batch(stmts.map(([sql, ...args]) => ({ sql, args })), 'write'),
    close: () => client.close(),
  };
}

function str(v, field, label, max, required = false) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') throw new ValidationError(`${label}の形式が正しくありません`, field);
  v = v.trim();
  if (required && !v) throw new ValidationError(`${label}を入力してください`, field);
  if (v.length > max) throw new ValidationError(`${label}は${max}文字以内で入力してください`, field);
  return v;
}

/** 食材の入力を検証して整える。partial=true なら更新（指定された項目だけ） */
function validateItem(input, partial = false) {
  if (!input || typeof input !== 'object') throw new ValidationError('データの形式が正しくありません');
  const out = {};
  const has = (k) => !partial || input[k] !== undefined;

  if (has('name')) out.name = str(input.name, 'name', '食材名', 40, true);
  if (has('quantity')) out.quantity = str(input.quantity, 'quantity', '数量', 30);
  if (has('location')) out.location = str(input.location, 'location', '保存場所の詳細', 30);
  if (has('note')) out.note = str(input.note, 'note', 'メモ', 200);
  if (has('barcode')) {
    out.barcode = str(input.barcode, 'barcode', 'バーコード', 20);
    if (out.barcode && !/^[0-9A-Za-z-]+$/.test(out.barcode)) throw new ValidationError('バーコードは英数字で入力してください', 'barcode');
  }
  if (has('photo')) {
    out.photo = str(input.photo, 'photo', '写真', 80);
    if (out.photo && !/^[a-z0-9-]+\.jpg$/.test(out.photo)) throw new ValidationError('写真の指定が正しくありません', 'photo');
  }
  if (has('storage')) {
    if (!STORAGES.includes(input.storage)) throw new ValidationError('保存場所を選んでください', 'storage');
    out.storage = input.storage;
  }
  if (has('expiryType')) {
    if (!EXPIRY_TYPES.includes(input.expiryType)) throw new ValidationError('期限の種類を選んでください', 'expiryType');
    out.expiryType = input.expiryType;
  }
  if (has('expiryDate')) {
    if (!dates.isValidDate(input.expiryDate)) throw new ValidationError('期限の日付を正しく入力してください', 'expiryDate');
    const y = Number(input.expiryDate.slice(0, 4));
    if (y < 2000 || y > 2100) throw new ValidationError('期限の年が範囲外です（2000〜2100年）', 'expiryDate');
    out.expiryDate = input.expiryDate;
  }
  return out;
}

// ---------- 変換 ----------

/** DBの行 → 画面用のオブジェクト（残り日数など判定済み） */
function toItem(row, today = dates.today(), soonDays = DEFAULT_SETTINGS.soonDays) {
  const daysLeft = dates.diffDays(today, row.expiry_date);
  let urgency;
  if (daysLeft < 0) urgency = 'expired';
  else if (daysLeft === 0) urgency = 'today';
  else if (daysLeft === 1) urgency = 'tomorrow';
  else if (daysLeft <= soonDays) urgency = 'soon';
  else urgency = 'ok';
  return {
    id: row.id,
    name: row.name,
    quantity: row.quantity,
    storage: row.storage,
    location: row.location,
    expiryType: row.expiry_type,
    expiryDate: row.expiry_date,
    barcode: row.barcode,
    note: row.note,
    photo: row.photo,
    image: imageFor(row.name),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
    daysLeft,
    urgency,
  };
}

// ---------- 操作 ----------


// ---------- 操作 ----------

function createRepo(db) {
  const products = createProducts(db);

  const getSettings = async () => {
    const s = { ...DEFAULT_SETTINGS };
    for (const r of await db.all('SELECT key, value FROM settings')) {
      if (r.key in s) s[r.key] = JSON.parse(r.value);
    }
    return s;
  };

  const updateSettings = async (input) => {
    if (!input || typeof input !== 'object') throw new ValidationError('データの形式が正しくありません');
    if (input.soonDays !== undefined) {
      const n = input.soonDays;
      if (!Number.isInteger(n) || n < 2 || n > 14) throw new ValidationError('期限注意の日数は2〜14日で指定してください', 'soonDays');
      await db.run('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', 'soonDays', JSON.stringify(n));
    }
    return getSettings();
  };

  const mapRows = async (rows) => {
    const t = dates.today();
    const { soonDays } = await getSettings();
    const images = await products.imagesFor(rows.map((r) => r.barcode));
    return rows.map((r) => ({ ...toItem(r, t, soonDays), productImage: images[r.barcode] || '' }));
  };

  const getRow = async (id) => {
    const row = await db.get('SELECT * FROM items WHERE id = ?', Number(id));
    if (!row) throw new NotFoundError('食材が見つかりません（削除された可能性があります）');
    return row;
  };

  const getItem = async (id) => (await mapRows([await getRow(id)]))[0];

  const rememberStmt = (barcode, name) => [
    'INSERT INTO barcode_names(barcode,name,updated_at) VALUES (?,?,?) ON CONFLICT(barcode) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at',
    barcode, name, dates.nowString(),
  ];

  const insertStmt = (d, now) => [
    `INSERT INTO items(name,quantity,storage,location,expiry_type,expiry_date,barcode,note,photo,status,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,'active',?,?) RETURNING id`,
    d.name, d.quantity, d.storage, d.location, d.expiryType, d.expiryDate, d.barcode, d.note, d.photo, now, now,
  ];

  /** 登録（1件でも複数でも）。全件を1つのトランザクションで書き込む */
  const insertAll = async (valid) => {
    const now = dates.nowString();
    const stmts = [];
    for (const d of valid) {
      stmts.push(insertStmt(d, now));
      if (d.barcode) stmts.push(rememberStmt(d.barcode, d.name));
    }
    const results = await db.batch(stmts);
    const ids = results.filter((r) => r.columns.includes('id')).map((r) => Number(r.rows[0][0]));
    // 商品画像を調べてキャッシュしておく（失敗しても登録には影響しない）
    await Promise.all([...new Set(valid.map((d) => d.barcode).filter(Boolean))].map((c) => products.lookup(c).catch(() => {})));
    return ids;
  };

  const createItem = async (input) => getItem((await insertAll([validateItem(input)]))[0]);

  /** まとめて登録。1件でも不正なら何も登録しない */
  const createItems = async (list) => {
    if (!Array.isArray(list) || list.length === 0) throw new ValidationError('登録する食材がありません');
    if (list.length > 100) throw new ValidationError('一度に登録できるのは100件までです');
    const valid = list.map((input, i) => {
      try {
        return validateItem(input);
      } catch (e) {
        if (e instanceof ValidationError) {
          e.message = `${i + 1}件目：${e.message}`;
          e.index = i;
        }
        throw e;
      }
    });
    const ids = await insertAll(valid);
    return Promise.all(ids.map(getItem));
  };

  const COLS = { name: 'name', quantity: 'quantity', storage: 'storage', location: 'location', expiryType: 'expiry_type', expiryDate: 'expiry_date', barcode: 'barcode', note: 'note', photo: 'photo' };
  const updateStmts = (row, v) => {
    const keys = Object.keys(v);
    if (keys.length === 0) return [];
    const stmts = [[`UPDATE items SET ${keys.map((k) => `${COLS[k]} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => v[k]), dates.nowString(), row.id]];
    const barcode = v.barcode ?? row.barcode;
    if (barcode) stmts.push(rememberStmt(barcode, v.name ?? row.name));
    return stmts;
  };

  const updateItem = async (id, input) => {
    const row = await getRow(id);
    const v = validateItem(input, true);
    const stmts = updateStmts(row, v);
    if (stmts.length) await db.batch(stmts);
    if (v.barcode) await products.lookup(v.barcode).catch(() => {});
    return getItem(id);
  };

  const uniqIds = (ids) => {
    if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError('食材を選んでください');
    return [...new Set(ids.map(Number))];
  };

  /** 使い切り(used)・廃棄(discarded)・在庫に戻す(restored)。先に全件を確認してから、まとめて書き込む */
  const finishItems = async (ids, action) => {
    if (!['used', 'discarded', 'restored'].includes(action)) throw new ValidationError('操作の種類が正しくありません');
    const list = uniqIds(ids);
    const rows = [];
    for (const id of list) rows.push(await getRow(id));
    const now = dates.nowString();
    const stmts = [];
    for (const row of rows) {
      if (action === 'restored') {
        if (row.status === 'active') throw new ValidationError(`「${row.name}」はすでに在庫にあります`);
        stmts.push(["UPDATE items SET status='active', finished_at=NULL, updated_at=? WHERE id=?", now, row.id]);
      } else {
        if (row.status !== 'active') throw new ValidationError(`「${row.name}」はすでに${row.status === 'used' ? '使い切り' : '廃棄'}済みです`);
        stmts.push(['UPDATE items SET status=?, finished_at=?, updated_at=? WHERE id=?', action, now, now, row.id]);
      }
      stmts.push(['INSERT INTO history(item_id,item_name,action,at) VALUES (?,?,?,?)', row.id, row.name, action, now]);
    }
    await db.batch(stmts);
    return Promise.all(list.map(getItem));
  };

  /** まとめて保存場所を変更 */
  const moveItems = async (ids, storage) => {
    if (!STORAGES.includes(storage)) throw new ValidationError('保存場所を選んでください', 'storage');
    const list = uniqIds(ids);
    const stmts = [];
    for (const id of list) stmts.push(...updateStmts(await getRow(id), { storage, location: '' }));
    await db.batch(stmts);
    return Promise.all(list.map(getItem));
  };

  /** 登録の取り消し（間違えて登録したとき用。食材は完全削除、履歴は名前だけ残す） */
  const deleteItem = async (id) => {
    const row = await getRow(id);
    await db.batch([
      ['UPDATE history SET item_id = NULL WHERE item_id = ?', row.id],
      ['DELETE FROM items WHERE id = ?', row.id],
    ]);
    return { id: row.id };
  };

  /** 一覧（検索・絞り込み・並び替え） */
  const listItems = async (q = {}) => {
    const where = [];
    const params = [];
    const status = q.status || 'active';
    if (!['active', 'used', 'discarded', 'finished'].includes(status)) throw new ValidationError('status が正しくありません');
    if (status === 'finished') where.push("status IN ('used','discarded')");
    else {
      where.push('status = ?');
      params.push(status);
    }
    if (q.storage) {
      if (!STORAGES.includes(q.storage)) throw new ValidationError('storage が正しくありません');
      where.push('storage = ?');
      params.push(q.storage);
    }
    if (q.q) {
      where.push("name LIKE ? ESCAPE '\\'");
      params.push('%' + String(q.q).trim().replace(/[\\%_]/g, (c) => '\\' + c) + '%');
    }
    const t = dates.today();
    if (q.due) {
      const soonDays = (await getSettings()).soonDays;
      const map = { expired: ['<', t], today: ['<=', t], tomorrow: ['<=', dates.addDays(t, 1)], soon: ['<=', dates.addDays(t, soonDays)] };
      if (!map[q.due]) throw new ValidationError('due が正しくありません');
      where.push(`expiry_date ${map[q.due][0]} ?`);
      params.push(map[q.due][1]);
    }
    const sorts = {
      expiry: 'expiry_date ASC, id ASC',
      expiryDesc: 'expiry_date DESC, id DESC',
      created: 'created_at DESC, id DESC',
      name: 'name COLLATE NOCASE ASC, id ASC',
      finished: 'finished_at DESC, id DESC',
    };
    const order = sorts[q.sort || 'expiry'];
    if (!order) throw new ValidationError('sort が正しくありません');
    const limit = q.limit ? Math.min(Math.max(1, Number(q.limit) || 50), 500) : 500;
    return mapRows(await db.all(`SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${limit}`, ...params));
  };

  /** ホーム・今日画面用の集計 */
  const summary = async () => {
    const t = dates.today();
    const tomorrow = dates.addDays(t, 1);
    const weekStart = dates.addDays(t, -6);
    // Turso は1往復が遅いので、独立した問い合わせはまとめて並列に投げる
    const [settings, active, usedRows, week] = await Promise.all([
      getSettings(),
      listItems({ status: 'active' }),
      db.all("SELECT * FROM items WHERE status='used' AND substr(finished_at,1,10)=? AND expiry_date <= ? ORDER BY finished_at", t, tomorrow),
      db.all("SELECT status, COUNT(*) AS n FROM items WHERE status IN ('used','discarded') AND substr(finished_at,1,10) BETWEEN ? AND ? GROUP BY status", weekStart, t),
    ]);
    const byStorage = { fridge: 0, freezer: 0, pantry: 0 };
    for (const it of active) byStorage[it.storage]++;

    const expired = active.filter((i) => i.urgency === 'expired');
    // 消費期限切れは「食べない」前提。使う候補（今日使うべき・早めに使いたい）には入れず、処分の確認を促す
    const expiredConsume = expired.filter((i) => i.expiryType === 'consume');
    const expiredBest = expired.filter((i) => i.expiryType !== 'consume');
    const dueToday = active.filter((i) => i.urgency === 'today');
    const dueTomorrow = active.filter((i) => i.urgency === 'tomorrow');
    const soon = active.filter((i) => i.urgency === 'soon');

    // 今日の使い切りミッション：
    //   期限が明日までの在庫 ＋ 今日「使い切り」にした（期限が明日までだった）食材
    const usedToday = await mapRows(usedRows);
    const missionTargets = [...dueToday, ...dueTomorrow];
    const mission = { items: [...missionTargets, ...usedToday], done: usedToday.length, total: missionTargets.length + usedToday.length };

    const used = Number(week.find((r) => r.status === 'used')?.n ?? 0);
    const discarded = Number(week.find((r) => r.status === 'discarded')?.n ?? 0);

    return {
      today: t,
      settings,
      counts: {
        total: active.length,
        expired: expired.length,
        expiredConsume: expiredConsume.length,
        expiredBest: expiredBest.length,
        today: dueToday.length,
        tomorrow: dueTomorrow.length,
        soon: soon.length,
        // ホームの「今日使うべき」= 賞味期限切れ＋今日まで（消費期限切れは含めない）、「期限注意」= 明日〜注意日数以内
        useToday: expiredBest.length + dueToday.length,
        caution: dueTomorrow.length + soon.length,
        byStorage,
      },
      expired,
      expiredConsume,
      expiredBest,
      dueToday,
      dueTomorrow,
      soon,
      mission,
      week: { from: weekStart, to: t, used, discarded },
      recent: await listItems({ status: 'active', sort: 'created', limit: 5 }),
    };
  };

  const history = async (limit = 50) =>
    db.all('SELECT id, item_id AS itemId, item_name AS itemName, action, at FROM history ORDER BY id DESC LIMIT ?', Math.min(Number(limit) || 50, 500));

  const barcodeName = async (code) => (await db.get('SELECT name FROM barcode_names WHERE barcode = ?', code))?.name || null;

  const photoInUse = async (file) => !!(await db.get('SELECT 1 AS x FROM items WHERE photo = ? LIMIT 1', file));

  return {
    products, getSettings, updateSettings, getItem, createItem, createItems, updateItem,
    finishItems, moveItems, deleteItem, listItems, summary, history, barcodeName, photoInUse,
  };
}

module.exports = { openDb, createRepo, ValidationError, NotFoundError, STORAGES, EXPIRY_TYPES, STATUSES };
