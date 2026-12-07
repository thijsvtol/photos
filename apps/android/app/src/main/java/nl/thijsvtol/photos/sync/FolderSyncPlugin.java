package nl.thijsvtol.photos.sync;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/**
 * JS bridge to the native upload engine.
 *
 * The engine itself runs in a WorkManager job with no WebView alive, so this
 * plugin is purely for configuration, status, the handoffs that genuinely need
 * the web layer (face detection, which requires the WASM model that only exists
 * in the WebView), and for queueing MANUAL uploads — files the user picks in the
 * app ({@link #pickAndEnqueue}) or shares into it ({@link #enqueueUploads}).
 * Those never touch the WebView: bytes stream from the URI straight to the
 * server inside the worker.
 *
 * Emits the {@code uploadsChanged} event (payload: {@code {manual: {...}}}, the
 * same shape getStatus reports) whenever manual-upload progress moves or a file
 * settles. It only fires while the WebView is alive; JS re-reads getStatus on
 * resume to cover the gaps.
 *
 * See apps/web/src/services/folderSyncPlugin.ts for the TypeScript side.
 */
@CapacitorPlugin(name = "FolderSync")
public class FolderSyncPlugin extends Plugin {

    private static final int MAX_FACE_JOBS_PER_DRAIN = 50;
    private static final int MAX_FAILED_ENTRIES = 100;

    @Override
    public void load() {
        SyncEvents.setListener(() -> {
            JSObject payload = new JSObject();
            payload.put("manual", manualStatus(null));
            notifyListeners("uploadsChanged", payload);
        });
    }

    @Override
    protected void handleOnDestroy() {
        SyncEvents.setListener(null);
    }

    private SyncConfig config() {
        return new SyncConfig(getContext());
    }

    private SyncLedger ledger;

    /** One helper (and so one set of DB connections) per plugin instance, not per call. */
    private synchronized SyncLedger ledger() {
        if (ledger == null) ledger = new SyncLedger(getContext());
        return ledger;
    }

    /**
     * Persists configuration and (re)schedules the periodic job.
     *
     * Called from folderSync.ts whenever folders change, and from
     * MobileAuthService whenever the auth token changes — the worker reads the
     * token straight out of Capacitor Preferences, but it needs the API base
     * URL, which only the web layer knows (it comes from the build-time
     * VITE_API_URL / runtime __CONFIG__).
     */
    @PluginMethod
    public void configure(PluginCall call) {
        SyncConfig config = config();

        String apiBaseUrl = call.getString("apiBaseUrl");
        if (apiBaseUrl != null && !apiBaseUrl.isEmpty()) {
            config.setApiBaseUrl(apiBaseUrl);
        }

        // JSArray extends JSONArray, so this is stored verbatim — no
        // round-trip through toList(), which throws on non-primitive entries.
        JSArray folders = call.getArray("folders");
        if (folders != null) {
            config.setFolders(folders);
        }

        if (call.hasOption("enabled")) {
            config.setEnabled(Boolean.TRUE.equals(call.getBoolean("enabled", true)));
        }
        if (call.hasOption("wifiOnly")) {
            config.setWifiOnly(Boolean.TRUE.equals(call.getBoolean("wifiOnly", true)));
        }
        if (call.hasOption("batteryNotLow")) {
            config.setBatteryNotLow(Boolean.TRUE.equals(call.getBoolean("batteryNotLow", true)));
        }
        if (call.hasOption("intervalMinutes")) {
            config.setIntervalMinutes(call.getInt("intervalMinutes", (int) SyncConfig.DEFAULT_INTERVAL_MINUTES));
        }

        SyncScheduler.reschedule(getContext());
        call.resolve();
    }

    /**
     * Runs a scan now.
     *
     * `userInitiated` distinguishes the user tapping "Sync now" or adding a
     * folder (true — may take a foreground service) from the app merely being
     * opened or resumed (false — ordinary deferrable work). Only the former
     * counts as user-initiated under Play's foreground-service policy.
     */
    @PluginMethod
    public void syncNow(PluginCall call) {
        if (Boolean.TRUE.equals(call.getBoolean("userInitiated", false))) {
            SyncScheduler.runNow(getContext());
        } else {
            SyncScheduler.runOnAppOpen(getContext());
        }
        call.resolve();
    }

    /** Current settings plus live ledger counts, for the folder-sync UI. */
    @PluginMethod
    public void getStatus(PluginCall call) {
        SyncConfig config = config();
        SyncLedger ledger = ledger();
        String eventSlug = call.getString("eventSlug");

        JSObject result = new JSObject();
        result.put("enabled", config.isEnabled());
        result.put("wifiOnly", config.isWifiOnly());
        result.put("batteryNotLow", config.isBatteryNotLow());
        result.put("intervalMinutes", config.getIntervalMinutes());
        result.put("running", config.isRunning());
        result.put("lastRunAt", config.getLastRunAt());
        result.put("lastError", config.getLastError());
        result.put("hasAuthToken", config.getAuthToken() != null);
        // Surfaced as a warning in the UI: on many OEMs (Samsung, Xiaomi, Huawei,
        // ...) an app that hasn't been opened in a while is moved into a stricter
        // App Standby bucket, and periodic WorkManager runs get pushed out from
        // "every intervalMinutes" to once every several hours (sometimes longer)
        // unless the app is exempted from battery optimization — see
        // isIgnoringBatteryOptimizations()/requestIgnoreBatteryOptimizations()
        // below. This is the "sync stops after the app has been inactive for
        // hours/days, resumes as soon as I reopen the app" symptom: the app-open
        // one-time job runs immediately (not throttled the same way), masking
        // that the periodic job was starved the whole time it was closed.
        result.put("batteryOptimizationIgnored", isIgnoringBatteryOptimizations());

        int pending = ledger.countByState(SyncLedger.STATE_PENDING, eventSlug)
            + ledger.countByState(SyncLedger.STATE_HASHED, eventSlug)
            + ledger.countByState(SyncLedger.STATE_UPLOADING, eventSlug);
        result.put("pending", pending);
        result.put("uploaded", ledger.countByState(SyncLedger.STATE_UPLOADED, eventSlug));
        result.put("duplicates", ledger.countByState(SyncLedger.STATE_DUPLICATE, eventSlug));
        result.put("failed", ledger.countByState(SyncLedger.STATE_FAILED, eventSlug));

        // Files that exhausted their retries and need the user to decide.
        JSArray quarantined = new JSArray();
        for (SyncLedger.Entry entry : ledger.failedEntries(eventSlug, MAX_FAILED_ENTRIES)) {
            JSObject o = new JSObject();
            o.put("id", entry.id);
            o.put("name", entry.name);
            o.put("eventSlug", entry.eventSlug);
            o.put("error", entry.error);
            quarantined.put(o);
        }
        result.put("quarantined", quarantined);
        result.put("manual", manualStatus(eventSlug));

        call.resolve(result);
    }

    /**
     * Progress of manual uploads (picked/shared files), optionally for one event.
     * pending = queued or waiting on a retry; uploaded/duplicates/failed cover the
     * current batch only (see SyncConfig#getManualBatchStart).
     */
    private JSObject manualStatus(String eventSlug) {
        SyncLedger.ManualCounts counts = ledger().manualCounts(eventSlug, config().getManualBatchStart());
        JSObject o = new JSObject();
        o.put("pending", counts.pending);
        o.put("uploading", counts.uploading);
        o.put("uploaded", counts.uploaded);
        o.put("duplicates", counts.duplicates);
        o.put("failed", counts.failed);
        o.put("total", counts.pending + counts.uploading + counts.uploaded + counts.duplicates + counts.failed);

        String currentName = SyncEvents.currentName();
        String currentEvent = SyncEvents.currentEventSlug();
        if (currentName != null && (eventSlug == null || eventSlug.equals(currentEvent))) {
            o.put("currentName", currentName);
            o.put("currentPercent", SyncEvents.currentPercent());
            o.put("currentEventSlug", currentEvent);
        }
        return o;
    }

    /** Puts a quarantined file back in the queue (per-file "Retry" in the UI). */
    @PluginMethod
    public void retryFailed(PluginCall call) {
        Integer id = call.getInt("id");
        if (id == null) {
            call.reject("id is required");
            return;
        }
        SyncLedger.Entry row = ledger().byId(id);
        if (row != null && row.isManual()) {
            // A given-up manual row already released its source (cache copy / persisted grant),
            // so a retry could only create a server photo row and then fail reading the file.
            call.reject("Manual uploads can't be retried — pick the file again");
            return;
        }
        ledger().resetRetries(id);
        SyncScheduler.runNow(getContext());
        call.resolve();
    }

    // ── manual uploads ──

    /** A user-picked or shared file, as read from its provider. */
    private static class Candidate {
        String uri;
        String name;
        String mime;
        long size = -1;
        long mtime = 0;
    }

    /**
     * Opens the system multi-select document picker and queues whatever the user
     * picks for upload to {@code eventSlug}, then starts an immediate
     * user-initiated run. Resolves with {@code {enqueued, skipped, rejected:[{name, reason}]}}
     * (and {@code cancelled: true} if the picker was dismissed).
     *
     * ACTION_OPEN_DOCUMENT rather than the media-only photo picker so camera RAW
     * files (which have no common MIME type) can be chosen; the type filter is
     * applied afterwards by {@link UploadTypes#classify}, exactly as on the web.
     */
    @PluginMethod
    public void pickAndEnqueue(PluginCall call) {
        String eventSlug = call.getString("eventSlug");
        if (eventSlug == null || eventSlug.isEmpty()) {
            call.reject("eventSlug is required");
            return;
        }

        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, UploadTypes.PICKER_MIME_TYPES);
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
        );
        startActivityForResult(call, intent, "pickResult");
    }

    @ActivityCallback
    private void pickResult(PluginCall call, ActivityResult result) {
        if (call == null) return;

        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null) {
            call.resolve(enqueueSummary(0, 0, new ArrayList<>(), true));
            return;
        }

        List<Uri> uris = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) uris.add(uri);
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }

        String eventSlug = call.getString("eventSlug");
        // Provider queries can be slow (network-backed providers); keep them off the main thread.
        getBridge().execute(() -> {
            ContentResolver resolver = getContext().getContentResolver();
            List<Candidate> candidates = new ArrayList<>();
            for (Uri uri : uris) {
                try {
                    // Without this the grant dies with the picker's Activity/process, and the
                    // worker — which may run long after the user left the app — couldn't read the file.
                    resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                } catch (Exception e) {
                    // Not offered by this provider, or already held: the transient grant still works for now.
                }
                candidates.add(describe(uri));
            }
            call.resolve(enqueue(eventSlug, candidates));
        });
    }

    /**
     * Queues files the web layer already has URIs for — used by the share-to-app
     * flow, where ShareHandlerPlugin has copied the shared files into
     * cacheDir/shared and returned file:// URIs. Each file is
     * {@code {uri, name, mimeType, size, lastModified?}}. Same result shape as
     * {@link #pickAndEnqueue}. Cached copies are deleted by the engine once the
     * upload succeeds (or is given up on).
     */
    @PluginMethod
    public void enqueueUploads(PluginCall call) {
        String eventSlug = call.getString("eventSlug");
        JSArray files = call.getArray("files");
        if (eventSlug == null || eventSlug.isEmpty() || files == null) {
            call.reject("eventSlug and files are required");
            return;
        }

        List<Candidate> candidates = new ArrayList<>();
        for (int i = 0; i < files.length(); i++) {
            JSONObject o = files.optJSONObject(i);
            if (o == null) continue;
            Candidate c = new Candidate();
            c.uri = o.optString("uri", null);
            c.name = o.optString("name", null);
            c.mime = o.optString("mimeType", null);
            c.size = o.optLong("size", -1);
            c.mtime = o.optLong("lastModified", 0);
            if (c.uri == null || c.uri.isEmpty()) continue;

            // A file:// URI is only legitimate for the share cache — never let the web layer
            // point the engine at arbitrary app-private files.
            if (c.uri.startsWith("file://")) {
                if (!ManualSource.isCachedShare(getContext(), c.uri)) {
                    candidates.add(rejectedCandidate(c.name != null ? c.name : c.uri));
                    continue;
                }
                File f = new File(Uri.parse(c.uri).getPath());
                if (c.size <= 0) c.size = f.length();
                if (c.mtime <= 0) c.mtime = f.lastModified();
            } else if (!c.uri.startsWith("content://")) {
                candidates.add(rejectedCandidate(c.name != null ? c.name : c.uri));
                continue;
            } else if (c.size <= 0 || c.name == null) {
                Candidate described = describe(Uri.parse(c.uri));
                if (c.size <= 0) c.size = described.size;
                if (c.name == null) c.name = described.name;
                if (c.mtime <= 0) c.mtime = described.mtime;
            }
            candidates.add(c);
        }
        call.resolve(enqueue(eventSlug, candidates));
    }

    /** Marker for a candidate that must be reported as rejected ("unreadable"). */
    private static Candidate rejectedCandidate(String name) {
        Candidate c = new Candidate();
        c.name = name;
        c.uri = null;
        return c;
    }

    /** Reads name/size/mtime/mime for a document URI from its provider. */
    private Candidate describe(Uri uri) {
        ContentResolver resolver = getContext().getContentResolver();
        Candidate c = new Candidate();
        c.uri = uri.toString();
        try {
            c.mime = resolver.getType(uri);
        } catch (Exception ignored) {
            // classify() falls back to the file extension.
        }

        Cursor cursor = null;
        try {
            try {
                cursor = resolver.query(uri, new String[]{
                    OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE,
                    DocumentsContract.Document.COLUMN_LAST_MODIFIED
                }, null, null, null);
            } catch (Exception e) {
                // Some providers reject the document-only column.
                cursor = resolver.query(uri, new String[]{
                    OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE
                }, null, null, null);
            }
            if (cursor != null && cursor.moveToFirst()) {
                if (!cursor.isNull(0)) c.name = cursor.getString(0);
                if (!cursor.isNull(1)) c.size = cursor.getLong(1);
                if (cursor.getColumnCount() > 2 && !cursor.isNull(2)) c.mtime = cursor.getLong(2);
            }
        } catch (Exception ignored) {
            // Handled by the fallbacks below.
        } finally {
            if (cursor != null) cursor.close();
        }

        if (c.name == null) c.name = uri.getLastPathSegment();
        if (c.size < 0) {
            try (ParcelFileDescriptor pfd = resolver.openFileDescriptor(uri, "r")) {
                if (pfd != null) c.size = pfd.getStatSize();
            } catch (Exception ignored) {
                // Stays unknown → rejected as unreadable.
            }
        }
        return c;
    }

    private String documentIdFor(Uri uri) {
        try {
            if ("content".equals(uri.getScheme()) && DocumentsContract.isDocumentUri(getContext(), uri)) {
                // The authority keeps ids from different providers apart.
                return uri.getAuthority() + ":" + DocumentsContract.getDocumentId(uri);
            }
        } catch (Exception ignored) {
            // Fall back to the URI itself.
        }
        return uri.toString();
    }

    /** Validates, records and kicks the engine for a batch of candidate files. */
    private JSObject enqueue(String eventSlug, List<Candidate> candidates) {
        SyncLedger ledger = ledger();
        SyncConfig config = config();

        // A batch starts when nothing manual is in flight — see SyncConfig#getManualBatchStart.
        if (ledger.manualActiveCount() == 0) config.setManualBatchStart(System.currentTimeMillis());

        int enqueued = 0;
        int skipped = 0;
        List<String[]> rejected = new ArrayList<>();

        for (Candidate c : candidates) {
            String name = c.name != null ? c.name : "file";
            if (c.uri == null) {
                rejected.add(new String[]{name, "Couldn't read file"});
                continue;
            }
            String fileType = UploadTypes.classify(c.name, c.mime);
            if (fileType == null) {
                rejected.add(new String[]{name, "Unsupported file type. Only JPEG/PNG/RAW photos and MP4/MOV videos are supported."});
                // Nothing will ever read this source: drop the cache copy / persisted grant now —
                // unless a row that was queued earlier still needs it.
                ManualSource.releaseIfUnused(getContext(), ledger, c.uri, -1);
                continue;
            }
            if (c.size <= 0) {
                rejected.add(new String[]{name, c.size == 0 ? "File is empty" : "Couldn't read file"});
                ManualSource.releaseIfUnused(getContext(), ledger, c.uri, -1);
                continue;
            }

            Uri uri = Uri.parse(c.uri);
            boolean queued = ledger.enqueueManual(
                eventSlug, c.uri, documentIdFor(uri), name, fileType, c.size, c.mtime
            );
            if (queued) enqueued++;
            else skipped++;
        }

        if (enqueued > 0) {
            // Tell an already-running user-initiated run to pick the rows up; otherwise
            // start one. Order matters (flag first, THEN look at runActive) — it pairs with
            // the check at the end of FolderSyncWorker.doWork().
            SyncEvents.wakeManual();
            if (!FolderSyncWorker.isRunActive() || !FolderSyncWorker.isRunUserInitiated()) {
                SyncScheduler.runManual(getContext());
            }
            android.util.Log.i(FolderSyncWorker.TAG, "manual enqueue: event=" + eventSlug
                + " enqueued=" + enqueued + " skipped=" + skipped + " rejected=" + rejected.size());
        }
        SyncEvents.changed();

        return enqueueSummary(enqueued, skipped, rejected, false);
    }

    private static JSObject enqueueSummary(int enqueued, int skipped, List<?> rejected, boolean cancelled) {
        JSArray rejectedArr = new JSArray();
        for (Object r : rejected) {
            String[] pair = (String[]) r;
            JSObject o = new JSObject();
            o.put("name", pair[0]);
            o.put("reason", pair[1]);
            rejectedArr.put(o);
        }
        JSObject result = new JSObject();
        result.put("enqueued", enqueued);
        result.put("skipped", skipped);
        result.put("rejected", rejectedArr);
        if (cancelled) result.put("cancelled", true);
        return result;
    }

    /**
     * Forgets sync history for a folder or event so everything in it is
     * re-uploaded. The escape hatch behind "Forget sync history" — the server
     * hash pre-check still suppresses anything that really is a duplicate.
     */
    @PluginMethod
    public void resetLedger(PluginCall call) {
        String treeUri = call.getString("treeUri");
        String eventSlug = call.getString("eventSlug");
        if (treeUri == null && eventSlug == null) {
            call.reject("treeUri or eventSlug is required");
            return;
        }
        int removed = ledger().forget(treeUri, eventSlug);
        JSObject result = new JSObject();
        result.put("removed", removed);
        call.resolve(result);
    }

    /**
     * Photos this engine uploaded that still need client-side face detection.
     *
     * Face embeddings are computed in the WebView (Workers AI has no
     * face-embedding model — see apps/web/src/faceDetection.ts), so natively
     * uploaded photos are parked in the ledger and drained by
     * faceDetectionQueue.ts the next time the app is open.
     */
    @PluginMethod
    public void takePendingFaceJobs(PluginCall call) {
        List<SyncLedger.Entry> jobs = ledger().pendingFaceJobs(MAX_FACE_JOBS_PER_DRAIN);

        JSArray arr = new JSArray();
        for (SyncLedger.Entry entry : jobs) {
            JSObject o = new JSObject();
            o.put("photoId", entry.photoId);
            o.put("eventSlug", entry.eventSlug);
            o.put("uri", entry.docUri);
            o.put("name", entry.name);
            arr.put(o);
        }

        JSObject result = new JSObject();
        result.put("jobs", arr);
        call.resolve(result);
    }

    @PluginMethod
    public void clearFaceJob(PluginCall call) {
        String photoId = call.getString("photoId");
        if (photoId == null) {
            call.reject("photoId is required");
            return;
        }
        SyncLedger.Entry job = ledger().byPhotoId(photoId);
        ledger().clearFaceJob(photoId);
        // A shared image's cached copy was kept for face detection (see
        // FolderSyncWorker.processEntry); nothing reads it after this.
        if (job != null && job.isManual()) ManualSource.releaseIfUnused(getContext(), ledger(), job.docUri, job.id);
        call.resolve();
    }

    /**
     * Deletes the LOCAL original files for the given server photo ids — the native half of the
     * opt-in "delete local when deleted online" reconcile (see apps/web/src/services/folderSync.ts
     * and docs/local-delete-sync-design.md). The JS side has already fetched these ids from the
     * server's purge-gated deletions feed (GET /api/me/deletions), so every id here is a photo the
     * user permanently deleted online.
     *
     * Each id is mapped to the exact local file via the ledger's photo_id → doc_uri link (never
     * filename/hash), and only ids THIS device uploaded resolve — structurally scoping deletion to
     * this device's own originals. Deletion uses DocumentsContract.deleteDocument on the persisted
     * OPEN_DOCUMENT_TREE write grant (the same grant SafDirectoryPlugin.writeFile relies on).
     *
     * Best-effort: an unknown id, an already-removed file, a stale doc id, or a revoked grant just
     * yields {deleted:false} and never throws — a failed local delete only leaves an orphan the
     * user can remove manually; it must never break the sync run.
     */
    @PluginMethod
    public void deleteLocalFiles(PluginCall call) {
        JSArray photoIdsArr = call.getArray("photoIds");
        if (photoIdsArr == null) {
            call.reject("photoIds is required");
            return;
        }
        List<String> photoIds;
        try {
            photoIds = photoIdsArr.toList();
        } catch (JSONException e) {
            call.reject("photoIds must be an array of strings");
            return;
        }

        ContentResolver resolver = getContext().getContentResolver();
        SyncLedger ledger = ledger();

        JSArray results = new JSArray();
        int deletedCount = 0;
        for (String photoId : photoIds) {
            if (photoId == null) continue;
            boolean deleted = false;
            SyncLedger.Entry entry = ledger.byPhotoId(photoId);
            // Never delete a manual upload's source: it is the user's own pick (or a cache copy),
            // not a file in a folder this device syncs.
            if (entry != null && !entry.isManual() && entry.docUri != null) {
                try {
                    deleted = DocumentsContract.deleteDocument(resolver, Uri.parse(entry.docUri));
                } catch (Exception e) {
                    // Stale doc id / revoked grant / already gone — best-effort, never fatal.
                    deleted = false;
                }
                // Mark the row terminal either way: the file is gone (we deleted it, or it already
                // was), so it must not linger as an "uploaded" row for a server-side-purged photo,
                // and the reconcile must never re-attempt it.
                ledger.markLocallyDeleted(photoId);
                if (deleted) deletedCount++;
            }
            JSObject o = new JSObject();
            o.put("photoId", photoId);
            o.put("deleted", deleted);
            results.put(o);
        }

        JSObject result = new JSObject();
        result.put("results", results);
        result.put("deletedCount", deletedCount);
        call.resolve(result);
    }

    /**
     * True when the app is exempt from Doze/App Standby battery optimization.
     *
     * Without this exemption, an app that hasn't been opened for a while gets
     * moved into a stricter App Standby bucket and the OS pushes periodic
     * WorkManager runs out from "every intervalMinutes" to once every several
     * hours or longer — the periodic job is still registered and WILL
     * eventually run, it's just starved. Requesting the exemption is the
     * standard fix any background-sync app (this is the same permission
     * apps like Syncthing/FolderSync request) needs for reliable scheduling.
     */
    private boolean isIgnoringBatteryOptimizations() {
        android.os.PowerManager pm =
            (android.os.PowerManager) getContext().getSystemService(android.content.Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    @PluginMethod
    public void isBatteryOptimizationIgnored(PluginCall call) {
        JSObject result = new JSObject();
        result.put("ignored", isIgnoringBatteryOptimizations());
        call.resolve(result);
    }

    /**
     * Launches the system dialog letting the user exempt this app from battery
     * optimization. Requires no dangerous-permission runtime request — just
     * the REQUEST_IGNORE_BATTERY_OPTIMIZATIONS manifest permission — the user
     * still has to tap "Allow" on the system dialog itself.
     */
    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        if (isIgnoringBatteryOptimizations()) {
            call.resolve();
            return;
        }
        try {
            android.content.Intent intent = new android.content.Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to open battery optimization settings: " + e.getMessage(), e);
        }
    }
}
