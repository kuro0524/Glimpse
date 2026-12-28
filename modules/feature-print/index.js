// 似た写真の検出に使う、ローカルのネイティブモジュール（iOS の Vision）を呼ぶ窓口。
// ネイティブ部分が入っていないアプリ（Expo Go や、このモジュールを入れる前の開発用アプリ）でも
// 落ちないよう、requireOptionalNativeModule で読み、無い時は isAvailable が false になる。
import { requireOptionalNativeModule } from 'expo';

const Native = requireOptionalNativeModule('FeaturePrint');

export const isAvailable = Native != null;

// 判定に使う縮小画像の長辺（px）。Vision の内部では数百px程度に縮めて使うので、これ以上は大きくしない
export const DEFAULT_MAX_PIXEL_SIZE = 512;

function ensure() {
  if (!Native) throw new Error('FeaturePrint モジュールが入っていません（開発用アプリを作り直してください）');
}

export function getCurrentRevision() {
  ensure();
  return Native.getCurrentRevision();
}

// 戻り値: { data: Uint8Array（float32の並び）, revision, elementCount, ms }
export async function generateFeaturePrint(uri, maxPixelSize = DEFAULT_MAX_PIXEL_SIZE) {
  ensure();
  const start = Date.now();
  const data = await Native.generate(uri, maxPixelSize);
  return {
    data,
    revision: Native.getCurrentRevision(),
    elementCount: data.byteLength / 4,
    ms: Date.now() - start,
  };
}

// ネイティブ（vDSP）で2つの特徴量の距離を計算する
export function distance(a, b) {
  ensure();
  return Native.distance(a, b);
}

export function verifyDistance(uriA, uriB, maxPixelSize = DEFAULT_MAX_PIXEL_SIZE) {
  ensure();
  return Native.verifyDistance(uriA, uriB, maxPixelSize);
}

// Uint8Array（SQLite の BLOB）を Float32Array にする。位置がずれていても読めるよう複製する
export function toFloat32(u8) {
  return new Float32Array(u8.slice().buffer);
}

// JS 側で距離を計算する（たくさんの組み合わせを比べる時に、ネイティブを1組ずつ呼ぶより速い）
export function distanceJS(fa, fb) {
  if (fa.length !== fb.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < fa.length; i++) {
    const d = fa[i] - fb[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

// ── まとめて比べる（ネイティブ側で行列計算） ──────────────────────────────
export function indexReset(dim) {
  ensure();
  return Native.indexReset(dim);
}

export function indexAppend(chunk) {
  ensure();
  return Native.indexAppend(chunk);
}

// 各写真の近いもの k 個まで（距離 maxDistance 以下）を返す。
// 戻り値: [{ a, b, d }]（a < b は indexAppend で渡した順の番号）
export async function indexFindNeighbors(maxDistance, k) {
  ensure();
  const u8 = await Native.indexFindNeighbors(maxDistance, k);
  const buf = u8.slice().buffer;
  const ints = new Int32Array(buf);
  const floats = new Float32Array(buf);
  const pairs = [];
  for (let t = 0; t + 2 < ints.length; t += 3) {
    pairs.push({ a: ints[t], b: ints[t + 1], d: floats[t + 2] });
  }
  return pairs;
}

// ── iCloud バックアップからの除外 ─────────────────────────────────────────
// 古い開発用アプリ（この関数を入れる前に作ったもの）や Expo Go には関数が無い。
// その場合は何もせず null を返す（落とさない）。
export function canExcludeFromBackup() {
  return typeof Native?.excludeFromBackup === 'function';
}

// 戻り値: { パス: 除外されているか } / 関数が無い時は null
export async function excludeFromBackup(paths) {
  if (!canExcludeFromBackup()) return null;
  return Native.excludeFromBackup(paths);
}

// 確認用（設定は変えずに読むだけ）。関数が無い時は null
export async function isExcludedFromBackup(paths) {
  if (typeof Native?.isExcludedFromBackup !== 'function') return null;
  return Native.isExcludedFromBackup(paths);
}
