import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';

const K = {
  PASSCODE: 'glimpse_passcode',
  FAIL_COUNT: 'glimpse_fail_count',
  RECOVERY_KEY: 'glimpse_recovery_key',
  WIPE_PENDING: 'glimpse_wipe_pending',
};

// 続けてこの回数間違えると、全データを消去する
export const MAX_FAILS = 10;

// Visually unambiguous chars (no 0/O, 1/I/L)
const RECOVERY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const getPasscode = () => SecureStore.getItemAsync(K.PASSCODE);
export const setPasscode = (code) => SecureStore.setItemAsync(K.PASSCODE, code);

export const getRecoveryKey = () => SecureStore.getItemAsync(K.RECOVERY_KEY);
const setRecoveryKey = (key) => SecureStore.setItemAsync(K.RECOVERY_KEY, key);

export async function generateRecoveryKey() {
  const bytes = await Crypto.getRandomBytesAsync(12);
  let raw = '';
  for (let i = 0; i < 12; i++) {
    raw += RECOVERY_CHARS[bytes[i] % RECOVERY_CHARS.length];
  }
  const key = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  await setRecoveryKey(key);
  return key;
}

export async function verifyRecoveryKey(input) {
  const stored = await getRecoveryKey();
  if (!stored) return false;
  const norm = (s) => s.replace(/-/g, '').toUpperCase().trim();
  return norm(input) === norm(stored);
}

async function getFailCount() {
  const v = await SecureStore.getItemAsync(K.FAIL_COUNT);
  return v ? parseInt(v, 10) : 0;
}

export async function incrementFailCount() {
  const count = await getFailCount();
  const next = count + 1;
  // 回数を書いた直後にアプリが終了しても、次の起動時に消去できるようにする
  if (next >= MAX_FAILS) {
    try { await markWipePending(); } catch (_) {}
    try { await SecureStore.setItemAsync(K.FAIL_COUNT, String(next)); } catch (_) {} // 書けなくても消去に進む
    return next;
  }
  await SecureStore.setItemAsync(K.FAIL_COUNT, String(next));
  return next;
}

export const resetFailCount = () => SecureStore.setItemAsync(K.FAIL_COUNT, '0');

export async function wipeAllData() {
  await Promise.all([
    SecureStore.deleteItemAsync(K.PASSCODE),
    SecureStore.deleteItemAsync(K.FAIL_COUNT),
    SecureStore.deleteItemAsync(K.RECOVERY_KEY),
    SecureStore.deleteItemAsync('glimpse_fake_passcode'),
  ]);
  if ((await getPasscode()) || (await getRecoveryKey())) throw new Error('パスコードを消せませんでした');
}

// ── 「消去の途中」の印 ──────────────────────────────────────────────────────
// 付いている間は、起動時に全データの消去を続ける（utils/wipe.js）
export const markWipePending = () => SecureStore.setItemAsync(K.WIPE_PENDING, '1');

export const isWipePending = async () => (await SecureStore.getItemAsync(K.WIPE_PENDING)) === '1';

export async function clearWipePending() {
  await SecureStore.deleteItemAsync(K.WIPE_PENDING);
  if (await isWipePending()) throw new Error('消去の印を外せませんでした');
}
