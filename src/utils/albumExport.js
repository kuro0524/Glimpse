import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { zip, unzip } from 'react-native-zip-archive';
import * as db from './db';
import { waitUntilUnlocked } from './appLock';
import { clearLeftoverTempFiles } from './tempFiles';

const EXPORT_VERSION = 2;
const MAX_DEPTH = 50;

async function collectAlbumsRecursive(albumId, visitedIds, depth) {
  if (depth > MAX_DEPTH || visitedIds.has(albumId)) return [];
  visitedIds.add(albumId);

  const dbConn = await db.getDB();
  const album = await dbConn.getFirstAsync(`SELECT * FROM albums WHERE id = ?`, [albumId]);
  if (!album) return [];

  const photos = await dbConn.getAllAsync(
    `SELECT * FROM photos WHERE album_id = ? AND deleted_at IS NULL`, [albumId]
  );
  const children = await db.getAlbums(albumId);

  const result = [{ album, photos }];
  for (const child of children) {
    const sub = await collectAlbumsRecursive(child.id, visitedIds, depth + 1);
    result.push(...sub);
  }
  return result;
}

// Export an album (and all sub-albums recursively) as a ZIP file shared via the share sheet.
// onProgress(current, total) called per file copied.
// onReadyToShare() called just before the share sheet opens — use it to close the progress modal.
// 戻り値: { photoCount: ZIPに入れた写真・動画の数, missingCount: ファイルがなくて入れられなかった数 }
export async function exportAlbum(albumId, albumName, onProgress, onReadyToShare) {
  const wipeEpoch = db.getWipeEpoch(); // 途中で全データが消去されたら中止する
  const available = await Sharing.isAvailableAsync();
  console.log('[Export] Sharing.isAvailableAsync():', available);
  if (!available) throw new Error('このデバイスでは共有機能が利用できません');

  await clearLeftoverTempFiles(); // 前回の残りを消し終えてから、同じ場所に新しく作る
  const photosDir = db.getPhotosDir();
  const ts = Date.now();
  const stagingDir = `${FileSystem.cacheDirectory}glimpse_export_${ts}`;
  const filesDir = `${stagingDir}/files/`;
  const safeName = albumName.replace(/[^\w　-鿿]/g, '_').slice(0, 20);
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const outputZip = `${FileSystem.cacheDirectory}glimpse_${safeName}_${dateStr}.zip`;

  try {
    await FileSystem.makeDirectoryAsync(filesDir, { intermediates: true });

    const allAlbumData = await collectAlbumsRecursive(albumId, new Set(), 0);

    // Count unique files upfront for accurate progress reporting
    const seenForCount = new Set();
    let totalFiles = 0;
    for (const { photos } of allAlbumData) {
      for (const p of photos) {
        const fn = p.uri.split('/').pop();
        if (fn && !seenForCount.has(fn)) { seenForCount.add(fn); totalFiles++; }
        if (p.thumbnail) {
          const tfn = p.thumbnail.split('/').pop();
          if (tfn && !seenForCount.has(tfn)) { seenForCount.add(tfn); totalFiles++; }
        }
      }
    }

    const seenFilenames = new Set();
    let doneFiles = 0;
    let photoCount = 0;
    let missingCount = 0;
    const manifestAlbums = [];

    for (const { album, photos } of allAlbumData) {
      const photosMeta = [];

      for (const photo of photos) {
        db.assertNotWiped(wipeEpoch);
        const mainFn = photo.uri.split('/').pop();
        let exportFn = null;
        let exportThumbFn = null;

        if (mainFn) {
          if (!seenFilenames.has(mainFn)) {
            const src = `${photosDir}${mainFn}`;
            const info = await FileSystem.getInfoAsync(src);
            if (info.exists) {
              await FileSystem.copyAsync({ from: src, to: `${filesDir}${mainFn}` });
              seenFilenames.add(mainFn);
            }
          }
          // Only reference in manifest if the file is actually present in the ZIP
          if (seenFilenames.has(mainFn)) exportFn = mainFn;
          doneFiles++;
          if (onProgress) onProgress(doneFiles, totalFiles);
        }

        if (photo.thumbnail) {
          const thumbFn = photo.thumbnail.split('/').pop();
          if (thumbFn) {
            if (!seenFilenames.has(thumbFn)) {
              const src = `${photosDir}${thumbFn}`;
              const info = await FileSystem.getInfoAsync(src);
              if (info.exists) {
                await FileSystem.copyAsync({ from: src, to: `${filesDir}${thumbFn}` });
                seenFilenames.add(thumbFn);
              }
            }
            if (seenFilenames.has(thumbFn)) exportThumbFn = thumbFn;
            doneFiles++;
            if (onProgress) onProgress(doneFiles, totalFiles);
          }
        }

        if (exportFn) photoCount++;
        else missingCount++;

        photosMeta.push({
          filename: exportFn,
          thumbnail: exportThumbFn,
          width: photo.width,
          height: photo.height,
          taken_at: photo.taken_at,
          added_at: photo.added_at,
          sort_order: photo.sort_order,
          is_favorite: photo.is_favorite,
          media_type: photo.media_type ?? 'photo',
          duration: photo.duration ?? null,
        });
      }

      manifestAlbums.push({
        id: album.id,
        name: album.name,
        // Root album has no parent in the export; sub-albums keep their relative parent reference
        parent_id: album.id === albumId ? null : album.parent_id,
        sort_order: album.sort_order,
        photos: photosMeta,
      });
    }

    if (photoCount === 0 && missingCount > 0) {
      throw new Error(`${missingCount}件の写真・動画のファイルが見つかりません`);
    }

    db.assertNotWiped(wipeEpoch);
    const manifest = { version: EXPORT_VERSION, rootAlbumId: albumId, albums: manifestAlbums };
    await FileSystem.writeAsStringAsync(
      `${stagingDir}/manifest.json`,
      JSON.stringify(manifest),
      { encoding: 'utf8' }
    );

    const zippedPath = await zip(stagingDir, outputZip);
    console.log('[Export] zip() returned:', zippedPath);
    const zipInfo = await FileSystem.getInfoAsync(outputZip);
    console.log('[Export] outputZip info:', JSON.stringify(zipInfo));
    if (!zipInfo.exists || zipInfo.size === 0) throw new Error('ZIPファイルの生成に失敗しました');
    try { await FileSystem.deleteAsync(stagingDir, { idempotent: true }); } catch (_) {}

    db.assertNotWiped(wipeEpoch);
    if (onReadyToShare) onReadyToShare();
    // iOS では Modal の dismiss アニメーション（約300ms）が完了する前に
    // UIActivityViewController を present しようとすると黙って無視される。
    // 500ms 待ってから shareAsync を呼ぶことで確実に共有シートを表示させる。
    await new Promise(r => setTimeout(r, 500));
    // 共有シートはロック画面より手前に出るので、ロック中なら解除されるまで待つ
    db.assertNotWiped(wipeEpoch);
    if (!(await waitUntilUnlocked())) return null;
    db.assertNotWiped(wipeEpoch);
    console.log('[Export] calling shareAsync:', outputZip);
    await Sharing.shareAsync(outputZip, {
      mimeType: 'application/zip',
      UTI: 'public.zip-archive',
      dialogTitle: `${albumName} をエクスポート`,
    });
    return { photoCount, missingCount };
  } finally {
    try { await FileSystem.deleteAsync(stagingDir, { idempotent: true }); } catch (_) {}
    try { await FileSystem.deleteAsync(outputZip, { idempotent: true }); } catch (_) {}
  }
}

// Import an album hierarchy from a Glimpse ZIP file.
// Throws Error('CORRUPT_FILE') if the file is not a valid Glimpse export.
// Partial imports are rolled back on error.
// onProgress(current, total) called per photo restored.
// Returns { albumId, albumName, photoCount, missingCount }.
// photoCount は実際に保存できた数、missingCount はZIPに中身がなくて保存できなかった数
export async function importAlbumFromZip(fileUri, onProgress) {
  const wipeEpoch = db.getWipeEpoch(); // 途中で全データが消去されたら、続きを入れない
  await clearLeftoverTempFiles();
  const ts = Date.now();
  const tempDir = `${FileSystem.cacheDirectory}glimpse_import_${ts}/`;
  let rootNewAlbumId = null;
  const createdAlbumIds = [];
  const createdFiles = []; // 写真のフォルダに作ったファイル名（失敗した時に消す）

  try {
    await FileSystem.makeDirectoryAsync(tempDir, { intermediates: true });
    await unzip(fileUri, tempDir);

    // Find manifest.json — may be at root or inside a single wrapper directory.
    // Skip macOS artifact dirs (__MACOSX) that appear when a ZIP is re-zipped on macOS.
    const SKIP_DIRS = new Set(['__MACOSX', '__pycache__']);
    let manifestPath = `${tempDir}manifest.json`;
    let filesDir = `${tempDir}files/`;
    const rootInfo = await FileSystem.getInfoAsync(manifestPath);
    if (!rootInfo.exists) {
      const entries = await FileSystem.readDirectoryAsync(tempDir);
      const sub = entries.find(e => !e.startsWith('.') && !SKIP_DIRS.has(e));
      if (sub) {
        manifestPath = `${tempDir}${sub}/manifest.json`;
        filesDir = `${tempDir}${sub}/files/`;
      }
    }

    let manifest;
    try {
      const raw = await FileSystem.readAsStringAsync(manifestPath, { encoding: 'utf8' });
      manifest = JSON.parse(raw);
    } catch (_) {
      throw new Error('CORRUPT_FILE');
    }

    if (!manifest || !Array.isArray(manifest.albums) || manifest.albums.length === 0) {
      throw new Error('CORRUPT_FILE');
    }

    const dbConn = await db.getDB();
    const rootAlbumId = manifest.rootAlbumId ?? manifest.albums[0].id;
    const totalPhotos = manifest.albums.reduce((s, a) => s + (a.photos?.length ?? 0), 0);
    let donePhotos = 0;
    let savedPhotos = 0;

    // Process albums in manifest order (DFS ensures parents appear before children)
    const idMap = new Map(); // old album id → new album id

    for (const albumData of manifest.albums) {
      const newParentId = (albumData.parent_id && idMap.has(albumData.parent_id))
        ? idMap.get(albumData.parent_id)
        : null;

      db.assertNotWiped(wipeEpoch);
      const newAlbumId = await db.createAlbum(albumData.name, newParentId);
      idMap.set(albumData.id, newAlbumId);
      createdAlbumIds.push(newAlbumId);
      db.assertNotWiped(wipeEpoch);
      if (albumData.id === rootAlbumId) rootNewAlbumId = newAlbumId;

      for (const photoMeta of (albumData.photos ?? [])) {
        const newId = `med_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

        let newFilename = null;
        if (photoMeta.filename) {
          const ext = photoMeta.filename.split('.').pop() || 'jpg';
          const candidate = `${newId}.${ext}`;
          const src = `${filesDir}${photoMeta.filename}`;
          const srcInfo = await FileSystem.getInfoAsync(src);
          if (srcInfo.exists) {
            createdFiles.push(candidate); // 途中までのコピーも消せるよう、先に覚える
            await db.copyIntoPhotos(src, candidate, wipeEpoch);
            newFilename = candidate;
          }
        }

        let newThumb = null;
        if (newFilename && photoMeta.thumbnail) {
          const tExt = photoMeta.thumbnail.split('.').pop() || 'jpg';
          const tCandidate = `${newId}_thumb.${tExt}`;
          const tSrc = `${filesDir}${photoMeta.thumbnail}`;
          const tInfo = await FileSystem.getInfoAsync(tSrc);
          if (tInfo.exists) {
            createdFiles.push(tCandidate);
            await db.copyIntoPhotos(tSrc, tCandidate, wipeEpoch);
            newThumb = tCandidate;
          }
        }

        if (newFilename) {
          const row = await dbConn.getFirstAsync(
            `SELECT MAX(sort_order) AS m FROM photos WHERE album_id = ?`, [newAlbumId]
          );
          await db.insertPhotoRow(newAlbumId, {
            id: newId,
            uri: newFilename,
            thumbnail: newThumb,
            width: photoMeta.width ?? null,
            height: photoMeta.height ?? null,
            taken_at: photoMeta.taken_at ?? null,
            added_at: photoMeta.added_at ?? Math.floor(Date.now() / 1000),
            sort_order: (row?.m ?? -1) + 1,
            is_favorite: photoMeta.is_favorite ?? 0,
            media_type: photoMeta.media_type ?? 'photo',
            duration: photoMeta.duration ?? null,
          });
          savedPhotos++;
        }

        donePhotos++;
        if (onProgress) onProgress(donePhotos, totalPhotos);
      }
    }

    db.assertNotWiped(wipeEpoch);
    const rootAlbumMeta = manifest.albums.find(a => a.id === rootAlbumId) ?? manifest.albums[0];
    return {
      albumId: rootNewAlbumId ?? idMap.values().next().value,
      albumName: rootAlbumMeta?.name ?? 'インポートしたアルバム',
      photoCount: savedPhotos,
      missingCount: donePhotos - savedPhotos,
    };
  } catch (e) {
    // 途中まで入れたアルバムと写真を、「削除済み」に残さずファイルごと消す
    try {
      await db.discardImport(createdAlbumIds, createdFiles);
    } catch (rollbackError) {
      e.rollbackFailed = true;
      console.warn('[Import] 途中まで入れたデータを消せませんでした', rollbackError?.message ?? String(rollbackError));
    }
    throw e;
  } finally {
    try { await FileSystem.deleteAsync(tempDir, { idempotent: true }); } catch (_) {}
  }
}
