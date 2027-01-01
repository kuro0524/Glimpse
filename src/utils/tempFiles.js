// 取り込み・書き出しの途中でキャッシュにできるコピーの後始末。
// 消すのはキャッシュの中の、下に挙げた名前のものだけ。写真のフォルダ（glimpse_photos）と
// データベースは documentDirectory にあり、ここからは触れない。
import * as FileSystem from 'expo-file-system/legacy';
import { logWarn } from './log';

// 選択画面やサムネイル作成のライブラリが、コピーを置くフォルダ
const FOLDERS = ['ImagePicker', 'DocumentPicker', 'VideoThumbnails'];

// アプリがキャッシュの直下に作るもの。顔モデルのキャッシュ（glimpse-face-print）は当てはまらない
const OWN_NAMES = [
  /^glimpse_export_/,
  /^glimpse_import_/,
  /^glimpse_.*\.zip$/,
  /^glimpse_backup_/, // 以前あった全体バックアップの残り。今は作らない
];

// 使用中のフォルダ。同じフォルダを使う処理が重なっている間は消さない
const holds = new Set();
const isHeld = folder => [...holds].some(h => h.folders.includes(folder));

async function list(path) {
  try {
    return await FileSystem.readDirectoryAsync(path);
  } catch (_) {
    return []; // フォルダがまだない
  }
}

async function remove(relativePath) {
  const root = FileSystem.cacheDirectory;
  // root が取れない時に、キャッシュの外を指す場所を作らない
  if (!root || relativePath.split('/').some(part => !part || part === '.' || part === '..')) return;
  try {
    await FileSystem.deleteAsync(`${root}${relativePath}`, { idempotent: true });
  } catch (e) {
    logWarn('[Temp] 一時ファイルを消せませんでした', e);
  }
}

// フォルダの中身を消す（フォルダ自体は残す）。先に一覧を取るので、後からできたものは消さない
async function clearFolder(folder, { force = false } = {}) {
  const names = await list(`${FileSystem.cacheDirectory}${folder}`);
  if (!force && isHeld(folder)) return; // 一覧を取る間に次の処理が始まった。その処理の終わりに消す
  for (const name of names) await remove(`${folder}/${name}`);
}

// 選択画面を開く前に呼ぶ。戻り値の関数を、成功・失敗・キャンセルのどれでも最後に呼ぶと、コピーを消す
export function holdTempFiles(...folders) {
  const hold = { folders };
  holds.add(hold);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    holds.delete(hold);
    for (const folder of folders) {
      if (!isHeld(folder)) await clearFolder(folder);
    }
  };
}

async function clearOwn() {
  const names = await list(FileSystem.cacheDirectory);
  for (const name of names) {
    if (OWN_NAMES.some(pattern => pattern.test(name))) await remove(name);
  }
}

// 前回の残りを消す（強制終了などで後始末ができなかったもの）。アプリの起動ごとに1回だけ行う。
// ZIPの書き出し・取り込みはこれを待ってから始めるので、処理中のものを消すことはない
let leftoversPromise = null;
export function clearLeftoverTempFiles() {
  if (!leftoversPromise) {
    leftoversPromise = (async () => {
      if (!FileSystem.cacheDirectory) return;
      await Promise.all([clearOwn(), ...FOLDERS.map(folder => clearFolder(folder))]);
    })();
  }
  return leftoversPromise;
}

// 全データ消去の時に呼ぶ。処理中のものも含めてすべて消す
export async function clearAllTempFiles() {
  holds.clear();
  if (!FileSystem.cacheDirectory) return;
  await Promise.all([clearOwn(), ...FOLDERS.map(folder => clearFolder(folder, { force: true }))]);
}
