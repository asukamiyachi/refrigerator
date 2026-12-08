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
// 期限の由来：印字をOCRで読み利用者が確認 / 利用者が印字を見て入力 / 使い切り目安（3日後など）/ カタログからの推定 / 不明
const EXPIRY_SOURCES = ['printed', 'user', 'target', 'catalog', 'unknown'];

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

    -- 同じ登録操作の二重実行を防ぐ（Idempotency-Key）。登録と同じトランザクションで書く
    CREATE TABLE IF NOT EXISTS idempotency (
      key          TEXT PRIMARY KEY,
      request_hash TEXT NOT NULL,
      created_at   TEXT NOT NULL
    );

    -- 条件付き更新の失敗をトランザクションごと取り消すための見張り（changes() が 1 でなければ CHECK で失敗させる）
    CREATE TABLE IF NOT EXISTS op_guard (ok INTEGER NOT NULL CHECK (ok = 1));

    CREATE TABLE IF NOT EXISTS products (
      barcode    TEXT PRIMARY KEY,
      found      INTEGER NOT NULL,
      name       TEXT NOT NULL DEFAULT '',
      image_url  TEXT NOT NULL DEFAULT '',
      fetched_at TEXT NOT NULL
    );
  `);
  await migrate(db);
  return db;
}

/**
 * 追加だけの移行（何度実行しても同じ結果。既存の値は書き換えない）
 * - items.expiry_source: 期限の由来。既存データは推測せず 'unknown'
 * - items.confirmed_at:  利用者が印字を確認した日時（既存は NULL）
 * - items.idem_key:      どの登録操作で作られたか（二重登録の防止用）
 */
async function migrate(db) {
  const cols = new Set((await db.all('PRAGMA table_info(items)')).map((c) => c.name));
  const add = [
    ['expiry_source', "ALTER TABLE items ADD COLUMN expiry_source TEXT NOT NULL DEFAULT 'unknown'"],
    ['confirmed_at', 'ALTER TABLE items ADD COLUMN confirmed_at TEXT'],
    ['idem_key', 'ALTER TABLE items ADD COLUMN idem_key TEXT'],
  ];
  for (const [c, sql] of add) {
    if (cols.has(c)) continue;
    try { await db.run(sql); } catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; } // 別インスタンスが同時に追加した場合
  }
  await db.run('CREATE INDEX IF NOT EXISTS idx_items_idem ON items(idem_key)');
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
  if (input.expirySource !== undefined || !partial) {
    const v = input.expirySource ?? 'unknown';
    if (!EXPIRY_SOURCES.includes(v)) throw new ValidationError('期限の由来が正しくありません', 'expirySource');
    out.expirySource = v;
  }
  if (input.confirmed !== undefined && typeof input.confirmed !== 'boolean') throw new ValidationError('確認の指定が正しくありません', 'confirmed');
  if (input.confirmed !== undefined) out.confirmed = input.confirmed;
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
    expirySource: row.expiry_source || 'unknown',
    confirmedAt: row.confirmed_at || null,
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
  /** まとめて取得（1件でも無ければ 404）。並びは ids の順 */
  const getRows = async (ids) => {
    if (ids.length > 200) throw new ValidationError('一度に操作できるのは200件までです');
    const rows = await db.all(`SELECT * FROM items WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
    const by = new Map(rows.map((r) => [Number(r.id), r]));
    return ids.map((id) => { const r = by.get(id); if (!r) throw new NotFoundError('食材が見つかりません（削除された可能性があります）'); return r; });
  };

  const rememberStmt = (barcode, name) => [
    'INSERT INTO barcode_names(barcode,name,updated_at) VALUES (?,?,?) ON CONFLICT(barcode) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at',
    barcode, name, dates.nowString(),
  ];

  const insertStmt = (d, now, key) => [
    `INSERT INTO items(name,quantity,storage,location,expiry_type,expiry_date,barcode,note,photo,status,created_at,updated_at,expiry_source,confirmed_at,idem_key)
     VALUES (?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?) RETURNING id`,
    d.name, d.quantity, d.storage, d.location, d.expiryType, d.expiryDate, d.barcode, d.note, d.photo, now, now,
    d.expirySource, d.confirmed ? now : null, key,
  ];

  const hashOf = (v) => require('node:crypto').createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const checkKey = (key) => {
    if (key === undefined || key === null || key === '') return null;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw new ValidationError('Idempotency-Key の形式が正しくありません');
    return key;
  };

  /**
   * 登録（1件でも複数でも）。全件を1つのトランザクションで書き込む。
   * key（Idempotency-Key）があれば、同じ操作の再送では新しく作らず、前に作った食材を返す。
   * 冪等性の記録と食材の保存は同じトランザクションなので、どちらか片方だけ残ることはない。
   */
  const insertAll = async (valid, key) => {
    key = checkKey(key);
    const hash = key ? hashOf(valid) : null;
    const now = dates.nowString();
    const stmts = [];
    if (key) stmts.push(['INSERT INTO idempotency(key,request_hash,created_at) VALUES (?,?,?)', key, hash, now]);
    for (const d of valid) {
      stmts.push(insertStmt(d, now, key));
      // 学習（バーコード→名前）は登録時に更新。未確認のOCR名は登録前の確認を経ているので、ここでは登録された名前を覚える
      if (d.barcode) stmts.push(rememberStmt(d.barcode, d.name));
    }
    try {
      const results = await db.batch(stmts);
      return results.filter((r) => r.columns.includes('id')).map((r) => Number(r.rows[0][0]));
    } catch (e) {
      if (!key || !/UNIQUE|constraint/i.test(String(e.message))) throw e;
      const prev = await db.get('SELECT request_hash FROM idempotency WHERE key = ?', key);
      if (!prev) throw e;
      if (prev.request_hash !== hash) throw Object.assign(new Error('同じ操作番号で違う内容が送られました。画面を開き直してください'), { status: 409 });
      return (await db.all('SELECT id FROM items WHERE idem_key = ? ORDER BY id', key)).map((r) => Number(r.id));
    }
    // 商品情報（外部）は登録の成否と切り離す。画面側が /api/products/:code で取り直す
  };

  const createItem = async (input, key) => {
    const ids = await insertAll([validateItem(input)], key);
    if (!ids.length) throw new NotFoundError('前に登録した食材が見つかりません（削除された可能性があります）');
    return getItem(ids[0]);
  };

  /** まとめて登録。1件でも不正なら何も登録しない */
  const createItems = async (list, key) => {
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
    const ids = await insertAll(valid, key);
    return mapRows(ids.length ? await db.all(`SELECT * FROM items WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids) : []);
  };

  const COLS = { name: 'name', quantity: 'quantity', storage: 'storage', location: 'location', expiryType: 'expiry_type', expiryDate: 'expiry_date', barcode: 'barcode', note: 'note', photo: 'photo', expirySource: 'expiry_source' };
  // 直前の UPDATE / DELETE がちょうど1行に効いたことを確かめる。違えば CHECK 失敗でトランザクション全体を取り消す
  const GUARD = [['INSERT INTO op_guard(ok) VALUES (changes())'], ['DELETE FROM op_guard']];
  const CONFLICT = () => Object.assign(new Error('ほかの端末で先に変更されました。画面を更新してからもう一度試してください'), { status: 409 });
  const runGuarded = async (stmts) => {
    try { return await db.batch(stmts); } catch (e) {
      if (/CHECK constraint failed/i.test(String(e.message)) && /op_guard|ok = 1/i.test(String(e.message))) throw CONFLICT();
      throw e;
    }
  };
  /** status を条件にした更新（読んだ時から別の操作で変わっていたら失敗させる） */
  const updateStmts = (row, v, { status = 'active' } = {}) => {
    const keys = Object.keys(v).filter((k) => COLS[k]);
    if (keys.length === 0 && v.confirmed === undefined) return [];
    const now = dates.nowString();
    const sets = keys.map((k) => `${COLS[k]} = ?`);
    const args = keys.map((k) => v[k]);
    if (v.confirmed !== undefined) { sets.push('confirmed_at = ?'); args.push(v.confirmed ? now : null); }
    const stmts = [[`UPDATE items SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND status = ?`, ...args, now, row.id, status], ...GUARD];
    // 学習済み商品名は、名前かバーコードを明示的に変えたときだけ更新（保存場所の変更などで古い名前に戻さない）
    if (v.name !== undefined || v.barcode !== undefined) {
      const barcode = v.barcode ?? row.barcode;
      if (barcode) stmts.push(rememberStmt(barcode, v.name ?? row.name));
    }
    return stmts;
  };

  const updateItem = async (id, input) => {
    const row = await getRow(id);
    const v = validateItem(input, true);
    const stmts = updateStmts(row, v, { status: row.status });
    if (stmts.length) await runGuarded(stmts);
    return getItem(id);
  };

  const uniqIds = (ids) => {
    if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError('食材を選んでください');
    const list = [...new Set(ids.map(Number))];
    if (list.some((n) => !Number.isSafeInteger(n) || n < 1)) throw new ValidationError('食材の指定が正しくありません');
    return list;
  };

  /** 使い切り(used)・廃棄(discarded)・在庫に戻す(restored)。先に全件を確認してから、まとめて書き込む */
  const finishItems = async (ids, action) => {
    if (!['used', 'discarded', 'restored'].includes(action)) throw new ValidationError('操作の種類が正しくありません');
    const list = uniqIds(ids);
    const rows = await getRows(list);
    const now = dates.nowString();
    const stmts = [];
    for (const row of rows) {
      // 状態の確認と更新を同じ UPDATE の条件で行う（同時に別の端末が操作しても二重にならない）
      if (action === 'restored') {
        if (row.status === 'active') throw new ValidationError(`「${row.name}」はすでに在庫にあります`);
        stmts.push(["UPDATE items SET status='active', finished_at=NULL, updated_at=? WHERE id=? AND status IN ('used','discarded')", now, row.id], ...GUARD);
      } else {
        if (row.status !== 'active') throw new ValidationError(`「${row.name}」はすでに${row.status === 'used' ? '使い切り' : '廃棄'}済みです`);
        stmts.push(["UPDATE items SET status=?, finished_at=?, updated_at=? WHERE id=? AND status='active'", action, now, now, row.id], ...GUARD);
      }
      stmts.push(['INSERT INTO history(item_id,item_name,action,at) VALUES (?,?,?,?)', row.id, row.name, action, now]);
    }
    await runGuarded(stmts);
    return mapRows(await getRows(list));
  };

  /** まとめて保存場所を変更 */
  const moveItems = async (ids, storage) => {
    if (!STORAGES.includes(storage)) throw new ValidationError('保存場所を選んでください', 'storage');
    const list = uniqIds(ids);
    const stmts = [];
    for (const row of await getRows(list)) stmts.push(...updateStmts(row, { storage, location: '' }, { status: row.status }));
    await runGuarded(stmts);
    return mapRows(await getRows(list));
  };

  /** 登録の取り消し（間違えて登録したとき用。食材は完全削除、履歴は名前だけ残す） */
  const deleteItem = async (id) => {
    const row = await getRow(id);
    await runGuarded([
      ['UPDATE history SET item_id = NULL WHERE item_id = ?', row.id],
      ['DELETE FROM items WHERE id = ?', row.id], ...GUARD,
    ]);
    return { id: row.id };
  };

  /** 一覧（検索・絞り込み・並び替え） */
  /** 一覧・件数で共通の絞り込み条件 */
  const filterSql = async (q) => {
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
      if (typeof q.q !== 'string' || q.q.length > 40) throw new ValidationError('検索語は40文字以内にしてください');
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
    return { where, params };
  };

  /** 保存場所ごとの件数（一覧の上限に関係なく全件を数える） */
  const countItems = async (q = {}) => {
    const { where, params } = await filterSql({ ...q, storage: '' });
    const out = { fridge: 0, freezer: 0, pantry: 0 };
    for (const r of await db.all(`SELECT storage, COUNT(*) AS n FROM items WHERE ${where.join(' AND ')} GROUP BY storage`, ...params)) out[r.storage] = Number(r.n);
    return out;
  };

  const listItems = async (q = {}) => {
    const { where, params } = await filterSql(q);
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
    // 件数は SQL で全件を数える（一覧の上限 500 件に影響されない）。一覧は期限の近い順に上限つきで取る
    const settings0 = await getSettings();
    const soonTo = dates.addDays(t, settings0.soonDays);
    const LIST_MAX = 50;
    const [settings, cnt, byStorageRows, expiredRows, todayRows, tomorrowRows, soonRows, active, usedRows, week] = await Promise.all([
      settings0,
      db.get(`SELECT COUNT(*) AS total,
          SUM(expiry_date < ?) AS expired,
          SUM(expiry_date < ? AND expiry_type = 'consume') AS expiredConsume,
          SUM(expiry_date = ?) AS today,
          SUM(expiry_date = ?) AS tomorrow,
          SUM(expiry_date > ? AND expiry_date <= ?) AS soon
        FROM items WHERE status = 'active'`, t, t, t, tomorrow, tomorrow, soonTo),
      db.all("SELECT storage, COUNT(*) AS n FROM items WHERE status = 'active' GROUP BY storage"),
      db.all(`SELECT * FROM items WHERE status = 'active' AND expiry_date < ? ORDER BY expiry_date, id LIMIT ${LIST_MAX}`, t),
      db.all(`SELECT * FROM items WHERE status = 'active' AND expiry_date = ? ORDER BY id LIMIT ${LIST_MAX}`, t),
      db.all(`SELECT * FROM items WHERE status = 'active' AND expiry_date = ? ORDER BY id LIMIT ${LIST_MAX}`, tomorrow),
      db.all(`SELECT * FROM items WHERE status = 'active' AND expiry_date > ? AND expiry_date <= ? ORDER BY expiry_date, id LIMIT ${LIST_MAX}`, tomorrow, soonTo),
      // レシピの材料探しは期限の近い順に最大500件（それ以上は期限に余裕のある食材なので影響が小さい）
      listItems({ status: 'active' }),
      db.all("SELECT * FROM items WHERE status='used' AND substr(finished_at,1,10)=? AND expiry_date <= ? ORDER BY finished_at", t, tomorrow),
      db.all("SELECT status, COUNT(*) AS n FROM items WHERE status IN ('used','discarded') AND substr(finished_at,1,10) BETWEEN ? AND ? GROUP BY status", weekStart, t),
    ]);
    const byStorage = { fridge: 0, freezer: 0, pantry: 0 };
    for (const r of byStorageRows) byStorage[r.storage] = Number(r.n);
    const [expired, dueToday, dueTomorrow, soon] = await Promise.all([expiredRows, todayRows, tomorrowRows, soonRows].map(mapRows));
    const n = (v) => Number(v || 0);
    // 消費期限切れは「食べない」前提。使う候補（今日使うべき・早めに使いたい）には入れず、処分の確認を促す
    const expiredConsume = expired.filter((i) => i.expiryType === 'consume');
    const expiredBest = expired.filter((i) => i.expiryType !== 'consume');
    const c = { total: n(cnt.total), expired: n(cnt.expired), expiredConsume: n(cnt.expiredConsume), today: n(cnt.today), tomorrow: n(cnt.tomorrow), soon: n(cnt.soon) };

    // 今日の使い切りミッション：
    //   期限が明日までの在庫 ＋ 今日「使い切り」にした（期限が明日までだった）食材
    const usedToday = await mapRows(usedRows);
    const missionTargets = [...dueToday, ...dueTomorrow];
    const mission = { items: [...missionTargets, ...usedToday], done: usedToday.length, total: c.today + c.tomorrow + usedToday.length };

    const used = Number(week.find((r) => r.status === 'used')?.n ?? 0);
    const discarded = Number(week.find((r) => r.status === 'discarded')?.n ?? 0);

    return {
      today: t,
      settings,
      counts: {
        total: c.total,
        expired: c.expired,
        expiredConsume: c.expiredConsume,
        expiredBest: c.expired - c.expiredConsume,
        today: c.today,
        tomorrow: c.tomorrow,
        soon: c.soon,
        // ホームの「今日使うべき」= 賞味期限切れ＋今日まで（消費期限切れは含めない）、「期限注意」= 明日〜注意日数以内
        useToday: c.expired - c.expiredConsume + c.today,
        caution: c.tomorrow + c.soon,
        byStorage,
      },
      active, // レシピ用（server.js で使い、応答からは外す）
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
    finishItems, moveItems, deleteItem, listItems, countItems, summary, history, barcodeName, photoInUse,
  };
}

module.exports = { openDb, createRepo, ValidationError, NotFoundError, STORAGES, EXPIRY_TYPES, STATUSES, EXPIRY_SOURCES };
