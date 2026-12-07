package nl.thijsvtol.photos.sync;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import androidx.work.ExistingWorkPolicy;

import java.io.IOException;

import org.junit.Test;

public class UploadPolicyTest {

    @Test
    public void securityExceptionsAndNonRetryableStatusesAreSwallowedAsPermanent() {
        assertTrue(FailurePolicy.isPermanent(new SecurityException("grant revoked")));
        assertTrue(FailurePolicy.isPermanent(new PhotosApiClient.NonRetryableException("HTTP 400")));
        // Part failures are re-thrown wrapped.
        assertTrue(FailurePolicy.isPermanent(new IOException("Part upload failed", new SecurityException("x"))));
        assertFalse(FailurePolicy.isPermanent(new IOException("HTTP 503")));
        assertFalse(FailurePolicy.isPermanent(null));
    }

    @Test
    public void cancelIsSettledOnlyByAFinalServerAnswer() {
        assertTrue(FailurePolicy.isCancelSettled(200));
        assertTrue(FailurePolicy.isCancelSettled(400)); // "Cannot cancel a completed upload"
        assertTrue(FailurePolicy.isCancelSettled(404));
        assertTrue(FailurePolicy.isCancelSettled(403));
        assertFalse(FailurePolicy.isCancelSettled(-1)); // unreachable
        assertFalse(FailurePolicy.isCancelSettled(401)); // user must sign in again
        assertFalse(FailurePolicy.isCancelSettled(408));
        assertFalse(FailurePolicy.isCancelSettled(429));
        assertFalse(FailurePolicy.isCancelSettled(500));
        assertFalse(FailurePolicy.isCancelSettled(503));
    }

    @Test
    public void queuedCancelsAreDroppedForRowsThatAreLiveOrComplete() {
        int max = SyncLedger.MAX_RETRIES;
        assertTrue(FailurePolicy.rowOwnsPhoto(SyncLedger.STATE_UPLOADED, 0, max));
        assertTrue(FailurePolicy.rowOwnsPhoto(SyncLedger.STATE_UPLOADING, 0, max));
        assertTrue(FailurePolicy.rowOwnsPhoto(SyncLedger.STATE_HASHED, 0, max));
        assertTrue(FailurePolicy.rowOwnsPhoto(SyncLedger.STATE_PENDING, 0, max));
        assertTrue(FailurePolicy.rowOwnsPhoto(SyncLedger.STATE_FAILED, max - 1, max)); // will retry
        assertFalse(FailurePolicy.rowOwnsPhoto(SyncLedger.STATE_FAILED, max, max)); // given up
        assertFalse(FailurePolicy.rowOwnsPhoto(SyncLedger.STATE_DUPLICATE, 0, max));
        assertFalse(FailurePolicy.rowOwnsPhoto(null, 0, max)); // row gone
    }

    @Test
    public void replacingRequestsNeverDowngradeAManualRun() {
        // App open (non-user-initiated REPLACE) while manual uploads are pending.
        SyncScheduler.RunPlan appOpen =
            SyncScheduler.RunPlan.resolve(false, false, 0, true, ExistingWorkPolicy.REPLACE);
        assertTrue(appOpen.userInitiated);
        assertTrue(appOpen.expedited);
        assertTrue(appOpen.noConstraints);
        assertEquals(0, appOpen.delaySeconds);
    }

    @Test
    public void withoutManualWorkNothingIsPromoted() {
        SyncScheduler.RunPlan appOpen =
            SyncScheduler.RunPlan.resolve(false, false, 0, false, ExistingWorkPolicy.REPLACE);
        assertFalse(appOpen.userInitiated);
        assertFalse(appOpen.expedited);
        assertFalse(appOpen.noConstraints);
    }

    @Test
    public void continuationsKeepTheirDelayAndFlags() {
        SyncScheduler.RunPlan retry =
            SyncScheduler.RunPlan.resolve(true, false, 60, true, ExistingWorkPolicy.APPEND_OR_REPLACE);
        assertTrue(retry.userInitiated);
        assertFalse(retry.expedited);
        assertEquals(60, retry.delaySeconds);
        assertTrue(retry.noConstraints);

        SyncScheduler.RunPlan folderBacklog =
            SyncScheduler.RunPlan.resolve(false, false, 0, false, ExistingWorkPolicy.APPEND_OR_REPLACE);
        assertFalse(folderBacklog.userInitiated);
    }
}
