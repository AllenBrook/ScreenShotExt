import { waitForDownloadComplete } from './download';
import { getSettings } from './storage';

/**
 * True unless the download item is known to have failed. A missing search
 * result still counts as saved: the id was issued, and search is best-effort.
 */
export async function downloadReachedDisk(id: number): Promise<boolean> {
  await waitForDownloadComplete(id).catch(() => undefined);
  try {
    const [item] = await chrome.downloads.search({ id });
    if (item?.state === 'interrupted') return false;
  } catch {
    // search is best-effort; the download id was already issued.
  }
  return true;
}

/** System notice for a direct image save. No-op when the setting is off or the API is missing. */
export async function notifySaveResult(filename: string, ok: boolean): Promise<void> {
  try {
    const settings = await getSettings();
    if (settings.showSaveNotification === false) return;
    const create = chrome.notifications?.create;
    if (typeof create !== 'function') return;
    const key = ok ? 'saveNotifySuccess' : 'saveNotifyFailed';
    const message = chrome.i18n.getMessage(key, filename) || filename;
    await create(`oss-save-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: chrome.i18n.getMessage('extName') || 'openscreenshotExt',
      message,
    });
  } catch {
    // A missing permission or a dismissed notice must not fail the save.
  }
}
