export interface Tag {
  id: number;
  name: string;
  slug: string;
}

export interface Event {
  id: number;
  slug: string;
  name: string;
  inferred_date: string | null;
  created_at: string;
  requires_password: boolean;
  preview_photo_id: string | null;
  preview_photo_file_type?: string | null;
  preview_photo_cache_version?: number | null;
  tags?: Tag[];
  cities?: string[];
  description?: string | null;
  is_archived?: boolean;
  visibility: 'public' | 'private' | 'collaborators_only';
}

export interface Photo {
  id: string;
  event_id: number;
  event_slug?: string; // Added for featured photos
  event_name?: string; // Added for featured photos
  original_filename: string;
  file_type: string; // MIME type: 'image/jpeg', 'video/mp4', or 'raw/<ext>' (e.g. 'raw/cr2') for camera RAW photos
  capture_time: string;
  uploaded_at: string;
  uploaded_by: string | null; // Uploader's email; use uploader_name for display
  uploader_name?: string | null; // Name of the user who uploaded (joined from users table)
  width: number | null;
  height: number | null;
  iso: number | null;
  aperture: string | null;
  shutter_speed: string | null;
  focal_length: string | null;
  camera_make: string | null;
  camera_model: string | null;
  lens_model: string | null;
  latitude: number | null;
  longitude: number | null;
  city: string | null;
  favorites_count: number;
  blur_placeholder: string | null;
  is_featured: boolean;
    cache_version: number;
  file_hash?: string | null; // SHA-256 of the original file, used for client-side duplicate detection
  phash?: string | null; // perceptual dHash (hex), used for near-duplicate detection
  deleted_at?: string | null; // non-null = in Trash
  archived_at?: string | null; // non-null = archived (hidden from Timeline, still in event gallery)
  event_slug_trash?: string; // present only on Trash listing rows
  event_name_trash?: string; // present only on Trash listing rows
  /** AI-generated caption (Workers AI enrichment cron; also used as informal alt-text).
   *  Only populated by the single photo-detail fetch (getPhoto()), which selects p.*;
   *  the list/gallery endpoints strip it to keep payloads small (see photoColumns.ts). */
  ai_caption?: string | null;
  /** Named people tagged on this photo (auto-detected + manual) — only populated by the single
   *  photo-detail fetch (getPhoto()), not by list/gallery endpoints. */
  people?: { id: number; name: string }[];
}

export interface CreateEventRequest {
  name: string;
  password?: string;
  slug?: string;
  visibility?: 'public' | 'private' | 'collaborators_only';
}

export interface UpdateEventRequest {
  name?: string;
  password?: string;
  description?: string;
  visibility?: 'public' | 'private' | 'collaborators_only';
}

export interface AdminStats {
  totalEvents: number;
  totalPhotos: number;
  totalFavorites: number;
  storageBytes: number;
  publicEvents: number;
  privateEvents: number;
}

export interface EventStats {
  photoCount: number;
  photosWithGPS: number;
  photosWithoutGPS: number;
  featuredCount: number;
  totalFavorites: number;
  topFavorites: Array<{
    id: string;
    original_filename: string;
    favorites_count: number;
    file_type?: string;
    cache_version?: number;
  }>;
  cameraModels: Array<{ camera_model: string; count: number }>;
}

export interface CreateTagRequest {
  name: string;
  slug?: string;
}

export interface UpdateTagRequest {
  name?: string;
  slug?: string;
}

// Upload queue item for persistence in IndexedDB
// Note: File objects can be stored in IndexedDB directly
export interface UploadQueueItem {
  id: string;
  eventSlug: string;
  file: File;
  status: 'pending' | 'uploading' | 'completed' | 'failed';
  progress: number;
  error?: string;
  photoId?: string;
  uploadId?: string;
  fileType?: string; // MIME type
  parts?: Array<{ partNumber: number; etag: string }>;
  /** Part size the multipart upload was started with; a resumed upload must reuse it
   *  because R2 requires every part except the last to be the same size. */
  partSize?: number;
  captureTime?: string;
  width?: number;
  height?: number;
  iso?: number;
  aperture?: string;
  shutterSpeed?: string;
  focalLength?: string;
  cameraMake?: string;
  cameraModel?: string;
  lensModel?: string;
  latitude?: number;
  longitude?: number;
  blurPlaceholder?: string;
  retries?: number; // Number of retry attempts (0-3 before marking failed)
  lastRetryTime?: number; // Timestamp of last retry attempt for exponential backoff
  fileHash?: string; // SHA-256 of the original file (images/RAW only), used for duplicate detection
  /** Which part of a (potentially multi-step) upload is currently in flight.
   *  Surfaced in the UI so the two-phase image upload (original, then a
   *  separate preview upload) never reads as silently restarting. */
  phase?: 'original' | 'preview';
}

export type CollaboratorRole = 'viewer' | 'uploader' | 'editor' | 'admin';

export interface Collaborator {
  event_id: number;
  user_email?: string;
  email: string;
  name: string | null;
  invited_by?: string;
  invited_at: string;
  status?: 'pending' | 'accepted' | 'declined';
  role: CollaboratorRole;
  /** Linked person's cover photo (see person_clusters.linked_user_email), if any — lets the
   *  public-facing collaborator display show an actual photo instead of only ever falling back
   *  to initials. */
  cover_photo_id?: string | null;
  cover_file_type?: string | null;
  cover_cache_version?: number | null;
  cover_event_slug?: string | null;
  /** id of this collaborator's linked person_clusters row (see linked_user_email), if any — lets
   *  the collaborator detail modal offer a "View photos of X" link into the Timeline's people
   *  filter (?people=<person_id>) for this specific person. */
  person_id?: number | null;
  /** Name of that linked person, if any — used as a display-name FALLBACK when this
   *  collaborator's own account has no name set (see the "force a name on login" flow, which
   *  should make this fallback increasingly rare) but has already been identified/named as a
   *  person elsewhere in the library. Strictly better than the generic "Collaborator"
   *  placeholder for the same real person. */
  person_name?: string | null;
}

export interface InviteCollaboratorRequest {
  email: string;
  role?: CollaboratorRole;
}

export interface InviteLink {
  id: number;
  token: string;
  event_id: number;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  use_count: number;
  role: CollaboratorRole;
  creator_name?: string | null;
  event_name?: string | null;
  event_slug?: string | null;
}
