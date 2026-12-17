import { IS_FIREFOX } from './browser';
import { toDownloadPath } from './utils';

/**
 * Filenames we asked `chrome.downloads.download` to use, waiting for
 * `onDeterminingFilename`. Chromium drops the `filename` option whenever *any*
 * extension registers that listener (IDM is a common one on Chinese Edge), and
 * the item then gets the URL-derived name — for a `data:` screenshot that is
 * the localized word "download" (`下载.png`). Re-suggesting here restores the
 * template. Firefox has no such event; the queue is unused there.
 */
const expectedNames: string[] = [];
const namesById = new Map<number, string>();
let guardInstalled = false;

export function installDownloadFilenameGuard(): void {
  if (guardInstalled) return;
  const api = chrome.downloads?.onDeterminingFilename;
  if (!api?.addListener) return;
  guardInstalled = true;
  api.addListener((item, suggest) => {
    const bound = namesById.get(item.id);
    if (bound) {
      namesById.delete(item.id);
      suggest({ filename: bound, conflictAction: 'uniquify' });
      return;
    }
    // The in-memory queue dies with the worker. The data URL still carries
    // the template name, so a listener woken for this event can suggest it.
    const hinted = filenameHintFromUrl(item.url) ?? filenameHintFromUrl(item.finalUrl);
    if (hinted) {
      dropExpected(hinted);
      suggest({ filename: hinted, conflictAction: 'uniquify' });
      return;
    }
    const queued = expectedNames.shift();
    if (queued) {
      suggest({ filename: queued, conflictAction: 'uniquify' });
      return;
    }
    suggest();
  });
}

export function expectDownloadFilename(filename: string): void {
  expectedNames.push(toDownloadPath(filename));
}

export function bindDownloadFilename(id: number, filename: string): void {
  const path = toDownloadPath(filename);
  namesById.set(id, path);
  dropExpected(path);
}

function dropExpected(filename: string): void {
  const i = expectedNames.indexOf(filename);
  if (i >= 0) expectedNames.splice(i, 1);
}

/**
 * Last-resort download URL when no document can own a blob. A viewable
 * `data:image/...` is a poor download target: this repo already saw Edge leave
 * that worker download at "starting" with no file, and a restarted worker has
 * lost the in-memory filename queue. `application/octet-stream` is not an
 * inline image type, and the filename parameter lets `onDeterminingFilename`
 * suggest the template name without that queue.
 */
export function attachmentDataUrl(dataUrl: string, filename: string): string {
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || comma < 0) return dataUrl;
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const hint = encodeURIComponent(filename);
  const base64 = /;base64/i.test(meta) ? ';base64' : '';
  return `data:application/octet-stream;filename=${hint}${base64},${payload}`;
}

/** Template path embedded by `attachmentDataUrl`, or null when it is not ours. */
export function filenameHintFromUrl(url: string | undefined): string | null {
  if (!url?.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  const header = comma < 0 ? url : url.slice(0, comma);
  const match = /(?:^|[;,])filename=([^;,]+)/i.exec(header);
  if (!match?.[1]) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const cleaned = toDownloadPath(decoded);
  if (!cleaned || cleaned !== decoded) return null;
  return cleaned;
}

/**
 * Firefox rejects `data:` downloads; its event page can own a blob URL.
 * Chromium extension pages can too. The service worker cannot
 * (`URL.createObjectURL` is missing there), so it uses the offscreen document.
 */
function canCreateBlobUrl(): boolean {
  if (typeof URL.createObjectURL !== 'function') return false;
  if (IS_FIREFOX) return true;
  return typeof document !== 'undefined';
}

function shouldUseOffscreen(): boolean {
  return (
    typeof document === 'undefined' &&
    !IS_FIREFOX &&
    typeof chrome.offscreen?.createDocument === 'function' &&
    typeof chrome.runtime?.getContexts === 'function'
  );
}

async function materializeUrl(dataUrl: string): Promise<{ url: string; cleanup: () => void }> {
  if (!canCreateBlobUrl() || !dataUrl.startsWith('data:')) {
    return { url: dataUrl, cleanup: () => {} };
  }
  const blob = await (await fetch(dataUrl)).blob();
  const url = URL.createObjectURL(blob);
  const revokeMs = IS_FIREFOX ? 10_000 : 60_000;
  return {
    url,
    cleanup: () => {
      // Let the browser finish reading. Firefox's test waits out the 10s path.
      setTimeout(() => URL.revokeObjectURL(url), revokeMs);
    },
  };
}

async function notifyWorker(message: Record<string, unknown>): Promise<void> {
  // The first message after a cold start can fail while the worker wakes.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await chrome.runtime.sendMessage(message);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

function rememberFilename(filename: string): void | Promise<void> {
  if (guardInstalled) {
    expectDownloadFilename(filename);
    return;
  }
  if (!chrome.downloads?.onDeterminingFilename) return;
  return notifyWorker({ type: 'DOWNLOAD_EXPECT', filename });
}

function rememberFilenameId(id: number, filename: string): void | Promise<void> {
  if (guardInstalled) {
    bindDownloadFilename(id, filename);
    return;
  }
  if (!chrome.downloads?.onDeterminingFilename) return;
  return notifyWorker({ type: 'DOWNLOAD_ID', id, filename });
}

/**
 * Download from a document that can own a blob. Used when this module is
 * running in the service worker, which cannot create the URL itself.
 */
async function downloadViaOffscreen(dataUrl: string, filename: string): Promise<number> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
  });
  const created = contexts.length === 0;
  if (created) {
    await chrome.offscreen.createDocument({
      url: 'src/offscreen/index.html',
      reasons: ['BLOBS' as chrome.offscreen.Reason],
      justification: 'Save a screenshot into the Downloads folder.',
    });
  }
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'BLOB_DOWNLOAD',
      dataUrl,
      filename,
    })) as { id?: unknown } | undefined;
    if (!response || typeof response.id !== 'number') throw new Error('offscreen download failed');
    try {
      const [item] = await chrome.downloads.search({ id: response.id });
      if (item?.state === 'interrupted') throw new Error('download interrupted');
    } catch (err) {
      if (err instanceof Error && err.message === 'download interrupted') throw err;
    }
    return response.id;
  } finally {
    if (created) await chrome.offscreen.closeDocument().catch(() => undefined);
  }
}

export async function downloadUrl(
  url: string,
  name: string,
  options?: { saveAs?: boolean },
): Promise<number> {
  const filename = toDownloadPath(name);
  // Keep image bytes from being opened as a tab when the download is handed
  // back to the browser. Blob URLs are left alone; Firefox already uses those.
  const target = url.startsWith('data:') ? attachmentDataUrl(url, filename) : url;
  const expecting = rememberFilename(filename);
  if (expecting) await expecting;
  try {
    const id = await chrome.downloads.download({
      url: target,
      filename,
      saveAs: options?.saveAs ?? false,
    });
    const bound = rememberFilenameId(id, filename);
    if (bound) await bound;
    return id;
  } catch (err) {
    if (guardInstalled) dropExpected(filename);
    throw err;
  }
}

export async function downloadDataUrl(dataUrl: string, name: string): Promise<number> {
  if (!canCreateBlobUrl() && shouldUseOffscreen()) {
    const filename = toDownloadPath(name);
    const expecting = rememberFilename(filename);
    if (expecting) await expecting;
    try {
      const id = await downloadViaOffscreen(dataUrl, filename);
      const bound = rememberFilenameId(id, filename);
      if (bound) await bound;
      return id;
    } catch {
      if (guardInstalled) dropExpected(filename);
    }
  }
  const { url, cleanup } = await materializeUrl(dataUrl);
  try {
    return await downloadUrl(url, name);
  } finally {
    cleanup();
  }
}

function isTerminalDownloadState(state: string | undefined): boolean {
  return state === 'complete' || state === 'interrupted';
}

/**
 * Resolves when `id` reaches a terminal `complete` state. Times out without
 * throwing so a stuck shelf cannot pin the completion window open. A `data:`
 * save can finish before the caller starts waiting, so we read the current
 * item first.
 */
export async function waitForDownloadComplete(id: number, timeoutMs = 15_000): Promise<void> {
  const api = chrome.downloads?.onChanged;
  if (!api?.addListener) return;
  try {
    const [item] = await chrome.downloads.search({ id });
    if (isTerminalDownloadState(item?.state)) return;
  } catch {
    // `search` is best-effort; onChanged still covers an in-flight save.
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      api.removeListener(onChanged);
      clearTimeout(timer);
      resolve();
    };
    const onChanged = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id !== id) return;
      if (isTerminalDownloadState(delta.state?.current)) finish();
    };
    api.addListener(onChanged);
    const timer = setTimeout(finish, timeoutMs);
  });
}
