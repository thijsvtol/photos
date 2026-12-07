package nl.thijsvtol.photos.sync;

import android.content.Context;
import android.net.Uri;
import android.util.Log;

import java.io.File;

/**
 * Housekeeping for the SOURCE of a manual upload once the engine is done with
 * it (uploaded, deduped, or given up on):
 *
 *  - a file:// copy under cacheDir/shared (made by ShareHandlerPlugin so the
 *    shared content survives the sending app's grant) is deleted;
 *  - a content:// pick has its persisted read grant released. Android caps a
 *    process's persisted grants (and folder sync's tree grants live in the same
 *    pool), so a user who picks hundreds of files must not slowly evict them.
 *
 * Both are best-effort and silent.
 */
public final class ManualSource {

    private ManualSource() {}

    /** True for a file:// URI that points into the share cache. */
    public static boolean isCachedShare(Context context, String uriString) {
        if (uriString == null || !uriString.startsWith("file://")) return false;
        try {
            File shared = new File(context.getCacheDir(), "shared").getCanonicalFile();
            File file = new File(Uri.parse(uriString).getPath()).getCanonicalFile();
            return file.getPath().startsWith(shared.getPath() + File.separator);
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Releases a manual row's source once nothing else needs it. Skipped entirely while another
     * manual row (e.g. the same file queued for a second event) or a pending face job still uses
     * the same URI. Only a share-cache COPY is ever deleted; a picked content:// original is
     * never touched — its persisted read grant is released, nothing more.
     *
     * @param excludeId the finishing row, or -1 for a rejected candidate that has no row
     */
    public static void releaseIfUnused(Context context, SyncLedger ledger, String uriString, long excludeId) {
        if (uriString == null) return;
        try {
            if (ledger.isSourceInUse(uriString, excludeId)) return;
        } catch (Exception e) {
            // Can't tell: keeping a grant/cache copy a little longer is harmless, dropping a live one is not.
            return;
        }
        cleanup(context, uriString);
    }

    private static void cleanup(Context context, String uriString) {
        if (uriString == null) return;
        try {
            if (isCachedShare(context, uriString)) {
                File file = new File(Uri.parse(uriString).getPath());
                if (file.exists() && !file.delete()) {
                    Log.w(FolderSyncWorker.TAG, "could not delete cached share copy");
                }
            } else if (uriString.startsWith("content://")) {
                context.getContentResolver().releasePersistableUriPermission(
                    Uri.parse(uriString), android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
                );
            }
        } catch (Exception e) {
            // Already released / never persisted / provider gone — nothing to do.
        }
    }
}
