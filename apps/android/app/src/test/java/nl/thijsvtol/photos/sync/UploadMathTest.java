package nl.thijsvtol.photos.sync;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class UploadMathTest {

    private static final long MIB = 1024L * 1024L;

    @Test
    public void directPartsAreSixteenMibUntilTheFileIsHuge() {
        assertEquals(16 * MIB, PhotosApiClient.directPartSizeFor(1));
        assertEquals(16 * MIB, PhotosApiClient.directPartSizeFor(100L * 1024 * MIB));
    }

    @Test
    public void hugeFilesGrowPartsInWholeMibAndStayUnderNineThousandParts() {
        long size = 200L * 1024 * MIB; // 200 GiB
        long partSize = PhotosApiClient.directPartSizeFor(size);
        assertEquals(0, partSize % MIB);
        assertTrue(partSize > 16 * MIB);
        assertTrue((size + partSize - 1) / partSize <= 9000);
    }

    @Test
    public void proxyChunksKeepThe5MiBMinimumAndWorkerCap() {
        assertEquals(5 * MIB, PhotosApiClient.chunkSizeFor("image/jpeg", 50 * MIB));
        assertEquals(10 * MIB, PhotosApiClient.chunkSizeFor("video/mp4", 1024 * MIB));
        assertTrue(PhotosApiClient.chunkSizeFor("video/mp4", 5000L * 1024 * MIB) <= 64 * MIB);
    }

    @Test
    public void classifiesTypesLikeTheWebUploader() {
        assertEquals("image/jpeg", UploadTypes.classify("IMG_1.JPG", "image/jpeg"));
        assertEquals("image/png", UploadTypes.classify("a.png", null));
        assertEquals("video/mp4", UploadTypes.classify("clip.mov", "video/quicktime"));
        assertEquals("raw/cr2", UploadTypes.classify("IMG_1.CR2", "application/octet-stream"));
        assertEquals("raw/dng", UploadTypes.classify("x.dng", "image/x-adobe-dng"));
        assertNull(UploadTypes.classify("photo.heic", "image/heic"));
        assertNull(UploadTypes.classify("notes.pdf", "application/pdf"));
    }
}
