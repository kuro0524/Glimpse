// アルバムの写真・動画を、iOSの写真アプリに書き出す。
// サブアルバムの中身も含めて、まとめて書き出す（ゴミ箱の項目は除く）。
import * as MediaLibrary from 'expo-media-library/legacy';
import * as db from './db';
import { showAlert } from './appLock';
import { logWarn } from './log';

async function collectItems(albumId, visited = new Set(), depth = 0) {
  if (depth > 50 || visited.has(albumId)) return [];
  visited.add(albumId);
  const conn = await db.getDB();
  const photos = await conn.getAllAsync(
    `SELECT uri FROM photos WHERE album_id = ? AND deleted_at IS NULL ORDER BY sort_order, id`,
    [albumId]
  );
  const items = photos.map(p => p.uri).filter(Boolean);
  const children = await db.getAlbums(albumId);
  for (const child of children) {
    items.push(...(await collectItems(child.id, visited, depth + 1)));
  }
  return items;
}

function toFileUri(stored) {
  // DBには相対パス（ファイル名）で保存されている
  const filename = stored.split('/').pop();
  return `${db.getPhotosDir()}${filename}`;
}

// 写真アプリに同じ名前のアルバムがあれば「名前 (2)」「名前 (3)」…にする
async function uniqueAlbumName(name) {
  if (!(await MediaLibrary.getAlbumAsync(name))) return name;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${name} (${n})`;
    if (!(await MediaLibrary.getAlbumAsync(candidate))) return candidate;
  }
  return `${name} (${Date.now()})`;
}

// mode: 'cameraRoll' | 'album'
// 保存できないものは飛ばして続ける。
// 戻り値: { count: 保存できた数, failed: 保存できなかった数, photosAlbumName, albumFailed: アルバムに入れられなかったか }
async function exportAlbumToPhotos(albumId, albumName, mode, onProgress) {
  const wipeEpoch = db.getWipeEpoch(); // 途中で全データが消去されたら中止する
  const files = await collectItems(albumId);
  if (files.length === 0) return { count: 0, failed: 0 };

  const assets = [];
  let failed = 0;
  for (let i = 0; i < files.length; i++) {
    db.assertNotWiped(wipeEpoch);
    try {
      assets.push(await MediaLibrary.createAssetAsync(toFileUri(files[i])));
    } catch (e) {
      failed++;
      logWarn('[Photos] 写真アプリに保存できませんでした', e);
    }
    onProgress?.(i + 1, files.length);
  }

  db.assertNotWiped(wipeEpoch);
  let photosAlbumName = null;
  let albumFailed = false;
  if (mode === 'album' && assets.length > 0) {
    try {
      photosAlbumName = await uniqueAlbumName(albumName);
      db.assertNotWiped(wipeEpoch);
      const [first, ...rest] = assets;
      const created = await MediaLibrary.createAlbumAsync(photosAlbumName, first, false);
      if (rest.length > 0 && !(await MediaLibrary.addAssetsToAlbumAsync(rest, created, false))) albumFailed = true;
    } catch (e) {
      // 写真・動画の保存は済んでいるので、全体の失敗にはしない
      albumFailed = true;
      logWarn('[Photos] 写真アプリのアルバムに入れられませんでした', e);
    }
  }
  return { count: assets.length, failed, photosAlbumName, albumFailed };
}

async function ensurePermission(mode) {
  // アルバムを作るには写真ライブラリのフルアクセスが必要。保存だけなら追加のみで足りる
  const perm = await MediaLibrary.requestPermissionsAsync(mode === 'cameraRoll');
  if (perm.status !== 'granted') return false;
  if (mode === 'album' && perm.accessPrivileges && perm.accessPrivileges !== 'all') return false;
  return true;
}

// メニューから呼ぶ。保存先を選んでもらい、書き出す。
// setProgress({ visible, current, total }) で進捗表示を出す。
export function promptExportToPhotos(album, setProgress) {
  const run = async (mode) => {
    const wipeEpoch = db.getWipeEpoch();
    if (!(await ensurePermission(mode))) {
      showAlert(
        'アクセス許可が必要',
        mode === 'album'
          ? 'アルバムを作るには、設定アプリでGlimpseの写真へのアクセスを「フルアクセス」にしてください。'
          : '設定アプリでフォトライブラリへの書き込みを許可してください。'
      );
      return;
    }
    setProgress({ visible: true, current: 0, total: 0 });
    try {
      const result = await exportAlbumToPhotos(album.id, album.name, mode,
        (current, total) => setProgress({ visible: true, current, total }));
      setProgress({ visible: false, current: 0, total: 0 });
      if (db.getWipeEpoch() !== wipeEpoch) return; // 消去の後に、前のアルバムの名前を出さない
      const { count, failed } = result;
      const failedNote = failed > 0 ? `\n${failed}件は保存できませんでした。` : '';
      const title = failed > 0 || result.albumFailed ? '一部を書き出せませんでした' : '書き出し完了';
      if (count === 0 && failed === 0) {
        showAlert('書き出す項目がありません', `「${album.name}」には写真・動画がありません。`);
      } else if (count === 0) {
        showAlert('書き出せませんでした', `${failed}件すべてを保存できませんでした。`);
      } else if (result.albumFailed) {
        showAlert(title, `${count}件を写真アプリに保存しましたが、アルバムにまとめられませんでした。${failedNote}`);
      } else if (mode === 'album') {
        showAlert(title, `写真アプリにアルバム「${result.photosAlbumName}」を作り、${count}件を保存しました。${failedNote}`);
      } else {
        showAlert(title, `${count}件をカメラロールに保存しました。${failedNote}`);
      }
    } catch (e) {
      setProgress({ visible: false, current: 0, total: 0 });
      if (db.getWipeEpoch() !== wipeEpoch) return;
      showAlert('エラー', `書き出しに失敗しました。\n${e?.message ?? String(e)}`);
    }
  };

  showAlert(`「${album.name}」を書き出し`, '写真アプリへの保存方法を選んでください。', [
    { text: 'カメラロールに保存', onPress: () => run('cameraRoll') },
    { text: 'アルバムを作って保存', onPress: () => run('album') },
    { text: 'キャンセル', style: 'cancel' },
  ]);
}
