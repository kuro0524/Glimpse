// 人物ごとの検出。顔のデータはこのデータベースの中だけに置き、
// バックアップZIPや書き出しには入れない。写真は端末の外に出さない（通信しない）。
import * as db from './db';
import * as FacePrint from '../../modules/face-print';

// 同じ人とみなす類似度（グループの平均どうし）
export const PEOPLE_THRESHOLD = 0.45;
export const PEOPLE_THRESHOLD_MIN = 0.25;
export const PEOPLE_THRESHOLD_MAX = 0.7;

// 写りの良さがこれより低い顔は、最初のグループ作りから外す
export const LOW_QUALITY = 0.2;

// これより似ていない組は、合わせる候補にしない（スライダーの下限より低くしておく）
const CANDIDATE_MIN = 0.15;

// 顔どうしの類似度の表は、顔の数の2乗の大きさになるので上限を設ける（3000 で約36MB）
export const MAX_FACES = 3000;

const nextTick = () => new Promise(resolve => setTimeout(resolve, 0));

// アルバム内でまだ調べていない写真（動画はサムネイル）だけ、1枚ずつ顔を調べて保存する。
// 途中で止めても、調べ終わった分は残る
export async function scanAlbumFaces(albumId, { onProgress, onFailed, skip, isCancelled = () => false } = {}) {
  const epoch = db.getFaceDataEpoch();
  const targets = (await db.getPhotosMissingFaceScan(albumId, FacePrint.MODEL_VERSION))
    .filter(t => !skip?.has(t.id));
  let failed = 0;
  let done = 0;
  let totalMs = 0;
  onProgress?.({ current: 0, total: targets.length, averageMs: null });
  for (let i = 0; i < targets.length; i++) {
    if (isCancelled()) break;
    const t = targets[i];
    try {
      const r = await FacePrint.detectFaces(t.imageUri);
      if (epoch !== db.getFaceDataEpoch()) break; // 調べている間に、顔のデータがすべて削除された
      await db.savePhotoFaces(t.id, FacePrint.MODEL_VERSION, r.faces, epoch);
      done++;
      totalMs += r.ms;
    } catch (e) {
      failed++;
      onFailed?.(t.id);
      console.warn('[People]', '顔を調べられませんでした', t.id, e?.message ?? String(e));
    }
    if (isCancelled()) break;
    onProgress?.({ current: i + 1, total: targets.length, averageMs: done > 0 ? totalMs / done : null });
  }
  return { scanned: done, failed, averageMs: done > 0 ? totalMs / done : null };
}

// 顔どうしの類似度をまとめて計算しておく（基準を変えるたびに計算し直さないため）。
// faces: [{ photoId, quality, embedding }]（embedding は長さ1）。途中で止めた時は null
export async function prepareFaces(faces, isCancelled = () => false) {
  const n = faces.length;
  const sims = new Float32Array(n * n);
  const pairs = [];
  let last = Date.now();
  for (let i = 0; i < n; i++) {
    const a = faces[i].embedding;
    sims[i * n + i] = 1;
    for (let j = i + 1; j < n; j++) {
      const b = faces[j].embedding;
      let dot = 0;
      for (let k = 0; k < a.length; k++) dot += a[k] * b[k];
      sims[i * n + j] = dot;
      sims[j * n + i] = dot;
      if (dot >= CANDIDATE_MIN && !isLowQuality(faces[i]) && !isLowQuality(faces[j])) pairs.push(i * n + j);
    }
    // 画面が固まらないよう、ときどき手を離す
    if (Date.now() - last > 30) {
      await nextTick();
      if (isCancelled()) return null;
      last = Date.now();
    }
  }
  pairs.sort((x, y) => sims[y] - sims[x] || x - y);
  return { faces, sims, pairs };
}

function isLowQuality(face) {
  return face.quality != null && face.quality < LOW_QUALITY;
}

// 人物ごとに分ける。戻り値の数字は faces の番号
// - 類似度の高い組から順に、グループの平均どうしの類似度が基準以上なら合わせる
// - 同じ写真に写っている顔は、同じグループに入れない
// - 写りの悪い顔は、最後に一番近いグループへ加える
// - 2つ以上集まらなかった顔は未分類
export function groupFaces(prepared, threshold) {
  const { faces, pairs } = prepared;
  const n = faces.length;
  // sums[a, b] = a と b のグループの顔どうしの類似度の合計。
  // グループの平均どうしの類似度は sums[a,b] / √(sums[a,a]·sums[b,b]) で求まり、
  // 合わせた時は行と列を足すだけで済む（平均を計算し直さなくてよい）
  const sums = prepared.sims.slice();
  const owner = Int32Array.from({ length: n }, (_, i) => i);
  const members = faces.map((_, i) => [i]);
  const photos = faces.map(f => new Set([f.photoId]));

  const find = i => {
    while (owner[i] !== i) {
      owner[i] = owner[owner[i]];
      i = owner[i];
    }
    return i;
  };
  const sharesPhoto = (a, b) => {
    const [small, large] = photos[a].size < photos[b].size ? [photos[a], photos[b]] : [photos[b], photos[a]];
    for (const id of small) if (large.has(id)) return true;
    return false;
  };
  const similarity = (a, b) => sums[a * n + b] / Math.sqrt(sums[a * n + a] * sums[b * n + b]);

  // 合わせると平均が変わり、前に届かなかった組が届くことがあるので、変化がなくなるまで繰り返す
  for (let changed = true; changed;) {
    changed = false;
    for (const pair of pairs) {
      const a = find(Math.floor(pair / n));
      const b = find(pair % n);
      if (a === b || similarity(a, b) < threshold || sharesPhoto(a, b)) continue;
      for (let c = 0; c < n; c++) sums[a * n + c] += sums[b * n + c];
      for (let c = 0; c < n; c++) sums[c * n + a] += sums[c * n + b];
      owner[b] = a;
      for (const m of members[b]) members[a].push(m);
      for (const id of photos[b]) photos[a].add(id);
      members[b] = [];
      changed = true;
    }
  }

  const roots = [];
  for (let i = 0; i < n; i++) if (owner[i] === i && !isLowQuality(faces[i])) roots.push(i);

  // 写りの悪い顔は、似ている順に加える。比べる相手（写りの良い顔の平均）は変えない
  const joins = [];
  for (let i = 0; i < n; i++) {
    if (!isLowQuality(faces[i])) continue;
    for (const r of roots) {
      const s = similarity(r, i);
      if (s >= threshold) joins.push({ i, r, s });
    }
  }
  joins.sort((x, y) => y.s - x.s || x.i - y.i);
  const joined = new Set();
  for (const { i, r } of joins) {
    if (joined.has(i) || photos[r].has(faces[i].photoId)) continue;
    joined.add(i);
    members[r].push(i);
    photos[r].add(faces[i].photoId);
  }

  const groups = roots.map(r => members[r]).filter(g => g.length >= 2);
  groups.sort((x, y) => y.length - x.length || Math.min(...x) - Math.min(...y));
  groups.forEach(g => g.sort((x, y) => x - y));
  const grouped = new Set(groups.flat());
  const rest = faces.map((_, i) => i).filter(i => !grouped.has(i));
  return { groups, rest };
}

// ── 保存した人物に、新しい顔だけを加える ────────────────────────────────────

// 人物ごとの、顔の平均（長さ1）。写りの良い顔だけで作り、1つもなければ全部で作る
function personMean(faces) {
  const good = faces.filter(f => !isLowQuality(f));
  const mean = new Float32Array(faces[0].embedding.length);
  for (const f of good.length > 0 ? good : faces) {
    for (let k = 0; k < mean.length; k++) mean[k] += f.embedding[k];
  }
  let length = 0;
  for (let k = 0; k < mean.length; k++) length += mean[k] * mean[k];
  length = Math.sqrt(length) || 1;
  for (let k = 0; k < mean.length; k++) mean[k] /= length;
  return mean;
}

let personSeq = 0;
function newPersonId() {
  personSeq += 1;
  const order = String(personSeq).padStart(6, '0');
  return `per_${Date.now()}_${order}_${Math.random().toString(36).slice(2, 7)}`;
}

// どの人物にも入っていない顔の行き先を決める（すでに人物に入っている顔は動かさない）。
// 1. 一番近い人物に加える。外した人物と、同じ写真の別の顔が入っている人物は除く
// 2. 残った顔どうしで似ているものが2つ以上あれば、新しい人物にする
// faces: db.getFacesForGrouping の結果。戻り値は db.addFacesToPeople に渡す形。途中で止めた時は null
export async function planPeople(faces, isCancelled = () => false) {
  const people = new Map(); // id → { mean, photos, isNew, faceIds（新しく加える顔） }
  const membersOf = new Map();
  for (const f of faces) {
    if (!f.personId) continue;
    if (!membersOf.has(f.personId)) membersOf.set(f.personId, []);
    membersOf.get(f.personId).push(f);
  }
  for (const [id, members] of membersOf) {
    people.set(id, {
      mean: personMean(members), photos: new Set(members.map(f => f.photoId)), isNew: false, faceIds: [],
    });
  }

  const waiting = faces.filter(f => !f.personId && !f.inTrash && !f.neverGroup);
  for (let start = 0; start < waiting.length; start += MAX_FACES) {
    const chunk = waiting.slice(start, start + MAX_FACES);

    const joins = [];
    let last = Date.now();
    for (const face of chunk) {
      for (const [id, person] of people) {
        if (face.excludedFrom.has(id)) continue;
        let s = 0;
        for (let k = 0; k < person.mean.length; k++) s += person.mean[k] * face.embedding[k];
        if (s >= PEOPLE_THRESHOLD) joins.push({ face, person, s });
      }
      if (Date.now() - last > 30) {
        await nextTick();
        if (isCancelled()) return null;
        last = Date.now();
      }
    }
    joins.sort((x, y) => y.s - x.s);
    const joined = new Set();
    for (const { face, person } of joins) {
      if (joined.has(face.id) || person.photos.has(face.photoId)) continue;
      joined.add(face.id);
      person.photos.add(face.photoId);
      person.faceIds.push(face.id);
    }

    const rest = chunk.filter(f => !joined.has(f.id));
    if (rest.length < 2) continue;
    const prepared = await prepareFaces(rest, isCancelled);
    if (!prepared) return null;
    for (const group of groupFaces(prepared, PEOPLE_THRESHOLD).groups) {
      const members = group.map(i => rest[i]);
      people.set(newPersonId(), {
        mean: personMean(members),
        photos: new Set(members.map(f => f.photoId)),
        isNew: true,
        faceIds: members.map(f => f.id),
      });
    }
  }

  return [...people]
    .filter(([, p]) => p.faceIds.length > 0)
    .map(([personId, p]) => ({ personId, isNew: p.isNew, faceIds: p.faceIds }));
}

// まだ人物に入っていない顔だけを分けて保存する。
// considered: 前回ここで見た顔（文字列）。同じ顔ばかりなら計算し直さない
export async function updateAlbumPeople(albumId, { considered = null, isCancelled = () => false } = {}) {
  const epoch = db.getFaceDataEpoch();
  const ids = await db.getUnassignedFaceIds(albumId, FacePrint.MODEL_VERSION);
  if (ids.length > 0 && ids.join() !== considered) {
    const faces = await db.getFacesForGrouping(albumId, FacePrint.MODEL_VERSION);
    const entries = await planPeople(faces, isCancelled);
    if (!entries || isCancelled()) return considered;
    await db.addFacesToPeople(albumId, entries, epoch);
  }
  return (await db.getUnassignedFaceIds(albumId, FacePrint.MODEL_VERSION)).join();
}
