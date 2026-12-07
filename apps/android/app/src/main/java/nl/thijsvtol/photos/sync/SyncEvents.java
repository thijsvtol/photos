package nl.thijsvtol.photos.sync;

/**
 * Process-wide rendezvous between the upload engine (a WorkManager job) and
 * the Capacitor plugin that talks to the WebView.
 *
 * A Worker has no handle on a live plugin instance, so the plugin registers a
 * single listener here while it is loaded and the engine calls
 * {@link #changed()} / {@link #progress}. WorkManager runs in the app's own
 * process, so plain statics are enough; if the WebView is gone there is simply
 * no listener and the calls are no-ops (the JS side re-reads getStatus on resume).
 *
 * Also carries the manual-upload "wake" flag: enqueueing while a run is
 * already active tells that run to pick the new rows up (see
 * FolderSyncWorker.uploadReady) instead of restarting it.
 */
final class SyncEvents {

    interface Listener {
        void onUploadsChanged();
    }

    /** Progress events are coalesced to at most one per this interval. */
    private static final long PROGRESS_THROTTLE_MS = 1000L;

    private static volatile Listener listener;
    private static volatile boolean manualWake = false;

    private static volatile String currentEventSlug;
    private static volatile String currentName;
    private static volatile int currentPercent = -1;
    private static volatile long lastEmitAt = 0L;

    private SyncEvents() {}

    static void setListener(Listener l) {
        listener = l;
    }

    // ── manual wake flag ──

    static void wakeManual() {
        manualWake = true;
    }

    /** Returns whether a wake was pending, and clears it. */
    static boolean consumeManualWake() {
        if (!manualWake) return false;
        manualWake = false;
        return true;
    }

    static boolean hasManualWake() {
        return manualWake;
    }

    // ── progress ──

    static String currentEventSlug() {
        return currentEventSlug;
    }

    static String currentName() {
        return currentName;
    }

    static int currentPercent() {
        return currentPercent;
    }

    /** Coalesced progress tick for the file that is currently moving. */
    static void progress(String eventSlug, String name, int percent) {
        currentEventSlug = eventSlug;
        currentName = name;
        currentPercent = percent;
        long now = System.currentTimeMillis();
        if (now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
        emit(now);
    }

    /** Something settled (a file finished/failed/was skipped, or the run ended): always emit. */
    static void changed() {
        emit(System.currentTimeMillis());
    }

    static void clearCurrent() {
        currentEventSlug = null;
        currentName = null;
        currentPercent = -1;
    }

    private static void emit(long now) {
        lastEmitAt = now;
        Listener l = listener;
        if (l == null) return;
        try {
            l.onUploadsChanged();
        } catch (Exception e) {
            // A dead bridge must never break an upload.
        }
    }
}
