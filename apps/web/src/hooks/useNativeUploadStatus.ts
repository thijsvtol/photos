import { useEffect, useMemo, useState } from 'react';
import { subscribeToManualUploads } from '../services/nativeUploads';
import { EMPTY_MANUAL_STATUS, type ManualUploadStatus } from '../services/folderSyncPlugin';

/**
 * Live status of the Android app's native manual uploads (files picked or shared
 * into the app), for one event or — with `null` — all events. Always the empty
 * status on the web.
 */
export function useNativeUploadStatus(eventSlug: string | null): ManualUploadStatus {
  const [status, setStatus] = useState<ManualUploadStatus>(EMPTY_MANUAL_STATUS);

  useEffect(() => {
    setStatus(EMPTY_MANUAL_STATUS);
    return subscribeToManualUploads(eventSlug, setStatus);
  }, [eventSlug]);

  return status;
}

/**
 * Synthetic "completed upload" ids for useUploadCompletionRefresh: one per file the
 * native engine has finished, so the gallery refreshes through the same
 * debounced path as web uploads.
 */
export function useNativeCompletedIds(status: ManualUploadStatus): string[] {
  const uploaded = status.uploaded;
  return useMemo(() => Array.from({ length: uploaded }, (_, i) => `native-upload-${i}`), [uploaded]);
}
