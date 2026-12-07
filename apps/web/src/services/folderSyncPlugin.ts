import { registerPlugin } from '@capacitor/core';

/** One configured folder → event mapping, as the native engine stores it. */
export interface NativeFolderConfig {
  /** SAF tree content:// URI from FilePicker.pickDirectory(). */
  treeUri: string;
  eventSlug: string;
  enabled: boolean;
}

export interface FolderSyncSettings {
  /** Master switch. Also flipped off by the notification's "Pause sync" action. */
  enabled: boolean;
  /** Only sync on unmetered (Wi-Fi) connections. Defaults to true. */
  wifiOnly: boolean;
  /** Skip runs while the battery is low. Defaults to true. */
  batteryNotLow: boolean;
  /** Periodic scan interval. WorkManager's floor is 15 minutes; default is 60. */
  intervalMinutes: number;
}

/** A file the engine gave up on after exhausting its retries. */
export interface QuarantinedFile {
  /** Ledger row id — pass to retryFailed(). */
  id: number;
  name: string;
  eventSlug: string;
  error: string | null;
}

/**
 * Progress of MANUAL uploads — files picked in the app (pickAndEnqueue) or shared into it
 * (enqueueUploads) — as tracked by the native engine. `uploaded`/`duplicates`/`failed` cover
 * the current batch only (since files were last enqueued with nothing in flight), while
 * `pending` (queued, or waiting out a retry) and `uploading` are always live.
 */
export interface ManualUploadStatus {
  pending: number;
  uploading: number;
  uploaded: number;
  /** Skipped because the same content is already in the album. */
  duplicates: number;
  /** Gave up after repeated failures. */
  failed: number;
  /** pending + uploading + uploaded + duplicates + failed for this batch. */
  total: number;
  /** The file currently moving, with its percentage (0–100), when one is. */
  currentName?: string;
  currentPercent?: number;
  currentEventSlug?: string;
}

/** A file offered to enqueueUploads(), e.g. from the share-to-app flow. */
export interface ManualUploadFile {
  /** file:// URI inside the app's share cache, or a content:// URI. */
  uri: string;
  name: string;
  mimeType: string;
  size?: number;
  lastModified?: number;
}

export interface EnqueueResult {
  /** Files queued for upload. */
  enqueued: number;
  /** Files already queued/in flight (nothing to do). */
  skipped: number;
  /** Files that can't be uploaded (unsupported type, empty, unreadable). */
  rejected: { name: string; reason: string }[];
  /** pickAndEnqueue only: the user dismissed the picker without choosing. */
  cancelled?: boolean;
}

export interface FolderSyncStatus extends FolderSyncSettings {
  /** A sync run is in progress right now. */
  running: boolean;
  /** Epoch ms of the last completed run, or 0 if it has never run. */
  lastRunAt: number;
  lastError: string | null;
  /** Whether the engine has a usable (unexpired) auth token. */
  hasAuthToken: boolean;
  /**
   * Whether the app is exempt from Doze/App Standby battery optimization.
   * When false, the periodic sync job is liable to be throttled from
   * "every intervalMinutes" down to once every several hours (or longer)
   * once the app hasn't been opened for a while — see
   * requestIgnoreBatteryOptimizations() below.
   */
  batteryOptimizationIgnored: boolean;
  /** Folder sync only: discovered but not yet uploaded. */
  pending: number;
  uploaded: number;
  /** Skipped because the content was already present locally or server-side. */
  duplicates: number;
  failed: number;
  quarantined: QuarantinedFile[];
  /** Manual (picked/shared) uploads, scoped to `eventSlug` when one was passed. */
  manual: ManualUploadStatus;
}

/** A photo the native engine uploaded that still needs client-side face detection. */
export interface FaceJob {
  photoId: string;
  eventSlug: string;
  /** content:// URI of the source file, for SafDirectory.readPreview(). */
  uri: string;
  name: string;
}

export interface FolderSyncPlugin {
  /**
   * Persists configuration and (re)schedules the periodic WorkManager job.
   * Every field is optional — omitted fields keep their current value — so
   * this doubles as the token/base-URL handoff on sign-in.
   */
  configure(options: {
    apiBaseUrl?: string;
    folders?: NativeFolderConfig[];
    enabled?: boolean;
    wifiOnly?: boolean;
    batteryNotLow?: boolean;
    intervalMinutes?: number;
  }): Promise<void>;

  /**
   * Queues an immediate scan. No-op if one is already running.
   *
   * Pass `userInitiated: true` ONLY when the user actually asked for it
   * (tapping "Sync now", or adding a folder) — that is the only case allowed
   * to take a foreground service under Google Play's foreground-service
   * policy. App launch/resume must leave it false, so the scan runs as
   * ordinary deferrable work.
   */
  syncNow(options?: { userInitiated?: boolean }): Promise<void>;

  getStatus(options?: { eventSlug?: string }): Promise<FolderSyncStatus>;

  /**
   * Opens the native multi-select document picker (images, videos and camera RAW) and queues
   * whatever the user picks for upload to the album, then starts an immediate foreground
   * upload run. Bytes never enter the WebView. Resolves once the files are QUEUED, not uploaded.
   */
  pickAndEnqueue(options: { eventSlug: string }): Promise<EnqueueResult>;

  /**
   * Queues files the web layer already has URIs for (the share-to-app flow's cached
   * file:// copies). Same result shape as pickAndEnqueue. The engine deletes cached copies
   * once they're uploaded or given up on.
   */
  enqueueUploads(options: { eventSlug: string; files: ManualUploadFile[] }): Promise<EnqueueResult>;

  /**
   * Fired when manual-upload progress moves or a file settles (uploaded / duplicate / failed),
   * with the same status getStatus().manual reports (all events). Only emitted while the
   * WebView is alive — re-read getStatus() on resume.
   */
  addListener(
    eventName: 'uploadsChanged',
    listener: (event: { manual: ManualUploadStatus }) => void,
  ): Promise<{ remove: () => Promise<void> }>;

  /** Puts a quarantined file back in the queue and kicks a run. */
  retryFailed(options: { id: number }): Promise<void>;

  /** Forgets sync history so the folder/event is re-uploaded. */
  resetLedger(options: { treeUri?: string; eventSlug?: string }): Promise<{ removed: number }>;

  takePendingFaceJobs(): Promise<{ jobs: FaceJob[] }>;
  clearFaceJob(options: { photoId: string }): Promise<void>;

  /**
   * Deletes the LOCAL original files for the given server photo ids (opt-in "delete local when
   * deleted online" reconcile — see folderSync.ts reconcileDeletions + docs). Each id is mapped
   * to its local file via the sync ledger; ids this device never uploaded resolve to nothing.
   * Best-effort per id (`deleted:false` on any failure, never throws).
   */
  deleteLocalFiles(options: { photoIds: string[] }): Promise<{
    results: { photoId: string; deleted: boolean }[];
    deletedCount: number;
  }>;

  /** True when the app is already exempt from Doze/App Standby battery optimization. */
  isBatteryOptimizationIgnored(): Promise<{ ignored: boolean }>;

  /**
   * Opens the system dialog letting the user exempt this app from battery
   * optimization, so the periodic sync job keeps running on schedule even
   * after the app has been closed for a long time. No-ops if already exempt.
   */
  requestIgnoreBatteryOptimizations(): Promise<void>;
}

/**
 * Bridge to the native Android folder-sync engine
 * (apps/android/.../sync/FolderSyncPlugin.java).
 *
 * The engine runs in a WorkManager job with no WebView alive — that is the
 * whole point, since the previous JS implementation died the moment the app was
 * swiped away and so never actually synced in the background. This plugin
 * handles configuration, status, queueing manual uploads (pickAndEnqueue /
 * enqueueUploads) and the face-detection handoff (face
 * embeddings need the WASM model, which only exists in the WebView).
 *
 * Falls back to a web stub that reports a disabled, empty engine, so callers
 * don't need to branch on platform for reads.
 */
export const EMPTY_MANUAL_STATUS: ManualUploadStatus = {
  pending: 0,
  uploading: 0,
  uploaded: 0,
  duplicates: 0,
  failed: 0,
  total: 0,
};

const FolderSync = registerPlugin<FolderSyncPlugin>('FolderSync', {
  web: () => ({
    async configure() { /* folder sync is mobile-only */ },
    async syncNow() { /* folder sync is mobile-only */ },
    async getStatus(): Promise<FolderSyncStatus> {
      return {
        enabled: false,
        wifiOnly: true,
        batteryNotLow: true,
        intervalMinutes: 60,
        running: false,
        lastRunAt: 0,
        lastError: null,
        hasAuthToken: false,
        batteryOptimizationIgnored: true,
        pending: 0,
        uploaded: 0,
        duplicates: 0,
        failed: 0,
        quarantined: [],
        manual: { ...EMPTY_MANUAL_STATUS },
      };
    },
    // Manual uploads on the web go through uploadManager; callers branch on Capacitor.
    async pickAndEnqueue(): Promise<EnqueueResult> {
      return { enqueued: 0, skipped: 0, rejected: [], cancelled: true };
    },
    async enqueueUploads(): Promise<EnqueueResult> {
      return { enqueued: 0, skipped: 0, rejected: [] };
    },
    async addListener() { return { remove: async () => {} }; },
    async retryFailed() { /* folder sync is mobile-only */ },
    async resetLedger() { return { removed: 0 }; },
    async takePendingFaceJobs() { return { jobs: [] }; },
    async clearFaceJob() { /* folder sync is mobile-only */ },
    async deleteLocalFiles() { return { results: [], deletedCount: 0 }; },
    async isBatteryOptimizationIgnored() { return { ignored: true }; },
    async requestIgnoreBatteryOptimizations() { /* folder sync is mobile-only */ },
  }),
});

export default FolderSync;
