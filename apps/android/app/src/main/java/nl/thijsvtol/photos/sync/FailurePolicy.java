package nl.thijsvtol.photos.sync;

/** Which upload failures can never succeed on retry. Pure, so it is unit-testable off-device. */
final class FailurePolicy {

    private FailurePolicy() {}

    /**
     * A request the server rejects for good (see {@link PhotosApiClient.NonRetryableException}), or
     * a revoked/missing read permission on the source ({@link SecurityException} — a RuntimeException
     * that would otherwise escape OkHttp and the part tasks untyped). Looks through wrapper
     * exceptions, since part failures are re-thrown wrapped.
     */
    static boolean isPermanent(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof PhotosApiClient.NonRetryableException || t instanceof SecurityException) {
                return true;
            }
            if (t.getCause() == t) break;
        }
        return false;
    }

    /**
     * Whether the server's answer to POST .../cancel is final, i.e. retrying later can't change it:
     * success; "completed upload" (400 — the server refuses to cancel those, which is the right
     * outcome); unknown photo (404); and any other client error. Not final: auth (401 — the user
     * must sign in), timeout/throttling (408/429) and server errors (5xx); a network failure has no
     * status at all (pass -1).
     */
    static boolean isCancelSettled(int httpStatus) {
        if (httpStatus >= 200 && httpStatus < 300) return true;
        return httpStatus >= 400 && httpStatus < 500
            && httpStatus != 401 && httpStatus != 408 && httpStatus != 429;
    }

    /**
     * Whether the ledger row that owns a photo id is alive or finished, so a queued cancel for it
     * must be DROPPED rather than sent: a live row (queued, uploading, retryable) may be about to
     * reuse that server photo row, and an uploaded one is complete (the server would refuse anyway).
     * Only a row that is itself given up on (or gone) still leaves an orphan to clean up.
     */
    static boolean rowOwnsPhoto(String rowState, int retries, int maxRetries) {
        if (rowState == null) return false;
        switch (rowState) {
            case SyncLedger.STATE_PENDING:
            case SyncLedger.STATE_HASHED:
            case SyncLedger.STATE_UPLOADING:
            case SyncLedger.STATE_UPLOADED:
                return true;
            case SyncLedger.STATE_FAILED:
                return retries < maxRetries;
            default:
                return false;
        }
    }
}
