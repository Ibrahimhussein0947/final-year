/**
 * Tells the server about errors in the browser, so that a broken page is noticed without anyone complaining. Sends the
 * error type, message, positions in our own files and the page path; nothing the person typed. Best effort.
 */
const MAX_PER_VISIT = 5;
const sent = new Set<string>();

export function reportError(error: unknown) {
  if (!(error instanceof Error) || error.name === 'ApiError' || error.name === 'AbortError') return;
  const key = `${error.name}:${error.message}`;
  if (sent.has(key) || sent.size >= MAX_PER_VISIT) return;
  sent.add(key);
  const name = /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error';
  void fetch('/api/v1/client-errors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({ name, message: error.message.slice(0, 500), stack: error.stack?.slice(0, 4000), page: window.location.pathname.slice(0, 200) }),
  }).catch(() => undefined);
}

const RELOADED = 'et-reloaded-at';

/** A file of the app that no longer exists usually means a new version was published; loading again fixes it. */
export const isStaleAppError = (error: unknown) => error instanceof Error && /dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading chunk/i.test(error.message);

/** Reloads, but at most once a minute so that a real fault cannot loop. Returns false if it did not. */
export function reloadOnce(reload: () => void = () => window.location.reload(), now = Date.now()): boolean {
  try {
    if (now - Number(sessionStorage.getItem(RELOADED) ?? 0) < 60_000) return false;
    sessionStorage.setItem(RELOADED, String(now));
  } catch {
    return false;
  }
  reload();
  return true;
}

export function watchBrowserErrors() {
  window.addEventListener('error', (e) => reportError(e.error));
  window.addEventListener('unhandledrejection', (e) => reportError(e.reason));
  window.addEventListener('vite:preloadError', (e) => { if (reloadOnce()) e.preventDefault(); });
}
