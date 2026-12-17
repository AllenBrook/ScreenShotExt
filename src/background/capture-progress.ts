/** Optional capture UI. Its lifetime never owns or cancels the capture. */
export type CaptureProgress = {
  percent: number | null;
  result?: 'editor' | 'clipboard' | 'download';
  sourceWindowId?: number;
  captureId?: string;
  /** When false, the completion window should close after the automatic save. */
  keepAfterDownload?: boolean;
};

const PROGRESS_KEY = 'openscreenshot:capture-progress';

let state: CaptureProgress | null = null;
let windowId: number | undefined;

/**
 * A late "still finishing" ping must not wipe a ready capture. Those pings are
 * sent without waiting, so on a cold start they often arrive after the result
 * and used to clear `captureId` while the window was about to save.
 */
export function acceptProgressUpdate(
  current: CaptureProgress | null,
  next: CaptureProgress | null,
): boolean {
  if (!next) return false;
  if (current?.result && !next.result) return false;
  return true;
}

export function getCaptureProgress(): CaptureProgress | null {
  return state;
}

function isCaptureProgress(value: unknown): value is CaptureProgress {
  if (!value || typeof value !== 'object') return false;
  const progress = value as CaptureProgress;
  if (progress.percent !== null && typeof progress.percent !== 'number') return false;
  if (
    progress.result !== undefined &&
    progress.result !== 'editor' &&
    progress.result !== 'clipboard' &&
    progress.result !== 'download'
  ) {
    return false;
  }
  return true;
}

/** Remember the ready capture across a service-worker restart. */
async function writeProgress(next: CaptureProgress | null): Promise<void> {
  const session = chrome.storage?.session;
  if (!session) return;
  try {
    if (next) await session.set({ [PROGRESS_KEY]: next });
    else await session.remove(PROGRESS_KEY);
  } catch {
    // The in-memory copy still serves this worker. Session is only for a restart.
  }
}

/**
 * Memory first. After the worker is killed, the completion window's query
 * wakes a fresh worker that would otherwise answer "nothing to save".
 */
export async function readCaptureProgress(): Promise<CaptureProgress | null> {
  if (state) return state;
  const session = chrome.storage?.session;
  if (!session?.get) return null;
  try {
    const stored = await session.get(PROGRESS_KEY);
    // A new capture may have started while this read was in flight.
    if (state) return state;
    const saved = stored?.[PROGRESS_KEY];
    if (!isCaptureProgress(saved)) return null;
    state = saved;
    return state;
  } catch {
    return null;
  }
}

export async function openCaptureProgress(sourceWindowId: number): Promise<void> {
  state = { percent: 0 };
  // Clear any previous ready capture before the new window can query it.
  await writeProgress(state);
  let position = {};
  try {
    const source = await chrome.windows.get(sourceWindowId);
    position = {
      left: Math.round((source.left ?? 0) + ((source.width ?? 360) - 360) / 2),
      top: Math.round((source.top ?? 0) + ((source.height ?? 320) - 320) / 2),
    };
  } catch {
    // Let the browser position the window if source bounds are unavailable.
  }
  try {
    const window = await chrome.windows.create({
      url: chrome.runtime.getURL('src/progress/index.html'),
      type: 'popup',
      width: 360,
      height: 320,
      focused: true,
      ...position,
    });
    windowId = window?.id;
  } catch {
    // Managed browsers or unavailable window APIs must not prevent capture.
  }
}

export function setCaptureProgress(percent: number | null): void {
  // A finished result is what the window saves from. Do not regress it.
  if (state?.result) return;
  state = { percent };
  void writeProgress(state);
  void chrome.runtime.sendMessage({ type: 'CAPTURE_WINDOW_PROGRESS', ...state }).catch(() => {});
}

/** Keep the ready window only if it still exists; otherwise use normal delivery. */
export async function finishCaptureProgress(
  result: NonNullable<CaptureProgress['result']>,
  sourceWindowId: number,
  captureId?: string,
  extras?: Pick<CaptureProgress, 'keepAfterDownload'>,
): Promise<boolean> {
  if (windowId === undefined) return false;
  try {
    await chrome.windows.get(windowId);
    state = {
      percent: 100,
      result,
      sourceWindowId,
      ...(captureId ? { captureId } : {}),
      ...(extras?.keepAfterDownload !== undefined
        ? { keepAfterDownload: extras.keepAfterDownload }
        : {}),
    };
    // Persist before the message, so a worker killed as the window loads
    // still has a capture id for the window to save.
    await writeProgress(state);
    // A newly opened page may still be loading; its initial query reads this state.
    await chrome.runtime.sendMessage({ type: 'CAPTURE_WINDOW_PROGRESS', ...state }).catch(() => {});
    if (result === 'clipboard') {
      await chrome.windows.update(windowId, { focused: true }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

export async function closeCaptureProgress(): Promise<void> {
  const id = windowId;
  windowId = undefined;
  state = null;
  await writeProgress(null);
  if (id !== undefined) {
    try {
      await chrome.windows.remove(id);
    } catch {
      // The user may have already closed it.
    }
  }
}
