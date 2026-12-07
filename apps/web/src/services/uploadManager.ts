/**
 * Global upload manager singleton.
 *
 * All upload processing (chunking, HTTP calls, progress) lives here so it
 * survives React component mount/unmount cycles (i.e. page navigation).
 * React components subscribe to state changes via the listener pattern.
 */
import { ulid } from 'ulid';
import ExifReader from 'exifreader';
import { completeUpload, cancelUpload as cancelUploadApi, uploadVideoPoster } from '../api';
import {
  uploadOriginalParts, uploadPreviewWithRetries, isNonRetryableUploadError, UploadAbortedError,
  type UploadSession,
} from './multipartUploader';
import { addManyToQueue, updateQueueItem, getQueueItem, getQueueItems, getPendingUploads, removeFromQueue, clearCompletedUploads } from '../uploadQueue';
import { createPreview, computeFileHash } from '../imageUtils';
import { isRawFile, isRawFileType, getRawFileType, createRawPreview, createRawPlaceholder } from '../rawImageUtils';
import { extractMp4CreationTime, isVideoFile, normalizeVideoFileType, captureVideoPoster } from '../utils/videoMetadata';
import type { UploadQueueItem } from '../types';

/** A file the user tried to upload that isn't a supported image/video/RAW type. */
export interface RejectedUploadFile {
  name: string;
  reason: string;
}

/** Whether a file is one of the plain (non-RAW) image types we accept as-is. */
export function isSupportedImageType(file: File): boolean {
  return file.type === 'image/jpeg' || file.type === 'image/png';
}

export { isNonRetryableUploadError };

/** Files larger than this are kept only in memory (not copied into IndexedDB): copying a
 *  multi-GB video into IndexedDB before the upload even starts is slow and a common cause of
 *  crashes/quota errors. Such uploads can't survive a page reload and must be re-selected. */
const PERSIST_FILE_MAX_BYTES = 32 * 1024 * 1024;

/** Minimum gap between UI progress updates per file (progress events fire many times a second). */
const PROGRESS_UPDATE_INTERVAL_MS = 250;

// Whole-file auto-retry limit (distinct from the per-part retries inside
// multipartUploader.ts, which only cover a single part's HTTP retries). Once an item's `retries` count
// reaches this, resumeAll() stops auto-retrying it — only a manual
// "Retry"/"Retry all" click will try again — so a permanently-broken upload
// isn't hammered forever.
export const MAX_RETRIES = 5;
const RETRY_BACKOFF_BASE_MS = 2000;
// Cap how many files are uploaded at once on the web (foreground) path.
// Without this, selecting many/large files (photos + videos) fires off an
// unbounded number of concurrent uploads, each already doing several
// simultaneous part requests — this floods the browser's
// connection pool and often exhausts memory (each file is fully read for
// EXIF/preview/video-metadata extraction), causing large batches to fail.
//
// The cap is adaptive: on a fast connection (4g/wifi and no data-saver) more
// files upload in parallel for better throughput; on a slow/metered
// connection (2g/3g or Save-Data enabled) it's kept low to avoid flooding a
// constrained pipe. Falls back to a safe default of 3 when the Network
// Information API isn't available (e.g. Safari/iOS).
const MIN_CONCURRENT_UPLOADS = 2;
const DEFAULT_CONCURRENT_UPLOADS = 4;
const MAX_CONCURRENT_UPLOADS_FAST = 8;

interface NetworkInformationLike {
  effectiveType?: '2g' | '3g' | '4g' | 'slow-2g';
  saveData?: boolean;
  downlink?: number;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
}

function getNetworkInformation(): NetworkInformationLike | undefined {
  const nav = navigator as Navigator & {
    connection?: NetworkInformationLike;
    mozConnection?: NetworkInformationLike;
    webkitConnection?: NetworkInformationLike;
  };
  return nav.connection || nav.mozConnection || nav.webkitConnection;
}

function getAdaptiveConcurrency(): number {
  const conn = getNetworkInformation();
  if (!conn) return DEFAULT_CONCURRENT_UPLOADS;
  if (conn.saveData) return MIN_CONCURRENT_UPLOADS;
  switch (conn.effectiveType) {
    case 'slow-2g':
    case '2g':
      return MIN_CONCURRENT_UPLOADS;
    case '3g':
      return DEFAULT_CONCURRENT_UPLOADS;
    case '4g':
      return MAX_CONCURRENT_UPLOADS_FAST;
    default:
      // Unknown effectiveType but a numeric downlink estimate is available —
      // treat a fast reported downlink (>= 10 Mbps) the same as 4g.
      if (typeof conn.downlink === 'number' && conn.downlink >= 10) return MAX_CONCURRENT_UPLOADS_FAST;
      return DEFAULT_CONCURRENT_UPLOADS;
  }
}

export type UploadManagerListener = (items: UploadQueueItem[]) => void;

class UploadManager {
  private items: Map<string, UploadQueueItem> = new Map();
  private processing = new Set<string>();
  /** Aborts an in-flight upload's requests immediately when it is cancelled. */
  private controllers = new Map<string, AbortController>();
  /** Serialises background IndexedDB blob persistence so it never competes with uploads. */
  private persistChain: Promise<void> = Promise.resolve();
  private listeners = new Set<UploadManagerListener>();
  private initialised = false;
  /** Files waiting for a processing slot (see MAX_CONCURRENT_UPLOADS). */
  private uploadQueue: UploadQueueItem[] = [];

  /** Subscribe to state changes. Returns unsubscribe function. */
  subscribe(listener: UploadManagerListener): () => void {
    this.listeners.add(listener);
    // Send current state immediately
    listener(this.getItems());
    return () => { this.listeners.delete(listener); };
  }

  private notify() {
    const snapshot = this.getItems();
    for (const fn of this.listeners) {
      try { fn(snapshot); } catch { /* swallow */ }
    }
  }

  getItems(): UploadQueueItem[] {
    return Array.from(this.items.values());
  }

  getItemsForSlug(slug: string): UploadQueueItem[] {
    return this.getItems().filter(i => i.eventSlug === slug);
  }

  get hasActiveUploads(): boolean {
    return this.getItems().some(i => i.status === 'uploading' || i.status === 'pending');
  }

  get hasFailedUploads(): boolean {
    return this.getItems().some(i => i.status === 'failed');
  }

  get completedCount(): number {
    return this.getItems().filter(i => i.status === 'completed').length;
  }

  get totalCount(): number {
    return this.items.size;
  }

  get overallProgress(): number {
    const items = this.getItems();
    if (items.length === 0) return 0;
    return Math.round(items.reduce((sum, i) => sum + i.progress, 0) / items.length);
  }

  /** Load persisted queue from IndexedDB on first access */
  async init() {
    if (this.initialised) return;
    this.initialised = true;
    try {
      const all = await getQueueItems();
      for (const item of all) {
        // Don't reload completed items from previous sessions —
        // they cause ghost "X uploads complete" notifications.
        if (item.status === 'completed') continue;
        if (!item.file) {
          // Large files are never copied into IndexedDB (see PERSIST_FILE_MAX_BYTES), so after a
          // reload there's nothing left to upload — surface that instead of retrying forever.
          const lost: UploadQueueItem = {
            ...item,
            status: 'failed',
            retries: MAX_RETRIES,
            error: 'This file is no longer available after a reload — please select it again.',
          };
          this.items.set(item.id, lost);
          void updateQueueItem(item.id, { status: 'failed', retries: MAX_RETRIES, error: lost.error });
          continue;
        }
        this.items.set(item.id, item);
      }
      // Purge stale completed items from IndexedDB
      clearCompletedUploads().catch(() => {});
      this.notify();
      // Auto-resume anything pending/uploading (was interrupted)
      this.resumeAll();
    } catch (err) {
      console.error('[UploadManager] init failed:', err);
    }

    // Global resilience listeners
    window.addEventListener('online', () => this.resumeAll());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.resumeAll();
    });

    // If the connection quality improves mid-upload (e.g. switching from
    // cellular to wifi), pump the queue so additional queued items can start
    // taking advantage of the now-higher concurrency cap right away instead
    // of waiting for the next item to finish.
    getNetworkInformation()?.addEventListener?.('change', () => this.pumpQueue());
  }

  /** Add files and start uploading in the foreground (web, and the fallback on native —
   *  the Android app hands manual/shared uploads to its native engine instead, see
   *  nativeUploads.ts). Progress is rendered live by the GlobalUploadIndicator. */
  async addFiles(slug: string, files: FileList | File[]): Promise<{ rejected: RejectedUploadFile[] }> {
    const supportedFiles: File[] = [];
    const rejected: RejectedUploadFile[] = [];

    for (const f of Array.from(files)) {
      if (isSupportedImageType(f) || isVideoFile(f.type, f.name) || isRawFile(f)) {
        supportedFiles.push(f);
      } else {
        rejected.push({
          name: f.name,
          reason: f.type
            ? `Unsupported file type "${f.type}"`
            : 'Unsupported or unrecognized file type',
        });
      }
    }

    // Nothing to do — bail out before touching the queue.
    if (supportedFiles.length === 0) return { rejected };

    // Enqueue every item immediately with bare-bones metadata so the UI
    // (GlobalUploadIndicator) can show the upload popup right away instead
    // of only after EXIF/video-metadata has been extracted from every file
    // one by one — that extraction can take several seconds for large
    // batches and was delaying the popup's first appearance noticeably.
    // captureTime/EXIF are extracted lazily by processUpload() when missing,
    // so it's safe to skip them here.
    const enqueued: UploadQueueItem[] = [];
    for (const file of supportedFiles) {
      const id = ulid();
      const photoId = ulid();
      // RAW files are identified by extension (not MIME type, which browsers
      // frequently leave blank/vendor-specific for RAW containers). Tag them
      // with `raw/<ext>` so the rest of the pipeline can tell the worker to
      // store the original with its real extension while still generating a
      // normal JPEG preview.
      const fileType = isRawFile(file) ? getRawFileType(file) : normalizeVideoFileType(file.type, file.name);

      const item: UploadQueueItem = {
        id,
        eventSlug: slug,
        file,
        fileType,
        status: 'pending',
        progress: 0,
        photoId,
      };

      this.items.set(id, item);
      enqueued.push(item);
    }

    this.notify();

    // Persist metadata rows in one bulk write and start uploading right away. The file bytes
    // themselves are copied into IndexedDB (so small uploads survive a reload) in the background,
    // never before the upload starts — awaiting a copy of every selected file first is what made
    // large selections take ages to begin.
    void addManyToQueue(enqueued.map((item) => ({ ...item, file: undefined as unknown as File })))
      .then(() => {
        for (const item of enqueued) this.persistFileInBackground(item.id, item.file);
      })
      .catch((err) => console.warn('[UploadManager] Failed to persist upload queue:', err));

    for (const item of enqueued) this.enqueueUpload(item);

    return { rejected };
  }


  /** Retry a single failed upload.
   *
   *  Deliberately keeps `uploadId`/`parts`/`progress` intact — processUpload()
   *  uses them to resume the existing R2 multipart upload from the last
   *  successfully uploaded chunk instead of restarting the whole file from 0%. */
  retryUpload(itemId: string) {
    const item = this.items.get(itemId);
    if (!item) return;
    const reset: UploadQueueItem = {
      ...item,
      status: 'pending',
      error: undefined,
    };
    this.items.set(itemId, reset);
    this.notify();
    updateQueueItem(itemId, { status: 'pending', error: undefined });
    this.enqueueUpload(reset);
  }

  /** Retry all failed uploads */
  retryAllFailed() {
    for (const item of this.getItems()) {
      if (item.status === 'failed') this.retryUpload(item.id);
    }
  }

  /** Clear completed items from the list */
  clearCompleted() {
    for (const [id, item] of this.items) {
      if (item.status === 'completed') this.items.delete(id);
    }
    this.notify();
  }

  /** Cancel a single upload — always available, regardless of status.
   *  Removes the item from the local queue immediately (so the UI never
   *  gets stuck), and best-effort cleans up any half-uploaded data on the
   *  backend (aborts the R2 multipart upload and deletes the orphaned photo
   *  row) so cancelled uploads never linger as "half uploaded photos". */
  cancelUpload(itemId: string) {
    const item = this.items.get(itemId);
    if (!item) return;

    // Abort in-flight requests right away instead of waiting for the current batch.
    this.controllers.get(itemId)?.abort();

    this.items.delete(itemId);
    removeFromQueue(itemId);
    this.notify();

    // Clean up server-side state for anything that ever reached /start
    // (pending items that were never sent don't have a photoId server-side
    // yet if photoId is unset, but addFiles always assigns one up-front, so
    // we conservatively always attempt cleanup — the endpoint is a no-op if
    // there's nothing to clean up).
    if (item.photoId) {
      cancelUploadApi(item.eventSlug, item.photoId, { uploadId: item.uploadId, fileType: item.fileType }).catch(err => {
        console.warn('[UploadManager] Failed to clean up cancelled upload on server:', err);
      });
    }
  }

  /** Cancel all pending, in-progress and failed uploads */
  cancelAll() {
    for (const [id, item] of this.items) {
      if (item.status === 'pending' || item.status === 'uploading' || item.status === 'failed') {
        this.cancelUpload(id);
      }
    }
  }

  /** Whether a failed item is due for an automatic retry: gated by both
   *  MAX_RETRIES (give up permanently past a point) and an exponential
   *  backoff since its last attempt, so a persistently-broken upload isn't
   *  hammered on every reconnect/foreground/reload event. */
  private shouldAutoRetry(item: UploadQueueItem): boolean {
    const retries = item.retries || 0;
    if (retries >= MAX_RETRIES) return false;
    const lastRetryTime = item.lastRetryTime || 0;
    const backoffDelay = RETRY_BACKOFF_BASE_MS * Math.pow(2, retries);
    return Date.now() - lastRetryTime >= backoffDelay;
  }

  /** Resume any pending/failed/interrupted uploads */
  private async resumeAll() {
    try {
      const pending = await getPendingUploads();
      for (const item of pending) {
        // Skip items that are currently being processed to avoid overwriting live progress
        if (this.processing.has(item.id)) continue;

        // Items stuck as 'uploading' in IndexedDB were interrupted (app was
        // killed/reloaded mid-upload). Reset their status to 'pending' so
        // they get picked up again, but keep uploadId/parts/progress intact —
        // the upload path will resume the existing R2 multipart upload from
        // the last successfully uploaded chunk instead of restarting the
        // whole file from 0%.
        if (item.status === 'uploading') {
          item.status = 'pending';
          await updateQueueItem(item.id, { status: 'pending' });
        }

        this.items.set(item.id, item);

        if (item.status === 'pending') {
          this.enqueueUpload(item);
        } else if (item.status === 'failed' && this.shouldAutoRetry(item)) {
          this.retryUpload(item.id);
        }
      }
      this.notify();
    } catch (err) {
      console.error('[UploadManager] resumeAll failed:', err);
    }
  }

  /** Reload pending items from IndexedDB and start processing them.
   *  Use after external code (e.g. folder sync) adds items to the queue. */
  async refresh() {
    await this.resumeAll();
  }

  /**  Merge a live status/progress update into the in-memory state and notify
   *  listeners (e.g. GlobalUploadIndicator). Used by backgroundSync (native)
   *  so the on-screen upload list reflects the same progress as the native
   *  notification in real time, instead of only jumping to the final state
   *  once the whole batch finishes. If the item isn't tracked yet (e.g. a
   *  folder-sync item processed before a refresh()/resumeAll() call, or a
   *  Share-to-app item added straight to the Dexie queue — see
   *  ShareUpload.tsx — that backgroundSync then uploads directly without
   *  ever going through this manager's own addFiles()/enqueueUpload()), the
   *  partial `updates` alone is added to the map immediately so it becomes
   *  visible right away, but is ALSO backfilled from Dexie asynchronously
   *  (which has the real `File` object — IndexedDB/Dexie can store Blobs)
   *  and merged in via a follow-up notify() once that resolves. Without
   *  this backfill, `faceDetectionQueue.ts`'s subscribe listener would see
   *  a `status: 'completed'` item with NO `file` and silently skip face
   *  detection entirely for every upload that took this path — this was a
   *  real, confirmed bug (fixed 2026-08-06): Share-to-app uploads never got
   *  faces detected because the map only ever received `{status:
   *  'completed', progress, photoId}`, never the file. */
  syncItemProgress(id: string, updates: Partial<UploadQueueItem>) {
    const existing = this.items.get(id);
    if (existing) {
      this.updateItem(id, updates);
    } else {
      this.items.set(id, { ...updates, id } as UploadQueueItem);
      this.notify();
      void getQueueItem(id).then((full) => {
        if (!full) return;
        // Re-merge in case `updates` (already applied above) is newer than
        // what's currently in Dexie by the time this resolves.
        const current = this.items.get(id);
        this.items.set(id, { ...full, ...current });
        this.notify();
      }).catch((err) => {
        console.warn('[UploadManager] Failed to backfill queue item from Dexie:', id, err);
      });
    }
  }

  // ── Core upload logic (moved from useUpload hook) ──

  /** Queue an item for processing, respecting the adaptive concurrency cap. */
  private enqueueUpload(item: UploadQueueItem) {
    if (this.processing.has(item.id) || this.uploadQueue.some((queued) => queued.id === item.id)) return;
    if (this.processing.size < getAdaptiveConcurrency()) {
      this.processUpload(item);
    } else {
      this.uploadQueue.push(item);
    }
  }

  /** Pull the next queued item(s) into processing once a slot frees up. */
  private pumpQueue() {
    while (this.uploadQueue.length > 0 && this.processing.size < getAdaptiveConcurrency()) {
      const next = this.uploadQueue.shift()!;
      this.processUpload(next);
    }
  }

  private async processUpload(item: UploadQueueItem) {
    if (this.processing.has(item.id)) return;
    // Cancelled (removed) or already finished while waiting in the queue.
    const tracked = this.items.get(item.id);
    if (!tracked || tracked.status === 'completed') return;
    // Prefer the tracked copy: the queued one can be stale (e.g. missing a resume session).
    item = tracked;
    this.processing.add(item.id);
    const controller = new AbortController();
    this.controllers.set(item.id, controller);
    const { signal } = controller;

    // Hoisted so the catch block below can tell whether the *original* file's
    // multipart upload already completed (server-side): once only the preview
    // remains we must never abort/clear the upload session, which would force a
    // wasteful full re-upload later.
    let originalDone = false;

    try {
      this.updateItem(item.id, { status: 'uploading', phase: 'original' });
      await updateQueueItem(item.id, { status: 'uploading', phase: 'original' });

      // Ensure photoId exists (folder-sync items may not have one)
      const photoId = item.photoId || ulid();
      if (!item.photoId) {
        this.updateItem(item.id, { photoId });
        await updateQueueItem(item.id, { photoId });
      }

      // Infer fileType from the File object if not set — normalized so a stray
      // 'video/quicktime' (or similar) that slipped through some other enqueue path never
      // reaches the backend, which only understands 'video/mp4' for video (see
      // normalizeVideoFileType()'s doc comment in utils/videoMetadata.ts).
      const fileType = item.fileType || normalizeVideoFileType(item.file.type, item.file.name) || 'image/jpeg';
      if (!item.fileType) {
        this.updateItem(item.id, { fileType });
        await updateQueueItem(item.id, { fileType });
      }

      const isVideo = fileType === 'video/mp4';

      // Extract metadata on-the-fly if not already present
      let exifData: Partial<UploadQueueItem> = {};
      if (isVideo) {
        // Capture time (if missing)
        if (!item.captureTime) {
          try {
            const sliceSize = Math.min(1024 * 1024, item.file.size);
            const buffer = await item.file.slice(0, sliceSize).arrayBuffer();
            const captureTime = extractMp4CreationTime(buffer) ?? new Date(item.file.lastModified).toISOString();
            exifData = { ...exifData, captureTime };
          } catch { /* proceed without capture time */ }
        }
        // Dimensions + poster so the gallery grid can render the video correctly.
        // Without width/height the justified grid falls back to a wrong 4:3 ratio,
        // and without a poster native tiles render blank.
        if (item.width == null || item.height == null || !item.blurPlaceholder) {
          try {
            const videoMeta = await this.extractVideoMetadata(item.file);
            exifData = { ...exifData, ...videoMeta };
          } catch { /* proceed without video metadata */ }
        }
      } else if (!item.captureTime) {
        try {
          exifData = await this.extractExifData(item.file);
        } catch { /* proceed without EXIF */ }
      }

      if (Object.keys(exifData).length > 0) {
        this.updateItem(item.id, exifData);
        await updateQueueItem(item.id, exifData);
      }

      const merged = { ...item, photoId, fileType, ...exifData };

      // The content hash (duplicate detection) and the image preview are both
      // CPU/IO work that used to run BEFORE the first byte was sent. They now run
      // alongside the upload: the hash is sent with /complete and the preview is
      // uploaded as soon as it's ready. computeFileHash streams large files, so
      // hashing a video never buffers it.
      const hashPromise: Promise<string | undefined> = item.fileHash
        ? Promise.resolve(item.fileHash)
        : computeFileHash(item.file);
      const previewPromise: Promise<Blob> | null = isVideo
        ? null
        : // Browsers/canvas can't decode RAW containers directly, so RAW files get a
          // dedicated WASM decode path (falls back to a generic placeholder
          // internally if decoding fails — never throws).
          (isRawFileType(fileType)
            ? createRawPreview(item.file).catch(() => createRawPlaceholder())
            : createPreview(item.file));
      previewPromise?.catch(() => { /* surfaced when awaited below */ });

      // The original finishing is worth 90% for images (the preview is the last
      // 10%) and 100% for videos, which have no separate preview.
      const originalWeight = isVideo ? 100 : 90;
      let originalPercent = item.phase === 'preview' && !isVideo ? originalWeight : 0;
      let previewDone = false;
      let lastPublish = 0;
      const publishProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastPublish < PROGRESS_UPDATE_INTERVAL_MS) return;
        lastPublish = now;
        const progress = Math.min(99, originalPercent + (previewDone ? 100 - originalWeight : 0));
        // Never move backwards (a resumed upload re-reports its finished parts first).
        if (progress > (this.items.get(item.id)?.progress ?? 0)) this.updateItem(item.id, { progress });
      };

      // Once the original file has already fully uploaded (a previous attempt
      // got as far as completeUpload but then failed during the preview
      // upload), skip re-uploading the original entirely — only the preview
      // is missing.
      const originalAlreadyUploaded = !isVideo && item.phase === 'preview' && item.uploadId !== undefined;
      if (originalAlreadyUploaded) originalDone = true;

      // The photo row is created by /start; the preview PUT needs it to exist.
      let markStarted: () => void = () => {};
      const photoRowExists = new Promise<void>((resolve) => { markStarted = resolve; });
      if (originalAlreadyUploaded || (item.uploadId && (item.parts?.length ?? 0) > 0)) markStarted();

      const originalTask = (async () => {
        if (originalAlreadyUploaded) return;

        const resume: UploadSession | undefined =
          item.uploadId && item.partSize && (item.parts?.length ?? 0) > 0
            ? { uploadId: item.uploadId, partSize: item.partSize, parts: [...(item.parts || [])] }
            : undefined;

        const session = await uploadOriginalParts({
          eventSlug: item.eventSlug,
          photoId,
          file: item.file,
          fileType,
          isVideo,
          metadata: {
            filename: item.file.name,
            captureTime: merged.captureTime, width: merged.width, height: merged.height,
            iso: merged.iso, aperture: merged.aperture, shutterSpeed: merged.shutterSpeed,
            focalLength: merged.focalLength, cameraMake: merged.cameraMake,
            cameraModel: merged.cameraModel, lensModel: merged.lensModel,
            latitude: merged.latitude, longitude: merged.longitude,
            blurPlaceholder: merged.blurPlaceholder,
          },
          resume,
          signal,
          onSession: async (s) => {
            markStarted();
            const persisted = { uploadId: s.uploadId, partSize: s.partSize, parts: s.parts };
            this.updateItem(item.id, persisted);
            await updateQueueItem(item.id, persisted);
          },
          onProgress: (fraction) => {
            originalPercent = Math.round(fraction * originalWeight);
            publishProgress();
          },
        });

        const fileHash = await hashPromise;
        if (fileHash) {
          this.updateItem(item.id, { fileHash });
          await updateQueueItem(item.id, { fileHash });
        }
        await completeUpload(item.eventSlug, photoId, session.uploadId, session.parts, false, fileHash);
        originalDone = true;
        originalPercent = originalWeight;
        publishProgress(true);
      })();

      const previewTask = previewPromise
        ? (async () => {
            const previewBlob = await previewPromise;
            await photoRowExists;
            await uploadPreviewWithRetries(item.eventSlug, photoId, previewBlob, signal);
            previewDone = true;
            publishProgress(true);
          })()
        : Promise.resolve();

      // Wait for BOTH to settle before deciding the outcome, so a failure in one never
      // leaves the other running unobserved (and unhandled) in the background.
      const [originalResult, previewResult] = await Promise.allSettled([originalTask, previewTask]);
      if (originalResult.status === 'rejected') {
        markStarted(); // unblock a preview still waiting on a /start that will never happen
        throw originalResult.reason;
      }
      if (previewResult.status === 'rejected') {
        // Keep the original's session so a retry only redoes the (small) preview.
        this.updateItem(item.id, { phase: 'preview' });
        await updateQueueItem(item.id, { phase: 'preview' });
        throw previewResult.reason;
      }

      this.updateItem(item.id, { status: 'completed', progress: 100 });
      await updateQueueItem(item.id, { status: 'completed', progress: 100 });
      if (isVideo) {
        // Best-effort: capture and upload a poster (cover) image so the video has a fast
        // gallery thumbnail immediately, instead of waiting for the nightly ffmpeg job. Never
        // fatal — the nightly job is the reliable fallback if capture/upload fails here.
        void this.uploadVideoPosterBestEffort(item.eventSlug, photoId, item.file);
      }
    } catch (err) {
      // Cancelled by the user: the item was already removed from the queue.
      if (err instanceof UploadAbortedError || signal.aborted) return;

      const currentRetries = ((this.items.get(item.id)?.retries) || 0) + 1;
      const errorMsg = err instanceof Error ? err.message : String(err);
      // A request the server will never accept (or an expired session) is pointless to retry.
      const giveUp = currentRetries >= MAX_RETRIES || isNonRetryableUploadError(err);
      const updates: Partial<UploadQueueItem> = {
        status: 'failed' as const,
        error: giveUp
          ? `Upload failed after ${currentRetries} attempt${currentRetries === 1 ? '' : 's'}: ${errorMsg}`
          : `Upload failed: ${errorMsg}`,
        retries: giveUp ? Math.max(currentRetries, MAX_RETRIES) : currentRetries,
        lastRetryTime: Date.now(),
      };

      if (giveUp && !originalDone) {
        // Permanently giving up — best-effort abort the orphaned R2 multipart
        // upload now rather than leaving it (and its uploaded parts) to linger.
        const tracked = this.items.get(item.id);
        if (tracked?.photoId && tracked.uploadId) {
          cancelUploadApi(item.eventSlug, tracked.photoId, { uploadId: tracked.uploadId, fileType: tracked.fileType }).catch(cleanupErr => {
            console.warn('[UploadManager] Failed to abort orphaned multipart upload:', cleanupErr);
          });
        }
        updates.uploadId = undefined;
        updates.parts = [];
        updates.partSize = undefined;
      }

      this.updateItem(item.id, updates);
      await updateQueueItem(item.id, updates);
    } finally {
      this.processing.delete(item.id);
      this.controllers.delete(item.id);
      this.pumpQueue();
    }
  }

  /** Copies a small file into IndexedDB after its upload has started, so it can resume after a
   *  reload. Serialised and best-effort: failing (quota, private mode) only costs resumability. */
  private persistFileInBackground(id: string, file: File) {
    if (file.size > PERSIST_FILE_MAX_BYTES) return;
    this.persistChain = this.persistChain.then(async () => {
      const current = this.items.get(id);
      if (!current || current.status === 'completed') return;
      try {
        await updateQueueItem(id, { file });
      } catch (err) {
        console.warn('[UploadManager] Could not persist file for reload-resume:', err);
      }
    });
  }

  private updateItem(id: string, updates: Partial<UploadQueueItem>) {
    const existing = this.items.get(id);
    if (existing) {
      this.items.set(id, { ...existing, ...updates });
      this.notify();
    }
  }

  /** Capture a poster (cover) frame from a just-uploaded video and store it, so the gallery has a
   *  fast image thumbnail without waiting for the nightly job. Fully best-effort: swallows every
   *  error (canvas/codec failures, network) since the nightly ffmpeg job regenerates it anyway. */
  private async uploadVideoPosterBestEffort(eventSlug: string, photoId: string, file: File) {
    try {
      const poster = await captureVideoPoster(file);
      if (poster) await uploadVideoPoster(eventSlug, photoId, poster);
    } catch (err) {
      console.warn('[UploadManager] Video poster capture/upload failed (nightly job will retry):', err);
    }
  }

  // ── EXIF helpers ──

  private parseExifDate(exifDate: string): string | undefined {
    try {
      const cleaned = exifDate.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
      const date = new Date(cleaned);
      if (isNaN(date.getTime())) return undefined;
      return date.toISOString();
    } catch { return undefined; }
  }

  private async extractVideoMetadata(file: File): Promise<Partial<UploadQueueItem>> {
    const url = URL.createObjectURL(file);
    try {
      const video = document.createElement('video');
      video.muted = true;
      video.preload = 'metadata';
      video.src = url;

      // Wait for intrinsic dimensions
      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error('Failed to load video metadata'));
      });

      const width = video.videoWidth || undefined;
      const height = video.videoHeight || undefined;

      // Capture a first-frame poster as a tiny blur placeholder. The file is a
      // local blob, so drawing to canvas is not cross-origin tainted here.
      // Previously this used a 1.5s timeout and only listened for `seeked`,
      // which was too short for slow mobile hardware decoders / long-GOP
      // codecs and unreliable across browsers — the timeout would win, the
      // poster capture would be silently skipped, and the video appeared as
      // a blank tile in grids/timeline until the user actually played it.
      let blurPlaceholder: string | undefined;
      try {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(safety);
            resolve();
          };
          const safety = setTimeout(finish, 4000);
          video.onseeked = finish;
          // `seeked` doesn't fire reliably for every codec/browser at a seek
          // this close to 0 — `loadeddata`/`canplay` firing means a frame is
          // available too, which is good enough for a poster capture.
          video.onloadeddata = finish;
          video.oncanplay = finish;
          video.currentTime = Math.min(0.1, (video.duration || 1) / 2);
        });
        // readyState (not videoWidth) reflects whether a frame was actually
        // decoded — videoWidth/videoHeight come from the container's track
        // header and stay populated even when the browser can't decode the
        // codec at all (e.g. HEVC without hardware/licensed decode support).
        // Checking videoWidth alone let an undecodable video reach the safety
        // timeout with valid dimensions but no painted frame, so drawImage()
        // silently produced a solid-black JPEG that still "succeeded" and was
        // stored as blur_placeholder forever — showing as a black tile in the
        // gallery even after the nightly transcode job made the video itself
        // playable. Mirrors the same guard in captureVideoPoster() below.
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth) {
          const canvas = document.createElement('canvas');
          canvas.width = 16; canvas.height = 16;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(video, 0, 0, 16, 16);
            blurPlaceholder = canvas.toDataURL('image/jpeg', 0.3);
          }
        }
      } catch { /* poster is best-effort */ }

      return {
        width: typeof width === 'number' ? width : undefined,
        height: typeof height === 'number' ? height : undefined,
        blurPlaceholder: blurPlaceholder || undefined,
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private async extractExifData(file: File) {
    try {
      const buffer = await file.arrayBuffer();
      const tags = ExifReader.load(buffer);

      const captureTime = tags.DateTimeOriginal?.description;
      const width = tags.PixelXDimension?.value || tags['Image Width']?.value;
      const height = tags.PixelYDimension?.value || tags['Image Height']?.value;
      const iso = tags.ISOSpeedRatings?.value;
      const aperture = tags.FNumber?.description;
      const shutterSpeed = tags.ExposureTime?.description;
      const focalLength = tags.FocalLength?.description;
      const cameraMake = tags.Make?.description;
      const cameraModel = tags.Model?.description;
      const lensModel = tags.LensModel?.description;

      let latitude: number | undefined;
      let longitude: number | undefined;
      if (tags.GPSLatitude && tags.GPSLongitude) {
        latitude = parseFloat(tags.GPSLatitude.description);
        longitude = parseFloat(tags.GPSLongitude.description);
      }

      let blurPlaceholder: string | undefined;
      try {
        const img = new Image();
        const url = URL.createObjectURL(file);
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
        const canvas = document.createElement('canvas');
        canvas.width = 16; canvas.height = 16;
        const ctx = canvas.getContext('2d');
        if (ctx) { ctx.drawImage(img, 0, 0, 16, 16); blurPlaceholder = canvas.toDataURL('image/jpeg', 0.3); }
        URL.revokeObjectURL(url);
      } catch { /* ignore */ }

      return {
        captureTime: captureTime ? this.parseExifDate(captureTime) : undefined,
        width: typeof width === 'number' ? width : undefined,
        height: typeof height === 'number' ? height : undefined,
        iso: typeof iso === 'number' ? iso : undefined,
        aperture: aperture || undefined,
        shutterSpeed: shutterSpeed || undefined,
        focalLength: focalLength || undefined,
        cameraMake: cameraMake || undefined,
        cameraModel: cameraModel || undefined,
        lensModel: lensModel || undefined,
        latitude: latitude != null && !isNaN(latitude) ? latitude : undefined,
        longitude: longitude != null && !isNaN(longitude) ? longitude : undefined,
        blurPlaceholder: blurPlaceholder || undefined,
      };
    } catch { return {}; }
  }
}


/** Module-level singleton — survives across all React component lifecycles */
export const uploadManager = new UploadManager();
