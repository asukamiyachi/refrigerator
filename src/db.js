// データベース（SQLite）
// Node.js 標準の node:sqlite を使うので、追加のインストールは不要です。
const { DatabaseSync } = require('node:sqlite');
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

function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(`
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
  `);
  return db;
}

// ---------- 入力検証 ----------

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

function createRepo(db) {
  const products = createProducts(db);
  const getSettings = () => {
    const s = { ...DEFAULT_SETTINGS };
    for (const r of db.prepare('SELECT key, value FROM settings').all()) {
      if (r.key in s) s[r.key] = JSON.parse(r.value);
    }
    return s;
  };

  const updateSettings = (input) => {
    if (!input || typeof input !== 'object') throw new ValidationError('データの形式が正しくありません');
    if (input.soonDays !== undefined) {
      const n = input.soonDays;
      if (!Number.isInteger(n) || n < 2 || n > 14) throw new ValidationError('期限注意の日数は2〜14日で指定してください', 'soonDays');
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('soonDays', JSON.stringify(n));
    }
    return getSettings();
  };

  const mapRows = (rows) => {
    const t = dates.today();
    const { soonDays } = getSettings();
    return rows.map((r) => ({ ...toItem(r, t, soonDays), productImage: products.imageFor(r.barcode) }));
  };

  const getRow = (id) => {
    const row = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(id));
    if (!row) throw new NotFoundError('食材が見つかりません（削除された可能性があります）');
    return row;
  };

  const getItem = (id) => mapRows([getRow(id)])[0];

  const rememberBarcode = (barcode, name) => {
    if (!barcode) return;
    db.prepare(
      'INSERT INTO barcode_names(barcode,name,updated_at) VALUES (?,?,?) ON CONFLICT(barcode) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at'
    ).run(barcode, name, dates.nowString());
  };

  const insert = (data) => {
    const now = dates.nowString();
    const r = db
      .prepare(
        `INSERT INTO items(name,quantity,storage,location,expiry_type,expiry_date,barcode,note,photo,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,'active',?,?)`
      )
      .run(data.name, data.quantity, data.storage, data.location, data.expiryType, data.expiryDate, data.barcode, data.note, data.photo, now, now);
    rememberBarcode(data.barcode, data.name);
    if (data.barcode) products.lookup(data.barcode).catch(() => {}); // 商品画像を裏で取得しておく
    return Number(r.lastInsertRowid);
  };

  /** トランザクション：途中で失敗したら全部取り消す */
  const tx = (fn) => {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const await_lookup = (code) => products.lookup(code).catch(() => {});

  const createItem = (input) => getItem(insert(validateItem(input)));

  /** まとめて登録。1件でも不正なら何も登録しない */
  const createItems = (list) => {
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
    const ids = tx(() => valid.map(insert));
    return ids.map(getItem);
  };

  const updateItem = (id, input) => {
    const row = getRow(id);
    const v = validateItem(input, true);
    const cols = { name: 'name', quantity: 'quantity', storage: 'storage', location: 'location', expiryType: 'expiry_type', expiryDate: 'expiry_date', barcode: 'barcode', note: 'note', photo: 'photo' };
    const keys = Object.keys(v);
    if (keys.length === 0) return getItem(id);
    const sets = keys.map((k) => `${cols[k]} = ?`).join(', ');
    db.prepare(`UPDATE items SET ${sets}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => v[k]), dates.nowString(), row.id);
    const after = getRow(id);
    rememberBarcode(after.barcode, after.name);
    if (v.barcode) await_lookup(v.barcode);
    return getItem(id);
  };

  /** 使い切り(used)・廃棄(discarded)・在庫に戻す(restored) */
  const finishItems = (ids, action) => {
    if (!['used', 'discarded', 'restored'].includes(action)) throw new ValidationError('操作の種類が正しくありません');
    if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError('食材を選んでください');
    const uniq = [...new Set(ids.map(Number))];
    return tx(() =>
      uniq.map((id) => {
        const row = getRow(id);
        const now = dates.nowString();
        if (action === 'restored') {
          if (row.status === 'active') throw new ValidationError(`「${row.name}」はすでに在庫にあります`);
          db.prepare("UPDATE items SET status='active', finished_at=NULL, updated_at=? WHERE id=?").run(now, id);
        } else {
          if (row.status !== 'active') throw new ValidationError(`「${row.name}」はすでに${row.status === 'used' ? '使い切り' : '廃棄'}済みです`);
          db.prepare('UPDATE items SET status=?, finished_at=?, updated_at=? WHERE id=?').run(action, now, now, id);
        }
        db.prepare('INSERT INTO history(item_id,item_name,action,at) VALUES (?,?,?,?)').run(id, row.name, action, now);
        return getItem(id);
      })
    );
  };

  /** まとめて保存場所を変更 */
  const moveItems = (ids, storage) => {
    if (!STORAGES.includes(storage)) throw new ValidationError('保存場所を選んでください', 'storage');
    if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError('食材を選んでください');
    return tx(() => [...new Set(ids.map(Number))].map((id) => updateItem(id, { storage, location: '' })));
  };

  /** 登録の取り消し（間違えて登録したとき用。履歴に残さない完全削除） */
  const deleteItem = (id) => {
    const row = getRow(id);
    db.prepare('DELETE FROM items WHERE id = ?').run(row.id);
    return { id: row.id };
  };

  /** 一覧（検索・絞り込み・並び替え） */
  const listItems = (q = {}) => {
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
      const map = { expired: ['<', t], today: ['<=', t], tomorrow: ['<=', dates.addDays(t, 1)], soon: ['<=', dates.addDays(t, getSettings().soonDays)] };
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
    const rows = db.prepare(`SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${limit}`).all(...params);
    return mapRows(rows);
  };

  /** ホーム・今日画面用の集計 */
  const summary = () => {
    const t = dates.today();
    const tomorrow = dates.addDays(t, 1);
    const settings = getSettings();
    const active = listItems({ status: 'active' });
    const byStorage = { fridge: 0, freezer: 0, pantry: 0 };
    for (const it of active) byStorage[it.storage]++;

    const expired = active.filter((i) => i.urgency === 'expired');
    const dueToday = active.filter((i) => i.urgency === 'today');
    const dueTomorrow = active.filter((i) => i.urgency === 'tomorrow');
    const soon = active.filter((i) => i.urgency === 'soon');

    // 今日の使い切りミッション：
    //   期限が明日までの在庫 ＋ 今日「使い切り」にした（期限が明日までだった）食材
    const usedToday = mapRows(
      db
        .prepare("SELECT * FROM items WHERE status='used' AND substr(finished_at,1,10)=? AND expiry_date <= ? ORDER BY finished_at")
        .all(t, tomorrow)
    );
    const missionTargets = [...dueToday, ...dueTomorrow];
    const mission = {
      items: [...missionTargets, ...usedToday],
      done: usedToday.length,
      total: missionTargets.length + usedToday.length,
    };

    // 今週（今日を含む7日間）に使い切り・廃棄した数
    const weekStart = dates.addDays(t, -6);
    const week = db
      .prepare("SELECT status, COUNT(*) AS n FROM items WHERE status IN ('used','discarded') AND substr(finished_at,1,10) BETWEEN ? AND ? GROUP BY status")
      .all(weekStart, t);
    const used = week.find((r) => r.status === 'used')?.n ?? 0;
    const discarded = week.find((r) => r.status === 'discarded')?.n ?? 0;

    return {
      today: t,
      settings,
      counts: {
        total: active.length,
        expired: expired.length,
        today: dueToday.length,
        tomorrow: dueTomorrow.length,
        soon: soon.length,
        // ホームの「今日使うべき」= 期限切れ＋今日まで、「期限注意」= 明日〜注意日数以内
        useToday: expired.length + dueToday.length,
        caution: dueTomorrow.length + soon.length,
        byStorage,
      },
      expired,
      dueToday,
      dueTomorrow,
      soon,
      mission,
      week: { from: weekStart, to: t, used, discarded },
      recent: listItems({ status: 'active', sort: 'created', limit: 5 }),
    };
  };

  const history = (limit = 50) =>
    db.prepare('SELECT id, item_id AS itemId, item_name AS itemName, action, at FROM history ORDER BY id DESC LIMIT ?').all(Math.min(Number(limit) || 50, 500));

  const barcodeName = (code) => db.prepare('SELECT name FROM barcode_names WHERE barcode = ?').get(code)?.name || null;

  const photoInUse = (file) => !!db.prepare('SELECT 1 FROM items WHERE photo = ? LIMIT 1').get(file);

  return {
    products, getSettings, updateSettings, getItem, createItem, createItems, updateItem,
    finishItems, moveItems, deleteItem, listItems, summary, history, barcodeName, photoInUse,
  };
}

module.exports = { openDb, createRepo, ValidationError, NotFoundError, STORAGES, EXPIRY_TYPES, STATUSES };
