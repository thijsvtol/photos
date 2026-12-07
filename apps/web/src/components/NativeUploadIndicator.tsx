import React, { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { AlertCircle, CheckCircle, Loader2, X } from 'lucide-react';
import { useNativeUploadStatus } from '../hooks/useNativeUploadStatus';
import { isManualUploadActive } from '../services/nativeUploads';

/** How long the "done" state stays up when everything went fine. */
const DONE_AUTO_DISMISS_MS = 8000;

/**
 * Floating status pill for uploads handled by the Android app's native engine
 * (files picked or shared into the app). The persistent system notification
 * already shows progress while the app is closed; this is the in-app view of the
 * same thing. Renders nothing on the web, and nothing for a batch that finished
 * before this session — it only announces batches it watched run.
 */
const NativeUploadIndicator: React.FC = () => {
  const location = useLocation();
  const status = useNativeUploadStatus(null);
  const active = isManualUploadActive(status);

  const sawActiveRef = useRef(false);
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);

  if (active) sawActiveRef.current = true;
  const signature = `${status.total}/${status.uploaded}/${status.duplicates}/${status.failed}`;
  const hasFailures = status.failed > 0;
  const showDone = !active && sawActiveRef.current && status.total > 0 && signature !== dismissedSignature;

  useEffect(() => {
    if (!showDone || hasFailures) return;
    const timer = setTimeout(() => setDismissedSignature(signature), DONE_AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [showDone, hasFailures, signature]);

  // Same rule as GlobalUploadIndicator: stay clear of the fullscreen photo viewer.
  if (location.pathname.startsWith('/p/')) return null;
  if (!active && !showDone) return null;

  const settled = status.uploaded + status.duplicates + status.failed;
  const percent = status.total > 0 ? Math.round((settled / status.total) * 100) : 0;

  return (
    <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[60] w-[90%] max-w-sm pointer-events-auto">
      <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-lg border border-gray-200 dark:border-gray-700 overflow-hidden">
        <div className="px-4 py-3 flex items-center gap-3">
          {active ? (
            <Loader2 className="w-5 h-5 text-blue-600 dark:text-blue-400 animate-spin flex-shrink-0" />
          ) : hasFailures ? (
            <AlertCircle className="w-5 h-5 text-red-500 flex-shrink-0" />
          ) : (
            <CheckCircle className="w-5 h-5 text-green-500 flex-shrink-0" />
          )}
          <div className="flex-1 min-w-0">
            <p className="text-sm text-gray-900 dark:text-white font-medium truncate">
              {active
                ? `Uploading in the background · ${settled} of ${status.total}`
                : hasFailures
                ? `${status.uploaded} uploaded, ${status.failed} failed`
                : `${status.uploaded} upload${status.uploaded === 1 ? '' : 's'} complete`}
            </p>
            {active && status.currentName && (
              <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                {status.currentName}
                {typeof status.currentPercent === 'number' && status.currentPercent >= 0
                  ? ` · ${status.currentPercent}%`
                  : ''}
              </p>
            )}
            {!active && status.duplicates > 0 && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {status.duplicates} already in the album
              </p>
            )}
            {active && (
              <div className="w-full bg-gray-200 dark:bg-gray-600 rounded-full h-1.5 mt-1.5">
                <div
                  className="bg-blue-600 h-1.5 rounded-full transition-all duration-300"
                  style={{ width: `${percent}%` }}
                />
              </div>
            )}
          </div>
          {!active && (
            <button
              type="button"
              onClick={() => setDismissedSignature(signature)}
              className="flex-shrink-0 p-1.5 rounded-full hover:bg-gray-100 dark:hover:bg-gray-700 transition"
              title="Dismiss"
            >
              <X className="w-4 h-4 text-gray-500" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default NativeUploadIndicator;
