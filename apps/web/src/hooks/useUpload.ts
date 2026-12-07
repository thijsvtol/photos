import { useCallback, useMemo } from 'react';
import { useUploadContext } from '../contexts/UploadContext';
import { useToast } from '../components/Toast';
import { isNativeUploadAvailable, pickAndEnqueueUploads } from '../services/nativeUploads';
import { useNativeCompletedIds, useNativeUploadStatus } from './useNativeUploadStatus';
import type { UploadQueueItem } from '../types';

const UNSUPPORTED_TYPE_HINT = 'Only JPEG/PNG/RAW photos and MP4 videos are supported.';

/**
 * Thin wrapper around the global UploadContext.
 * Provides drag-drop/file-input handlers scoped to a specific event slug.
 * Upload processing itself happens in the global UploadManager singleton
 * so it survives page navigation. `isDragging` lives in the context so every
 * consumer (this hook may be called by multiple components) shares one flag.
 *
 * On the Android app uploads are handled by the native engine instead:
 * `pickNativeUploads` opens the native picker and queues the files there, and
 * `completedIds` also reflects files that engine has finished, so callers can
 * refresh a gallery the same way for both paths.
 */
export function useUpload(slug: string | undefined) {
  const ctx = useUploadContext();
  const toast = useToast();
  const { isDragging, setIsDragging } = ctx;
  const isNativeUpload = isNativeUploadAvailable();
  const nativeStatus = useNativeUploadStatus(isNativeUpload && slug ? slug : null);
  const nativeCompletedIds = useNativeCompletedIds(nativeStatus);

  const queueItems = slug ? ctx.getItemsForSlug(slug) : ctx.queueItems;
  const hasActiveUploads = queueItems.some(i => i.status === 'uploading' || i.status === 'pending');
  const hasFailedUploads = queueItems.some(i => i.status === 'failed');
  const completedCount = queueItems.filter(i => i.status === 'completed').length;
  const totalCount = queueItems.length;
  const completedIds = useMemo(
    () => [...queueItems.filter(i => i.status === 'completed').map(i => i.id), ...nativeCompletedIds],
    [queueItems, nativeCompletedIds],
  );

  const handleFiles = useCallback(async (files: FileList) => {
    if (!slug) return;
    const { rejected } = await ctx.addFiles(slug, files);
    if (rejected.length > 0) {
      const names = rejected.map(r => r.name).join(', ');
      toast.showError(
        rejected.length === 1
          ? `Couldn't upload "${names}": unsupported file type. ${UNSUPPORTED_TYPE_HINT}`
          : `Couldn't upload ${rejected.length} files (${names}): unsupported file type. ${UNSUPPORTED_TYPE_HINT}`
      );
    }
  }, [slug, ctx, toast]);

  /** Android app: pick files natively and hand them to the native upload engine. */
  const pickNativeUploads = useCallback(async () => {
    if (!slug) return;
    try {
      const { enqueued, skipped, rejected, cancelled } = await pickAndEnqueueUploads(slug);
      if (rejected.length > 0) {
        const names = rejected.map(r => r.name).join(', ');
        toast.showError(
          rejected.length === 1
            ? `Couldn't upload "${names}": ${rejected[0].reason}`
            : `Couldn't upload ${rejected.length} files (${names}). ${UNSUPPORTED_TYPE_HINT}`
        );
      }
      if (enqueued > 0) {
        toast.showSuccess(
          `${enqueued} file${enqueued === 1 ? '' : 's'} queued — uploading in the background.`
        );
      } else if (skipped > 0 && !cancelled) {
        toast.showInfo('Those files are already being uploaded.');
      }
    } catch (error) {
      console.error('[useUpload] Native pick failed:', error);
      toast.showError('Could not start the upload. Please try again.');
    }
  }, [slug, toast]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files) handleFiles(e.dataTransfer.files);
  }, [handleFiles]);

  const handleFileInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) handleFiles(e.target.files);
  }, [handleFiles]);

  const retryUpload = useCallback((item: UploadQueueItem) => {
    ctx.retryUpload(item.id);
  }, [ctx]);

  const retryAllFailed = useCallback(() => {
    ctx.retryAllFailed();
  }, [ctx]);

  return {
    queueItems,
    isDragging,
    hasActiveUploads,
    hasFailedUploads,
    completedCount,
    totalCount,
    completedIds,
    isNativeUpload,
    nativeStatus,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handleFileInput,
    pickNativeUploads,
    retryUpload,
    retryAllFailed,
  };
}
