import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Upload, CheckCircle, AlertCircle, Loader2 } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import AlbumPicker from '../components/AlbumPicker';
import { enqueueSharedFiles, isNativeUploadAvailable } from '../services/nativeUploads';

interface SharedFile {
  name: string;
  path: string;
  uri: string;
  mimeType: string;
  size: number;
}

interface LocationState {
  sharedFiles: SharedFile[];
}

/**
 * ShareUpload page handles photos/videos shared from other apps.
 * Flow:
 * 1. Check authentication (redirect to OAuth if not logged in)
 * 2. Show album picker
 * 3. Hand the shared files (already copied into the app's cache by
 *    ShareHandlerPlugin) to the native upload engine by URI. The engine reads,
 *    hashes, previews and uploads them straight from disk in a background job
 *    and deletes the cached copies afterwards — nothing is read into the WebView.
 * 4. Show success confirmation
 */
export default function ShareUpload() {
  const { user, loading: authLoading, login } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as LocationState;
  
  const [sharedFiles, setSharedFiles] = useState<SharedFile[]>([]);
  const [showAlbumPicker, setShowAlbumPicker] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<'idle' | 'processing' | 'uploading' | 'success' | 'error'>('idle');
  const [statusMessage, setStatusMessage] = useState<string>('');

  // Load shared files from state or sessionStorage
  useEffect(() => {
    console.log('[ShareUpload] Component mounted');
    console.log('[ShareUpload] location.state:', state);
    
    // Try to get shared files from location state first
    let files = state?.sharedFiles;
    
    // If not in state, check sessionStorage
    if (!files || files.length === 0) {
      console.log('[ShareUpload] No files in state, checking sessionStorage');
      const pendingShare = sessionStorage.getItem('pendingShare');
      if (pendingShare) {
        try {
          files = JSON.parse(pendingShare);
          console.log('[ShareUpload] Loaded', files.length, 'files from sessionStorage');
        } catch (error) {
          console.error('[ShareUpload] Failed to parse sessionStorage:', error);
        }
      }
    }

    // If we have files, store them and clear sessionStorage
    if (files && files.length > 0) {
      setSharedFiles(files);
      sessionStorage.removeItem('pendingShare');
      console.log('[ShareUpload] Set', files.length, 'shared files');
    } else {
      console.log('[ShareUpload] No files found, redirecting to home');
      navigate('/', { replace: true });
    }
  }, []);

  // Handle authentication and show album picker
  useEffect(() => {
    // Wait for files to be loaded
    if (sharedFiles.length === 0) {
      return;
    }

    // Wait for auth context to load
    if (authLoading) {
      console.log('[ShareUpload] Waiting for auth to load...');
      return;
    }

    // If not authenticated, redirect to OAuth
    if (!user) {
      console.log('[ShareUpload] Not authenticated, starting auth flow');
      handleLogin();
      return;
    }

    // Show album picker once authenticated
    console.log('[ShareUpload] User authenticated, showing album picker');
    setShowAlbumPicker(true);
  }, [user, authLoading, sharedFiles]);

  const handleLogin = async () => {
    try {
      // Use the login function from AuthContext which handles redirect properly
      login();
    } catch (error) {
      console.error('Failed to start auth flow:', error);
      setUploadStatus('error');
      setStatusMessage('Authentication failed. Please try again.');
    }
  };

  const handleAlbumSelected = async (albumSlug: string) => {
    setShowAlbumPicker(false);
    setUploadStatus('processing');
    setStatusMessage('Preparing files...');
    
    await queueSharedFiles(albumSlug);
  };

  const queueSharedFiles = async (albumSlug: string) => {
    try {
      const files = sharedFiles;
      console.log('[ShareUpload] Queueing', files.length, 'files for album:', albumSlug);

      // Shared files only ever arrive through the Android share sheet, where the
      // native engine is the upload path.
      if (!isNativeUploadAvailable()) {
        throw new Error('Sharing files into the app is only supported on Android.');
      }

      const result = await enqueueSharedFiles(
        albumSlug,
        files.map((file) => ({ uri: file.uri, name: file.name, mimeType: file.mimeType, size: file.size })),
      );

      if (result.enqueued === 0 && result.skipped === 0) {
        const reason = result.rejected[0]?.reason ?? 'None of the shared files could be uploaded.';
        throw new Error(
          result.rejected.length > 1 ? `${result.rejected.length} files were skipped. ${reason}` : reason,
        );
      }

      const queued = result.enqueued + result.skipped;
      const skippedNote = result.rejected.length > 0
        ? ` ${result.rejected.length} unsupported file${result.rejected.length > 1 ? 's were' : ' was'} skipped.`
        : '';

      console.log('[ShareUpload] Files queued natively:', result);
      setUploadStatus('uploading');
      setStatusMessage(`Uploading ${queued} file${queued > 1 ? 's' : ''}...`);

      // Show success after a brief delay
      setTimeout(() => {
        setUploadStatus('success');
        setStatusMessage(
          `Successfully queued ${queued} file${queued > 1 ? 's' : ''} for upload. You can close this app now.${skippedNote}`,
        );

        // Navigate to home after 3 seconds
        setTimeout(() => {
          navigate('/', { replace: true });
        }, 3000);
      }, 1000);
      
    } catch (error) {
      console.error('[ShareUpload] Failed to queue shared files:', error);
      setUploadStatus('error');
      setStatusMessage(`Failed to upload files: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  if (authLoading || sharedFiles.length === 0) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="w-12 h-12 animate-spin text-blue-600 mx-auto mb-4" />
          <p className="text-gray-600 dark:text-gray-400">Loading...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center p-4">
      <div className="max-w-md w-full">
        {/* Album Picker Modal */}
        {showAlbumPicker && (
          <AlbumPicker
            isOpen={showAlbumPicker}
            onClose={() => {
              navigate('/', { replace: true });
            }}
            onSelectAlbum={handleAlbumSelected}
          />
        )}

        {/* Status Display */}
        {uploadStatus !== 'idle' && (
          <div className="bg-white dark:bg-gray-800 rounded-xl p-8 shadow-xl text-center">
            {uploadStatus === 'processing' && (
              <>
                <Loader2 className="w-16 h-16 animate-spin text-blue-600 mx-auto mb-4" />
                <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-2">
                  Processing Files
                </h2>
                <p className="text-gray-600 dark:text-gray-400">{statusMessage}</p>
              </>
            )}

            {uploadStatus === 'uploading' && (
              <>
                <Upload className="w-16 h-16 text-blue-600 mx-auto mb-4 animate-pulse" />
                <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-2">
                  Uploading
                </h2>
                <p className="text-gray-600 dark:text-gray-400">{statusMessage}</p>
              </>
            )}

            {uploadStatus === 'success' && (
              <>
                <CheckCircle className="w-16 h-16 text-green-600 mx-auto mb-4" />
                <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-2">
                  Success!
                </h2>
                <p className="text-gray-600 dark:text-gray-400 mb-4">{statusMessage}</p>
                <p className="text-sm text-gray-500 dark:text-gray-500">
                  Files will continue uploading in the background
                </p>
              </>
            )}

            {uploadStatus === 'error' && (
              <>
                <AlertCircle className="w-16 h-16 text-red-600 mx-auto mb-4" />
                <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-2">
                  Upload Failed
                </h2>
                <p className="text-gray-600 dark:text-gray-400 mb-4">{statusMessage}</p>
                <button
                  onClick={() => navigate('/', { replace: true })}
                  className="px-6 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition"
                >
                  Go Home
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
