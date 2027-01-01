// 全データの消去。途中で失敗したりアプリが終了したりしても、次の起動時に続きから消し終える。
// 写真とデータベースを先に、パスコードを最後に消すので、途中の状態でも前の写真は開けない
import * as auth from './auth';
import * as db from './db';
import { discardWaiting } from './appLock';
import { logWarn } from './log';

let running = null;

// 消し終えられなかった時は例外になる（「消去の途中」の印が残り、次の起動時に続きを行う）
export function wipeEverything() {
  if (!running) running = run().finally(() => { running = null; });
  return running;
}

async function run() {
  discardWaiting();
  try {
    await auth.markWipePending();
  } catch (e) {
    logWarn('[Wipe] 消去の印を付けられませんでした', e);
  }
  await db.wipeAllData();
  await auth.wipeAllData();
  // 印が残ったまま使い始めると、次の起動時に新しい写真まで消えてしまう。必ず外れたことを確かめてから終える
  await auth.clearWipePending();
  discardWaiting(); // 消している間に、前のデータについての通知が増えていたら捨てる
}
