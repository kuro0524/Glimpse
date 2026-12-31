// 人物ごとの検出に使う、ローカルのネイティブモジュール（iOS の Vision と Core ML）を呼ぶ窓口。
// すべて端末の中で処理する（通信しない）。
// ネイティブ部分が入っていないアプリでも落ちないよう、無い時は isAvailable が false になる。
import { requireOptionalNativeModule } from 'expo';

const Native = requireOptionalNativeModule('FacePrint');

export const isAvailable = Native != null;

// 顔の数字の作り方の版。モデルや切り出し方を変えたら必ず変える（違う版どうしは比べられない）
export const MODEL_VERSION = 'sface_2021dec_int8-1';

function ensure() {
  if (!Native) throw new Error('FacePrint モジュールが入っていません（開発用アプリを作り直してください）');
}

// 変換したモデルが、この端末で正しく動くか。戻り値: { similarity, modelLoadMs }（similarity が 0.98 以上なら正常）
export async function selfTest() {
  ensure();
  return Native.selfTest();
}

// 画像の中の顔を調べる。
// 戻り値: { faces: [{ box: [x, y, 幅, 高さ], quality, faceWidth, embedding: Float32Array(128) }], skipped, ms }
// box は画像に対する 0〜1 の割合で、左上が原点。quality は 0〜1（分からない時は null）
export async function detectFaces(uri) {
  ensure();
  const r = await Native.detectFaces(uri);
  return {
    ...r,
    faces: r.faces.map(f => ({
      box: f.box,
      quality: f.quality ?? null,
      faceWidth: f.faceWidth,
      embedding: Float32Array.from(f.embedding),
    })),
  };
}

// 顔の部分だけの小さな画像を data URI で返す（ディスクには保存しない）
export async function cropFace(uri, box, size = 160) {
  ensure();
  return `data:image/jpeg;base64,${await Native.cropFace(uri, box, size)}`;
}
