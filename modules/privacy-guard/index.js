// アプリを離れた時に、共有シートや Alert なども含めて一番手前を隠すローカルのネイティブモジュール。
// 隠す・閉じる処理は iOS の通知を受けてネイティブ側だけで動く（JS からの呼び出しは要らない）。
// 入っていないアプリ（Expo Go や、このモジュールを入れる前の開発用アプリ）では何もしない。
import { requireOptionalNativeModule } from 'expo';

const Native = requireOptionalNativeModule('PrivacyGuard');

export const isAvailable = Native != null;

// ロック画面を描き終えたことを伝える。background から戻った時の目隠しは、これが来るまで外れない
export function release() {
  if (typeof Native?.release !== 'function') return;
  Native.release().catch(() => {});
}
