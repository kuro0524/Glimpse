// 警告のログ。例外の文にはファイル名（ZIPならアルバム名も）が入ることがあるので、
// 詳しい内容は開発中だけ出し、本番では決まった文だけを出す
export function logWarn(text, error, id) {
  if (__DEV__) console.warn(text, ...(id ? [id] : []), error?.message ?? String(error));
  else console.warn(text);
}
