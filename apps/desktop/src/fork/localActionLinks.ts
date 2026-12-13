// 確認リンク（例: REAPERやRoblox Studioのウィンドウを前面に出す http://localhost:47231/<名前>）は、
// ブラウザーを開かずに裏でリクエストだけ送る。受け口は各プロジェクトの常駐スクリプト。
const LOCAL_ACTION_PORT_MIN = 47230;
const LOCAL_ACTION_PORT_MAX = 47239;
const LOCAL_ACTION_HOSTS = new Set(["localhost", "127.0.0.1"]);
const REQUEST_TIMEOUT_MS = 90_000;

export function isLocalActionLink(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  const port = Number(url.port);
  return (
    url.protocol === "http:" &&
    LOCAL_ACTION_HOSTS.has(url.hostname) &&
    port >= LOCAL_ACTION_PORT_MIN &&
    port <= LOCAL_ACTION_PORT_MAX
  );
}

// 受け口が動いていれば true。動いていなければ false を返し、呼び出し側がブラウザーで開く。
export async function requestLocalActionLink(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(rawUrl, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}
