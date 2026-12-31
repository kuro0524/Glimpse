// 似た写真の検出（試作）。画面はまだ無く、開発用アプリの確認用の処理だけ。
// 結果は Metro のログに出す。写真は端末の外に出さない（通信しない）。
import * as db from './db';
import * as FeaturePrint from '../../modules/feature-print';

const LOG = '[Similar]';

// 撮影日時がこれ以上離れている組み合わせは比べない（絞り込みの効果を見るための値）
const TIME_WINDOW_SEC = 24 * 60 * 60;

// 近い順にいくつ表示するか
const TOP_K = 20;

// アルバム内でまだ特徴量の無いものだけ、1枚ずつ計算して保存する
export async function computeMissingFeaturePrints(albumId, onProgress) {
  const revision = FeaturePrint.getCurrentRevision();
  const targets = await db.getPhotosMissingFeature(albumId, revision);
  const times = [];
  let failed = 0;
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    try {
      // await で1枚ずつ。ネイティブ側も直列キューなので同時には走らない
      const fp = await FeaturePrint.generateFeaturePrint(t.imageUri);
      await db.saveFeaturePrint(t.id, fp.revision, t.source, fp.data);
      times.push(fp.ms);
    } catch (e) {
      failed++;
      console.warn(LOG, '特徴量を作れませんでした', t.id, e?.message ?? String(e));
    }
    onProgress?.(i + 1, targets.length);
  }
  return { revision, computed: times.length, failed, times };
}

// ── アルバム画面の「似た写真」 ──────────────────────────────────────────────

export const DEFAULT_THRESHOLD = 0.45;
export const DEV_THRESHOLD_MIN = 0.2;
export const DEV_THRESHOLD_MAX = 0.7;

// グループに入れるかどうかは「つながる1組」だけでなく、グループの全員との距離で決める。
// 全員との距離が しきい値 × LINK_FACTOR 以下の時だけ合わせる（連鎖で大きくなりすぎるのを防ぐ）
const LINK_FACTOR = 1.25;

// ネイティブから受け取る組み合わせの距離の上限。グループ作りに使うのは しきい値 × LINK_FACTOR まで。
// 開発用はスライダーの最大値に合わせて広めに受け取り、しきい値を動かしても計算し直さずに済むようにする。
// 本番はしきい値が動かないので、組が増えすぎないよう必要な分だけにする
const PAIR_MAX_DISTANCE = (__DEV__ ? DEV_THRESHOLD_MAX : DEFAULT_THRESHOLD) * LINK_FACTOR + 0.02;

// 各写真について近いものを何枚まで覚えておくか。
// 似た写真がこれより多いと距離の分からない組ができ、「似ていない」扱いになってグループから余りが出る
const NEIGHBORS_PER_PHOTO = 200;

// SQLite から一度に読む特徴量の件数（768次元なら1回あたり約600KB）
const PAGE_SIZE = 200;

/**
 * アルバム内の写真の近い組み合わせを求める。
 * 1) まだ特徴量の無いものを1枚ずつ計算して保存する（onProgress(済, 全体)）
 * 2) 特徴量を少しずつネイティブに渡し、ネイティブ側でまとめて比べる（onPhase('grouping')）
 * 戻り値: { ids: Set<string>（比べた写真）, pairs: [{ a: id, b: id, d }] }。中断した時は null
 */
export async function findSimilarPairsForAlbum(albumId, { onProgress, onPhase, isCancelled, onFailed } = {}) {
  const revision = FeaturePrint.getCurrentRevision();

  const targets = await db.getPhotosMissingFeature(albumId, revision);
  if (targets.length > 0) onProgress?.(0, targets.length);
  for (let i = 0; i < targets.length; i++) {
    if (isCancelled?.()) return null;
    const t = targets[i];
    try {
      const fp = await FeaturePrint.generateFeaturePrint(t.imageUri);
      await db.saveFeaturePrint(t.id, fp.revision, t.source, fp.data);
    } catch (e) {
      onFailed?.(t.id);
      console.warn(LOG, '特徴量を作れませんでした', t.id, e?.message ?? String(e));
    }
    onProgress?.(i + 1, targets.length);
  }
  if (isCancelled?.()) return null;

  onPhase?.('grouping');
  const ids = [];
  let dim = 0;
  for (let offset = 0; ; offset += PAGE_SIZE) {
    if (isCancelled?.()) return null;
    const rows = await db.getAlbumFeaturePrintsPage(albumId, revision, PAGE_SIZE, offset);
    if (rows.length === 0) break;
    if (dim === 0) {
      dim = rows[0].data.byteLength / 4;
      await FeaturePrint.indexReset(dim);
    }
    const usable = rows.filter(r => r.data.byteLength === dim * 4);
    const chunk = new Uint8Array(usable.length * dim * 4);
    usable.forEach((r, k) => {
      chunk.set(r.data, k * dim * 4);
      ids.push(r.id);
    });
    await FeaturePrint.indexAppend(chunk);
    if (rows.length < PAGE_SIZE) break;
  }
  if (ids.length < 2) return { ids: new Set(ids), pairs: [] };

  const t0 = Date.now();
  const raw = await FeaturePrint.indexFindNeighbors(PAIR_MAX_DISTANCE, NEIGHBORS_PER_PHOTO);
  if (__DEV__) console.log(LOG, `${ids.length}枚をまとめて比較: ${Date.now() - t0}ms、近い組 ${raw.length}組`);
  return {
    ids: new Set(ids),
    pairs: raw.map(p => ({ a: ids[p.a], b: ids[p.b], d: p.d })),
  };
}

function photoTime(p) {
  return p.taken_at ?? p.added_at ?? 0;
}

/**
 * 近い組み合わせからグループを作る（しきい値を変えた時はここだけやり直せばよい）。
 * photos は今アルバムにある写真。削除済みのものは自然に外れ、1枚だけになったグループは返さない。
 * 戻り値: 写真の配列の配列。グループは撮影日が新しい順、グループ内も新しい順
 */
export function buildSimilarGroups(result, threshold, photos) {
  if (!result) return [];
  const byId = new Map(photos.map(p => [p.id, p]));
  const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  const dist = new Map();
  const edges = [];
  for (const p of result.pairs) {
    if (!byId.has(p.a) || !byId.has(p.b)) continue;
    dist.set(key(p.a, p.b), p.d);
    if (p.d <= threshold) edges.push(p);
  }
  edges.sort((x, y) => x.d - y.d);

  // 近い組から順に合わせていく。合わせる時は、両方のグループの全員どうしの距離を確かめる
  const limit = threshold * LINK_FACTOR;
  const groupOf = new Map();
  for (const { a, b } of edges) {
    const ga = groupOf.get(a) ?? [a];
    const gb = groupOf.get(b) ?? [b];
    if (ga === gb) continue;
    let ok = true;
    for (const x of ga) {
      for (const y of gb) {
        const d = dist.get(key(x, y));
        if (d === undefined || d > limit) { ok = false; break; }
      }
      if (!ok) break;
    }
    if (!ok) continue;
    const [big, small] = ga.length >= gb.length ? [ga, gb] : [gb, ga];
    for (const id of small) big.push(id);
    for (const id of big) groupOf.set(id, big);
  }

  const groups = [...new Set(groupOf.values())]
    .filter(g => g.length >= 2)
    .map(g => g.map(id => byId.get(id)).sort((x, y) => photoTime(y) - photoTime(x)));
  groups.sort((x, y) => photoTime(y[0]) - photoTime(x[0]));
  return groups;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function pushTopK(top, item) {
  if (top.length === TOP_K && item.d >= top[top.length - 1].d) return;
  let i = top.length;
  while (i > 0 && top[i - 1].d > item.d) i--;
  top.splice(i, 0, item);
  if (top.length > TOP_K) top.pop();
}

// 開発用：アルバム内の特徴量を計算し、距離の近い組み合わせを Metro のログに出す
export async function debugLogSimilarInAlbum(albumId) {
  if (!FeaturePrint.isAvailable) {
    console.warn(LOG, 'FeaturePrint モジュールがありません。開発用アプリを作り直してください');
    return;
  }

  // 1) まだのものだけ計算
  const t0 = Date.now();
  const res = await computeMissingFeaturePrints(albumId, (cur, total) => {
    if (cur % 10 === 0 || cur === total) console.log(LOG, `計算中 ${cur}/${total}`);
  });
  const sortedMs = [...res.times].sort((a, b) => a - b);
  console.log(
    LOG,
    `リビジョン ${res.revision}: 新しく計算 ${res.computed}件（失敗 ${res.failed}件）、合計 ${Date.now() - t0}ms、` +
      `1枚あたり 中央値 ${percentile(sortedMs, 0.5)}ms / 90% ${percentile(sortedMs, 0.9)}ms`
  );

  // 2) 読み込んで比べる
  const rows = await db.getAlbumFeaturePrints(albumId, res.revision);
  const items = rows.map(r => ({ id: r.id, t: r.t, type: r.media_type, v: FeaturePrint.toFloat32(r.data) }));
  console.log(LOG, `比べる件数 ${items.length}件、次元 ${items[0]?.v.length ?? 0}`);
  if (items.length < 2) return;

  // 2-a) 全部の組み合わせ
  const t1 = Date.now();
  const topAll = [];
  const sample = [];
  let pairs = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const d = FeaturePrint.distanceJS(items[i].v, items[j].v);
      pairs++;
      if (sample.length < 5000) sample.push(d);
      pushTopK(topAll, { a: items[i].id, b: items[j].id, d, dt: Math.abs(items[i].t - items[j].t) });
    }
  }
  const allMs = Date.now() - t1;

  // 2-b) 撮影日時が近いものだけ（並びは撮影日時順なので、離れたら打ち切れる）
  const t2 = Date.now();
  let windowPairs = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length && items[j].t - items[i].t <= TIME_WINDOW_SEC; j++) {
      FeaturePrint.distanceJS(items[i].v, items[j].v);
      windowPairs++;
    }
  }
  const windowMs = Date.now() - t2;

  sample.sort((a, b) => a - b);
  console.log(LOG, `全組み合わせ ${pairs}組: ${allMs}ms（JS で計算）`);
  console.log(LOG, `撮影日時が24時間以内の組み合わせだけ ${windowPairs}組: ${windowMs}ms`);
  console.log(
    LOG,
    `距離の分布（最大5000組の見本）: 最小 ${sample[0].toFixed(3)} / 5% ${percentile(sample, 0.05).toFixed(3)} / ` +
      `中央値 ${percentile(sample, 0.5).toFixed(3)} / 最大 ${sample[sample.length - 1].toFixed(3)}`
  );
  console.log(LOG, `距離が近い順 ${topAll.length}組（小さいほど似ている）:`);
  topAll.forEach((p, k) => {
    console.log(LOG, `${String(k + 1).padStart(2)}. ${p.d.toFixed(4)}  ${p.a}  ${p.b}  撮影日時の差 ${Math.round(p.dt / 60)}分`);
  });

  // 3) 確かめ：ネイティブの距離と JS の距離、Vision 自身の computeDistance が同じになるか
  const [x, y] = items;
  const nativeD = await FeaturePrint.distance(rows[0].data, rows[1].data);
  const jsD = FeaturePrint.distanceJS(x.v, y.v);
  console.log(LOG, `確認: ネイティブ ${nativeD.toFixed(5)} / JS ${jsD.toFixed(5)}（同じになるはず）`);
  const targets = await db.getPhotosMissingFeature(albumId, -1); // 全件（リビジョン -1 の特徴量は無いので）
  const ta = targets.find(t => t.id === x.id);
  const tb = targets.find(t => t.id === y.id);
  if (ta && tb) {
    const v = await FeaturePrint.verifyDistance(ta.imageUri, tb.imageUri);
    console.log(LOG, `確認: Vision の computeDistance ${v.vision.toFixed(5)} / こちらの計算 ${v.ours.toFixed(5)}（同じになるはず）`);
  }
}
