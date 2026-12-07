package nl.thijsvtol.photos.sync;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Maps a picked/shared file onto the `fileType` the API stores, mirroring what
 * apps/web/src/services/uploadManager.ts accepts so a file is supported (or
 * rejected) identically whichever path it takes:
 *
 *  - JPEG / PNG            → image/jpeg, image/png
 *  - MP4 / MOV             → video/mp4 (the single video type the Worker understands)
 *  - camera RAW extensions → raw/&lt;ext&gt; (identified by extension, MIME is unreliable)
 *
 * Anything else (HEIC, GIF, documents, …) is rejected, exactly as on the web.
 */
final class UploadTypes {

    /** Keep in sync with RAW_EXTENSIONS in apps/web/src/rawImageUtils.ts. */
    private static final Set<String> RAW_EXTENSIONS = new HashSet<>(Arrays.asList(
        "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "dng", "raf", "orf", "rw2",
        "pef", "ptx", "srw", "raw", "rwl", "erf", "kdc", "dcr", "mrw", "x3f", "3fr", "mef",
        "mos", "iiq"
    ));

    /** MIME types worth asking the document picker for; RAW is matched by extension on top of "*&#47;*". */
    static final String[] PICKER_MIME_TYPES = {"image/*", "video/*", "application/octet-stream"};

    private UploadTypes() {}

    static String extensionOf(String name) {
        if (name == null) return "";
        int idx = name.lastIndexOf('.');
        return idx >= 0 ? name.substring(idx + 1).toLowerCase(Locale.US) : "";
    }

    /** The API `fileType` for this file, or null if the type isn't supported. */
    static String classify(String name, String mime) {
        String ext = extensionOf(name);
        String type = mime != null ? mime.toLowerCase(Locale.US) : "";

        if (RAW_EXTENSIONS.contains(ext)) return "raw/" + ext;
        if (type.equals("video/mp4") || type.equals("video/quicktime")
            || ext.equals("mp4") || ext.equals("mov")) {
            return "video/mp4";
        }
        if (type.equals("image/jpeg") || type.equals("image/jpg")
            || ext.equals("jpg") || ext.equals("jpeg")) {
            return "image/jpeg";
        }
        if (type.equals("image/png") || ext.equals("png")) return "image/png";
        return null;
    }

    static boolean isRaw(String fileType) {
        return fileType != null && fileType.startsWith("raw/");
    }
}
