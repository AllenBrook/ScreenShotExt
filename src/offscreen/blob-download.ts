/**
 * Saves a screenshot from a real document. The service worker cannot create a
 * blob URL, and a `data:image/...` download started there during capture is
 * what Edge left at "starting" without writing a file. This document owns the
 * blob until the download reaches a terminal state.
 */
import { waitForDownloadComplete } from '../shared/download';

type BlobDownloadRequest = {
  type: 'BLOB_DOWNLOAD';
  dataUrl?: unknown;
  filename?: unknown;
};

function isExtensionWorker(sender: chrome.runtime.MessageSender): boolean {
  if (!sender.id || sender.id !== chrome.runtime.id) return false;
  // Content scripts share the extension id but carry a web-page tab.
  if (sender.tab) return false;
  if (!sender.url) return true;
  return sender.url.startsWith(chrome.runtime.getURL(''));
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return;
  if ((message as { type?: unknown }).type !== 'BLOB_DOWNLOAD') return;
  if (!isExtensionWorker(sender)) return;
  const request = message as BlobDownloadRequest;
  if (typeof request.dataUrl !== 'string' || typeof request.filename !== 'string') {
    sendResponse({ id: null });
    return;
  }
  const dataUrl = request.dataUrl;
  const filename = request.filename;
  void (async () => {
    let url: string | undefined;
    try {
      const blob = await (await fetch(dataUrl)).blob();
      url = URL.createObjectURL(blob);
      const id = await chrome.downloads.download({ url, filename, saveAs: false });
      // Keep the blob alive until Chrome has finished reading it. Closing this
      // document (or revoking early) is what drops a large screenshot.
      await waitForDownloadComplete(id, 60_000).catch(() => undefined);
      sendResponse({ id });
    } catch {
      sendResponse({ id: null });
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  })();
  return true;
});
