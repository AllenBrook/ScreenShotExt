import { beforeEach, describe, expect, it, vi } from 'vitest';

const getSettings = vi.fn();

vi.mock('../../src/shared/storage', () => ({
  getSettings: () => getSettings(),
}));

describe('notifySaveResult', () => {
  beforeEach(() => {
    vi.resetModules();
    getSettings.mockReset();
  });

  it('reports the file name when the notice is on', async () => {
    getSettings.mockResolvedValue({ showSaveNotification: true });
    const create = vi.fn(async () => 'id');
    vi.stubGlobal('chrome', {
      i18n: {
        getMessage: (key: string, filename?: string) =>
          key === 'saveNotifySuccess' ? `${filename} saved` : 'openscreenshotExt',
      },
      runtime: { getURL: (path: string) => path },
      notifications: { create },
    });
    const { notifySaveResult } = await import('../../src/shared/save-notice');
    await notifySaveResult('shot.png', true);
    expect(create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        type: 'basic',
        message: 'shot.png saved',
      }),
    );
  });

  it('stays quiet when the notice is turned off', async () => {
    getSettings.mockResolvedValue({ showSaveNotification: false });
    const create = vi.fn();
    vi.stubGlobal('chrome', {
      notifications: { create },
      i18n: { getMessage: () => '' },
      runtime: { getURL: (path: string) => path },
    });
    const { notifySaveResult } = await import('../../src/shared/save-notice');
    await notifySaveResult('shot.png', false);
    expect(create).not.toHaveBeenCalled();
  });
});
