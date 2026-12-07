package nl.thijsvtol.photos.sync;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.BatteryManager;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.work.ForegroundInfo;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;

/**
 * The background folder-sync engine: scan → hash → dedupe → upload.
 *
 * Runs with no WebView alive, which is the entire point — the previous
 * JS pipeline died the moment the app was swiped away, so "sync hourly in the
 * background" never actually happened.
 *
 * It is also the ONLY upload path for files the user picks in the app or
 * shares into it ("manual" rows, see {@link SyncLedger#MANUAL_TREE_URI}): those
 * are processed even when folder sync is off, ignore the Wi-Fi-only/battery
 * rules, and are uploaded before any folder backlog.
 *
 * Memory is flat regardless of batch size: files are hashed with a streaming
 * digest, previewed via a subsampled decode (one at a time), and uploaded by
 * streaming byte ranges straight off the content:// URI. Nothing ever holds a
 * whole file. Throughput comes from presigned direct-to-R2 parts uploaded 4 at
 * a time, and from up to {@link #FILE_CONCURRENCY} small images in flight at
 * once (a large file or video always runs alone).
 *
 * Crash resilience is layered, because "don't crash" alone is not a plan:
 *  - every state transition is committed to the ledger BEFORE the work it
 *    describes, and multipart resume state is saved as each part lands;
 *  - {@link SyncLedger#recoverInterrupted()} sweeps rows abandoned by a dead
 *    process back into the queue with their resume state intact;
 *  - that sweep increments the retry counter, so a file that reproducibly
 *    kills the process is quarantined instead of poisoning every future run;
 *  - each run is time-capped and chains a continuation, so a huge backlog
 *    drains across runs rather than one run being killed for overrunning.
 */
public class FolderSyncWorker extends Worker {

    /**
     * Single tag for the whole sync engine, so `adb logcat -s FolderSync` shows a
     * complete picture of a run.
     *
     * This package logged NOTHING until 2026-08-08, which is why a sync that had
     * stalled for hours could only be diagnosed by pulling the ledger and
     * WorkManager's own SQLite databases off the device. Logging is at run/phase
     * boundaries only — per-file logging would flood logcat on a 4000-file scan.
     */
    static final String TAG = "FolderSync";

    /**
     * Wall-clock budget per run. Comfortably inside WorkManager's 10-minute
     * execution window, and keeps each run well within Android 15's daily
     * dataSync foreground-service budget.
     */
    private static final long MAX_RUN_MILLIS = 9 * 60 * 1000L;

    /** Files uploaded per run before deferring the rest to a continuation. */
    private static final int MAX_UPLOADS_PER_RUN = 200;
    /** Files hashed per run — hashing is I/O-bound and cheap, but not free. */
    private static final int MAX_HASHES_PER_RUN = 400;
    /** Must not exceed MAX_HASHES_PER_CHECK in apps/worker/src/routes/admin/uploads.ts. */
    private static final int HASH_CHECK_BATCH = 500;
    /** Cap on files recorded from a single folder scan, so one enormous directory can't stall a run. */
    private static final int MAX_SCAN_RESULTS = 5000;

    /** Reserve the tail of a photo's progress for the preview + completion, as the web path does. */
    private static final int ORIGINAL_PROGRESS_MAX = 90;

    /** Small images uploaded at once. Larger files and videos take every slot (run alone). */
    private static final int FILE_CONCURRENCY = 2;
    /** An image at most this big is "small": at most two direct parts, cheap to run beside another. */
    private static final long SMALL_FILE_MAX_BYTES = 2 * PhotosApiClient.DIRECT_PART_SIZE;

    /** Continuation delay while offline, and while manual files wait out their retry backoff. */
    private static final int OFFLINE_RETRY_SECONDS = 60;
    private static final int MANUAL_RETRY_SECONDS = 30;

    /**
     * Only one run may touch the ledger at a time. The periodic job and the
     * one-time chain have different unique names so WorkManager lets them
     * overlap, and a REPLACEd run is still unwinding while its successor
     * starts — either would let recoverInterrupted() requeue rows the other is
     * actively uploading.
     */
    private static final ReentrantLock RUN_LOCK = new ReentrantLock();
    private static volatile boolean runActive = false;
    private static volatile boolean runUserInitiated = false;

    /** Whether a run is executing in this process right now (a stale WorkManager RUNNING row can't tell you). */
    static boolean isRunActive() {
        return runActive;
    }

    static boolean isRunUserInitiated() {
        return runUserInitiated;
    }

    private final SyncConfig config;
    private final SyncLedger ledger;
    private final SyncNotifier notifier;
    private final ContentResolver resolver;
    private final MediaProbe probe;

    private long deadline;
    private volatile PhotosApiClient activeApi;
    private volatile boolean foldersAllowed = false;
    /** Set by a file that hit an unrecoverable run-level problem (auth, offline) to stop its siblings. */
    private volatile boolean abortRun = false;

    public FolderSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
        Context app = context.getApplicationContext();
        this.config = new SyncConfig(app);
        this.ledger = new SyncLedger(app);
        this.notifier = new SyncNotifier(app);
        this.resolver = app.getContentResolver();
        this.probe = new MediaProbe(resolver);
    }

    @NonNull
    @Override
    public ForegroundInfo getForegroundInfo() {
        return notifier.initialForegroundInfo();
    }

    @NonNull
    @Override
    public Result doWork() {
        // Serialise runs — see RUN_LOCK. Polled so a stopped run waiting its
        // turn gives up instead of pinning a WorkManager thread.
        try {
            while (!RUN_LOCK.tryLock(1, TimeUnit.SECONDS)) {
                if (isStopped()) return Result.success();
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Result.success();
        }

        boolean userInitiated = getInputData().getBoolean(SyncScheduler.KEY_USER_INITIATED, false);
        runUserInitiated = userInitiated;
        runActive = true;
        try {
            return runLocked(userInitiated);
        } finally {
            runActive = false;
            runUserInitiated = false;
            activeApi = null;
            RUN_LOCK.unlock();
            // Dekker-style handshake with FolderSyncPlugin.enqueue*: it sets the wake flag and
            // THEN checks runActive; we clear runActive and THEN check the flag. One of us
            // always sees the other, so rows enqueued while this run was winding down are
            // never stranded.
            if (SyncEvents.hasManualWake() && ledger.manualActiveCount() > 0) {
                SyncScheduler.runManual(getApplicationContext());
            }
        }
    }

    private Result runLocked(boolean userInitiated) {
        this.deadline = System.currentTimeMillis() + MAX_RUN_MILLIS;
        this.abortRun = false;

        // Clear any wake from before this run: the rows it announced are read by the
        // backlog count right below. A wake arriving AFTER this point is kept (see doWork).
        SyncEvents.consumeManualWake();
        boolean manualBacklog = ledger.manualBacklogCount() > 0;

        // Folder scanning/hashing/upload is gated exactly as before. Manual
        // uploads are NOT: the user explicitly asked for them, so they run with
        // sync disabled, with no folders, on a metered network and on a low
        // battery.
        //
        // The Wi-Fi-only rule lives here, not in the WorkRequest's constraints —
        // see SyncScheduler.constraintsFrom() for why a network constraint made
        // the OS chop every run to pieces. Returning success (not retry) is
        // deliberate: being on cellular is a normal state, not a failure, and a
        // retry would grow the very backoff this whole change exists to avoid.
        List<SyncConfig.Folder> folders = config.isEnabled()
            ? config.getEnabledFolders() : Collections.<SyncConfig.Folder>emptyList();
        boolean networkOk = networkAllowsSync();
        foldersAllowed = !folders.isEmpty() && networkOk && !batteryTooLow();

        // These paths return without reaching finish(), so they clear the
        // progress notification themselves. finish() KEEPS it alive between
        // runs while a backlog drains (see there), which means "we are not going
        // to sync at all" has to take the notification down explicitly —
        // otherwise disabling sync, removing the last folder, or a token expiry
        // would strand a progress bar on screen indefinitely.
        if (!foldersAllowed && !manualBacklog) {
            if (!folders.isEmpty() && !networkOk) {
                Log.i(TAG, "skipping run: wifiOnly is on and the active network is metered/absent");
            }
            notifier.clearProgress();
            return Result.success();
        }

        String token = config.getAuthToken();
        String baseUrl = config.getApiBaseUrl();
        if (token == null || baseUrl == null) {
            // Not signed in (or the app has never handed us a base URL yet).
            // Not an error worth retrying on a timer — the next configure()
            // call from JS will kick a fresh run.
            notifier.clearProgress();
            if (token == null) notifier.showAuthExpired();
            return Result.success();
        }

        // Only a run the user explicitly asked for may hold a foreground
        // service. A scheduled run is deferrable work and takes none — see
        // SyncScheduler.KEY_USER_INITIATED for why (Play policy: FGS must be
        // user-initiated or user-perceptible; a timer is neither). Either way
        // the user sees an ordinary progress notification, so the sync is
        // always visible and always stoppable.
        notifier.setForeground(userInitiated);
        if (userInitiated) {
            try {
                setForegroundAsync(notifier.initialForegroundInfo());
            } catch (Exception e) {
                // Foreground promotion can be refused (e.g. background-start
                // restrictions). Continue anyway — we just lose the "don't
                // throttle me" hint; the work itself is unaffected.
                notifier.setForeground(false);
            }
        }

        config.setRunning(true);
        config.setLastError(null);

        PhotosApiClient api = new PhotosApiClient(resolver, baseUrl, token);
        activeApi = api;
        // Closes the window where the run was stopped before activeApi was published.
        if (isStopped()) api.cancelAll();
        RunStats stats = new RunStats();

        // Sampled once, before any scanning adds to it — see scanFolder(incremental).
        int startPending = ledger.countByState(SyncLedger.STATE_PENDING, null);
        int startHashed = ledger.countByState(SyncLedger.STATE_HASHED, null);
        boolean incrementalScan = startPending > 0 || startHashed > 0;

        Log.i(TAG, "run start: userInitiated=" + userInitiated
            + " folders=" + (foldersAllowed ? folders.size() : 0)
            + " manualBacklog=" + manualBacklog
            + " backlog(pending=" + startPending + " hashed=" + startHashed + ")"
            + (foldersAllowed ? " scan=" + (incrementalScan ? "incremental" : "full") : " (folders gated off)"));

        try {
            // Anything a previous (crashed/killed) run left mid-flight goes back
            // in the queue with its resume state, before we add new work.
            int recovered = ledger.recoverInterrupted();
            if (recovered > 0) {
                stats.note("recovered " + recovered + " interrupted file(s)");
                Log.i(TAG, "recovered " + recovered + " interrupted file(s)");
            }

            drainPendingCancels(api);

            // The user is waiting on manual files, so they go first — before
            // any folder scan, which can take a while on a big directory.
            if (manualBacklog) {
                hashAndDedupeManual(api, stats);
                uploadReady(api, stats, false);
            }

            if (foldersAllowed) {
                notifier.showScanning(null);
                for (SyncConfig.Folder folder : folders) {
                    // Via finish(), not a bare return: finish() is what enqueues the
                    // continuation, leaves the progress notification in the right
                    // state and logs the outcome. Returning straight out of the scan
                    // loop skipped all three, so a run interrupted here (which is
                    // common — the OS stops these jobs constantly) went silent and
                    // scheduled no follow-up at all.
                    if (stopRequested()) return finish(stats, Result.success());
                    scanFolder(folder, stats, incrementalScan);
                }
                Log.i(TAG, "scan done: discovered=" + stats.discovered);

                for (SyncConfig.Folder folder : folders) {
                    if (stopRequested() || outOfTime()) break;
                    hashAndDedupe(folder, api, stats);
                }

                uploadReady(api, stats, true);
            }

        } catch (PhotosApiClient.AuthExpiredException e) {
            Log.w(TAG, "auth expired mid-run");
            stats.authExpired = true;
            notifier.showAuthExpired();
            config.setLastError("Session expired — sign in again");
            return finish(stats, Result.success());
        } catch (Exception e) {
            // Deliberately SUCCESS, not retry.
            //
            // Result.retry() feeds WorkManager's run_attempt_count, and with the
            // backoff that implies, a handful of transient failures pushed the next
            // attempt hours out — on 2026-08-08 a run reached attempt 10, which
            // clamps to WorkManager's 5-hour maximum, with three continuations
            // stuck BLOCKED behind it. Sync looked dead for the rest of the day.
            //
            // There is nothing to gain from a run-level retry: every file's state,
            // resume position and retry count already live in the ledger, so the
            // next run re-offers exactly the work this one didn't finish. The
            // continuation enqueued by finish() is the non-escalating way to try
            // again, and the hourly periodic run is the backstop beneath that.
            Log.w(TAG, "run failed (continuing via continuation, not WorkManager retry)", e);
            config.setLastError(e.getMessage() != null ? e.getMessage() : e.toString());
            return finish(stats, Result.success());
        }

        return finish(stats, Result.success());
    }

    @Override
    public void onStopped() {
        // Called off the worker thread when WorkManager (or the user's Stop /
        // a REPLACEd request) ends this run. Aborting the in-flight HTTP calls
        // is what lets the run unwind in milliseconds instead of waiting out a
        // 16MiB part — and lets the run that replaces it take the lock.
        PhotosApiClient api = activeApi;
        if (api != null) api.cancelAll();
    }

    /** Stopped by the OS/user, or a sibling file hit a run-level problem (auth, offline). */
    private boolean stopRequested() {
        return isStopped() || abortRun;
    }

    private Result finish(RunStats stats, Result result) {
        config.setRunning(false);
        config.setLastRunAt(System.currentTimeMillis());

        // Backlog left over (time/count cap hit)? Continue in another run rather
        // than letting this one overrun and be killed. Only what THIS run was
        // allowed to process counts: folder rows gated off by Wi-Fi-only/battery
        // would otherwise chain empty continuations back to back.
        int folderBacklog = foldersAllowed
            ? ledger.countByState(SyncLedger.STATE_PENDING, null) + ledger.countByState(SyncLedger.STATE_HASHED, null)
            : 0;
        int manualActive = ledger.manualActiveCount();
        // Failed manual files still waiting out their retry backoff.
        int manualWaiting = ledger.manualBacklogCount() - manualActive;
        boolean backlog = folderBacklog > 0 || manualActive > 0;
        boolean continuing = backlog && !isStopped() && !stats.authExpired;
        int pending = folderBacklog;
        int hashed = manualActive;

        // Keyed on BACKLOG, not on `continuing`.
        //
        // Cancelling the progress notification between runs is what flooded
        // paired smartwatches: a cancel followed by a fresh post is a NEW
        // notification to a watch, not an update, so setLocalOnly() and
        // setOnlyAlertOnce() don't suppress it — those only govern re-alerting on
        // an existing notification.
        //
        // This first used `continuing` (backlog && !isStopped()), which fixed
        // nothing: runs currently end every 5-12 seconds because Android 14+
        // calls JobService.onNetworkChanged() on each network re-evaluation and
        // WorkManager's SystemJobService doesn't implement it, so the platform
        // stops and reschedules any job with a network constraint. isStopped() is
        // therefore true on almost every run that still has work left — exactly
        // the case the notification must survive.
        //
        // Backlog is the honest signal: files are still queued, the upload is
        // still going, so the progress bar stays. It comes down only when the
        // queue is empty (or sync stops entirely — see the early returns in
        // doWork(), which clear it themselves).
        if (!backlog) {
            notifier.clearProgress();
        }
        SyncEvents.clearCurrent();
        SyncEvents.changed();

        notifier.showRunSummary(
            stats.uploaded.get(), stats.duplicates.get(), stats.failed.get(), stats.quarantined.get(),
            stats.stopped || isStopped(), stats.lastEventSlug
        );

        Log.i(TAG, "run end: uploaded=" + stats.uploaded.get()
            + " duplicates=" + stats.duplicates.get()
            + " failed=" + stats.failed.get()
            + " quarantined=" + stats.quarantined.get()
            + " reason=" + (isStopped() || stats.stopped ? "stopped" : outOfTime() ? "outOfTime" : "finished")
            + " backlog(folder=" + pending + " manual=" + hashed + " manualWaiting=" + manualWaiting + ")"
            + " offline=" + stats.offline
            + " continuation=" + continuing
            + " progressNotification=" + (backlog ? "kept" : "cleared"));

        // Manual uploads are user-initiated work, so their continuations keep the
        // foreground/expedited treatment (bounded: it only chains while the files the
        // user picked are still unfinished). Folder backlog continuations stay deferrable.
        boolean manualPending = manualActive > 0 || manualWaiting > 0;
        if (continuing) {
            SyncScheduler.enqueueContinuation(
                getApplicationContext(), manualPending, stats.offline ? OFFLINE_RETRY_SECONDS : 0
            );
        } else if (manualWaiting > 0 && !isStopped() && !stats.authExpired) {
            SyncScheduler.enqueueContinuation(
                getApplicationContext(), true, stats.offline ? OFFLINE_RETRY_SECONDS : MANUAL_RETRY_SECONDS
            );
        }

        return result;
    }

    /**
     * Whether the battery is low enough that the user's "only when battery isn't
     * low" setting should hold folder sync back. The WorkRequest constraint
     * already covers scheduled runs; this covers a manual run, which is enqueued
     * without that constraint but may also carry the folder backlog.
     */
    private boolean batteryTooLow() {
        if (!config.isBatteryNotLow()) return false;
        try {
            Intent battery = getApplicationContext()
                .registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (battery == null) return false;
            int status = battery.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            if (status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL) {
                return false;
            }
            int level = battery.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = battery.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            return level >= 0 && scale > 0 && level * 100 / scale <= 15;
        } catch (Exception e) {
            return false;
        }
    }

    /** Whether the device currently has a validated internet connection (not the Wi-Fi-only rule). */
    private boolean networkAvailable() {
        ConnectivityManager cm =
            (ConnectivityManager) getApplicationContext().getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return true;
        Network active = cm.getActiveNetwork();
        if (active == null) return false;
        NetworkCapabilities caps = cm.getNetworkCapabilities(active);
        return caps == null || (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED));
    }

    /** A failure that just means "no connection" — not the file's fault, so it must not burn a retry. */
    private static boolean isConnectivityFailure(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof UnknownHostException || t instanceof ConnectException
                || t instanceof NoRouteToHostException || t instanceof SocketTimeoutException) {
                return true;
            }
        }
        return false;
    }

    /** Undelivered server cancels attempted per run — a bound, not a goal. */
    private static final int MAX_CANCELS_PER_RUN = 10;
    /** A cancel the server never answered for this long is dropped (the server's own cleanup has long since run). */
    private static final long CANCEL_EXPIRY_MS = 30L * 24 * 60 * 60 * 1000;

    /**
     * Redelivers cancels that failed when a file was given up on (server unreachable at the time),
     * for manual and folder rows alike, so an incomplete photo row + R2 multipart upload doesn't
     * stay orphaned forever. Strictly best-effort and bounded: it is skipped when offline, stops at
     * the first answer that isn't final (server down, auth expired — retrying the rest would just
     * stack timeouts), and never throws. A final answer — including "already completed" (400) and
     * "no such photo" (404) — clears the entry. Entries whose ledger row is live or uploaded are
     * dropped unsent (see {@link FailurePolicy#rowOwnsPhoto}).
     */
    private void drainPendingCancels(PhotosApiClient api) {
        try {
            List<SyncLedger.PendingCancel> cancels = ledger.pendingCancels(MAX_CANCELS_PER_RUN);
            if (cancels.isEmpty() || !networkAvailable()) return;

            int cleared = 0;
            for (SyncLedger.PendingCancel c : cancels) {
                if (stopRequested()) break;

                SyncLedger.Entry row = ledger.byPhotoId(c.photoId);
                boolean expired = System.currentTimeMillis() - c.createdAt > CANCEL_EXPIRY_MS;
                if (expired || (row != null && FailurePolicy.rowOwnsPhoto(row.state, row.retries, SyncLedger.MAX_RETRIES))) {
                    ledger.clearCancel(c.id);
                    cleared++;
                    continue;
                }

                if (!api.cancelUpload(c.eventSlug, c.photoId, c.uploadId, c.fileType)) break;
                ledger.clearCancel(c.id);
                cleared++;
            }
            Log.i(TAG, "pending server cancels: attempted=" + cancels.size() + " cleared=" + cleared);
        } catch (Exception e) {
            Log.w(TAG, "pending server cancels failed (will retry next run)", e);
        }
    }

    /**
     * Whether the current network satisfies the user's Wi-Fi-only setting.
     *
     * Mirrors what NetworkType.UNMETERED used to express as a WorkManager
     * constraint, but evaluated once here rather than being watched by the
     * platform — the watching is what caused the restart storm.
     *
     * NOT_METERED rather than "is it Wi-Fi": a metered hotspot must not count as
     * Wi-Fi, and an explicitly unmetered cellular plan legitimately does count.
     * That matches the old constraint's semantics exactly.
     *
     * Fails OPEN when connectivity can't be read: a run that tries and fails on a
     * network error is recoverable per-file, whereas skipping forever because a
     * capability lookup returned null is not.
     */
    private boolean networkAllowsSync() {
        if (!config.isWifiOnly()) return true;

        ConnectivityManager cm =
            (ConnectivityManager) getApplicationContext().getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return true;

        Network active = cm.getActiveNetwork();
        if (active == null) return false; // no network at all: nothing to upload over

        NetworkCapabilities caps = cm.getNetworkCapabilities(active);
        if (caps == null) return true;

        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    private boolean outOfTime() {
        return System.currentTimeMillis() >= deadline;
    }

    // ── 1. scan ──

    /**
     * @param incremental use each folder's mtime watermark instead of walking it
     *                    in full. Decided ONCE per run by the caller, not per
     *                    folder — scanning folder A queues work, which would flip
     *                    a per-folder check and silently make folder B incremental
     *                    on a run that started with an empty queue.
     */
    private void scanFolder(SyncConfig.Folder folder, RunStats stats, boolean incremental) {
        // Incremental only while there is a backlog. That is the case where the
        // scan is pure overhead — we already know we have work queued, and every
        // second spent re-walking ~4000 known files is a second not spent
        // uploading them, out of the same MAX_RUN_MILLIS budget.
        //
        // When the queue is drained, scan EVERYTHING. The watermark is an mtime
        // floor, and a file copied into the folder keeps its original (older)
        // mtime, so it would sit below the floor and be missed indefinitely by an
        // incremental scan. Tying the optimisation to "backlog exists" bounds that
        // risk: anything skipped is picked up on the next run after the queue
        // empties. SafScanner's own contract says the same thing — the filter is
        // "an optimisation only — the ledger, not this filter, decides what is
        // actually new" — and idx_identity is what actually prevents re-uploads.
        long since = incremental ? config.getScanWatermark(folder.treeUri) : 0L;

        List<SafScanner.SafFile> files = SafScanner.scan(
            resolver, folder.treeUri, true, since, MAX_SCAN_RESULTS
        );

        long maxMtime = since;
        int newHere = 0;
        for (SafScanner.SafFile file : files) {
            // recordDiscovered() is a no-op for anything this event has already
            // seen — which is what makes re-adding or reassigning a folder free
            // instead of re-uploading everything in it.
            if (ledger.recordDiscovered(file, folder.eventSlug, folder.treeUri)) {
                stats.discovered++;
                newHere++;
            }
            if (file.mtime > maxMtime) maxMtime = file.mtime;
        }

        // Only advance the watermark when the scan saw the whole folder. A scan
        // truncated by MAX_SCAN_RESULTS stopped early, so files beyond the cap
        // were never looked at — moving the floor past them would skip them for good.
        boolean truncated = files.size() >= MAX_SCAN_RESULTS;
        if (!truncated && maxMtime > since) {
            config.setScanWatermark(folder.treeUri, maxMtime);
        }

        Log.i(TAG, "scanned " + folder.eventSlug + ": walked=" + files.size()
            + " new=" + newHere
            + (incremental ? " since=" + since : " (full scan)")
            + (truncated ? " TRUNCATED at " + MAX_SCAN_RESULTS + ", watermark held" : ""));

        stats.lastEventSlug = folder.eventSlug;
    }

    // ── 2. hash + duplicate check ──

    private void hashAndDedupe(SyncConfig.Folder folder, PhotosApiClient api, RunStats stats)
            throws PhotosApiClient.AuthExpiredException {
        List<SyncLedger.Entry> pending = ledger.pendingForHashing(folder.eventSlug, MAX_HASHES_PER_RUN);
        if (pending.isEmpty()) return;

        notifier.showScanning("Checking " + pending.size() + " new file(s)…");
        Log.i(TAG, "hashing " + pending.size() + " file(s) for " + folder.eventSlug);

        List<SyncLedger.Entry> needsServerCheck = new ArrayList<>();

        for (SyncLedger.Entry entry : pending) {
            if (isStopped() || outOfTime()) return;

            // A row that was hashed in an earlier (interrupted) run keeps its hash while it waits
            // for the server check — see serverDedupe() — so a big file is never hashed twice.
            String hash = entry.fileHash;
            if (hash == null) {
                try {
                    hash = probe.sha256(entry.docUri, entry.size, () -> stopRequested() || outOfTime());
                } catch (MediaProbe.HashAbortedException e) {
                    return;
                }
                if (hash == null) {
                    // Unreadable: no content-level dedupe is possible, so fall through to
                    // uploading. The cheap identity in the ledger still prevents re-uploading
                    // this same file later. (There is no size cap — see MediaProbe#sha256.)
                    ledger.markHashed(entry.id, null);
                    continue;
                }
                ledger.saveHash(entry.id, hash);
                entry.fileHash = hash;
            }

            if (ledger.hasUploadedHash(folder.eventSlug, hash, entry.id)) {
                ledger.markDuplicate(entry.id, hash);
                stats.duplicates.incrementAndGet();
                continue;
            }

            needsServerCheck.add(entry);
        }

        // Ask the server about whatever the local ledger didn't already know —
        // this is what makes sync survive a reinstall, cleared app data, or the
        // same folder being synced from a second device.
        serverDedupe(folder.eventSlug, needsServerCheck, api, stats);
    }

    /**
     * Server duplicate check for rows whose hash is already saved ({@link SyncLedger#saveHash}).
     * This is also the ONLY place such a row becomes HASHED (uploadable): a row that was hashed
     * but never checked — the run was stopped between hashing and the check, or auth expired —
     * stays PENDING with its hash, so the next run skips the (expensive) re-hash but still does
     * the check. The one deliberate exception is a pre-check that is merely unavailable (network /
     * 5xx): then the rows are released to upload unchecked, exactly as before, because dedupe is
     * best-effort and must never block uploads.
     */
    private void serverDedupe(
        String eventSlug, List<SyncLedger.Entry> entries, PhotosApiClient api, RunStats stats
    ) throws PhotosApiClient.AuthExpiredException {
        if (entries.isEmpty()) return;

        for (int start = 0; start < entries.size(); start += HASH_CHECK_BATCH) {
            if (stopRequested()) return;
            List<SyncLedger.Entry> batch = entries.subList(
                start, Math.min(start + HASH_CHECK_BATCH, entries.size())
            );
            List<String> hashes = SyncLedger.hashesOf(batch);
            if (hashes.isEmpty()) continue;

            Set<String> existing;
            try {
                existing = new HashSet<>(api.checkHashes(eventSlug, hashes));
            } catch (PhotosApiClient.AuthExpiredException e) {
                throw e;
            } catch (IOException e) {
                // A cancelled call means the run is stopping: leave the rows pending for the
                // next run's check.
                if (stopRequested()) return;
                // Best-effort: if the pre-check is unavailable, upload and let
                // the existing duplicate tooling handle it. Never block sync on it.
                stats.note("hash pre-check unavailable: " + e.getMessage());
                for (SyncLedger.Entry entry : entries.subList(start, entries.size())) {
                    ledger.markHashed(entry.id, entry.fileHash);
                }
                return;
            }

            for (SyncLedger.Entry entry : batch) {
                if (entry.fileHash != null && existing.contains(entry.fileHash.toLowerCase(Locale.US))) {
                    ledger.markDuplicate(entry.id, entry.fileHash);
                    stats.duplicates.incrementAndGet();
                    if (entry.isManual()) ManualSource.releaseIfUnused(getApplicationContext(), ledger, entry.docUri, entry.id);
                } else {
                    ledger.markHashed(entry.id, entry.fileHash);
                }
            }
        }
    }

    /**
     * Hash + duplicate check for MANUAL rows (all events). Same two layers as
     * folder sync — streaming SHA-256, then the server's check-hashes — with
     * two deliberate differences, both because the user explicitly chose the file:
     *
     *  - the local ledger's "this hash was uploaded before" shortcut is NOT used.
     *    The server is the authority on whether the photo is still online, so
     *    re-picking a photo the user deleted online re-uploads it, while a photo
     *    that really is still there is skipped (see SyncLedger#enqueueManual);
     *  - the only local dedupe is within the batch being hashed (the user picked
     *    the same content twice), which the server can't know about yet.
     */
    private void hashAndDedupeManual(PhotosApiClient api, RunStats stats)
            throws PhotosApiClient.AuthExpiredException {
        List<SyncLedger.Entry> pending = ledger.pendingManualForHashing(MAX_HASHES_PER_RUN);
        if (pending.isEmpty()) return;

        Log.i(TAG, "hashing " + pending.size() + " manual file(s)");

        // Per event: the same bytes in two albums are two legitimate uploads.
        java.util.Map<String, Set<String>> seenInBatch = new java.util.HashMap<>();
        java.util.Map<String, List<SyncLedger.Entry>> needsServerCheck = new java.util.LinkedHashMap<>();

        for (SyncLedger.Entry entry : pending) {
            if (stopRequested() || outOfTime()) break;

            // Hashed before (interrupted run) → reuse it; see serverDedupe().
            String hash = entry.fileHash;
            if (hash == null) {
                try {
                    hash = probe.sha256(entry.docUri, entry.size, () -> stopRequested() || outOfTime());
                } catch (MediaProbe.HashAbortedException e) {
                    break;
                }
                if (hash == null) {
                    ledger.markHashed(entry.id, null);
                    continue;
                }
                ledger.saveHash(entry.id, hash);
                entry.fileHash = hash;
            }

            Set<String> seen = seenInBatch.get(entry.eventSlug);
            if (seen == null) {
                seen = new HashSet<>();
                seenInBatch.put(entry.eventSlug, seen);
            }
            if (!seen.add(hash)) {
                ledger.markDuplicate(entry.id, hash);
                stats.duplicates.incrementAndGet();
                ManualSource.releaseIfUnused(getApplicationContext(), ledger, entry.docUri, entry.id);
                continue;
            }

            List<SyncLedger.Entry> list = needsServerCheck.get(entry.eventSlug);
            if (list == null) {
                list = new ArrayList<>();
                needsServerCheck.put(entry.eventSlug, list);
            }
            list.add(entry);
        }

        for (java.util.Map.Entry<String, List<SyncLedger.Entry>> group : needsServerCheck.entrySet()) {
            if (stopRequested()) break;
            serverDedupe(group.getKey(), group.getValue(), api, stats);
        }
        SyncEvents.changed();
    }

    // ── 3. upload ──

    /** Mutable per-batch progress shared by the file tasks. */
    private static class BatchProgress {
        final AtomicInteger done = new AtomicInteger();
        final AtomicInteger total = new AtomicInteger();
        final AtomicReference<Throwable> fatal = new AtomicReference<>();
    }

    /** The executors one upload batch runs on; closed when the batch ends. */
    private static class Pools {
        /** One thread per file in flight. */
        final ExecutorService files = Executors.newFixedThreadPool(FILE_CONCURRENCY);
        /** Shared by every file, so total parts in flight never exceeds the part concurrency. */
        final ExecutorService parts = Executors.newFixedThreadPool(PhotosApiClient.PART_CONCURRENCY);
        /** Serial on purpose: preview decoding is the one big allocation in the engine. */
        final ExecutorService previews = Executors.newSingleThreadExecutor();

        void shutdownNow() {
            files.shutdownNow();
            parts.shutdownNow();
            previews.shutdownNow();
        }
    }

    private static boolean isSmallImage(SyncLedger.Entry entry) {
        return !SafScanner.isVideo(entry.mime) && entry.size <= SMALL_FILE_MAX_BYTES;
    }

    /**
     * Uploads everything that is ready, manual rows first.
     *
     * Small images run {@link #FILE_CONCURRENCY} at a time; anything bigger (or any video) takes
     * every slot and therefore runs alone with all of its parts in parallel. Concurrency is
     * enforced by a fair semaphore the coordinating (this) thread acquires BEFORE handing a file
     * to a worker, so files start in queue order and a large file can't be starved.
     *
     * Manual rows enqueued while this run is active are merged to the front of the queue (see
     * {@link SyncEvents#consumeManualWake()}) instead of waiting for a continuation.
     */
    private void uploadReady(PhotosApiClient api, RunStats stats, boolean includeFolders)
            throws PhotosApiClient.AuthExpiredException {
        List<SyncLedger.Entry> ready = ledger.readyToUpload(MAX_UPLOADS_PER_RUN, includeFolders);
        if (ready.isEmpty()) {
            Log.i(TAG, "nothing ready to upload");
            return;
        }

        BatchProgress batch = new BatchProgress();
        batch.total.set(ready.size());
        Log.i(TAG, "uploading up to " + ready.size() + " file(s), "
            + ((deadline - System.currentTimeMillis()) / 1000) + "s of budget left");

        Deque<SyncLedger.Entry> queue = new ArrayDeque<>(ready);
        Set<Long> seen = new HashSet<>();
        for (SyncLedger.Entry e : ready) seen.add(e.id);

        Pools pools = new Pools();
        Semaphore slots = new Semaphore(FILE_CONCURRENCY, true);
        List<Future<?>> inFlight = new ArrayList<>();
        try {
            while (!stopRequested() && !outOfTime()) {
                if (SyncEvents.consumeManualWake()) {
                    mergeNewManualRows(api, stats, includeFolders, queue, seen, batch);
                }

                SyncLedger.Entry entry = queue.pollFirst();
                if (entry == null) break;

                final int needed = isSmallImage(entry) ? 1 : FILE_CONCURRENCY;
                try {
                    slots.acquire(needed);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
                if (stopRequested() || outOfTime()) {
                    slots.release(needed);
                    break;
                }

                stats.lastEventSlug = entry.eventSlug;
                final SyncLedger.Entry job = entry;
                inFlight.add(pools.files.submit(() -> {
                    try {
                        processEntry(job, api, pools, stats, batch);
                    } finally {
                        slots.release(needed);
                    }
                }));
            }
        } finally {
            // Always wait for the files in flight: each one resolves its own ledger
            // row (uploaded / failed / interrupted) before returning, and the run
            // must not release the lock while rows are still "uploading".
            for (Future<?> f : inFlight) {
                try {
                    f.get();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    api.cancelAll();
                } catch (ExecutionException e) {
                    Log.w(TAG, "upload task crashed", e.getCause());
                }
            }
            pools.shutdownNow();
        }

        Throwable fatal = batch.fatal.get();
        if (fatal instanceof PhotosApiClient.AuthExpiredException) {
            throw (PhotosApiClient.AuthExpiredException) fatal;
        }

        if (!stats.stopped && !stopRequested()) {
            notifier.showUploadProgress(
                Math.min(batch.done.get(), batch.total.get()), batch.total.get(), null, null, -1, stats.lastEventSlug, true
            );
        }
    }

    /** Hashes/dedupes manual rows that arrived mid-run and queues the runnable ones first. */
    private void mergeNewManualRows(
        PhotosApiClient api, RunStats stats, boolean includeFolders,
        Deque<SyncLedger.Entry> queue, Set<Long> seen, BatchProgress batch
    ) {
        try {
            hashAndDedupeManual(api, stats);
        } catch (PhotosApiClient.AuthExpiredException e) {
            batch.fatal.compareAndSet(null, e);
            abortRun = true;
            return;
        }
        List<SyncLedger.Entry> fresh = ledger.readyToUpload(MAX_UPLOADS_PER_RUN, includeFolders);
        List<SyncLedger.Entry> additions = new ArrayList<>();
        for (SyncLedger.Entry e : fresh) {
            if (e.isManual() && seen.add(e.id)) additions.add(e);
        }
        // addFirst in reverse so the user's order is preserved at the head of the queue.
        for (int i = additions.size() - 1; i >= 0; i--) queue.addFirst(additions.get(i));
        batch.total.addAndGet(additions.size());
        if (!additions.isEmpty()) Log.i(TAG, "picked up " + additions.size() + " manual file(s) mid-run");
    }

    /** Runs on a file worker thread: uploads one row and settles its ledger state, whatever happens. */
    private void processEntry(
        SyncLedger.Entry entry, PhotosApiClient api, Pools pools, RunStats stats, BatchProgress batch
    ) {
        final int index = batch.done.get();
        notifier.showUploadProgress(index, batch.total.get(), null, entry.name, 0, entry.eventSlug, true);
        SyncEvents.progress(entry.eventSlug, entry.name, 0);

        try {
            uploadOne(entry, api, pools, new ProgressSink() {
                private int lastPercent = -1;
                private long lastAt = 0L;

                @Override
                public synchronized void onPercent(int percent) {
                    long now = System.currentTimeMillis();
                    // Bytes arrive every 64KB from several threads; only act on real movement.
                    if (percent == lastPercent || (percent < 100 && now - lastAt < 500)) return;
                    lastPercent = percent;
                    lastAt = now;
                    notifier.showUploadProgress(
                        batch.done.get(), batch.total.get(), null, entry.name, percent, entry.eventSlug, false
                    );
                    SyncEvents.progress(entry.eventSlug, entry.name, percent);
                }
            });
            stats.uploaded.incrementAndGet();
            batch.done.incrementAndGet();
            if (entry.isManual() && SafScanner.isVideo(entry.mime)) {
                // Videos get no face detection, so nothing will read the source again.
                ManualSource.releaseIfUnused(getApplicationContext(), ledger, entry.docUri, entry.id);
            }
        } catch (PhotosApiClient.AuthExpiredException e) {
            // Nothing else in this run can succeed either: stop the siblings, put
            // this row back without burning a retry, and let uploadReady() rethrow.
            ledger.markInterrupted(entry.id);
            batch.fatal.compareAndSet(null, e);
            abortRun = true;
            api.cancelAll();
        } catch (SyncStoppedException e) {
            // Not a failure: the run was stopped out from under us. Put the
            // file back in the queue with its resume state and WITHOUT
            // burning a retry, then leave quietly.
            //
            // This used to fall into the generic catch below, so every
            // interrupted run reported "1 photo failed" — the in-flight
            // file — and consumed one of its five attempts. Scheduled runs
            // are deferrable jobs now, so the OS stops them routinely and
            // that notification fired constantly.
            ledger.markInterrupted(entry.id);
            stats.stopped = true;
        } catch (Exception | OutOfMemoryError e) {
            if (stopRequested()) {
                // Cancelled HTTP calls surface as IOExceptions; that's a stop, not a failure.
                ledger.markInterrupted(entry.id);
                stats.stopped = true;
            } else if (isConnectivityFailure(e) && !networkAvailable()) {
                // The device is offline: that's not this file's fault and must not
                // count against its attempts. End the run; finish() schedules a retry.
                Log.i(TAG, "offline: pausing uploads");
                ledger.markInterrupted(entry.id);
                stats.offline = true;
                stats.stopped = true;
                abortRun = true;
                api.cancelAll();
            } else {
                recordFailure(entry, api, e, stats);
            }
        } finally {
            SyncEvents.changed();
        }
    }

    /**
     * Thrown when WorkManager stops the run mid-file — the OS reclaimed a
     * deferrable job, a constraint (Wi-Fi, battery) was lost, or the user
     * tapped Stop. Distinct from a real failure so it neither consumes a retry
     * attempt nor reports an error to the user.
     */
    private static class SyncStoppedException extends IOException {
        SyncStoppedException() {
            super("Sync stopped");
        }
    }

    /** Progress sink for a single file's chunk uploads. */
    private interface ProgressSink {
        void onPercent(int percent);
    }

    private void uploadOne(SyncLedger.Entry entry, PhotosApiClient api, Pools pools, ProgressSink progress)
            throws IOException {
        if (entry.size <= 0) throw new PhotosApiClient.NonRetryableException("File is empty");
        // Fail fast, BEFORE /start creates a server photo row, if a picked/shared source is gone
        // or its grant was revoked.
        if (entry.isManual()) verifySourceReadable(entry);

        boolean isVideo = SafScanner.isVideo(entry.mime);
        boolean isRaw = UploadTypes.isRaw(entry.mime);
        String photoId = entry.photoId != null ? entry.photoId : newPhotoId();

        ledger.markUploading(entry.id, photoId);

        // Metadata + blur placeholder first: both are cheap and best-effort, and
        // doing them before /start means the photo row is created with its EXIF
        // already attached (capture time drives the timeline, dimensions drive
        // the grid). The preview is the expensive one, so it is NOT built here —
        // it is generated while the parts are on the wire (see transfer()).
        JSONObject metadata = probe.readMetadata(entry.docUri, entry.mime, entry.mtime);
        String blurPlaceholder = isVideo ? null : probe.createBlurPlaceholder(entry.docUri);

        // Resume: reuse the existing multipart upload and send only the parts
        // that never landed, instead of restarting a part-uploaded 4GB video.
        // The saved part size is authoritative — R2 wants equal-sized parts, and
        // the size differs between direct and proxied uploads. Rows saved before
        // part_size existed were cut at the proxy chunk size.
        List<PhotosApiClient.Part> parts = parseParts(entry.partsJson);
        long savedPartSize = entry.partSize > 0
            ? entry.partSize : PhotosApiClient.chunkSizeFor(entry.mime, entry.size);
        String uploadId = entry.uploadId;
        boolean resuming = uploadId != null && !parts.isEmpty() && partsFitLayout(parts, entry.size, savedPartSize);

        Upload upload;
        if (resuming) {
            // Direct is only "maybe": the first part's presign call finds out.
            upload = new Upload(uploadId, savedPartSize, true, Collections.<Integer, String>emptyMap(), parts);
        } else {
            upload = startFresh(entry, api, photoId, blurPlaceholder, metadata);
        }

        try {
            transfer(entry, api, pools, photoId, upload, isVideo, isRaw, progress);
        } catch (PhotosApiClient.AuthExpiredException | SyncStoppedException e) {
            throw e;
        } catch (IOException e) {
            // A cancelled call (stop/offline abort) is not a dead upload session.
            if (!resuming || stopRequested() || e instanceof java.io.InterruptedIOException) throw e;
            // The resumed multipart upload expired or was aborted server-side.
            // Start fresh once rather than retrying a dead session forever.
            upload = startFresh(entry, api, photoId, blurPlaceholder, metadata);
            transfer(entry, api, pools, photoId, upload, isVideo, isRaw, progress);
        }

        progress.onPercent(100);
        // Images uploaded here bypass the JS upload manager entirely, so
        // faceDetectionQueue.ts never sees them — park them for it to drain.
        ledger.markUploaded(entry.id, !isVideo);
    }

    /** The multipart upload one file is being sent through. */
    private static class Upload {
        final String uploadId;
        final long partSize;
        /** Whether to try presigned direct PUTs (the server's answer at /start; "maybe" on resume). */
        final boolean direct;
        final Map<Integer, String> initialUrls;
        /** Completed parts. Parts finish out of order, so every access is synchronized on the list. */
        final List<PhotosApiClient.Part> parts;

        Upload(
            String uploadId, long partSize, boolean direct,
            Map<Integer, String> initialUrls, List<PhotosApiClient.Part> parts
        ) {
            this.uploadId = uploadId;
            this.partSize = partSize;
            this.direct = direct;
            this.initialUrls = initialUrls;
            this.parts = Collections.synchronizedList(new ArrayList<>(parts));
        }
    }

    /** Saved parts only make sense if they sit inside the file at the saved part size. */
    private static boolean partsFitLayout(List<PhotosApiClient.Part> parts, long size, long partSize) {
        long total = Math.max(1, (size + partSize - 1) / partSize);
        if (parts.size() > total) return false;
        for (PhotosApiClient.Part p : parts) {
            if (p.partNumber < 1 || p.partNumber > total) return false;
        }
        return true;
    }

    /**
     * Opens the source and reads one byte. SecurityException (revoked grant) and a vanished file
     * are permanent for this row, so they surface as NonRetryable rather than escaping untyped.
     */
    private void verifySourceReadable(SyncLedger.Entry entry) throws IOException {
        try (java.io.InputStream in = resolver.openInputStream(android.net.Uri.parse(entry.docUri))) {
            if (in == null || in.read() == -1) {
                throw new PhotosApiClient.NonRetryableException("Source file is empty or unavailable");
            }
        } catch (SecurityException e) {
            throw new PhotosApiClient.NonRetryableException("Permission to read the file was revoked");
        } catch (java.io.FileNotFoundException e) {
            throw new PhotosApiClient.NonRetryableException("Source file no longer exists");
        }
    }

    private Upload startFresh(
        SyncLedger.Entry entry, PhotosApiClient api, String photoId, String blurPlaceholder, JSONObject metadata
    ) throws IOException {
        // The part size depends on whether the server will accept direct uploads,
        // which it only says in the /start response — so ask for URLs sized for the
        // direct layout and fall back to the proxy layout if the answer is no.
        long directSize = PhotosApiClient.directPartSizeFor(entry.size);
        int directParts = (int) Math.max(1, (entry.size + directSize - 1) / directSize);
        PhotosApiClient.StartResult started = api.startUpload(
            entry.eventSlug, photoId, entry.name, entry.mime, entry.fileHash, blurPlaceholder, metadata,
            Math.min(directParts, PhotosApiClient.INITIAL_PRESIGN_PARTS)
        );
        long partSize = started.directUpload
            ? directSize : PhotosApiClient.chunkSizeFor(entry.mime, entry.size);
        ledger.saveResumeState(entry.id, started.uploadId, "[]", partSize);
        return new Upload(
            started.uploadId, partSize, started.directUpload, started.urls, Collections.<PhotosApiClient.Part>emptyList()
        );
    }

    /**
     * Moves the bytes: parts in parallel, the preview (generated and uploaded in
     * the background WHILE the parts are on the wire), then the completion call.
     * The preview goes first on purpose — if it fails the file fails BEFORE the
     * original is completed, so the retry can still resume the multipart upload.
     */
    private void transfer(
        SyncLedger.Entry entry, PhotosApiClient api, Pools pools, String photoId, Upload upload,
        boolean isVideo, boolean isRaw, ProgressSink progress
    ) throws IOException {
        // Videos never get a separate preview file (the media endpoint serves
        // the .mp4), so only images start one.
        Future<?> preview = null;
        if (!isVideo) {
            preview = pools.previews.submit(() -> {
                byte[] jpeg = probe.createPreview(entry.docUri);
                if (jpeg == null && isRaw) jpeg = probe.createRawFallbackPreview(entry.docUri);
                if (jpeg != null) api.uploadPreview(entry.eventSlug, photoId, jpeg);
                return null;
            });
        }

        try {
            uploadParts(api, pools, entry, photoId, upload, progress, isVideo ? 100 : ORIGINAL_PROGRESS_MAX);
            if (preview != null) awaitPreview(preview);
        } finally {
            if (preview != null && !preview.isDone()) preview.cancel(true);
        }

        List<PhotosApiClient.Part> ordered;
        synchronized (upload.parts) {
            ordered = new ArrayList<>(upload.parts);
        }
        ordered.sort((a, b) -> Integer.compare(a.partNumber, b.partNumber));
        api.completeUpload(entry.eventSlug, photoId, upload.uploadId, ordered, entry.fileHash);
    }

    private void awaitPreview(Future<?> preview) throws IOException {
        try {
            preview.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new SyncStoppedException();
        } catch (ExecutionException e) {
            Throwable cause = e.getCause();
            if (cause instanceof IOException) throw (IOException) cause;
            if (cause instanceof OutOfMemoryError) throw (OutOfMemoryError) cause;
            throw new IOException("Preview failed: " + cause, cause);
        }
    }

    /**
     * Uploads the missing parts, up to {@link PhotosApiClient#PART_CONCURRENCY} at a time.
     *
     * The submitting (file) thread keeps a per-file window of that size so a
     * 100GB file never queues thousands of tasks, and parts are submitted in
     * ascending order. Each finished part is committed to the ledger on its own
     * (under the parts lock, so the saved JSON is always a consistent snapshot) —
     * parts land out of order, which is fine because the saved state is the SET
     * of completed part numbers, not a prefix. On the first failure no further
     * parts start, in-flight ones are awaited, and that first error is thrown.
     */
    private void uploadParts(
        PhotosApiClient api,
        Pools pools,
        SyncLedger.Entry entry,
        String photoId,
        Upload upload,
        ProgressSink progress,
        int originalProgressMax
    ) throws IOException {
        long partSize = upload.partSize;
        int totalParts = (int) Math.max(1, (entry.size + partSize - 1) / partSize);

        Set<Integer> done = new HashSet<>();
        long doneBytes = 0;
        synchronized (upload.parts) {
            for (PhotosApiClient.Part p : upload.parts) {
                done.add(p.partNumber);
                doneBytes += partLength(entry.size, partSize, p.partNumber);
            }
        }

        PhotosApiClient.PartUploader uploader = api.partUploader(
            entry.eventSlug, photoId, upload.uploadId, entry.mime, entry.docUri,
            totalParts, upload.direct, upload.initialUrls
        );

        final long baseBytes = doneBytes;
        final AtomicLong sentBytes = new AtomicLong();
        PhotosApiClient.BytesListener bytes = delta -> {
            long sent = sentBytes.addAndGet(delta);
            progress.onPercent((int) Math.min(originalProgressMax, (baseBytes + sent) * originalProgressMax / entry.size));
        };

        Semaphore window = new Semaphore(PhotosApiClient.PART_CONCURRENCY);
        AtomicReference<Throwable> failure = new AtomicReference<>();
        List<Future<?>> futures = new ArrayList<>();

        try {
            for (int partNumber = 1; partNumber <= totalParts; partNumber++) {
                if (done.contains(partNumber)) continue;
                // The clock is checked HERE, not just between files, because a single
                // large file can outlast the whole budget on its own — the remaining
                // backlog includes 100MB-1GB+ videos. Without this, such a file runs
                // past MAX_RUN_MILLIS until WorkManager force-stops the worker at its
                // 10-minute hard limit, which is both an abrupt kill and an increment
                // of run_attempt_count (i.e. more backoff).
                //
                // Stopping at a part boundary instead is clean: SyncStoppedException is
                // caught by processEntry(), which calls markInterrupted() — resume state
                // is kept and no retry is burned, so the next run picks this file up
                // from its last completed part.
                if (stopRequested() || outOfTime()) {
                    failure.compareAndSet(null, new SyncStoppedException());
                    break;
                }
                try {
                    window.acquire();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    failure.compareAndSet(null, new SyncStoppedException());
                    break;
                }
                if (failure.get() != null) {
                    window.release();
                    break;
                }

                final int number = partNumber;
                final long offset = (long) (number - 1) * partSize;
                final long length = partLength(entry.size, partSize, number);
                futures.add(pools.parts.submit(() -> {
                    try {
                        if (failure.get() != null) return;
                        if (stopRequested() || outOfTime()) {
                            failure.compareAndSet(null, new SyncStoppedException());
                            return;
                        }
                        PhotosApiClient.Part part = uploader.upload(number, offset, length, bytes);
                        synchronized (upload.parts) {
                            upload.parts.add(part);
                            // Persist resume state as each part lands — this is what lets a
                            // process death mid-file continue instead of restarting.
                            ledger.saveResumeState(
                                entry.id, upload.uploadId, serializeParts(upload.parts), upload.partSize
                            );
                        }
                    } catch (Throwable t) {
                        failure.compareAndSet(null, t);
                    } finally {
                        window.release();
                    }
                }));
            }
        } finally {
            for (Future<?> f : futures) {
                try {
                    f.get();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    failure.compareAndSet(null, new SyncStoppedException());
                } catch (ExecutionException ignored) {
                    // Task bodies catch everything into `failure`.
                }
            }
        }

        Throwable error = failure.get();
        if (error instanceof IOException) throw (IOException) error;
        if (error instanceof Error) throw (Error) error;
        if (error != null) throw new IOException("Part upload failed: " + error, error);

        if (upload.parts.size() != totalParts) {
            throw new IOException("Upload finished with " + upload.parts.size() + " of " + totalParts + " parts");
        }
    }

    private static long partLength(long fileSize, long partSize, int partNumber) {
        long offset = (long) (partNumber - 1) * partSize;
        return Math.max(0, Math.min(partSize, fileSize - offset));
    }

    private void recordFailure(
        SyncLedger.Entry entry, PhotosApiClient api, Throwable error, RunStats stats
    ) {
        String message = error.getMessage() != null ? error.getMessage() : error.toString();
        boolean permanent = FailurePolicy.isPermanent(error);

        SyncLedger.Entry current = ledger.byId(entry.id);
        int retries = current != null ? current.retries : entry.retries;
        boolean givingUp = permanent || retries + 1 >= SyncLedger.MAX_RETRIES;

        if (givingUp) {
            // Don't leave the half-uploaded parts (and the incomplete photo row)
            // lingering in R2 forever. If the server can't be reached right now the cancel is
            // remembered and redelivered by a later run (drainPendingCancels).
            String uploadId = current != null ? current.uploadId : entry.uploadId;
            String photoId = current != null ? current.photoId : entry.photoId;
            if (photoId != null && !api.cancelUpload(entry.eventSlug, photoId, uploadId, entry.mime)) {
                ledger.queueCancel(entry.eventSlug, photoId, uploadId, entry.mime);
            }
            stats.quarantined.incrementAndGet();
            // A manual row's source (cached share copy / persisted grant) has no
            // further use once we've given up on it.
            if (entry.isManual()) ManualSource.releaseIfUnused(getApplicationContext(), ledger, entry.docUri, entry.id);
        } else {
            stats.failed.incrementAndGet();
        }

        // Keep resume state unless we're giving up, so the retry continues from
        // the last completed part.
        ledger.markFailed(entry.id, message, !givingUp);

        if (permanent) {
            // Burn the remaining attempts so a request that can never succeed
            // isn't retried on a timer for the next several runs.
            for (int i = retries + 1; i < SyncLedger.MAX_RETRIES; i++) {
                ledger.markFailed(entry.id, message, false);
            }
        }
    }

    // ── helpers ──

    private static String newPhotoId() {
        // ULIDs are generated by the JS layer; a UUID is equally unique and
        // the API treats photoId as an opaque string.
        return UUID.randomUUID().toString();
    }

    private static List<PhotosApiClient.Part> parseParts(String json) {
        List<PhotosApiClient.Part> parts = new ArrayList<>();
        if (json == null || json.isEmpty()) return parts;
        try {
            JSONArray arr = new JSONArray(json);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                parts.add(new PhotosApiClient.Part(o.getInt("partNumber"), o.getString("etag")));
            }
        } catch (Exception e) {
            // Corrupt resume state — start the file over rather than uploading
            // a multipart object with mismatched parts.
            parts.clear();
        }
        return parts;
    }

    private static String serializeParts(List<PhotosApiClient.Part> parts) {
        JSONArray arr = new JSONArray();
        try {
            for (PhotosApiClient.Part p : parts) {
                JSONObject o = new JSONObject();
                o.put("partNumber", p.partNumber);
                o.put("etag", p.etag);
                arr.put(o);
            }
        } catch (Exception e) {
            return "[]";
        }
        return arr.toString();
    }

    /** Counters for the end-of-run summary notification. */
    private static class RunStats {
        int discovered = 0;
        final AtomicInteger uploaded = new AtomicInteger();
        final AtomicInteger duplicates = new AtomicInteger();
        /** Failed but still retryable. */
        final AtomicInteger failed = new AtomicInteger();
        /** Failed past MAX_RETRIES — needs the user to intervene. */
        final AtomicInteger quarantined = new AtomicInteger();
        /** The run was stopped rather than finishing. Suppresses the summary. */
        volatile boolean stopped = false;
        /** The run ended because the device lost its connection. */
        volatile boolean offline = false;
        /** The API rejected our token; no point chaining continuations. */
        volatile boolean authExpired = false;
        volatile String lastEventSlug = null;

        void note(String ignored) {
            // Reserved for future structured logging; kept so call sites read
            // as deliberate rather than swallowing information silently.
        }
    }
}
