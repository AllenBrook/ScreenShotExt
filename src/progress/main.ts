import './style.css';
import { acceptProgressUpdate, type CaptureProgress } from '../background/capture-progress';
import { copyImageToClipboard } from '../content/clipboard';
import { waitForDownloadComplete } from '../shared/download';
import { recordExportSuccess } from '../shared/rating';
import { captureDownloadName, saveCaptureImage } from '../shared/save-capture';
import { notifySaveResult } from '../shared/save-notice';
import { getSettings, openCapture } from '../shared/storage';

const status = document.querySelector<HTMLElement>('#status')!;
const percent = document.querySelector<HTMLElement>('#percent')!;
const settings = document.querySelector<HTMLButtonElement>('#settings')!;
const check = document.querySelector<HTMLElement>('#check')!;
const detail = document.querySelector<HTMLElement>('#detail')!;
const hint = document.querySelector<HTMLElement>('#hint')!;
const retry = document.querySelector<HTMLButtonElement>('#retry')!;
retry.textContent = chrome.i18n.getMessage('captureDownloadAgain');
const ownWindow = chrome.windows.getCurrent();
settings.textContent = chrome.i18n.getMessage('settingsTitle');
const open = document.querySelector<HTMLButtonElement>('#open')!;
const quick = document.querySelector<HTMLElement>('#quick')!;
const copy = document.querySelector<HTMLButtonElement>('#copy')!;
const png = document.querySelector<HTMLButtonElement>('#png')!;
const pdf = document.querySelector<HTMLButtonElement>('#pdf')!;
for (const [button, label, title] of [
  [copy, 'captureQuickCopy', 'captureQuickCopyTitle'],
  [png, 'captureQuickPng', 'captureQuickPngTitle'],
  [pdf, 'captureQuickPdf', 'captureQuickPdfTitle'],
] as const) {
  button.textContent = chrome.i18n.getMessage(label);
  button.title = chrome.i18n.getMessage(title);
  button.setAttribute('aria-label', chrome.i18n.getMessage(title));
}
let currentState: CaptureProgress | null = null;
const progress = document.querySelector<HTMLProgressElement>('#progress')!;
document.documentElement.lang = chrome.i18n.getUILanguage();
let receivedUpdate = false;
/** One automatic Files-settings save per capture, even if render runs twice. */
let autoSavedCaptureId: string | null = null;
function showResult(result: CaptureProgress['result']): void {
  check.hidden = !result;
  check.textContent = result === 'editor' ? '✓' : '🎉';
  detail.hidden = result !== 'clipboard' && result !== 'download';
  retry.hidden = result !== 'download';
  hint.textContent =
    result === 'clipboard'
      ? chrome.i18n.getMessage('capturePasteHint')
      : result === 'download'
        ? chrome.i18n.getMessage('captureDownloadHint')
        : '';
}

function showError(key: string): void {
  status.textContent = chrome.i18n.getMessage(key);
  check.hidden = true;
  detail.hidden = true;
}

function render(state: CaptureProgress | null): void {
  // Ignore a finishing ping that arrives after the ready result. That ping
  // used to clear the capture id and skip the automatic local save.
  if (!acceptProgressUpdate(currentState, state) || !state) return;
  currentState = state;
  const label = chrome.i18n.getMessage(
    state.result
      ? { editor: 'captureReady', clipboard: 'captureCopied', download: 'captureSaved' }[
          state.result
        ]
      : state.percent === null
        ? 'captureOverlayFinishing'
        : 'captureOverlayTitle',
  );
  status.textContent = label;
  progress.hidden = !!state.result;
  percent.hidden = !!state.result;
  open.hidden = !state.result;
  showResult(state.result);
  settings.hidden = !state.result;
  quick.hidden = !state.result || !state.captureId;
  open.textContent = chrome.i18n.getMessage('captureOpenEditor');
  progress.setAttribute('aria-label', label);
  percent.textContent = state.percent === null ? '' : `${state.percent}%`;
  if (state.percent === null) progress.removeAttribute('value');
  else progress.value = state.percent;
  document.title = state.result
    ? 'openscreenshotExt'
    : `${percent.textContent || label} · openscreenshotExt`;
  // Express / After-capture default is `editor` (「截图已就绪」). Auto-save
  // must run for every finished result that has a capture, not only `download`.
  if (state.result && state.captureId) void autoSave(state.captureId);
}
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'CAPTURE_DIALOG_CONTEXT' || message?.type === 'CAPTURE_DIALOG_OPEN') {
    void ownWindow.then(async (dialog) => {
      if (message.windowId !== dialog.id || !currentState?.result) {
        sendResponse(null);
        return;
      }
      if (message.type === 'CAPTURE_DIALOG_CONTEXT') {
        sendResponse({ ready: true });
        return;
      }
      const ok = await openEditor();
      sendResponse({ ok });
      if (ok) window.close();
    });
    return true;
  }

  if (message?.type === 'CAPTURE_STARTED' && currentState?.result) window.close();
  if (message?.type === 'CAPTURE_WINDOW_PROGRESS') {
    receivedUpdate = true;
    render(message);
  }
});
// Subscribe before querying so a late-loading window never misses progress.
void chrome.runtime
  .sendMessage({ type: 'GET_CAPTURE_PROGRESS' })
  .then((state) => {
    if (!receivedUpdate) render(state);
  })
  .catch(() => window.close());

async function openEditor(autoPdf = false): Promise<boolean> {
  if (!currentState?.result || open.disabled) return false;
  open.disabled = true;
  try {
    const sourceId = currentState.sourceWindowId;
    let sourceExists = false;
    if (sourceId !== undefined) {
      try {
        await chrome.windows.get(sourceId);
        sourceExists = true;
      } catch {
        /* Source closed. */
      }
    }
    const params = new URLSearchParams();
    if (currentState.captureId) params.set('capture', currentState.captureId);
    // The editor reads `pdf` once its image loads and exports straight away.
    if (autoPdf) params.set('pdf', '1');
    const query = params.toString();
    const url = chrome.runtime.getURL('src/editor/index.html') + (query ? `?${query}` : '');
    if (sourceExists) {
      await chrome.tabs.create({ url, windowId: sourceId });
      await chrome.windows.update(sourceId!, { focused: true }).catch(() => {});
    } else {
      await chrome.windows.create({ url, type: 'normal', focused: true });
    }
    return true;
  } catch {
    showError('popupOpenFailed');
    open.disabled = false;
    return false;
  }
}
open.addEventListener('click', async () => {
  if (await openEditor()) window.close();
});

function setQuickBusy(busy: boolean): void {
  copy.disabled = busy;
  png.disabled = busy;
  pdf.disabled = busy;
  retry.disabled = busy;
}

copy.addEventListener('click', async () => {
  const captureId = currentState?.captureId;
  if (!captureId || copy.disabled) return;
  setQuickBusy(true);
  try {
    const capture = await openCapture(captureId);
    // The write runs in this window: it has the click's focus and gesture,
    // unlike the service worker, which has no clipboard at all.
    const copied = capture !== null && (await copyImageToClipboard(capture.dataUrl));
    if (copied) {
      status.textContent = chrome.i18n.getMessage('captureCopied');
      showResult('clipboard');
    } else showError('errClipboard');
  } catch {
    showError('errClipboard');
  } finally {
    setQuickBusy(false);
  }
});

/**
 * PNG / retry / automatic save. The file is written from this window. Asking
 * the worker to download a `data:image` URL during capture is what Edge left
 * at "starting" with no file; this document's blob download is the call that
 * still runs after that worker has gone idle.
 */
async function downloadCapture(
  action: 'png' | 'save',
  captureId = currentState?.captureId,
): Promise<boolean> {
  if (!captureId) return false;
  setQuickBusy(true);
  try {
    const capture = await openCapture(captureId);
    if (!capture) {
      showError('errSave');
      return false;
    }
    const settings = await getSettings();
    if (action === 'save' && settings.defaultFormat === 'pdf') {
      if (await openEditor(true)) window.close();
      return true;
    }
    const format = action === 'png' ? 'png' : settings.defaultFormat;
    const filename = captureDownloadName(capture, settings, format);
    let saved = false;
    try {
      const id = await saveCaptureImage(capture, settings, format);
      await waitForDownloadComplete(id).catch(() => undefined);
      const [item] = await chrome.downloads.search({ id });
      saved = item?.state !== 'interrupted';
    } catch {
      saved = false;
    }
    // The in-window save is the one that still works after the worker has been
    // idle. If it did not start, ask the worker once — same API as before.
    if (!saved) {
      try {
        const response = await chrome.runtime.sendMessage({
          type: 'CAPTURE_QUICK_ACTION',
          action,
          captureId,
        });
        if (response?.pdf) {
          if (await openEditor(true)) window.close();
          return true;
        }
        saved = response?.ok === true;
      } catch {
        saved = false;
      }
    }
    await notifySaveResult(filename, saved);
    if (!saved) {
      showError('errSave');
      return false;
    }
    if (action === 'png') void recordExportSuccess();
    status.textContent = chrome.i18n.getMessage('captureSaved');
    showResult('download');
    return true;
  } catch {
    showError('errSave');
    return false;
  } finally {
    setQuickBusy(false);
  }
}

/** PDF button: open the editor with `?pdf=1` from this window. */
async function exportPdfFromWindow(): Promise<boolean> {
  if (!currentState?.captureId || pdf.disabled) return false;
  setQuickBusy(true);
  if (await openEditor(true)) {
    window.close();
    return true;
  }
  setQuickBusy(false);
  return false;
}

async function waitForStashedCapture(captureId: string): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    try {
      if (await openCapture(captureId)) return true;
    } catch {
      // Storage can throw once while a cold worker is waking.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * When this window reaches a finished result (including 「截图已就绪」), save
 * from this document with the Files template. Image formats go through
 * `downloadCapture('save')` (same bytes as the PNG button, Files format
 * instead of hardcoded PNG). PDF goes through `exportPdfFromWindow`.
 * 通用 → 下载完成后继续显示完成窗口 is read from storage here — not only
 * from the progress payload — and the window closes after the download
 * reaches a terminal state.
 */
async function autoSave(captureId: string): Promise<void> {
  if (autoSavedCaptureId === captureId) return;
  autoSavedCaptureId = captureId;
  try {
    if (!(await waitForStashedCapture(captureId))) {
      autoSavedCaptureId = null;
      return;
    }
    const settings = await getSettings();
    if (settings.defaultFormat === 'pdf') {
      await exportPdfFromWindow();
      return;
    }
    const ok = await downloadCapture('save', captureId);
    if (!ok) return;
    const latest = await getSettings();
    if (latest.keepCompletionWindowAfterDownload === false) window.close();
  } catch {
    autoSavedCaptureId = null;
  }
}

png.addEventListener('click', () => void downloadCapture('png'));
retry.addEventListener('click', () => void downloadCapture('save'));
pdf.addEventListener('click', () => void exportPdfFromWindow());

settings.addEventListener('click', async () => {
  if (settings.disabled) return;
  settings.disabled = true;
  try {
    const dialog = await ownWindow;
    const url = chrome.runtime.getURL(`src/popup/settings.html?captureWindow=${dialog.id}`);
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find((tab) => tab.url === url);
    let targetWindowId = existing?.windowId;
    if (existing?.id !== undefined) {
      await chrome.tabs.update(existing.id, { active: true });
    } else {
      let sourceId = currentState?.sourceWindowId;
      try {
        if (sourceId !== undefined) await chrome.windows.get(sourceId);
      } catch {
        sourceId = undefined;
      }
      if (sourceId !== undefined) {
        targetWindowId = (await chrome.tabs.create({ url, windowId: sourceId })).windowId;
      } else {
        targetWindowId = (await chrome.windows.create({ url, type: 'normal', focused: true }))?.id;
      }
    }
    if (targetWindowId !== undefined)
      await chrome.windows.update(targetWindowId, { focused: true });
  } catch {
    showError('popupOpenFailed');
  } finally {
    settings.disabled = false;
  }
});
