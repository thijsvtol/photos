package nl.thijsvtol.photos.sync;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Locale;

/**
 * Durable record of every file folder sync has ever seen, and the queue the
 * upload loop works from.
 *
 * This single table replaces two things the old JS implementation got wrong:
 *
 * 1. DEDUPLICATION. The previous implementation's only signal was
 *    "mtime > config.lastSyncTime", and adding a folder reset lastSyncTime to
 *    undefined — so re-adding a folder, or reassigning one to a different
 *    event and back, re-uploaded every photo in it. Here a file is identified
 *    by BOTH a cheap identity ({@code event_slug + doc_id + size + mtime}) and
 *    its content hash ({@code event_slug + file_hash}), neither of which is
 *    affected by re-picking the folder. lastSyncTime survives only as a scan
 *    optimisation, never as a correctness gate.
 *
 * 2. QUEUE DURABILITY. The previous implementation read every new file fully
 *    into memory and persisted it as a Blob in IndexedDB before uploading
 *    anything, which is what made large batches OOM. Here only metadata is
 *    stored; bytes are streamed straight off the content:// URI at upload
 *    time. {@code upload_id}/{@code parts_json} are committed as each part
 *    lands, so a process death mid-file resumes from the last completed part
 *    rather than restarting from byte 0.
 */
public class SyncLedger extends SQLiteOpenHelper {

    private static final String DB_NAME = "sync_ledger.db";
    private static final int DB_VERSION = 5;
    public static final String TABLE = "synced_files";
    /** Server-side cancels that couldn't be delivered yet (see {@link #queueCancel}). */
    public static final String CANCEL_TABLE = "pending_cancels";

    /**
     * {@code tree_uri} value marking a row as a MANUAL upload — a file the user picked in the
     * app or shared into it — rather than something discovered by scanning a synced folder.
     * Manual rows are processed even when folder sync is disabled, ignore the Wi-Fi-only /
     * battery rules (the user explicitly asked for them), and are never touched by
     * {@link #forget}. No schema column is needed: a real SAF tree URI can never equal this.
     */
    public static final String MANUAL_TREE_URI = "manual:";

    // ── state values ──
    /** Discovered by a scan, not yet hashed. */
    public static final String STATE_PENDING = "pending";
    /** Hashed and confirmed not to be a duplicate — ready to upload. */
    public static final String STATE_HASHED = "hashed";
    /** An upload is in flight (or was, before the process died). */
    public static final String STATE_UPLOADING = "uploading";
    /** Successfully uploaded. */
    public static final String STATE_UPLOADED = "uploaded";
    /** Content already present locally or server-side; deliberately skipped. */
    public static final String STATE_DUPLICATE = "duplicate";
    /** Gave up after {@link #MAX_RETRIES} attempts. Quarantined, retryable by the user. */
    public static final String STATE_FAILED = "failed";
    /**
     * The local original was deleted from the folder because its photo was permanently deleted
     * online (opt-in "delete local when deleted online" reconcile — see FolderSyncPlugin
     * deleteLocalFiles + docs/local-delete-sync-design.md). Terminal; the row is kept only so the
     * reconcile is idempotent and never re-attempts a delete on an already-removed file.
     */
    public static final String STATE_LOCALLY_DELETED = "locally_deleted";

    /**
     * Whole-file attempt limit, matching MAX_RETRIES in
     * apps/web/src/services/uploadManager.ts. Also bounds crash-loops: a file
     * that kills the process is recovered by
     * {@link #recoverInterrupted()} with retries incremented, so after this
     * many process deaths it is quarantined instead of taking down every
     * subsequent run.
     */
    public static final int MAX_RETRIES = 5;

    private static final long RETRY_BACKOFF_BASE_MS = 2000L;

    public SyncLedger(Context context) {
        super(context.getApplicationContext(), DB_NAME, null, DB_VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE " + TABLE + " ("
                + "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                + "event_slug TEXT NOT NULL,"
                + "tree_uri TEXT NOT NULL,"
                + "doc_uri TEXT NOT NULL,"
                + "doc_id TEXT NOT NULL,"
                + "name TEXT,"
                + "mime TEXT,"
                + "size INTEGER NOT NULL,"
                + "mtime INTEGER NOT NULL,"
                + "file_hash TEXT,"
                + "photo_id TEXT,"
                + "state TEXT NOT NULL,"
                + "upload_id TEXT,"
                + "parts_json TEXT,"
                // Byte size of every part but the last in parts_json. Resuming MUST reuse it:
                // R2 requires equal-sized parts, and the size differs between direct (16MiB)
                // and Worker-proxied (5-64MB) uploads.
                + "part_size INTEGER,"
                + "preview_done INTEGER NOT NULL DEFAULT 0,"
                + "faces_pending INTEGER NOT NULL DEFAULT 0,"
                + "retries INTEGER NOT NULL DEFAULT 0,"
                + "last_attempt INTEGER,"
                + "error TEXT,"
                + "created_at INTEGER NOT NULL,"
                + "updated_at INTEGER NOT NULL)"
        );
        // Cheap identity: survives re-picking the same folder (the tree URI can
        // change, the document id cannot).
        db.execSQL("CREATE UNIQUE INDEX idx_identity ON " + TABLE + "(event_slug, doc_id, size, mtime)");
        // Content identity: survives the file being copied/moved/renamed.
        db.execSQL("CREATE INDEX idx_hash ON " + TABLE + "(event_slug, file_hash)");
        db.execSQL("CREATE INDEX idx_state ON " + TABLE + "(state)");
        db.execSQL("CREATE INDEX idx_faces ON " + TABLE + "(faces_pending)");
        // Look up a row by its server photo id — used to map a server deletion back to the local
        // file that produced it (deleteLocalFiles / byPhotoId).
        db.execSQL("CREATE INDEX idx_photo_id ON " + TABLE + "(photo_id)");
        createCancelTable(db);
    }

    /**
     * Cancels owed to the server for uploads we gave up on. A separate table rather than columns
     * on the row: the row can be revived/forgotten/reused while the server-side orphan (an
     * incomplete photo row + R2 multipart upload) still needs aborting.
     */
    private static void createCancelTable(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS " + CANCEL_TABLE + " ("
                + "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                + "event_slug TEXT NOT NULL,"
                + "photo_id TEXT NOT NULL UNIQUE,"
                + "upload_id TEXT,"
                + "file_type TEXT,"
                + "created_at INTEGER NOT NULL)"
        );
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // Migrate, never drop — losing this table means re-uploading (or, with
        // the server hash pre-check, at least re-hashing) every file the user
        // has ever synced.

        if (oldVersion < 2) {
            // Undo the damage from treating an interrupted run as a failure.
            //
            // v1 recorded the literal IOException message "Sync stopped" as the
            // row's error and incremented its retry count every time
            // WorkManager stopped the run mid-file. Because scheduled runs are
            // ordinary deferrable jobs, that happened constantly, so files were
            // quarantined after five interruptions without anything actually
            // being wrong with them. That exact error string identifies those
            // rows precisely, so they — and only they — go back in the queue
            // with a clean slate. Genuine failures keep their history.
            db.execSQL(
                "UPDATE " + TABLE + " SET"
                    + " retries = 0,"
                    + " error = NULL,"
                    + " last_attempt = NULL,"
                    + " state = CASE WHEN file_hash IS NULL THEN '" + STATE_PENDING + "'"
                    + "              ELSE '" + STATE_HASHED + "' END"
                    + " WHERE state = '" + STATE_FAILED + "' AND error = 'Sync stopped'"
            );
        }

        if (oldVersion < 3) {
            // Index for photo_id lookups added for the "delete local when deleted online" feature.
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_photo_id ON " + TABLE + "(photo_id)");
        }

        if (oldVersion < 4) {
            // NULL means "legacy row": its parts (if any) were cut at the proxy chunk size.
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN part_size INTEGER");
        }

        if (oldVersion < 5) {
            createCancelTable(db);
        }
    }

    /** A row of the ledger, as consumed by the sync worker. */
    public static class Entry {
        public long id;
        public String eventSlug;
        public String treeUri;
        public String docUri;
        public String docId;
        public String name;
        public String mime;
        public long size;
        public long mtime;
        public String fileHash;
        public String photoId;
        public String state;
        public String uploadId;
        public String partsJson;
        /** Part size of the saved parts, or 0 for legacy rows (cut at the proxy chunk size). */
        public long partSize;
        public boolean previewDone;
        public int retries;
        public String error;

        public boolean isManual() {
            return MANUAL_TREE_URI.equals(treeUri);
        }
    }

    private static Entry readEntry(Cursor c) {
        Entry e = new Entry();
        e.id = c.getLong(c.getColumnIndexOrThrow("id"));
        e.eventSlug = c.getString(c.getColumnIndexOrThrow("event_slug"));
        e.treeUri = c.getString(c.getColumnIndexOrThrow("tree_uri"));
        e.docUri = c.getString(c.getColumnIndexOrThrow("doc_uri"));
        e.docId = c.getString(c.getColumnIndexOrThrow("doc_id"));
        e.name = c.getString(c.getColumnIndexOrThrow("name"));
        e.mime = c.getString(c.getColumnIndexOrThrow("mime"));
        e.size = c.getLong(c.getColumnIndexOrThrow("size"));
        e.mtime = c.getLong(c.getColumnIndexOrThrow("mtime"));
        e.fileHash = c.getString(c.getColumnIndexOrThrow("file_hash"));
        e.photoId = c.getString(c.getColumnIndexOrThrow("photo_id"));
        e.state = c.getString(c.getColumnIndexOrThrow("state"));
        e.uploadId = c.getString(c.getColumnIndexOrThrow("upload_id"));
        e.partsJson = c.getString(c.getColumnIndexOrThrow("parts_json"));
        int partSizeCol = c.getColumnIndexOrThrow("part_size");
        e.partSize = c.isNull(partSizeCol) ? 0L : c.getLong(partSizeCol);
        e.previewDone = c.getInt(c.getColumnIndexOrThrow("preview_done")) == 1;
        e.retries = c.getInt(c.getColumnIndexOrThrow("retries"));
        e.error = c.getString(c.getColumnIndexOrThrow("error"));
        return e;
    }

    // ── discovery ──

    /**
     * Records a freshly-scanned file as {@link #STATE_PENDING}, unless this
     * event already has a row for it. Returns true if a new row was inserted
     * (i.e. this file is genuinely new work).
     *
     * Deliberately does NOT touch an existing row: a file already marked
     * uploaded/duplicate/failed must keep that verdict, which is exactly what
     * stops a re-added folder from re-uploading.
     */
    public boolean recordDiscovered(SafScanner.SafFile file, String eventSlug, String treeUri) {
        SQLiteDatabase db = getWritableDatabase();
        if (hasIdentity(eventSlug, file.docId, file.size, file.mtime)) return false;

        long now = System.currentTimeMillis();
        ContentValues v = new ContentValues();
        v.put("event_slug", eventSlug);
        v.put("tree_uri", treeUri);
        v.put("doc_uri", file.uri);
        v.put("doc_id", file.docId);
        v.put("name", file.name);
        v.put("mime", file.mimeType);
        v.put("size", file.size);
        v.put("mtime", file.mtime);
        v.put("state", STATE_PENDING);
        v.put("created_at", now);
        v.put("updated_at", now);
        // CONFLICT_IGNORE rather than a throw: two overlapping scans of the
        // same folder must not crash the worker, they must simply agree.
        long rowId = db.insertWithOnConflict(TABLE, null, v, SQLiteDatabase.CONFLICT_IGNORE);
        return rowId != -1;
    }

    public boolean hasIdentity(String eventSlug, String docId, long size, long mtime) {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT 1 FROM " + TABLE + " WHERE event_slug = ? AND doc_id = ? AND size = ? AND mtime = ? LIMIT 1",
                new String[]{eventSlug, docId, String.valueOf(size), String.valueOf(mtime)})) {
            return c.moveToFirst();
        }
    }

    /**
     * Whether this event already has a non-failed row for this content hash —
     * i.e. the same photo reached the event under a different filename, folder
     * or document id. Failed rows are excluded so a quarantined file can still
     * be retried.
     */
    public boolean hasUploadedHash(String eventSlug, String fileHash, long excludeId) {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT 1 FROM " + TABLE
                    + " WHERE event_slug = ? AND file_hash = ? AND id != ?"
                    + " AND state IN ('" + STATE_UPLOADED + "','" + STATE_DUPLICATE + "') LIMIT 1",
                new String[]{eventSlug, fileHash, String.valueOf(excludeId)})) {
            return c.moveToFirst();
        }
    }

    // ── queue reads ──

    /** Pending (unhashed) FOLDER rows for an event, oldest capture first. */
    public List<Entry> pendingForHashing(String eventSlug, int limit) {
        return query(
            "state = ? AND event_slug = ? AND tree_uri != ?",
            new String[]{STATE_PENDING, eventSlug, MANUAL_TREE_URI},
            "mtime ASC",
            limit
        );
    }

    /** Pending (unhashed) manual rows across all events, in the order the user added them. */
    public List<Entry> pendingManualForHashing(int limit) {
        return query(
            "state = ? AND tree_uri = ?",
            new String[]{STATE_PENDING, MANUAL_TREE_URI},
            "id ASC",
            limit
        );
    }

    /**
     * Rows ready to upload: hashed-and-unique, plus failed rows whose
     * exponential backoff has elapsed and that still have attempts left.
     * Manual rows come first (the user is waiting on them), then oldest
     * capture first so a folder backlog drains in chronological order.
     *
     * @param includeFolders false when folder sync is gated off (disabled, no
     *                       folders, Wi-Fi-only on a metered link): only manual
     *                       rows are offered.
     */
    public List<Entry> readyToUpload(int limit, boolean includeFolders) {
        long now = System.currentTimeMillis();
        List<Entry> all = query(
            "(state = ? OR (state = ? AND retries < " + MAX_RETRIES + "))"
                + (includeFolders ? "" : " AND tree_uri = '" + MANUAL_TREE_URI + "'"),
            new String[]{STATE_HASHED, STATE_FAILED},
            "CASE WHEN tree_uri = '" + MANUAL_TREE_URI + "' THEN 0 ELSE 1 END, "
                + "CASE WHEN tree_uri = '" + MANUAL_TREE_URI + "' THEN id ELSE mtime END ASC",
            limit * 2
        );
        List<Entry> due = new ArrayList<>();
        for (Entry e : all) {
            if (due.size() >= limit) break;
            if (STATE_HASHED.equals(e.state)) {
                due.add(e);
            } else if (isRetryDue(e, now)) {
                due.add(e);
            }
        }
        return due;
    }

    private boolean isRetryDue(Entry e, long now) {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT last_attempt FROM " + TABLE + " WHERE id = ?",
                new String[]{String.valueOf(e.id)})) {
            long last = c.moveToFirst() && !c.isNull(0) ? c.getLong(0) : 0L;
            long backoff = RETRY_BACKOFF_BASE_MS * (1L << Math.min(e.retries, 16));
            return now - last >= backoff;
        }
    }

    private List<Entry> query(String where, String[] args, String orderBy, int limit) {
        List<Entry> out = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query(
                TABLE, null, where, args, null, null, orderBy,
                limit > 0 ? String.valueOf(limit) : null)) {
            while (c.moveToNext()) out.add(readEntry(c));
        }
        return out;
    }

    // ── state transitions ──

    private void update(long id, ContentValues v) {
        v.put("updated_at", System.currentTimeMillis());
        getWritableDatabase().update(TABLE, v, "id = ?", new String[]{String.valueOf(id)});
    }

    public void markHashed(long id, String fileHash) {
        ContentValues v = new ContentValues();
        v.put("file_hash", fileHash);
        v.put("state", STATE_HASHED);
        update(id, v);
    }

    /**
     * Records a computed hash but leaves the row PENDING: it has been hashed, not yet checked
     * against the server. The next run skips the re-hash and only does the check, after which
     * {@link #markHashed} releases the row for upload.
     */
    public void saveHash(long id, String fileHash) {
        ContentValues v = new ContentValues();
        v.put("file_hash", fileHash);
        update(id, v);
    }

    public void markDuplicate(long id, String fileHash) {
        ContentValues v = new ContentValues();
        if (fileHash != null) v.put("file_hash", fileHash);
        v.put("state", STATE_DUPLICATE);
        v.putNull("error");
        update(id, v);
    }

    public void markUploading(long id, String photoId) {
        ContentValues v = new ContentValues();
        v.put("state", STATE_UPLOADING);
        v.put("photo_id", photoId);
        v.put("last_attempt", System.currentTimeMillis());
        update(id, v);
    }

    /**
     * Persists multipart resume state. Called as each part lands, in whatever
     * order parts finish — the saved list is a set of completed part numbers,
     * not a prefix, and {@code partSize} pins the part layout for the resume.
     */
    public void saveResumeState(long id, String uploadId, String partsJson, long partSize) {
        ContentValues v = new ContentValues();
        v.put("upload_id", uploadId);
        v.put("parts_json", partsJson);
        v.put("part_size", partSize);
        update(id, v);
    }

    public void markUploaded(long id, boolean needsFaceDetection) {
        ContentValues v = new ContentValues();
        v.put("state", STATE_UPLOADED);
        v.put("preview_done", 1);
        v.put("faces_pending", needsFaceDetection ? 1 : 0);
        v.putNull("error");
        v.putNull("upload_id");
        v.putNull("parts_json");
        v.putNull("part_size");
        update(id, v);
    }

    /**
     * Records a failed attempt. Keeps upload_id/parts_json when the original
     * file's multipart upload is still usable, so the retry resumes rather
     * than re-uploading from scratch.
     */
    public void markFailed(long id, String error, boolean keepResumeState) {
        Entry current = byId(id);
        int retries = (current != null ? current.retries : 0) + 1;
        ContentValues v = new ContentValues();
        v.put("state", STATE_FAILED);
        v.put("retries", retries);
        v.put("last_attempt", System.currentTimeMillis());
        v.put("error", error);
        if (!keepResumeState) {
            v.putNull("upload_id");
            v.putNull("parts_json");
            v.putNull("part_size");
        }
        update(id, v);
    }

    /**
     * Returns a file to the queue after its run was cleanly stopped — the OS
     * reclaimed a deferrable job, a constraint was lost, or the user tapped
     * Stop.
     *
     * Deliberately does NOT touch the retry counter, and does not record an
     * error: being interrupted is not a failure, and counting it as one meant
     * a file could be quarantined purely because sync kept getting stopped —
     * which happens routinely now that scheduled runs are ordinary deferrable
     * work rather than a foreground service. Resume state is kept, so the next
     * run continues from the last completed part.
     */
    public void markInterrupted(long id) {
        ContentValues v = new ContentValues();
        // An upload only ever starts from HASHED (or a retried FAILED row), i.e. after the
        // hash + duplicate check. Go back there even when file_hash is NULL (unreadable /
        // unhashable): PENDING would redo the whole hash for a file that was already cleared.
        v.put("state", STATE_HASHED);
        v.putNull("error");
        update(id, v);
    }

    /**
     * Sweeps rows left in {@link #STATE_UPLOADING} by a previous run that died
     * (process killed, OOM, device reboot mid-upload) back into the queue.
     *
     * Resume state is deliberately KEPT, so an interrupted large video picks
     * up from its last completed part. The retry counter is incremented so a
     * file that reproducibly takes the process down is quarantined after
     * {@link #MAX_RETRIES} sweeps instead of crash-looping every run forever.
     *
     * @return number of rows recovered.
     */
    public int recoverInterrupted() {
        List<Entry> stuck = query("state = ?", new String[]{STATE_UPLOADING}, "mtime ASC", 0);
        for (Entry e : stuck) {
            int retries = e.retries + 1;
            ContentValues v = new ContentValues();
            v.put("retries", retries);
            v.put("last_attempt", System.currentTimeMillis());
            if (retries >= MAX_RETRIES) {
                v.put("state", STATE_FAILED);
                v.put("error", "Sync was interrupted repeatedly while uploading this file");
                // The server may hold an incomplete photo row + multipart upload for it.
                if (e.photoId != null) queueCancel(e.eventSlug, e.photoId, e.uploadId, e.mime);
            } else {
                // Back to the upload queue with resume state intact. HASHED even without a hash:
                // the row got to UPLOADING, so it already passed the dedupe step.
                v.put("state", STATE_HASHED);
                v.put("error", "Interrupted, will resume");
            }
            update(e.id, v);
        }
        return stuck.size();
    }

    public Entry byId(long id) {
        List<Entry> rows = query("id = ?", new String[]{String.valueOf(id)}, null, 1);
        return rows.isEmpty() ? null : rows.get(0);
    }

    /**
     * Looks up the ledger row for a given server photo id, so a server-side deletion can be mapped
     * back to the exact local file that produced it (its {@code doc_uri}). Only ever finds rows
     * THIS device uploaded — which is what keeps the "delete local when deleted online" feature
     * scoped to this device's own originals. Returns null if unknown or already locally deleted.
     */
    public Entry byPhotoId(String photoId) {
        if (photoId == null) return null;
        List<Entry> rows = query("photo_id = ?", new String[]{photoId}, null, 1);
        return rows.isEmpty() ? null : rows.get(0);
    }

    /**
     * Marks a row's local original as removed (see {@link #STATE_LOCALLY_DELETED}). Keyed by
     * photo id (like {@link #clearFaceJob}) so the reconcile never re-attempts a delete on a file
     * it has already removed.
     */
    public void markLocallyDeleted(String photoId) {
        if (photoId == null) return;
        ContentValues v = new ContentValues();
        v.put("state", STATE_LOCALLY_DELETED);
        v.put("updated_at", System.currentTimeMillis());
        getWritableDatabase().update(TABLE, v, "photo_id = ?", new String[]{photoId});
    }

    // ── face-detection handoff ──

    /**
     * Photos this engine uploaded that still need client-side face detection.
     * Faces are computed in the WebView (see apps/web/src/faceDetection.ts —
     * Workers AI has no face-embedding model), so natively-uploaded photos are
     * parked here and drained by faceDetectionQueue.ts on the next app launch.
     */
    public List<Entry> pendingFaceJobs(int limit) {
        return query("faces_pending = 1 AND state = ?", new String[]{STATE_UPLOADED}, "updated_at ASC", limit);
    }

    public void clearFaceJob(String photoId) {
        ContentValues v = new ContentValues();
        v.put("faces_pending", 0);
        getWritableDatabase().update(TABLE, v, "photo_id = ?", new String[]{photoId});
    }

    // ── manual uploads (files picked in the app or shared into it) ──

    /**
     * Queues a user-picked/shared file as a {@link #MANUAL_TREE_URI} row.
     *
     * DEDUPE RULE. The unique identity index (event_slug, doc_id, size, mtime)
     * exists so a re-scanned FOLDER never re-uploads. A manual pick is a
     * deliberate act, so it must not be silently swallowed by an old verdict —
     * the user may have deleted the photo online and be re-uploading it:
     *  - same identity still queued/in flight → skipped (already on its way);
     *  - same identity uploaded / duplicate / failed / locally deleted → the
     *    row is REVIVED (back to pending, history cleared, now manual-owned)
     *    rather than rejected by the index;
     *  - the local "hash already uploaded" shortcut is NOT applied to manual
     *    rows (see FolderSyncWorker.hashAndDedupeManual): the server's
     *    check-hashes answer is authoritative about whether the photo is still
     *    online, so re-uploading after an online delete works while a true
     *    duplicate is still skipped.
     *
     * @return true if the file was queued, false if it is already queued.
     */
    public synchronized boolean enqueueManual(
        String eventSlug, String uri, String docId, String name, String fileType, long size, long mtime
    ) {
        SQLiteDatabase db = getWritableDatabase();
        long now = System.currentTimeMillis();

        List<Entry> existing = query(
            "event_slug = ? AND doc_id = ? AND size = ? AND mtime = ?",
            new String[]{eventSlug, docId, String.valueOf(size), String.valueOf(mtime)}, null, 1
        );

        if (!existing.isEmpty()) {
            Entry e = existing.get(0);
            if (STATE_PENDING.equals(e.state) || STATE_HASHED.equals(e.state)
                || STATE_UPLOADING.equals(e.state)) {
                return false;
            }
            ContentValues v = new ContentValues();
            v.put("tree_uri", MANUAL_TREE_URI);
            v.put("doc_uri", uri);
            v.put("name", name);
            v.put("mime", fileType);
            v.put("state", STATE_PENDING);
            v.put("retries", 0);
            v.put("preview_done", 0);
            v.put("faces_pending", 0);
            v.putNull("file_hash");
            v.putNull("photo_id");
            v.putNull("upload_id");
            v.putNull("parts_json");
            v.putNull("part_size");
            v.putNull("last_attempt");
            v.putNull("error");
            update(e.id, v);
            return true;
        }

        ContentValues v = new ContentValues();
        v.put("event_slug", eventSlug);
        v.put("tree_uri", MANUAL_TREE_URI);
        v.put("doc_uri", uri);
        v.put("doc_id", docId);
        v.put("name", name);
        v.put("mime", fileType);
        v.put("size", size);
        v.put("mtime", mtime);
        v.put("state", STATE_PENDING);
        v.put("created_at", now);
        v.put("updated_at", now);
        return db.insertWithOnConflict(TABLE, null, v, SQLiteDatabase.CONFLICT_IGNORE) != -1;
    }

    /**
     * Whether another manual row still needs the file/grant behind {@code docUri}: it is queued,
     * in flight or waiting out a retry, or it is an uploaded image still parked for face
     * detection. The same file can be queued for two events (the identity index includes the
     * event), so a source may only be released when its LAST user is done with it.
     *
     * @param excludeId the row that is finishing (or -1 for a candidate that has no row)
     */
    public boolean isSourceInUse(String docUri, long excludeId) {
        if (docUri == null) return false;
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT 1 FROM " + TABLE + " WHERE tree_uri = ? AND doc_uri = ? AND id != ? AND ("
                    + "state IN ('" + STATE_PENDING + "','" + STATE_HASHED + "','" + STATE_UPLOADING + "')"
                    + " OR (state = '" + STATE_FAILED + "' AND retries < " + MAX_RETRIES + ")"
                    + " OR faces_pending = 1) LIMIT 1",
                new String[]{MANUAL_TREE_URI, docUri, String.valueOf(excludeId)})) {
            return c.moveToFirst();
        }
    }

    /** Manual rows that still need work: queued, in flight, or failed with attempts left. */
    public int manualBacklogCount() {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT COUNT(*) FROM " + TABLE + " WHERE tree_uri = ? AND ("
                    + "state IN ('" + STATE_PENDING + "','" + STATE_HASHED + "','" + STATE_UPLOADING + "')"
                    + " OR (state = '" + STATE_FAILED + "' AND retries < " + MAX_RETRIES + "))",
                new String[]{MANUAL_TREE_URI})) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    /** Manual rows that are runnable right now (as opposed to waiting out a retry backoff). */
    public int manualActiveCount() {
        try (Cursor c = getReadableDatabase().rawQuery(
                "SELECT COUNT(*) FROM " + TABLE + " WHERE tree_uri = ? AND state IN ('"
                    + STATE_PENDING + "','" + STATE_HASHED + "','" + STATE_UPLOADING + "')",
                new String[]{MANUAL_TREE_URI})) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    /** Live counts for the manual-upload UI; settled states only count rows touched since {@code sinceMs}. */
    public static class ManualCounts {
        public int pending;
        public int uploading;
        public int uploaded;
        public int duplicates;
        public int failed;
    }

    public ManualCounts manualCounts(String eventSlug, long sinceMs) {
        ManualCounts out = new ManualCounts();
        String sql = "SELECT state, (retries >= " + MAX_RETRIES + ") AS exhausted, updated_at >= ? AS recent, COUNT(*)"
            + " FROM " + TABLE + " WHERE tree_uri = ?" + (eventSlug != null ? " AND event_slug = ?" : "")
            + " GROUP BY state, exhausted, recent";
        String[] args = eventSlug != null
            ? new String[]{String.valueOf(sinceMs), MANUAL_TREE_URI, eventSlug}
            : new String[]{String.valueOf(sinceMs), MANUAL_TREE_URI};
        try (Cursor c = getReadableDatabase().rawQuery(sql, args)) {
            while (c.moveToNext()) {
                String state = c.getString(0);
                boolean exhausted = c.getInt(1) == 1;
                boolean recent = c.getInt(2) == 1;
                int n = c.getInt(3);
                if (STATE_PENDING.equals(state) || STATE_HASHED.equals(state)) out.pending += n;
                else if (STATE_UPLOADING.equals(state)) out.uploading += n;
                else if (STATE_UPLOADED.equals(state) && recent) out.uploaded += n;
                else if (STATE_DUPLICATE.equals(state) && recent) out.duplicates += n;
                else if (STATE_FAILED.equals(state)) {
                    // A failed row with attempts left is simply waiting for its retry.
                    if (!exhausted) out.pending += n;
                    else if (recent) out.failed += n;
                }
            }
        }
        return out;
    }

    // ── stats & maintenance ──

    /** Folder-sync rows in a state (manual uploads are reported separately, see {@link #manualCounts}). */
    public int countByState(String state, String eventSlug) {
        String sql = "SELECT COUNT(*) FROM " + TABLE + " WHERE state = ? AND tree_uri != ?";
        String[] args = eventSlug == null
            ? new String[]{state, MANUAL_TREE_URI}
            : new String[]{state, MANUAL_TREE_URI, eventSlug};
        if (eventSlug != null) sql += " AND event_slug = ?";
        try (Cursor c = getReadableDatabase().rawQuery(sql, args)) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    /** Quarantined files, for the "these were skipped" UI. */
    public List<Entry> failedEntries(String eventSlug, int limit) {
        // Folder rows only: a given-up manual row has already released its source, so it can't be
        // retried — those failures are reported through manualCounts().failed instead.
        if (eventSlug == null) {
            return query(
                "state = ? AND retries >= " + MAX_RETRIES + " AND tree_uri != ?",
                new String[]{STATE_FAILED, MANUAL_TREE_URI}, "updated_at DESC", limit
            );
        }
        return query(
            "state = ? AND retries >= " + MAX_RETRIES + " AND event_slug = ? AND tree_uri != ?",
            new String[]{STATE_FAILED, eventSlug, MANUAL_TREE_URI}, "updated_at DESC", limit
        );
    }

    /** Puts a quarantined file back in the queue (user-initiated retry). */
    public void resetRetries(long id) {
        ContentValues v = new ContentValues();
        v.put("retries", 0);
        v.putNull("error");
        v.putNull("last_attempt");
        Entry e = byId(id);
        // Failed rows come from the upload stage, so they are past the dedupe step (see markInterrupted).
        v.put("state", STATE_HASHED);
        // The retry reuses this photo id; a queued server cancel for it must not delete the row
        // the retry is about to upload.
        if (e != null && e.photoId != null) clearCancelForPhoto(e.photoId);
        update(id, v);
    }

    // ── pending server cancels ──

    /** Remembers that the server still has to be told to cancel this upload. Idempotent per photo id. */
    public void queueCancel(String eventSlug, String photoId, String uploadId, String fileType) {
        if (photoId == null) return;
        ContentValues v = new ContentValues();
        v.put("event_slug", eventSlug);
        v.put("photo_id", photoId);
        if (uploadId != null) v.put("upload_id", uploadId);
        else v.putNull("upload_id");
        if (fileType != null) v.put("file_type", fileType);
        else v.putNull("file_type");
        v.put("created_at", System.currentTimeMillis());
        getWritableDatabase().insertWithOnConflict(CANCEL_TABLE, null, v, SQLiteDatabase.CONFLICT_REPLACE);
    }

    /** One undelivered cancel. */
    public static class PendingCancel {
        public long id;
        public String eventSlug;
        public String photoId;
        public String uploadId;
        public String fileType;
        public long createdAt;
    }

    public List<PendingCancel> pendingCancels(int limit) {
        List<PendingCancel> out = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query(
                CANCEL_TABLE, null, null, null, null, null, "id ASC", String.valueOf(limit))) {
            while (c.moveToNext()) {
                PendingCancel p = new PendingCancel();
                p.id = c.getLong(c.getColumnIndexOrThrow("id"));
                p.eventSlug = c.getString(c.getColumnIndexOrThrow("event_slug"));
                p.photoId = c.getString(c.getColumnIndexOrThrow("photo_id"));
                p.uploadId = c.getString(c.getColumnIndexOrThrow("upload_id"));
                p.fileType = c.getString(c.getColumnIndexOrThrow("file_type"));
                p.createdAt = c.getLong(c.getColumnIndexOrThrow("created_at"));
                out.add(p);
            }
        }
        return out;
    }

    public void clearCancel(long id) {
        getWritableDatabase().delete(CANCEL_TABLE, "id = ?", new String[]{String.valueOf(id)});
    }

    private void clearCancelForPhoto(String photoId) {
        getWritableDatabase().delete(CANCEL_TABLE, "photo_id = ?", new String[]{photoId});
    }

    /**
     * Forgets sync history so the next run re-uploads everything. The escape
     * hatch behind the UI's "Forget sync history" action — the server-side
     * hash pre-check still suppresses genuine duplicates afterwards.
     */
    public int forget(String treeUri, String eventSlug) {
        // Manual uploads are never "folder history": forgetting must not drop
        // queued/in-flight user picks (or their resume state).
        if (treeUri != null) {
            if (MANUAL_TREE_URI.equals(treeUri)) return 0;
            return getWritableDatabase().delete(TABLE, "tree_uri = ?", new String[]{treeUri});
        }
        if (eventSlug != null) {
            return getWritableDatabase().delete(
                TABLE, "event_slug = ? AND tree_uri != ?", new String[]{eventSlug, MANUAL_TREE_URI}
            );
        }
        return 0;
    }

    /** Hashes of rows awaiting a server duplicate check, as a lookup batch. */
    public static List<String> hashesOf(Collection<Entry> entries) {
        List<String> out = new ArrayList<>(entries.size());
        for (Entry e : entries) {
            if (e.fileHash != null) out.add(e.fileHash.toLowerCase(Locale.US));
        }
        return out;
    }
}
