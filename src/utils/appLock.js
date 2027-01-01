// アプリのロックと目隠しの状態を1か所で管理する。
// iOS では Modal と Alert はアプリの画面（App.js の目隠し・ロック画面）より手前に出るため、
// それぞれがこの状態を見て、自分で隠れる・出るのを待つ必要がある。
import { useSyncExternalStore } from 'react';
import { Alert, AppState } from 'react-native';

let state = {
  // 'active' | 'inactive' | 'background'
  phase: AppState.currentState,
  // ロック中か。background に入った時点で true になる（次に active になるのを待たない）
  locked: true,
  // ロック画面を出しているか。ロック画面は表示の時にキーチェーンを読むので、
  // 端末がロックされていることのある background では出さず、active になってから出す
  lockScreenVisible: true,
  // background から戻ってロックした回数
  lockCount: 0,
  // active になった回数
  activeCount: 0,
};

// 一度でも background に入ったら、次に active になるまで true のまま。
// 直前の状態だけを見ると background → inactive → active の順で来た時にロックが漏れる
let wasInBackground = false;
let receivedEvent = false;
// 認証が済み、ロック画面を外すのを待っている間か
let unlocking = false;
let progressCount = 0;

const listeners = new Set();

function setState(patch) {
  state = { ...state, ...patch };
  listeners.forEach(l => l());
  scheduleFlush();
}

function handleAppStateChange(next) {
  receivedEvent = true;
  if (next === 'active') {
    const activeCount = state.activeCount + 1;
    if (wasInBackground) {
      wasInBackground = false;
      setState({
        phase: next,
        locked: true,
        lockScreenVisible: true,
        lockCount: state.lockCount + 1,
        activeCount,
      });
    } else {
      setState({ phase: next, activeCount });
    }
  } else if (next === 'background') {
    wasInBackground = true;
    // 外す直前に離れたら取りやめる。入力済みのロック画面は外し、戻った時に新しく出す
    setState({ phase: next, locked: true, ...(unlocking ? { lockScreenVisible: false } : null) });
    unlocking = false;
  } else {
    setState({ phase: next });
  }
}

AppState.addEventListener('change', handleAppStateChange);

// ロックの解除は2段階で行う。beginUnlock() の後、裏の画面を切り替え終えてから finishUnlock() を呼ぶ。
// どちらも、解除できない時は false を返す
export function beginUnlock() {
  if (unlocking) return false;
  if (wasInBackground) {
    // 認証の確認中に background に入っていたら解除しない。
    // 入力済みのロック画面は外しておき、戻った時に新しいロック画面を出す
    setState({ lockScreenVisible: false });
    return false;
  }
  unlocking = true;
  return true;
}

export function finishUnlock() {
  if (!unlocking) return false;
  unlocking = false;
  setState({
    locked: false,
    lockScreenVisible: false,
    // 起動直後の通知を受け取り損ねても、目隠しが残ったままにならないようにする
    ...(receivedEvent ? null : { phase: 'active' }),
  });
  return true;
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getAppLock() {
  return state;
}

export function useAppLock() {
  return useSyncExternalStore(subscribe, getAppLock);
}

// ── 進み具合の表示 ──────────────────────────────────────────────────────────
// 処理中にロックを解除した時、元の画面に戻すかどうかの判断に使う
export function trackProgress() {
  progressCount++;
  return () => { progressCount--; };
}

export function isProgressRunning() {
  return progressCount > 0;
}

// ── 通知・共有シート ────────────────────────────────────────────────────────
function canPresent() {
  return state.phase === 'active' && !state.locked;
}

let waiting = [];
let flushTimer = null;

function scheduleFlush() {
  if (flushTimer || waiting.length === 0 || !canPresent()) return;
  // 解除の直後は画面の切り替え中なので、少し待ってから出す
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (!canPresent()) return; // 待つ間にまた離れた。次に解除された時に出す
    const ready = waiting;
    waiting = [];
    ready.forEach(run => run(true));
  }, 300);
}

// ロックが解除されていて操作できる状態になるまで待つ。
// 全データの消去で取り消された時は false を返す
export function waitUntilUnlocked() {
  if (canPresent()) return Promise.resolve(true);
  return new Promise(resolve => {
    waiting.push(resolve);
    scheduleFlush();
  });
}

// iOS の許可確認などのあと、続けて選択画面や確認を出してよいかを返す。
// 確認の間にアプリを離れてロックされた時は false（ロック画面の手前や、解除後のホームに急に出さない）。
// 使い方: const canContinue = trackLock(); （許可の確認） if (!(await canContinue())) return;
export function trackLock() {
  const { lockCount } = state;
  return async () => (await waitUntilUnlocked()) && state.lockCount === lockCount;
}

// Alert.alert の代わりに使う。ロック中やアプリを離れている間は、解除されるまで出さない
export function showAlert(...args) {
  if (canPresent()) {
    Alert.alert(...args);
    return;
  }
  waiting.push(ok => { if (ok) Alert.alert(...args); });
  scheduleFlush();
}

// 全データを消去した時、前のデータについての通知を残さない
export function discardWaiting() {
  const dropped = waiting;
  waiting = [];
  dropped.forEach(run => run(false));
}
