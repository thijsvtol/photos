import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getStatus, addListener, syncNow, pickAndEnqueue, enqueueUploads } = vi.hoisted(() => ({
  getStatus: vi.fn(),
  addListener: vi.fn(),
  syncNow: vi.fn(),
  pickAndEnqueue: vi.fn(),
  enqueueUploads: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({}),
}));
vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn().mockResolvedValue({ remove: vi.fn() }) } }));
vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: { requestPermissions: vi.fn().mockResolvedValue({ display: 'granted' }) },
}));
vi.mock('../services/folderSyncPlugin', () => ({
  EMPTY_MANUAL_STATUS: { pending: 0, uploading: 0, uploaded: 0, duplicates: 0, failed: 0, total: 0 },
  default: { getStatus, addListener, syncNow, pickAndEnqueue, enqueueUploads },
}));

import {
  enqueueSharedFiles,
  isManualUploadActive,
  pickAndEnqueueUploads,
  subscribeToManualUploads,
} from '../services/nativeUploads';

const status = (over: Record<string, number> = {}) => ({
  pending: 0, uploading: 0, uploaded: 0, duplicates: 0, failed: 0, total: 0, ...over,
});

describe('nativeUploads', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    getStatus.mockReset();
    addListener.mockReset().mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });
    pickAndEnqueue.mockReset();
    enqueueUploads.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('scopes status reads to the subscribed event and re-reads when the engine reports a change', async () => {
    getStatus.mockResolvedValue({ manual: status({ pending: 2, total: 2 }) });
    const seen: number[] = [];
    const unsubscribe = subscribeToManualUploads('summer', (s) => seen.push(s.pending));

    await vi.advanceTimersByTimeAsync(0);
    expect(getStatus).toHaveBeenCalledWith({ eventSlug: 'summer' });
    expect(seen).toEqual([2]);

    // The native `uploadsChanged` event triggers a (debounced) re-read.
    getStatus.mockResolvedValue({ manual: status({ uploaded: 2, total: 2 }) });
    const onChanged = addListener.mock.calls[0][1] as () => void;
    onChanged();
    await vi.advanceTimersByTimeAsync(500);
    expect(seen).toEqual([2, 0]);

    unsubscribe();
  });

  it('polls while uploads are active and stops once they settle', async () => {
    getStatus.mockResolvedValue({ manual: status({ uploading: 1, total: 1 }) });
    const unsubscribe = subscribeToManualUploads(null, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(isManualUploadActive(status({ uploading: 1 }))).toBe(true);

    const callsAfterStart = getStatus.mock.calls.length;
    getStatus.mockResolvedValue({ manual: status({ uploaded: 1, total: 1 }) });
    await vi.advanceTimersByTimeAsync(4100);
    expect(getStatus.mock.calls.length).toBeGreaterThan(callsAfterStart);

    const callsAfterSettle = getStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(12000);
    expect(getStatus.mock.calls.length).toBe(callsAfterSettle);

    unsubscribe();
  });

  it('passes picks and shared files straight to the native plugin', async () => {
    pickAndEnqueue.mockResolvedValue({ enqueued: 2, skipped: 0, rejected: [] });
    enqueueUploads.mockResolvedValue({ enqueued: 1, skipped: 0, rejected: [] });

    await expect(pickAndEnqueueUploads('summer')).resolves.toMatchObject({ enqueued: 2 });
    expect(pickAndEnqueue).toHaveBeenCalledWith({ eventSlug: 'summer' });

    const files = [{ uri: 'file:///cache/shared/a.jpg', name: 'a.jpg', mimeType: 'image/jpeg', size: 10 }];
    await enqueueSharedFiles('summer', files);
    expect(enqueueUploads).toHaveBeenCalledWith({ eventSlug: 'summer', files });
  });
});
