package nl.thijsvtol.photos.sync;

import android.content.ContentResolver;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import androidx.annotation.NonNull;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.BufferedSink;

/**
 * Native client for the photo upload API, mirroring apps/web/src/api.ts.
 *
 * Two ways to move a multipart part, chosen per upload by the server:
 *
 *  - DIRECT: when POST /uploads/start answers {@code directUpload: true} the
 *    part is PUT straight to a presigned R2 URL (no Worker hop, no 128MB
 *    Worker buffer, so parts are 16MiB). The URL is the credential, so those
 *    requests carry NO Authorization / X-Admin-Access header — adding one
 *    would break the signature.
 *  - PROXY: otherwise (or when the presign endpoint answers 501) parts go
 *    through the Worker's PUT /uploads/:photoId/parts/:n at the 5MB/10MB…64MB
 *    sizes of {@link #chunkSizeFor}, exactly as before.
 *
 * Either way a part's bytes are streamed off the content:// URI into the
 * socket by {@link ContentUriPartBody}, so a 4GB video costs a few 64KB
 * buffers rather than 4GB of heap, however many parts are in flight.
 */
public class PhotosApiClient {

    /** Proxy chunk sizes match apps/web/src/services/uploadManager.ts. */
    public static final int CHUNK_SIZE = 5 * 1024 * 1024;
    public static final int VIDEO_CHUNK_SIZE = 10 * 1024 * 1024;
    /** R2 caps a multipart object at 10,000 parts; stay well clear for huge videos. */
    private static final int VIDEO_CHUNK_TARGET_MAX_PARTS = 2000;
    /** Well under a Cloudflare Worker's ~128MB memory limit (it buffers each part). */
    private static final int VIDEO_CHUNK_MAX_SIZE = 64 * 1024 * 1024;

    private static final long MIB = 1024L * 1024L;
    /** Part size for direct-to-R2 uploads (every part but the last must be equal and >= 5MiB). */
    public static final long DIRECT_PART_SIZE = 16 * MIB;
    private static final long DIRECT_MAX_PARTS = 9000;

    /** How many parts of one file are uploaded at once. */
    public static final int PART_CONCURRENCY = 4;

    /** Presigned URLs requested from /start for the first parts; later ones are fetched lazily. */
    public static final int INITIAL_PRESIGN_PARTS = 8;
    private static final int PRESIGN_BATCH = 8;

    private static final int MAX_ATTEMPTS = 4;
    private static final long RETRY_BASE_DELAY_MS = 1000L;

    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private static final MediaType OCTET_STREAM = MediaType.get("application/octet-stream");
    private static final MediaType JPEG = MediaType.get("image/jpeg");

    private final OkHttpClient http;
    private final ContentResolver resolver;
    private final String baseUrl;
    private final String authToken;
    private volatile boolean cancelled = false;

    /** Thrown when the API rejects our bearer token — the user must sign in again. */
    public static class AuthExpiredException extends IOException {
        public AuthExpiredException(String message) {
            super(message);
        }
    }

    /**
     * Thrown for responses that will never succeed on retry (bad request,
     * forbidden, expired upload session, payload too large). Mirrors
     * NON_RETRYABLE_STATUS_CODES in apps/web/src/services/uploadManager.ts, so
     * the worker doesn't burn the user's data plan retrying the inevitable.
     */
    public static class NonRetryableException extends IOException {
        public NonRetryableException(String message) {
            super(message);
        }
    }

    /** A direct PUT answered 403: normally an expired presigned URL. Internal signal only. */
    private static class UrlRejectedException extends IOException {
        UrlRejectedException(String message) {
            super(message);
        }
    }

    public PhotosApiClient(ContentResolver resolver, String baseUrl, String authToken) {
        this.resolver = resolver;
        this.baseUrl = stripTrailingSlash(baseUrl);
        this.authToken = authToken;
        this.http = new OkHttpClient.Builder()
            .connectTimeout(30, TimeUnit.SECONDS)
            // Generous per-request timeouts, matching CHUNK_UPLOAD_TIMEOUT_MS in
            // api.ts: long enough for a part on a slow connection, short
            // enough that a dead connection is detected in bounded time rather
            // than hanging the whole run.
            .writeTimeout(120, TimeUnit.SECONDS)
            .readTimeout(120, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build();
    }

    private static String stripTrailingSlash(String url) {
        if (url == null) return null;
        return url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
    }

    /** Proxy (Worker-buffered) chunk size. */
    public static int chunkSizeFor(String mimeType, long fileSize) {
        if (!SafScanner.isVideo(mimeType)) return CHUNK_SIZE;
        long sizeAtBaseChunking = (long) VIDEO_CHUNK_SIZE * VIDEO_CHUNK_TARGET_MAX_PARTS;
        if (fileSize <= sizeAtBaseChunking) return VIDEO_CHUNK_SIZE;
        long scaled = (fileSize + VIDEO_CHUNK_TARGET_MAX_PARTS - 1) / VIDEO_CHUNK_TARGET_MAX_PARTS;
        return (int) Math.min(scaled, VIDEO_CHUNK_MAX_SIZE);
    }

    /** Direct-to-R2 part size: 16MiB, grown in whole MiB so a huge file stays under 9000 parts. */
    public static long directPartSizeFor(long fileSize) {
        if ((fileSize + DIRECT_PART_SIZE - 1) / DIRECT_PART_SIZE <= DIRECT_MAX_PARTS) return DIRECT_PART_SIZE;
        long perPart = (fileSize + DIRECT_MAX_PARTS - 1) / DIRECT_MAX_PARTS;
        return (perPart + MIB - 1) / MIB * MIB;
    }

    /** Aborts every in-flight request and makes retry loops give up. Called when the run is stopped. */
    public void cancelAll() {
        cancelled = true;
        http.dispatcher().cancelAll();
    }

    private void throwIfCancelled() throws IOException {
        if (cancelled) throw new InterruptedIOException("Upload cancelled");
    }

    private Request.Builder request(String path) {
        return new Request.Builder()
            .url(baseUrl + path)
            .header("Authorization", "Bearer " + authToken)
            // Mirrors getAdminHeaders() in api.ts — the worker's admin router
            // requires this on admin-scoped routes.
            .header("X-Admin-Access", "1");
    }

    private String uploadsPath(String eventSlug) {
        return "/admin/events/" + Uri.encode(eventSlug) + "/uploads";
    }

    /** Status + body of a completed call, whatever the status. */
    private static class Result {
        final int code;
        final String body;

        Result(int code, String body) {
            this.code = code;
            this.body = body;
        }

        boolean ok() {
            return code >= 200 && code < 300;
        }
    }

    private Result call(Request req) throws IOException {
        try (Response res = http.newCall(req).execute()) {
            ResponseBody body = res.body();
            return new Result(res.code(), body != null ? body.string() : "");
        }
    }

    /** Executes an API request, mapping error statuses onto the exception types above. */
    private String execute(Request req) throws IOException {
        Result r = call(req);
        if (r.ok()) return r.body;
        throw errorFor(r);
    }

    private static IOException errorFor(Result r) {
        String message = "HTTP " + r.code + (r.body.isEmpty() ? "" : ": " + truncate(r.body));
        if (r.code == 401) return new AuthExpiredException(message);
        if (r.code == 400 || r.code == 403 || r.code == 404 || r.code == 413 || r.code == 422) {
            return new NonRetryableException(message);
        }
        return new IOException(message);
    }

    private static String truncate(String s) {
        return s.length() <= 300 ? s : s.substring(0, 300) + "…";
    }

    private interface IoCall<T> {
        T run() throws IOException;
    }

    /**
     * Runs {@code op} with exponential backoff for transient failures
     * (IOException, 5xx, 429). Auth expiry, non-retryable statuses and
     * cancellation are rethrown immediately.
     */
    private <T> T retrying(IoCall<T> op) throws IOException {
        IOException last = null;
        for (int attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            throwIfCancelled();
            try {
                return op.run();
            } catch (AuthExpiredException | NonRetryableException e) {
                throw e;
            } catch (IOException e) {
                if (cancelled) throw e;
                last = e;
                if (attempt < MAX_ATTEMPTS - 1) backoff(attempt);
            }
        }
        throw last != null ? last : new IOException("Request failed");
    }

    private void backoff(int attempt) throws IOException {
        long remaining = RETRY_BASE_DELAY_MS * (1L << attempt) + ThreadLocalRandom.current().nextLong(250);
        try {
            // Sliced so a stop (cancelAll) is noticed within a quarter second.
            while (remaining > 0) {
                throwIfCancelled();
                long slice = Math.min(remaining, 250L);
                Thread.sleep(slice);
                remaining -= slice;
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new InterruptedIOException("Upload cancelled");
        }
    }

    // ── duplicate pre-check ──

    /**
     * Asks the server which of these content hashes it already has a
     * fully-uploaded photo for in this event.
     *
     * This is what lets folder sync survive a reinstall or cleared app data:
     * the local ledger is the fast path, this is the authoritative fallback.
     * Best-effort by design — if the check fails we upload and let the
     * existing duplicate tooling sort it out, rather than blocking sync.
     */
    public List<String> checkHashes(String eventSlug, List<String> hashes) throws IOException {
        List<String> existing = new ArrayList<>();
        if (hashes.isEmpty()) return existing;

        JSONArray arr = new JSONArray();
        for (String h : hashes) arr.put(h);
        JSONObject payload = new JSONObject();
        try {
            payload.put("hashes", arr);
        } catch (Exception e) {
            return existing;
        }

        String response = execute(
            request(uploadsPath(eventSlug) + "/check-hashes")
                .post(RequestBody.create(payload.toString(), JSON))
                .build()
        );

        try {
            JSONArray found = new JSONObject(response).optJSONArray("existing");
            if (found != null) {
                for (int i = 0; i < found.length(); i++) existing.add(found.getString(i));
            }
        } catch (Exception e) {
            // Malformed response — treat as "nothing known", i.e. upload.
        }
        return existing;
    }

    // ── multipart upload ──

    /** Outcome of POST /uploads/start. */
    public static class StartResult {
        public final String uploadId;
        /** The server will accept presigned direct-to-R2 part PUTs for this upload. */
        public final boolean directUpload;
        /** Presigned URLs for the first parts (empty unless directUpload). */
        public final Map<Integer, String> urls;

        StartResult(String uploadId, boolean directUpload, Map<Integer, String> urls) {
            this.uploadId = uploadId;
            this.directUpload = directUpload;
            this.urls = urls;
        }
    }

    /**
     * Starts a multipart upload and creates/refreshes the photo row.
     *
     * @param metadata     EXIF fields from {@link MediaProbe#readMetadata}, merged
     *                     into the request body so natively-uploaded photos carry
     *                     the same metadata as web-uploaded ones.
     * @param presignParts when &gt; 0, also asks for presigned URLs for parts
     *                     1..N (honoured only if the server has direct upload).
     */
    public StartResult startUpload(
        String eventSlug,
        String photoId,
        String filename,
        String fileType,
        String fileHash,
        String blurPlaceholder,
        JSONObject metadata,
        int presignParts
    ) throws IOException {
        final JSONObject body = new JSONObject();
        try {
            if (metadata != null) {
                Iterator<String> keys = metadata.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    body.put(key, metadata.get(key));
                }
            }
            body.put("photoId", photoId);
            body.put("filename", filename);
            body.put("isPreview", false);
            if (fileType != null) body.put("fileType", fileType);
            if (fileHash != null) body.put("fileHash", fileHash);
            if (blurPlaceholder != null) body.put("blurPlaceholder", blurPlaceholder);
            if (presignParts > 0) body.put("presignParts", Math.min(presignParts, 100));
        } catch (Exception e) {
            throw new IOException("Failed to build start-upload body", e);
        }

        String response = retrying(() -> execute(
            request(uploadsPath(eventSlug) + "/start")
                .post(RequestBody.create(body.toString(), JSON))
                .build()
        ));

        try {
            JSONObject json = new JSONObject(response);
            boolean direct = json.optBoolean("directUpload", false);
            return new StartResult(
                json.getString("uploadId"), direct, direct ? parseUrls(json.optJSONObject("urls")) : new HashMap<>()
            );
        } catch (Exception e) {
            throw new IOException("start-upload response had no uploadId", e);
        }
    }

    private static Map<Integer, String> parseUrls(JSONObject urls) {
        Map<Integer, String> out = new HashMap<>();
        if (urls == null) return out;
        Iterator<String> keys = urls.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            try {
                out.put(Integer.parseInt(key), urls.getString(key));
            } catch (Exception ignored) {
                // A malformed entry just means that part is presigned again on demand.
            }
        }
        return out;
    }

    /**
     * Presigned PUT URLs for these parts of an in-progress upload.
     *
     * @return null when the server has no direct upload (501) — use the proxy route.
     */
    private Map<Integer, String> presign(
        String eventSlug, String photoId, String uploadId, String fileType, List<Integer> partNumbers
    ) throws IOException {
        JSONObject body = new JSONObject();
        try {
            body.put("uploadId", uploadId);
            body.put("partNumbers", new JSONArray(partNumbers));
            body.put("fileType", fileType != null ? fileType : "image/jpeg");
            body.put("isPreview", false);
        } catch (Exception e) {
            throw new IOException("Failed to build presign body", e);
        }

        Result r = call(
            request(uploadsPath(eventSlug) + "/" + Uri.encode(photoId) + "/presign")
                .post(RequestBody.create(body.toString(), JSON))
                .build()
        );
        if (r.code == 501) return null;
        if (!r.ok()) throw errorFor(r);
        try {
            return parseUrls(new JSONObject(r.body).getJSONObject("urls"));
        } catch (Exception e) {
            throw new IOException("presign response had no urls", e);
        }
    }

    /** Receives the number of body bytes written to the socket (negative to roll back a failed attempt). */
    public interface BytesListener {
        void onBytes(long delta);
    }

    /**
     * Uploads the parts of ONE file. Thread-safe: the worker calls
     * {@link #upload} from several threads at once, one per part in flight, so
     * everything shared (the URL cache, the direct/proxy mode) is concurrent-safe.
     * Each call opens its own stream on the content URI.
     */
    public class PartUploader {
        private final String eventSlug;
        private final String photoId;
        private final String uploadId;
        private final String fileType;
        private final String contentUri;
        private final int partCount;
        private final Map<Integer, String> urls = new ConcurrentHashMap<>();
        private volatile boolean direct;

        PartUploader(
            String eventSlug, String photoId, String uploadId, String fileType,
            String contentUri, int partCount, boolean direct, Map<Integer, String> initialUrls
        ) {
            this.eventSlug = eventSlug;
            this.photoId = photoId;
            this.uploadId = uploadId;
            this.fileType = fileType;
            this.contentUri = contentUri;
            this.partCount = partCount;
            this.direct = direct;
            if (initialUrls != null) urls.putAll(initialUrls);
        }

        /** Uploads one part with per-part retry/backoff. Returns the completed part. */
        public Part upload(int partNumber, long offset, long length, BytesListener listener) throws IOException {
            IOException last = null;
            boolean refreshedUrl = false;
            for (int attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
                throwIfCancelled();
                final long[] sent = {0};
                BytesListener counting = delta -> {
                    sent[0] += delta;
                    if (listener != null) listener.onBytes(delta);
                };
                try {
                    String etag;
                    if (direct) {
                        try {
                            etag = putDirect(partNumber, offset, length, counting, refreshedUrl);
                        } catch (UrlRejectedException e) {
                            if (listener != null) listener.onBytes(-sent[0]);
                            sent[0] = 0;
                            if (!refreshedUrl) {
                                // 403 is usually an expired URL: presign again and retry at once,
                                // without spending one of the transient-failure attempts.
                                refreshedUrl = true;
                                attempt--;
                                continue;
                            }
                            // Still rejected with a fresh URL: this part goes via the Worker instead.
                            etag = putProxy(partNumber, offset, length, counting);
                        }
                    } else {
                        etag = putProxy(partNumber, offset, length, counting);
                    }
                    return new Part(partNumber, etag);
                } catch (AuthExpiredException | NonRetryableException e) {
                    throw e;
                } catch (IOException e) {
                    if (listener != null) listener.onBytes(-sent[0]);
                    if (cancelled) throw e;
                    last = e;
                    if (attempt < MAX_ATTEMPTS - 1) backoff(attempt);
                }
            }
            throw last != null ? last : new IOException("Part " + partNumber + " failed");
        }

        private String putDirect(
            int partNumber, long offset, long length, BytesListener listener, boolean forceFresh
        ) throws IOException {
            String url = urlFor(partNumber, forceFresh);
            if (url == null) {
                // Server can't presign (501): proxy for the rest of this file.
                return putProxy(partNumber, offset, length, listener);
            }

            // Deliberately no Authorization / X-Admin-Access: the signature is in the URL.
            Request req = new Request.Builder()
                .url(url)
                .put(new ContentUriPartBody(resolver, contentUri, offset, length, listener))
                .build();

            try (Response res = http.newCall(req).execute()) {
                int code = res.code();
                if (res.isSuccessful()) {
                    String etag = res.header("ETag");
                    if (etag == null || etag.isEmpty()) throw new IOException("direct part response had no ETag");
                    return etag;
                }
                ResponseBody body = res.body();
                String text = body != null ? truncate(body.string()) : "";
                String message = "R2 HTTP " + code + (text.isEmpty() ? "" : ": " + text);
                if (code == 403) {
                    urls.remove(partNumber);
                    throw new UrlRejectedException(message);
                }
                // 408/429/5xx are transient; any other 4xx (e.g. NoSuchUpload) never will be.
                if (code >= 400 && code < 500 && code != 408 && code != 429) {
                    throw new NonRetryableException(message);
                }
                throw new IOException(message);
            }
        }

        /** The presigned URL for a part, fetching a small batch when it isn't cached (or is stale). */
        private synchronized String urlFor(int partNumber, boolean forceFresh) throws IOException {
            if (!forceFresh) {
                String cached = urls.get(partNumber);
                if (cached != null) return cached;
            }
            List<Integer> batch = new ArrayList<>();
            batch.add(partNumber);
            if (!forceFresh) {
                for (int n = partNumber + 1; n <= partCount && batch.size() < PRESIGN_BATCH; n++) {
                    if (!urls.containsKey(n)) batch.add(n);
                }
            }
            Map<Integer, String> fresh = presign(eventSlug, photoId, uploadId, fileType, batch);
            if (fresh == null) {
                direct = false;
                return null;
            }
            urls.putAll(fresh);
            return urls.get(partNumber);
        }

        private String putProxy(int partNumber, long offset, long length, BytesListener listener) throws IOException {
            String path = uploadsPath(eventSlug) + "/" + Uri.encode(photoId) + "/parts/" + partNumber;
            String response = execute(
                request(path)
                    .put(new ContentUriPartBody(resolver, contentUri, offset, length, listener))
                    .header("X-Upload-Id", uploadId)
                    .header("X-File-Type", fileType != null ? fileType : "image/jpeg")
                    .build()
            );
            try {
                return new JSONObject(response).getString("etag");
            } catch (Exception e) {
                throw new IOException("part response had no etag", e);
            }
        }
    }

    /**
     * @param direct      whether to try presigned direct PUTs; flips to false for the
     *                    rest of the file if the server says 501. Pass the
     *                    {@code directUpload} of /start, or true when resuming (the
     *                    first part then discovers the answer).
     * @param initialUrls URLs already handed out by /start (may be empty).
     */
    public PartUploader partUploader(
        String eventSlug, String photoId, String uploadId, String fileType,
        String contentUri, int partCount, boolean direct, Map<Integer, String> initialUrls
    ) {
        return new PartUploader(eventSlug, photoId, uploadId, fileType, contentUri, partCount, direct, initialUrls);
    }

    /**
     * Stores the downscaled JPEG preview in one request (PUT .../preview),
     * replacing the start/part/complete round trips the old path spent on a few
     * hundred KB. Idempotent server-side, so retries are harmless.
     */
    public void uploadPreview(String eventSlug, String photoId, byte[] jpeg) throws IOException {
        retrying(() -> {
            execute(
                request(uploadsPath(eventSlug) + "/" + Uri.encode(photoId) + "/preview")
                    .put(RequestBody.create(jpeg, JPEG))
                    .build()
            );
            return Boolean.TRUE;
        });
    }

    /** @param parts must be ordered by part number — R2 rejects out-of-order parts. */
    public void completeUpload(
        String eventSlug,
        String photoId,
        String uploadId,
        List<Part> parts,
        String fileHash
    ) throws IOException {
        final String payload;
        try {
            JSONArray arr = new JSONArray();
            for (Part p : parts) {
                JSONObject o = new JSONObject();
                o.put("partNumber", p.partNumber);
                o.put("etag", p.etag);
                arr.put(o);
            }
            JSONObject body = new JSONObject();
            body.put("uploadId", uploadId);
            body.put("parts", arr);
            if (fileHash != null) body.put("fileHash", fileHash);
            payload = body.toString();
        } catch (Exception e) {
            throw new IOException("Failed to build complete-upload body", e);
        }

        String path = uploadsPath(eventSlug) + "/" + Uri.encode(photoId) + "/complete";
        // Retrying /complete is safe: the server guards the state flip with
        // "AND upload_complete = 0", so a repeat after a lost response is harmless.
        retrying(() -> execute(request(path).post(RequestBody.create(payload, JSON)).build()));
    }

    /**
     * Tells the server to abort an orphaned multipart upload and delete its incomplete photo row
     * (it refuses to touch a completed one). Short timeout: callers run this while other work waits.
     *
     * @return true if the server gave a final answer (see {@link FailurePolicy#isCancelSettled}),
     *         false if it couldn't be reached or answered transiently — the caller should queue a retry.
     */
    public boolean cancelUpload(String eventSlug, String photoId, String uploadId, String fileType) {
        try {
            JSONObject body = new JSONObject();
            if (uploadId != null) body.put("uploadId", uploadId);
            if (fileType != null) body.put("fileType", fileType);
            Request req = request(uploadsPath(eventSlug) + "/" + Uri.encode(photoId) + "/cancel")
                .post(RequestBody.create(body.toString(), JSON))
                .build();
            OkHttpClient quick = http.newBuilder().callTimeout(10, TimeUnit.SECONDS).build();
            try (Response res = quick.newCall(req).execute()) {
                return FailurePolicy.isCancelSettled(res.code());
            }
        } catch (Exception e) {
            return false;
        }
    }

    /** One completed multipart part. */
    public static class Part {
        public final int partNumber;
        public final String etag;

        public Part(int partNumber, String etag) {
            this.partNumber = partNumber;
            this.etag = etag;
        }
    }

    /**
     * Streams a byte range of a content:// document as a request body.
     *
     * The whole point of the native engine: bytes go straight from the
     * MediaStore/SAF provider into the socket. Nothing buffers the file, so
     * memory use is flat regardless of file size or how many parts are in flight.
     *
     * Every {@link #writeTo} opens its OWN stream (parts upload concurrently,
     * and OkHttp may call writeTo again on a connection retry), positioned
     * with an lseek on the file descriptor. Providers that hand back a pipe
     * (not seekable) fall back to reading and discarding up to the offset.
     */
    private static class ContentUriPartBody extends RequestBody {
        private static final int BUFFER_SIZE = 64 * 1024;

        private final ContentResolver resolver;
        private final String uri;
        private final long offset;
        private final long length;
        private final BytesListener listener;

        ContentUriPartBody(ContentResolver resolver, String uri, long offset, long length, BytesListener listener) {
            this.resolver = resolver;
            this.uri = uri;
            this.offset = offset;
            this.length = length;
            this.listener = listener;
        }

        @Override
        public MediaType contentType() {
            return OCTET_STREAM;
        }

        @Override
        public long contentLength() {
            return length;
        }

        private InputStream openAtOffset() throws IOException {
            try {
                return openAtOffsetUnchecked();
            } catch (SecurityException e) {
                // A revoked grant never heals on retry (and is a RuntimeException OkHttp wouldn't type).
                throw new NonRetryableException("Permission to read the file was revoked");
            }
        }

        private InputStream openAtOffsetUnchecked() throws IOException {
            Uri parsed = Uri.parse(uri);
            try {
                ParcelFileDescriptor pfd = resolver.openFileDescriptor(parsed, "r");
                if (pfd != null) {
                    FileInputStream fis = new ParcelFileDescriptor.AutoCloseInputStream(pfd);
                    try {
                        fis.getChannel().position(offset);
                        return fis;
                    } catch (IOException notSeekable) {
                        fis.close();
                    }
                }
            } catch (Exception ignored) {
                // Fall through to the plain stream below, which reports a real error if it can't open.
            }

            InputStream in = resolver.openInputStream(parsed);
            if (in == null) throw new IOException("Could not open " + uri);
            long toSkip = offset;
            while (toSkip > 0) {
                long skipped = in.skip(toSkip);
                if (skipped <= 0) {
                    // skip() can legitimately return 0; fall back to reading.
                    if (in.read() == -1) {
                        in.close();
                        throw new IOException("Unexpected end of file while seeking");
                    }
                    toSkip--;
                } else {
                    toSkip -= skipped;
                }
            }
            return in;
        }

        @Override
        public void writeTo(@NonNull BufferedSink sink) throws IOException {
            try (InputStream in = openAtOffset()) {
                byte[] buffer = new byte[BUFFER_SIZE];
                long remaining = length;
                while (remaining > 0) {
                    int read = in.read(buffer, 0, (int) Math.min(buffer.length, remaining));
                    if (read == -1) break;
                    sink.write(buffer, 0, read);
                    remaining -= read;
                    if (listener != null) listener.onBytes(read);
                }
                if (remaining > 0) {
                    // The file shrank or was replaced mid-upload. Fail loudly
                    // rather than silently uploading a truncated part.
                    throw new IOException("File ended " + remaining + " bytes early — was it modified during upload?");
                }
            }
        }
    }
}
