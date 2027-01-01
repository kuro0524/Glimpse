import * as SQLite from 'expo-sqlite';
import * as FileSystem from 'expo-file-system/legacy';
import * as FeaturePrint from '../../modules/feature-print';
import { clearAllTempFiles } from './tempFiles';
import { logWarn } from './log';

let _db = null;
let _dbPromise = null;
let _purgePromise = null;
const PHOTOS_DIR_NAME = 'glimpse_photos/';
// 全データの消去で、写真のフォルダを切り離す時の名前（後ろに時刻が付く）。中身は消すだけで、使うことはない
const WIPED_DIR_PREFIX = 'glimpse_wiped_';
export const TRASH_RETENTION_DAYS = 7;
export const ORPHAN_ALBUM_ID = 'alb_orphan_restored';
const ORPHAN_ALBUM_NAME = '未分類';
const PROTECTED_ALBUM = 'PROTECTED_ALBUM';
// 「未分類」の名前を変えようとした時、削除しようとした時の例外か
export const isProtectedAlbumError = e => e?.message === PROTECTED_ALBUM;

function photosDir() {
  return `${FileSystem.documentDirectory}${PHOTOS_DIR_NAME}`;
}

function toFilename(stored) {
  return stored.split('/').pop();
}

function resolveUri(stored) {
  return `${photosDir()}${toFilename(stored)}`;
}

export function getPhotosDir() {
  return photosDir();
}

async function _migrateAbsolutePaths(db) {
  const uriRows = await db.getAllAsync(`SELECT id, uri FROM photos WHERE uri LIKE '%/%'`);
  for (const row of uriRows) {
    await db.runAsync(`UPDATE photos SET uri = ? WHERE id = ?`, [toFilename(row.uri), row.id]);
  }
  const thumbRows = await db.getAllAsync(`SELECT id, thumbnail FROM photos WHERE thumbnail LIKE '%/%'`);
  for (const row of thumbRows) {
    await db.runAsync(`UPDATE photos SET thumbnail = ? WHERE id = ?`, [toFilename(row.thumbnail), row.id]);
  }
}

async function _runMigrations(db) {
  const result = await db.getFirstAsync('PRAGMA user_version');
  const version = result?.user_version ?? 0;

  if (version < 1) {
    try { await db.execAsync(`ALTER TABLE photos ADD COLUMN media_type TEXT NOT NULL DEFAULT 'photo'`); } catch (_) {}
    try { await db.execAsync(`ALTER TABLE photos ADD COLUMN duration INTEGER`); } catch (_) {}
    try { await db.execAsync(`ALTER TABLE photos ADD COLUMN thumbnail TEXT`); } catch (_) {}
    await db.execAsync(`PRAGMA user_version = 1`);
  }

  if (version < 2) {
    try { await db.execAsync(`ALTER TABLE photos ADD COLUMN deleted_at INTEGER`); } catch (_) {}
    await db.execAsync(`PRAGMA user_version = 2`);
  }

  if (version < 3) {
    // 似た写真の検出に使う特徴量。photos の列にしないのは、getPhotos などが SELECT * で
    // 一覧の全件を読むため。列にすると一覧を開くたびに数KB×枚数の BLOB を読み込んでしまう。
    // 既存の表には触らないので、既存データは壊れない
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS photo_features (
        photo_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        source TEXT NOT NULL,
        data BLOB NOT NULL,
        created_at INTEGER DEFAULT (strftime('%s','now'))
      );
      PRAGMA user_version = 3;
    `);
  }

  if (version < 4) {
    // 人物ごとの検出に使う顔のデータ。既存の表には触らない。
    // photo_face_scans は「調べ終わった写真」の記録（顔が0件の写真を何度も調べ直さないため）
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS photo_faces (
        id TEXT PRIMARY KEY,
        photo_id TEXT NOT NULL,
        model_version TEXT NOT NULL,
        box_x REAL NOT NULL,
        box_y REAL NOT NULL,
        box_w REAL NOT NULL,
        box_h REAL NOT NULL,
        quality REAL,
        face_width REAL NOT NULL,
        data BLOB NOT NULL,
        created_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_photo_faces_photo ON photo_faces (photo_id);
      CREATE TABLE IF NOT EXISTS photo_face_scans (
        photo_id TEXT PRIMARY KEY,
        model_version TEXT NOT NULL,
        face_count INTEGER NOT NULL
      );
      PRAGMA user_version = 4;
    `);
  }

  if (version < 5) {
    // 人物。1つの顔は1人だけに入る。
    // person_exclusions は「この人物から外した」記録。person_id が ANY_PERSON の行は、
    // どの人物にも自動では入れない顔（人物の顔が全部外された時に付ける）
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS people (
        id TEXT PRIMARY KEY,
        album_id TEXT NOT NULL,
        name TEXT,
        created_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_people_album ON people (album_id);
      CREATE TABLE IF NOT EXISTS person_faces (
        face_id TEXT PRIMARY KEY,
        person_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_person_faces_person ON person_faces (person_id);
      CREATE TABLE IF NOT EXISTS person_exclusions (
        face_id TEXT NOT NULL,
        person_id TEXT NOT NULL,
        PRIMARY KEY (face_id, person_id)
      );
      CREATE TABLE IF NOT EXISTS face_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      PRAGMA user_version = 5;
    `);
  }
}

// 起動直後は複数の画面と自動削除が同時に getDB() を呼ぶ。以前は開いている途中で
// 別の呼び出しがデータベースをもう一度開いたり、表の作成・移行が終わる前のデータベースを
// 受け取ったりしうる作りだったので、準備は一度だけ行い、全員がその完了を待つようにする
export function getDB() {
  if (_db) return Promise.resolve(_db);
  if (!_dbPromise) {
    _dbPromise = _openDB().then(
      db => { _db = db; return db; },
      e => { _dbPromise = null; throw e; }
    );
  }
  return _dbPromise;
}

async function _openDB() {
  const conn = await SQLite.openDatabaseAsync('glimpse.db');
  await conn.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS albums (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_id TEXT,
      sort_order INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT (strftime('%s','now'))
    );
    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      album_id TEXT NOT NULL,
      uri TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      taken_at INTEGER,
      added_at INTEGER DEFAULT (strftime('%s','now')),
      sort_order INTEGER DEFAULT 0,
      is_favorite INTEGER DEFAULT 0,
      media_type TEXT NOT NULL DEFAULT 'photo',
      duration INTEGER,
      thumbnail TEXT,
      deleted_at INTEGER
    );
  `);
  const dir = photosDir();
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  }
  await _migrateAbsolutePaths(conn);
  await _runMigrations(conn);
  // 起動のたびに（データベースを開いた直後＝ -wal / -shm もできた後で）バックアップ除外を付け直す。
  // 失敗してもアプリの動作は止めない
  applyBackupExclusion().catch(e => logWarn('[Backup] 除外の設定に失敗しました', e));
  return conn;
}

// ─── まとめて書き込む ─────────────────────────────────────────────────────────

const quote = value => `'${String(value).replace(/'/g, "''")}'`;
const quoteList = values => values.map(quote).join(', ');

// 全部を書き込むか、何も書き込まないかのどちらかにする。
// 1回の execAsync にまとめるので、途中に別の書き込みが混ざらない（値は埋め込むので必ず quote を通す）
async function runAtomic(db, statements) {
  try {
    await db.execAsync(`BEGIN IMMEDIATE;\n${statements.join(';\n')};\nCOMMIT;`);
  } catch (e) {
    try { await db.execAsync('ROLLBACK'); } catch (_) {}
    throw e;
  }
}

// どの人物にも自動では入れない、という印
const ANY_PERSON = '*';

// 写真・アルバム・顔のどれかがなくなって、行き場のなくなった人物のデータを消す。
// 写真を消す・移す処理の最後に、同じ書き込みの中で必ず行う。
// ゴミ箱の写真は残っているものとして扱う（戻した時に元の人物に戻るように）
const PRUNE_PEOPLE = [
  `DELETE FROM person_faces WHERE NOT EXISTS (
     SELECT 1 FROM photo_faces f
       JOIN photos p ON p.id = f.photo_id
       JOIN people e ON e.id = person_faces.person_id AND e.album_id = p.album_id
      WHERE f.id = person_faces.face_id)`,
  `DELETE FROM people WHERE NOT EXISTS (SELECT 1 FROM person_faces a WHERE a.person_id = people.id)`,
  `DELETE FROM person_exclusions
    WHERE NOT EXISTS (SELECT 1 FROM photo_faces f WHERE f.id = person_exclusions.face_id)
       OR (person_id <> '${ANY_PERSON}'
           AND NOT EXISTS (SELECT 1 FROM people e WHERE e.id = person_exclusions.person_id))`,
];

// 写真を別のアルバムに移す。元のアルバムの人物からは外れ、外した記録も消える（顔のデータは残る）
function moveStatements(ids, targetAlbumId) {
  return [
    `DELETE FROM person_exclusions WHERE face_id IN (
       SELECT f.id FROM photo_faces f JOIN photos p ON p.id = f.photo_id
        WHERE p.id IN (${quoteList(ids)}) AND p.album_id <> ${quote(targetAlbumId)})`,
    `UPDATE photos SET album_id = ${quote(targetAlbumId)} WHERE id IN (${quoteList(ids)})`,
    ...PRUNE_PEOPLE,
  ];
}

// ─── iCloud バックアップからの除外 ────────────────────────────────────────────

const DB_NAME = 'glimpse.db';

function sqliteDir() {
  // expo-sqlite の既定の保存先（documentDirectory/SQLite）
  return `${FileSystem.documentDirectory}SQLite`;
}

// 除外するもの：写真・動画・サムネイルのフォルダ、データベースのフォルダ、
// データベース本体と関連ファイル（無いものはネイティブ側で飛ばす）
function backupExclusionPaths() {
  const db = `${sqliteDir()}/${DB_NAME}`;
  return [
    photosDir(),
    sqliteDir(),
    db,
    `${db}-wal`,
    `${db}-shm`,
    `${db}-journal`,
  ];
}

// フォルダに付けた設定は、後からその中に入ったファイル（新しく取り込んだ写真など）にも効く
async function applyBackupExclusion() {
  const result = await FeaturePrint.excludeFromBackup(backupExclusionPaths());
  if (__DEV__) {
    if (result == null) {
      console.log('[Backup] このアプリにはバックアップ除外の機能がありません（作り直す前の開発用アプリ）');
    } else {
      const short = p => p.replace(FileSystem.documentDirectory, '');
      console.log('[Backup] バックアップから除外:', Object.entries(result).map(([p, v]) => `${short(p)}=${v}`).join(', '));
    }
  }
  return result;
}

// ─── Albums ──────────────────────────────────────────────────────────────────

export async function getAlbums(parentId = null) {
  const db = await getDB();
  if (parentId === null) {
    return db.getAllAsync(
      `SELECT * FROM albums WHERE parent_id IS NULL ORDER BY sort_order ASC, created_at ASC`
    );
  }
  return db.getAllAsync(
    `SELECT * FROM albums WHERE parent_id = ? ORDER BY sort_order ASC, created_at ASC`,
    [parentId]
  );
}

export async function getAllAlbums() {
  const db = await getDB();
  return db.getAllAsync(`SELECT * FROM albums ORDER BY sort_order ASC, name ASC`);
}

export async function createAlbum(name, parentId = null) {
  const db = await getDB();
  const id = `alb_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const row = await db.getFirstAsync(
    `SELECT MAX(sort_order) AS m FROM albums WHERE parent_id IS ?`, [parentId]
  );
  await db.runAsync(
    `INSERT INTO albums (id, name, parent_id, sort_order) VALUES (?, ?, ?, ?)`,
    [id, name, parentId, (row?.m ?? -1) + 1]
  );
  return id;
}

export async function renameAlbum(id, name) {
  if (id === ORPHAN_ALBUM_ID) throw new Error(PROTECTED_ALBUM);
  const db = await getDB();
  await db.runAsync(`UPDATE albums SET name = ? WHERE id = ?`, [name, id]);
}

export async function deleteAlbum(id) {
  if (id === ORPHAN_ALBUM_ID) throw new Error(PROTECTED_ALBUM);
  const db = await getDB();
  await db.runAsync(
    `UPDATE photos SET deleted_at = ? WHERE album_id = ? AND deleted_at IS NULL`,
    [Math.floor(Date.now() / 1000), id]
  );
  const subs = await db.getAllAsync(`SELECT id FROM albums WHERE parent_id = ?`, [id]);
  for (const s of subs) await deleteAlbum(s.id);
  // 写真はゴミ箱に残るが、人物・名前・顔のデータはここで消す。
  // 写真を戻すと別のアルバムに入るので、その時は顔を調べ直す
  const inAlbum = `SELECT id FROM photos WHERE album_id = ${quote(id)}`;
  await runAtomic(db, [
    `DELETE FROM photo_faces WHERE photo_id IN (${inAlbum})`,
    `DELETE FROM photo_face_scans WHERE photo_id IN (${inAlbum})`,
    `DELETE FROM people WHERE album_id = ${quote(id)}`,
    `DELETE FROM albums WHERE id = ${quote(id)}`,
    ...PRUNE_PEOPLE,
  ]);
}

// ZIPの取り込みに失敗した時、途中まで入れたものを消す（「削除済み」には入れない）。
// albumIds と filenames は、その取り込みで新しく作ったものだけを渡すこと
export async function discardImport(albumIds, filenames) {
  if (albumIds.length > 0) {
    const db = await getDB();
    const albums = quoteList(albumIds);
    const inAlbums = `SELECT id FROM photos WHERE album_id IN (${albums})`;
    await runAtomic(db, [
      `DELETE FROM photo_features WHERE photo_id IN (${inAlbums})`,
      `DELETE FROM photo_faces WHERE photo_id IN (${inAlbums})`,
      `DELETE FROM photo_face_scans WHERE photo_id IN (${inAlbums})`,
      `DELETE FROM photos WHERE album_id IN (${albums})`,
      `DELETE FROM people WHERE album_id IN (${albums})`,
      `DELETE FROM albums WHERE id IN (${albums})`,
      ...PRUNE_PEOPLE,
    ]);
  }
  let failure = null;
  for (const name of filenames) {
    try { await FileSystem.deleteAsync(resolveUri(name), { idempotent: true }); } catch (e) { failure = e; }
  }
  if (failure) throw failure; // 残りも消し終えてから、消せなかったことを伝える
}

export async function reorderAlbums(orderedIds) {
  const db = await getDB();
  for (let i = 0; i < orderedIds.length; i++) {
    await db.runAsync(`UPDATE albums SET sort_order = ? WHERE id = ?`, [i, orderedIds[i]]);
  }
}

export async function getAlbumThumbnailUris(albumId) {
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT uri, thumbnail FROM photos WHERE album_id = ? AND deleted_at IS NULL ORDER BY added_at ASC LIMIT 4`, [albumId]
  );
  return rows.map(r => resolveUri(r.thumbnail ?? r.uri));
}

export async function getAlbumPhotoCount(albumId) {
  const db = await getDB();
  const row = await db.getFirstAsync(
    `WITH RECURSIVE sub(id) AS (
       SELECT ?
       UNION ALL
       SELECT a.id FROM albums a JOIN sub s ON a.parent_id = s.id
     )
     SELECT COUNT(*) AS n FROM photos WHERE album_id IN (SELECT id FROM sub) AND deleted_at IS NULL`,
    [albumId]
  );
  return row?.n ?? 0;
}

// ─── Photos ───────────────────────────────────────────────────────────────────

function resolveRow(r) {
  return {
    ...r,
    uri: resolveUri(r.uri),
    thumbnailUri: r.thumbnail ? resolveUri(r.thumbnail) : null,
  };
}

export async function getPhotoById(id) {
  const db = await getDB();
  const row = await db.getFirstAsync(`SELECT * FROM photos WHERE id = ?`, [id]);
  if (!row) return null;
  return resolveRow(row);
}

export async function getPhotos(albumId, sortBy = 'added_at') {
  const db = await getDB();
  const [col, dir] =
    sortBy === 'taken_at' ? ['COALESCE(taken_at, added_at)', 'DESC'] :
    sortBy === 'manual'   ? ['sort_order', 'ASC'] :
                            ['added_at', 'DESC'];
  const rows = await db.getAllAsync(
    `SELECT * FROM photos WHERE album_id = ? AND deleted_at IS NULL ORDER BY ${col} ${dir}, id DESC`, [albumId]
  );
  return rows.map(resolveRow);
}

export async function getDeletedPhotos() {
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT * FROM photos WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC`
  );
  return rows.map(resolveRow);
}

// 写真のフォルダへのコピー。全データの消去と重なったら、コピーを残さない。
// epoch には、取り込みを始める前の getWipeEpoch() を渡す
const copying = new Set();
export async function copyIntoPhotos(from, filename, epoch) {
  assertNotWiped(epoch);
  const copy = (async () => {
    try {
      await FileSystem.copyAsync({ from, to: resolveUri(filename) });
      assertNotWiped(epoch);
    } catch (e) {
      // 途中までのファイルも残さない
      try { await FileSystem.deleteAsync(resolveUri(filename), { idempotent: true }); } catch (_) {}
      throw e;
    }
  })();
  copying.add(copy);
  try {
    await copy;
  } finally {
    copying.delete(copy);
  }
}

// 写真の行を入れる。アルバムがなくなっていたら（全データの消去など）入れずに例外にする。
// 確認と書き込みを1つの文で行うので、間に消去が入ることはない
export async function insertPhotoRow(albumId, columns) {
  const db = await getDB();
  const names = Object.keys(columns);
  const result = await db.runAsync(
    `INSERT INTO photos (album_id, ${names.join(', ')})
     SELECT ?, ${names.map(() => '?').join(', ')} WHERE EXISTS (SELECT 1 FROM albums WHERE id = ?)`,
    [albumId, ...Object.values(columns), albumId]
  );
  if (result.changes === 0) throw new Error('取り込み先のアルバムがありません');
}

export async function importMedia(albumId, sourceUri, meta = {}, epoch = wipeEpoch) {
  const db = await getDB();
  const id = `med_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const srcPath = sourceUri.split('?')[0];
  const srcExt = srcPath.split('.').pop()?.toLowerCase() || (meta.mediaType === 'video' ? 'mp4' : 'jpg');
  const filename = `${id}.${srcExt}`;
  let thumbFilename = null;
  await copyIntoPhotos(sourceUri, filename, epoch);
  try {
    if (meta.thumbnailUri) {
      const tSrcPath = meta.thumbnailUri.split('?')[0];
      const tExt = tSrcPath.split('.').pop()?.toLowerCase() || 'jpg';
      thumbFilename = `${id}_thumb.${tExt}`;
      await copyIntoPhotos(meta.thumbnailUri, thumbFilename, epoch);
    }

    const row = await db.getFirstAsync(
      `SELECT MAX(sort_order) AS m FROM photos WHERE album_id = ?`, [albumId]
    );
    await insertPhotoRow(albumId, {
      id,
      uri: filename,
      thumbnail: thumbFilename,
      width: meta.width ?? null,
      height: meta.height ?? null,
      taken_at: meta.takenAt ?? null,
      added_at: meta.addedAt ?? Math.floor(Date.now() / 1000),
      sort_order: (row?.m ?? -1) + 1,
      media_type: meta.mediaType ?? 'photo',
      duration: meta.duration ?? null,
    });
  } catch (e) {
    for (const name of [filename, thumbFilename].filter(Boolean)) {
      try { await FileSystem.deleteAsync(resolveUri(name), { idempotent: true }); } catch (_) {}
    }
    throw e;
  }
  return { id, uri: resolveUri(filename) };
}

export async function deletePhotos(ids) {
  const db = await getDB();
  const now = Math.floor(Date.now() / 1000);
  for (const id of ids) {
    await db.runAsync(`UPDATE photos SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`, [now, id]);
  }
}

// Returns the id of the album that holds photos restored from trash whose
// original album no longer exists. Created lazily on first use.
async function getOrCreateOrphanAlbum() {
  const db = await getDB();
  const existing = await db.getFirstAsync(`SELECT id FROM albums WHERE id = ?`, [ORPHAN_ALBUM_ID]);
  if (existing) return ORPHAN_ALBUM_ID;
  await db.runAsync(
    `INSERT INTO albums (id, name, parent_id, sort_order) VALUES (?, ?, NULL, 0)`,
    [ORPHAN_ALBUM_ID, ORPHAN_ALBUM_NAME]
  );
  return ORPHAN_ALBUM_ID;
}

// 復元と完全な削除が同じ写真で重ならないよう、1枚ずつ順番に行う
// （自動削除がファイルを消している途中で復元すると、ファイルのない写真がアルバムに戻ってしまう）
let trashQueue = Promise.resolve();
function inTrashQueue(job) {
  const result = trashQueue.then(job);
  trashQueue = result.catch(() => {});
  return result;
}

export async function restorePhotos(ids) {
  const db = await getDB();
  for (const id of ids) await inTrashQueue(() => restoreOne(db, id));
}

async function restoreOne(db, id) {
  const photo = await db.getFirstAsync(`SELECT album_id FROM photos WHERE id = ? AND deleted_at IS NOT NULL`, [id]);
  if (!photo) return;
  const album = await db.getFirstAsync(`SELECT id FROM albums WHERE id = ?`, [photo.album_id]);
  if (album) {
    await db.runAsync(`UPDATE photos SET deleted_at = NULL WHERE id = ?`, [id]);
  } else {
    const orphanAlbumId = await getOrCreateOrphanAlbum();
    await runAtomic(db, [
      ...moveStatements([id], orphanAlbumId),
      `UPDATE photos SET deleted_at = NULL WHERE id = ${quote(id)}`,
    ]);
  }
}

const retentionCutoff = () => Math.floor(Date.now() / 1000) - TRASH_RETENTION_DAYS * 86400;

// 「削除済み」の写真を完全に消す。ファイルがなくなったことを確かめてから、記録を消す。
// 消せなかったものは「削除済み」に残し、期限切れの扱いにして、次の自動削除でやり直す。
// deletedBefore を渡すと、その時刻までに削除したものだけを消す。
// 戻り値: { deleted, failed } それぞれの件数
export async function permanentlyDeletePhotos(ids, { deletedBefore = Number.MAX_SAFE_INTEGER } = {}) {
  const db = await getDB();
  let deleted = 0;
  let failed = 0;
  for (const id of ids) {
    await inTrashQueue(async () => {
      try {
        if (await deleteOneForever(db, id, deletedBefore)) deleted++;
      } catch (e) {
        failed++;
        logWarn('[Trash] 完全に削除できませんでした', e, id);
        try {
          await db.runAsync(
            `UPDATE photos SET deleted_at = MIN(deleted_at, ?) WHERE id = ? AND deleted_at IS NOT NULL`,
            [retentionCutoff(), id]
          );
        } catch (_) {}
      }
    });
  }
  return { deleted, failed };
}

async function deleteOneForever(db, id, deletedBefore) {
  // 順番を待つ間に復元されていることがあるので、消す直前に確かめる
  const row = await db.getFirstAsync(
    `SELECT uri, thumbnail FROM photos WHERE id = ? AND deleted_at IS NOT NULL AND deleted_at <= ?`,
    [id, deletedBefore]
  );
  if (!row) return false;
  // サムネイルを先に消す。途中で失敗しても、写真・動画の本体は残っているので復元できる
  for (const stored of [row.thumbnail, row.uri]) {
    if (stored) await deletePhotoFile(db, id, toFilename(stored));
  }
  await runAtomic(db, [
    `DELETE FROM photos WHERE id = ${quote(id)}`,
    `DELETE FROM photo_features WHERE photo_id = ${quote(id)}`,
    `DELETE FROM photo_faces WHERE photo_id = ${quote(id)}`,
    `DELETE FROM photo_face_scans WHERE photo_id = ${quote(id)}`,
    ...PRUNE_PEOPLE,
  ]);
  return true;
}

// 写真のファイルを1つ消し、なくなったことを確かめる。もともとなければ、消えたものとして扱う
async function deletePhotoFile(db, photoId, filename) {
  if (!filename || filename === '.' || filename === '..') return; // フォルダごと消さないように
  const shared = await db.getFirstAsync(
    `SELECT id FROM photos WHERE id <> ? AND (uri = ? OR thumbnail = ?)`, [photoId, filename, filename]
  );
  if (shared) return; // ほかの写真が使っているファイルは残す
  const uri = resolveUri(filename);
  let error = null;
  try { await FileSystem.deleteAsync(uri, { idempotent: true }); } catch (e) { error = e; }
  if ((await FileSystem.getInfoAsync(uri)).exists) throw error ?? new Error('ファイルを消せませんでした');
}

const trashChangeListeners = new Set();

// Notified whenever items are purged from trash outside of a direct user action
// on the currently mounted trash screen (e.g. the startup/foreground auto-purge).
export function onTrashChanged(listener) {
  trashChangeListeners.add(listener);
  return () => trashChangeListeners.delete(listener);
}

// Permanently deletes trash items older than TRASH_RETENTION_DAYS. Safe to call
// repeatedly (e.g. on every app launch/foreground); it's a no-op when nothing has expired.
// 起動時と前面復帰時が続いた場合などに二重に走らないよう、実行中ならその完了を待つだけにする
export function purgeExpiredTrash() {
  if (!_purgePromise) {
    _purgePromise = _purgeExpiredTrash().finally(() => { _purgePromise = null; });
  }
  return _purgePromise;
}

async function _purgeExpiredTrash() {
  const db = await getDB();
  const cutoff = retentionCutoff();
  const rows = await db.getAllAsync(
    `SELECT id FROM photos WHERE deleted_at IS NOT NULL AND deleted_at <= ?`, [cutoff]
  );
  if (rows.length === 0) return;
  await permanentlyDeletePhotos(rows.map(r => r.id), { deletedBefore: cutoff }); // 失敗した分は次回やり直す
  trashChangeListeners.forEach(fn => fn());
}

// ─── Feature prints（似た写真の検出） ──────────────────────────────────────────

// アルバム内（ゴミ箱を除く）で、指定のリビジョンの特徴量がまだ無い写真・動画。
// 特徴量の計算に使う画像のパス（動画はサムネイル）も返す。動画でサムネイルが無いものは除く
export async function getPhotosMissingFeature(albumId, revision) {
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT p.id, p.uri, p.thumbnail, p.media_type
       FROM photos p
       LEFT JOIN photo_features f ON f.photo_id = p.id AND f.revision = ?
      WHERE p.album_id = ? AND p.deleted_at IS NULL AND f.photo_id IS NULL
      ORDER BY COALESCE(p.taken_at, p.added_at) ASC, p.id ASC`,
    [revision, albumId]
  );
  return rows
    .filter(r => r.media_type !== 'video' || r.thumbnail)
    .map(r => ({
      id: r.id,
      mediaType: r.media_type,
      source: r.media_type === 'video' ? 'thumbnail' : 'original',
      imageUri: resolveUri(r.media_type === 'video' ? r.thumbnail : r.uri),
    }));
}

// 計算している間に写真がなくなっていたら（全データの消去など）、何も残さない
export async function saveFeaturePrint(photoId, revision, source, data) {
  const db = await getDB();
  await db.runAsync(
    `INSERT OR REPLACE INTO photo_features (photo_id, revision, source, data, created_at)
     SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM photos WHERE id = ?)`,
    [photoId, revision, source, data, Math.floor(Date.now() / 1000), photoId]
  );
}

// アルバム内の特徴量（指定のリビジョンのものだけ）。撮影日時の順に並べて返す
export async function getAlbumFeaturePrints(albumId, revision) {
  const db = await getDB();
  return db.getAllAsync(
    `SELECT p.id, p.media_type, COALESCE(p.taken_at, p.added_at) AS t, f.data
       FROM photos p
       JOIN photo_features f ON f.photo_id = p.id AND f.revision = ?
      WHERE p.album_id = ? AND p.deleted_at IS NULL
      ORDER BY t ASC, p.id ASC`,
    [revision, albumId]
  );
}

// アルバム内の特徴量を少しずつ読む（全部を一度に読み込まないため）。並びは id 順
export async function getAlbumFeaturePrintsPage(albumId, revision, limit, offset) {
  const db = await getDB();
  return db.getAllAsync(
    `SELECT p.id, f.data
       FROM photos p
       JOIN photo_features f ON f.photo_id = p.id AND f.revision = ?
      WHERE p.album_id = ? AND p.deleted_at IS NULL
      ORDER BY p.id ASC
      LIMIT ? OFFSET ?`,
    [revision, albumId, limit, offset]
  );
}

// ─── Faces（人物ごとの検出） ───────────────────────────────────────────────────
// 顔のデータは、ZIPなどの書き出しには入れない

// 顔を調べる画像（動画はサムネイル）
function faceImageUri(row) {
  return resolveUri(row.media_type === 'video' ? row.thumbnail : row.uri);
}

// アルバム内（ゴミ箱を除く）で、今のモデルでまだ顔を調べていない写真・動画。サムネイルの無い動画は除く
export async function getPhotosMissingFaceScan(albumId, modelVersion) {
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT p.id, p.uri, p.thumbnail, p.media_type
       FROM photos p
       LEFT JOIN photo_face_scans s ON s.photo_id = p.id AND s.model_version = ?
      WHERE p.album_id = ? AND p.deleted_at IS NULL AND s.photo_id IS NULL
      ORDER BY COALESCE(p.taken_at, p.added_at) ASC, p.id ASC`,
    [modelVersion, albumId]
  );
  return rows
    .filter(r => r.media_type !== 'video' || r.thumbnail)
    .map(r => ({ id: r.id, imageUri: faceImageUri(r) }));
}

// 顔のデータをすべて消すたびに増える。消す前に始まった計算の結果を、消した後に保存しないために使う
let faceDataEpoch = 0;
export function getFaceDataEpoch() {
  return faceDataEpoch;
}

// 1枚分の顔を保存する。調べている間に写真が削除されていたら、何も残さない。
// epoch には、調べ始める前の getFaceDataEpoch() を渡す
export async function savePhotoFaces(photoId, modelVersion, faces, epoch = faceDataEpoch) {
  const db = await getDB();
  if (epoch !== faceDataEpoch) return;
  const id = quote(photoId);
  const version = quote(modelVersion);
  const now = Math.floor(Date.now() / 1000);
  const number = v => (Number.isFinite(v) ? String(v) : 'NULL');
  const photoExists = `WHERE EXISTS (SELECT 1 FROM photos WHERE id = ${id} AND deleted_at IS NULL)`;
  await runAtomic(db, [
    `DELETE FROM photo_face_scans WHERE photo_id = ${id}`,
    `DELETE FROM photo_faces WHERE photo_id = ${id}`,
    ...PRUNE_PEOPLE,
    ...faces.map((f, i) => {
      const bytes = new Uint8Array(f.embedding.buffer, f.embedding.byteOffset, f.embedding.byteLength);
      const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      const values = [...f.box, f.quality, f.faceWidth].map(number).join(', ');
      return `INSERT INTO photo_faces
          (id, photo_id, model_version, box_x, box_y, box_w, box_h, quality, face_width, data, created_at)
        SELECT ${quote(`${photoId}_f${i}`)}, ${id}, ${version}, ${values}, x'${hex}', ${now} ${photoExists}`;
    }),
    `INSERT INTO photo_face_scans (photo_id, model_version, face_count)
     SELECT ${id}, ${version}, ${faces.length} ${photoExists}`,
  ]);
}

// アルバム内の顔（撮影日時の順）と、写真の枚数の内訳
export async function getAlbumFaces(albumId, modelVersion) {
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT f.*, p.uri, p.thumbnail, p.media_type
       FROM photos p
       JOIN photo_face_scans s ON s.photo_id = p.id AND s.model_version = ?
       JOIN photo_faces f ON f.photo_id = p.id AND f.model_version = s.model_version
      WHERE p.album_id = ? AND p.deleted_at IS NULL
      ORDER BY COALESCE(p.taken_at, p.added_at) ASC, p.id ASC, f.box_x ASC, f.id ASC`,
    [modelVersion, albumId]
  );
  const counts = await db.getFirstAsync(
    `SELECT COALESCE(SUM(s.photo_id IS NULL), 0) AS unscanned,
            COALESCE(SUM(s.face_count = 0), 0) AS withoutFaces
       FROM photos p
       LEFT JOIN photo_face_scans s ON s.photo_id = p.id AND s.model_version = ?
      WHERE p.album_id = ? AND p.deleted_at IS NULL`,
    [modelVersion, albumId]
  );
  return {
    faces: rows.map(r => ({
      id: r.id,
      photoId: r.photo_id,
      imageUri: faceImageUri(r),
      box: [r.box_x, r.box_y, r.box_w, r.box_h],
      quality: r.quality,
      faceWidth: r.face_width,
      // 読み出したデータの置き場所は4バイト境界とは限らないので、写してから数字に戻す
      embedding: new Float32Array(r.data.slice().buffer),
    })),
    counts: { unscanned: counts.unscanned, withoutFaces: counts.withoutFaces },
  };
}

// ─── People（人物） ──────────────────────────────────────────────────────────

// 顔の特徴を計算して保存することに同意したか
export async function getFaceConsent() {
  const db = await getDB();
  const row = await db.getFirstAsync(`SELECT value FROM face_settings WHERE key = 'consent'`);
  return row?.value === '1';
}

export async function setFaceConsent() {
  const db = await getDB();
  await db.runAsync(`INSERT OR REPLACE INTO face_settings (key, value) VALUES ('consent', '1')`);
}

const DELETE_FACE_DATA = [
  'DELETE FROM person_faces', 'DELETE FROM person_exclusions', 'DELETE FROM people',
  'DELETE FROM photo_faces', 'DELETE FROM photo_face_scans', 'DELETE FROM face_settings',
];

// 消した内容は、しばらく glimpse.db-wal に残る。それも空にする（できなくても削除自体は終わっている）
async function flushDeleted(db) {
  try { await db.getFirstAsync('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
}

// 顔の特徴、人物、名前、手直し、同意の記録をすべて消す（写真は消さない）
export async function deleteAllFaceData() {
  const db = await getDB();
  faceDataEpoch++;
  await runAtomic(db, DELETE_FACE_DATA);
  await flushDeleted(db);
}

// 人物に分けるための、アルバム内のすべての顔。ゴミ箱の写真の顔も含む（inTrash）
export async function getFacesForGrouping(albumId, modelVersion) {
  const db = await getDB();
  const [rows, exclusions] = await Promise.all([
    db.getAllAsync(
      `SELECT f.id, f.photo_id, f.quality, f.data, a.person_id, p.deleted_at
         FROM photos p
         JOIN photo_faces f ON f.photo_id = p.id AND f.model_version = ?
         LEFT JOIN person_faces a ON a.face_id = f.id
        WHERE p.album_id = ?
        ORDER BY COALESCE(p.taken_at, p.added_at) ASC, p.id ASC, f.box_x ASC, f.id ASC`,
      [modelVersion, albumId]
    ),
    db.getAllAsync(
      `SELECT x.face_id, x.person_id
         FROM person_exclusions x
         JOIN photo_faces f ON f.id = x.face_id
         JOIN photos p ON p.id = f.photo_id
        WHERE p.album_id = ?`,
      [albumId]
    ),
  ]);
  const excluded = new Map();
  for (const x of exclusions) {
    if (!excluded.has(x.face_id)) excluded.set(x.face_id, new Set());
    excluded.get(x.face_id).add(x.person_id);
  }
  return rows.map(r => ({
    id: r.id,
    photoId: r.photo_id,
    quality: r.quality,
    embedding: new Float32Array(r.data.slice().buffer),
    personId: r.person_id ?? null,
    inTrash: r.deleted_at != null,
    excludedFrom: excluded.get(r.id) ?? new Set(),
    neverGroup: excluded.get(r.id)?.has(ANY_PERSON) ?? false,
  }));
}

// どの人物にも入っていない顔の id（ゴミ箱の写真と、自動で入れない顔を除く）
export async function getUnassignedFaceIds(albumId, modelVersion) {
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT f.id
       FROM photos p
       JOIN photo_faces f ON f.photo_id = p.id AND f.model_version = ?
      WHERE p.album_id = ? AND p.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM person_faces a WHERE a.face_id = f.id)
        AND NOT EXISTS (SELECT 1 FROM person_exclusions x WHERE x.face_id = f.id AND x.person_id = '${ANY_PERSON}')
      ORDER BY f.id`,
    [modelVersion, albumId]
  );
  return rows.map(r => r.id);
}

// 自動で分けた結果を保存する。entries: [{ personId, isNew, faceIds }]
// 計算している間に、写真の移動・削除や手直しがあった顔は入れない（手直しの方を優先する）
export async function addFacesToPeople(albumId, entries, epoch) {
  const db = await getDB();
  if (epoch !== faceDataEpoch || entries.length === 0) return;
  const now = Math.floor(Date.now() / 1000);
  await runAtomic(db, [
    ...entries.flatMap(({ personId, isNew, faceIds }) => [
      ...(isNew
        ? [`INSERT INTO people (id, album_id, name, created_at)
            VALUES (${quote(personId)}, ${quote(albumId)}, NULL, ${now})`]
        : []),
      `INSERT OR IGNORE INTO person_faces (face_id, person_id)
       SELECT f.id, e.id
         FROM photo_faces f
         JOIN photos p ON p.id = f.photo_id
         JOIN people e ON e.id = ${quote(personId)} AND e.album_id = p.album_id
        WHERE f.id IN (${quoteList(faceIds)}) AND p.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM person_exclusions x
             WHERE x.face_id = f.id AND x.person_id IN (e.id, '${ANY_PERSON}'))`,
    ]),
    ...PRUNE_PEOPLE,
  ]);
}

// アルバム内の人物と、その顔（ゴミ箱の写真の顔は除く。1つも残らない人物は返さない）
export async function getAlbumPeople(albumId) {
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT e.id AS person_id, e.name, f.id, f.photo_id, f.box_x, f.box_y, f.box_w, f.box_h,
            f.quality, f.face_width, p.uri, p.thumbnail, p.media_type
       FROM people e
       JOIN person_faces a ON a.person_id = e.id
       JOIN photo_faces f ON f.id = a.face_id
       JOIN photos p ON p.id = f.photo_id
      WHERE e.album_id = ? AND p.deleted_at IS NULL
      ORDER BY e.created_at ASC, e.id ASC, f.id ASC`,
    [albumId]
  );
  const people = new Map();
  for (const r of rows) {
    if (!people.has(r.person_id)) people.set(r.person_id, { id: r.person_id, name: r.name ?? null, faces: [] });
    people.get(r.person_id).faces.push({
      id: r.id,
      photoId: r.photo_id,
      imageUri: faceImageUri(r),
      box: [r.box_x, r.box_y, r.box_w, r.box_h],
      quality: r.quality,
      faceWidth: r.face_width,
    });
  }
  return [...people.values()];
}

export async function renamePerson(personId, name) {
  const db = await getDB();
  await db.runAsync(`UPDATE people SET name = ? WHERE id = ?`, [name, personId]);
}

// sourceId の人物を targetId の人物に合わせる。名前は相手のものを残し、なければ元の名前を使う
export async function mergePeople(sourceId, targetId) {
  const db = await getDB();
  const rows = await db.getAllAsync(`SELECT id, album_id FROM people WHERE id IN (?, ?)`, [sourceId, targetId]);
  if (rows.length !== 2 || rows[0].album_id !== rows[1].album_id) throw new Error('PERSON_NOT_FOUND');
  const source = quote(sourceId);
  const target = quote(targetId);
  await runAtomic(db, [
    `UPDATE people SET name = COALESCE(name, (SELECT name FROM people WHERE id = ${source})) WHERE id = ${target}`,
    `UPDATE person_faces SET person_id = ${target} WHERE person_id = ${source}`,
    // 外した記録も引き継ぐ。ただし、まとめた後の人物に入っている顔の記録は消す（その顔は残す）
    `INSERT OR IGNORE INTO person_exclusions (face_id, person_id)
     SELECT face_id, ${target} FROM person_exclusions WHERE person_id = ${source}`,
    `DELETE FROM person_exclusions
      WHERE person_id = ${target}
        AND face_id IN (SELECT face_id FROM person_faces WHERE person_id = ${target})`,
    `DELETE FROM people WHERE id = ${source}`,
    ...PRUNE_PEOPLE,
  ]);
}

// 選んだ写真に写っている顔を、この人物から外す（写真は消さない）
export async function removePhotosFromPerson(personId, photoIds) {
  const db = await getDB();
  if (photoIds.length === 0) return;
  const person = quote(personId);
  const removed = `SELECT a.face_id FROM person_faces a JOIN photo_faces f ON f.id = a.face_id
                    WHERE a.person_id = ${person} AND f.photo_id IN (${quoteList(photoIds)})`;
  await runAtomic(db, [
    `INSERT OR IGNORE INTO person_exclusions (face_id, person_id) SELECT face_id, ${person} FROM (${removed})`,
    `DELETE FROM person_faces WHERE face_id IN (${removed})`,
    // 見えている顔が全部外されたら、外した顔だけで同じ人物を作り直さないよう「人物なし」に置く
    `INSERT OR IGNORE INTO person_exclusions (face_id, person_id)
     SELECT x.face_id, '${ANY_PERSON}' FROM person_exclusions x
      WHERE x.person_id = ${person}
        AND NOT EXISTS (SELECT 1 FROM person_faces a WHERE a.face_id = x.face_id)
        AND NOT EXISTS (
          SELECT 1 FROM person_faces a
            JOIN photo_faces f ON f.id = a.face_id
            JOIN photos p ON p.id = f.photo_id
           WHERE a.person_id = ${person} AND p.deleted_at IS NULL)`,
    ...PRUNE_PEOPLE,
  ]);
}

export async function toggleFavorite(id) {
  const db = await getDB();
  await db.runAsync(
    `UPDATE photos SET is_favorite = CASE WHEN is_favorite = 1 THEN 0 ELSE 1 END WHERE id = ?`,
    [id]
  );
  const row = await db.getFirstAsync(`SELECT is_favorite FROM photos WHERE id = ?`, [id]);
  return row?.is_favorite === 1;
}

export async function movePhotos(ids, targetAlbumId) {
  const db = await getDB();
  if (ids.length === 0) return;
  await runAtomic(db, moveStatements(ids, targetAlbumId));
}

// ─── 全データの消去 ───────────────────────────────────────────────────────────
// 呼び出しは utils/wipe.js から（途中で終わった時の続きも、そこで扱う）

// 消去を始めた回数。長くかかる処理が、消去の後に続きを書き込まないために使う
let wipeEpoch = 0;
export const getWipeEpoch = () => wipeEpoch;

// epoch を控えた後に全データが消去されていたら、処理を止める
export function assertNotWiped(epoch) {
  if (epoch !== wipeEpoch) throw new Error('データが消去されたため中止しました');
}

const DELETE_ALL_ROWS = ['DELETE FROM photos', 'DELETE FROM albums', 'DELETE FROM photo_features', ...DELETE_FACE_DATA];

async function listDir(path) {
  const info = await FileSystem.getInfoAsync(path);
  return info.exists ? FileSystem.readDirectoryAsync(path) : [];
}

// 切り離した写真のフォルダを消す。消えたことを確かめ、残っていればもう一度消す。
// 起動のたびにも呼び、前回消し切れなかったものを消す。今の写真のフォルダには触れない。
// 戻り値: 全部消えたか
export async function removeWipedPhotos() {
  const root = FileSystem.documentDirectory;
  const find = async () => (await FileSystem.readDirectoryAsync(root)).filter(name => /^glimpse_wiped_\d+$/.test(name));
  let names = await find();
  for (let i = 0; i < 2 && names.length > 0; i++) {
    for (const name of names) {
      try {
        await FileSystem.deleteAsync(`${root}${name}`, { idempotent: true });
      } catch (e) {
        logWarn('[Wipe] 写真のフォルダを消せませんでした', e);
      }
    }
    names = await find();
  }
  return names.length === 0;
}

// 写真のフォルダを空にする。先にフォルダごと名前を変えて切り離すので、消し切れずに残っても、
// 新しく取り込んだ写真と混ざらない（残りは次の起動時に removeWipedPhotos が消す）
async function discardPhotosDir() {
  const dir = photosDir();
  if ((await listDir(dir)).length > 0) {
    try {
      await FileSystem.moveAsync({ from: dir, to: `${FileSystem.documentDirectory}${WIPED_DIR_PREFIX}${Date.now()}` });
    } catch (e) {
      logWarn('[Wipe] 写真のフォルダを切り離せませんでした', e);
    }
  }
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  // 切り離せなかった時は、中身を1つずつ消す
  let names = await listDir(dir);
  for (let i = 0; i < 2 && names.length > 0; i++) {
    for (const name of names) {
      try { await FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true }); } catch (_) {}
    }
    names = await listDir(dir);
  }
  if (names.length > 0) throw new Error(`${names.length}個のファイルを消せませんでした`);
}

// 途中で失敗しても、消せるものはすべて消してから例外にする
export async function wipeAllData() {
  wipeEpoch++;
  faceDataEpoch++;
  let failure = null;
  const attempt = async step => {
    try { await step(); } catch (e) { failure = failure ?? e; }
  };
  const deleteRows = async () => {
    const db = await getDB();
    await runAtomic(db, DELETE_ALL_ROWS);
    await flushDeleted(db);
  };

  await attempt(deleteRows);
  // 取り込み中のコピーは、消去に気づいて自分で消えるので、それを待つ（終わらなくても5秒で先に進む）
  if (copying.size > 0) {
    await Promise.race([Promise.allSettled([...copying]), new Promise(resolve => setTimeout(resolve, 5000))]);
  }
  await attempt(discardPhotosDir);
  try { await removeWipedPhotos(); } catch (_) {} // 残っても、次の起動時に消す
  try { await clearAllTempFiles(); } catch (_) {} // 取り込み・書き出しの途中のコピーも残さない
  await attempt(deleteRows); // 消している間に、ほかの処理が書き込んだもの
  if (failure) throw failure;
  // フォルダを作り直したので、除外の設定も付け直す
  try { await applyBackupExclusion(); } catch (_) {}
}
