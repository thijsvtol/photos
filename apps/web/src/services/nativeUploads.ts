import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { LocalNotifications } from '@capacitor/local-notifications';
import FolderSync, {
  EMPTY_MANUAL_STATUS,
  type EnqueueResult,
  type ManualUploadFile,
  type ManualUploadStatus,
} from './folderSyncPlugin';

/**
 * Thin wrapper the UI uses for uploads on the Android app.
 *
 * On Android the native engine (apps/android/.../sync/FolderSyncWorker) is the
 * ONLY upload path: files the user picks, and files shared into the app, are
 * handed to it as URIs and streamed straight from storage to the server by a
 * WorkManager job — nothing is read into the WebView, copied into IndexedDB, or
 * dependent on the WebView staying alive. Everything here is a no-op / empty on
 * the web, where uploadManager keeps handling uploads in the page.
 */

export function isNativeUploadAvailable(): boolean {
  return Capacitor.isNativePlatform();
}

/**
 * Opens the native multi-select picker and queues the chosen files for `eventSlug`.
 * Resolves when the files are QUEUED; the engine uploads them in the background.
 */
export async function pickAndEnqueueUploads(eventSlug: string): Promise<EnqueueResult> {
  const result = await FolderSync.pickAndEnqueue({ eventSlug });
  if (result.enqueued > 0) notifySubscribers();
  return result;
}

/** Queues files the web layer already has URIs for (share-to-app). */
export async function enqueueSharedFiles(eventSlug: string, files: ManualUploadFile[]): Promise<EnqueueResult> {
  const result = await FolderSync.enqueueUploads({ eventSlug, files });
  if (result.enqueued > 0) notifySubscribers();
  return result;
}

/** Manual-upload progress, for one event or (without a slug) all of them. */
export async function getManualUploadStatus(eventSlug?: string): Promise<ManualUploadStatus> {
  if (!isNativeUploadAvailable()) return { ...EMPTY_MANUAL_STATUS };
  const status = await FolderSync.getStatus(eventSlug ? { eventSlug } : undefined);
  return status.manual ?? { ...EMPTY_MANUAL_STATUS };
}

export function isManualUploadActive(status: ManualUploadStatus): boolean {
  return status.pending + status.uploading > 0;
}

// ── subscriptions ──

type Subscriber = { eventSlug: string | null; onStatus: (status: ManualUploadStatus) => void };

const subscribers = new Set<Subscriber>();
let eventHandle: { remove: () => Promise<void> } | null = null;
let eventHandleRequested = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

// The native side emits `uploadsChanged` while the WebView is alive, but a WebView reload or a
// missed event must not leave the UI stale, so while anything is active we also poll lightly.
const POLL_INTERVAL_MS = 4000;
const REFRESH_DEBOUNCE_MS = 400;

async function refreshSubscriber(sub: Subscriber): Promise<ManualUploadStatus | null> {
  try {
    const status = await getManualUploadStatus(sub.eventSlug ?? undefined);
    if (subscribers.has(sub)) sub.onStatus(status);
    return status;
  } catch (err) {
    console.warn('[nativeUploads] Failed to read upload status:', err);
    return null;
  }
}

async function refreshAll(): Promise<void> {
  const statuses = await Promise.all([...subscribers].map(refreshSubscriber));
  const anyActive = statuses.some((s) => s && isManualUploadActive(s));
  if (anyActive && subscribers.size > 0) startPolling();
  else stopPolling();
}

function scheduleRefresh(): void {
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void refreshAll();
  }, REFRESH_DEBOUNCE_MS);
}

function startPolling(): void {
  if (pollTimer !== null) return;
  pollTimer = setInterval(() => void refreshAll(), POLL_INTERVAL_MS);
}

function stopPolling(): void {
  if (pollTimer === null) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

/** Re-reads status for every subscriber (after enqueueing, or when the app resumes). */
export function notifySubscribers(): void {
  if (subscribers.size > 0) scheduleRefresh();
}

function ensureEventListener(): void {
  if (eventHandleRequested || !isNativeUploadAvailable()) return;
  eventHandleRequested = true;
  FolderSync.addListener('uploadsChanged', scheduleRefresh)
    .then((handle) => { eventHandle = handle; })
    .catch((err) => {
      eventHandleRequested = false;
      console.warn('[nativeUploads] Could not listen for upload events (falling back to polling):', err);
    });
}

/**
 * Subscribes to manual-upload status for an event (or all events with `null`).
 * Calls back immediately with the current status and again whenever it changes.
 * Returns an unsubscribe function.
 */
export function subscribeToManualUploads(
  eventSlug: string | null,
  onStatus: (status: ManualUploadStatus) => void,
): () => void {
  if (!isNativeUploadAvailable()) return () => {};

  const sub: Subscriber = { eventSlug, onStatus };
  subscribers.add(sub);
  ensureEventListener();
  void refreshSubscriber(sub).then((status) => {
    if (status && isManualUploadActive(status) && subscribers.has(sub)) startPolling();
  });

  return () => {
    subscribers.delete(sub);
    if (subscribers.size === 0) {
      stopPolling();
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      eventHandle?.remove().catch(() => {});
      eventHandle = null;
      eventHandleRequested = false;
    }
  };
}

// ── app lifecycle ──

let initialized = false;

/**
 * Called once at startup on native. Requests the notification permission the
 * upload progress notification needs (Android 13+), and asks the native engine
 * to scan/drain whenever the app opens or returns to the foreground — as
 * ordinary deferrable work, never a foreground service (that is reserved for
 * runs the user explicitly asked for).
 */
export async function initNativeUploads(): Promise<void> {
  if (!isNativeUploadAvailable() || initialized) return;
  initialized = true;

  try {
    const result = await LocalNotifications.requestPermissions();
    if (result.display !== 'granted') {
      console.warn('[NativeUploads] Notification permission not granted — upload progress notifications will not be shown.');
    }
  } catch (err) {
    console.warn('[NativeUploads] Failed to request notification permissions:', err);
  }

  App.addListener('appStateChange', ({ isActive }) => {
    if (!isActive) return;
    requestEngineRun();
    notifySubscribers();
  }).catch((err) => console.warn('[NativeUploads] Failed to listen for app state changes:', err));

  requestEngineRun();
}

function requestEngineRun(): void {
  FolderSync.syncNow().catch((err) => {
    console.warn('[NativeUploads] Failed to request an engine run:', err);
  });
}
