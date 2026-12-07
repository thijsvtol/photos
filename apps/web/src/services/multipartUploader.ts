/**
 * Multipart upload engine shared by the web upload manager.
 *
 * Bytes go straight from the browser to R2 over presigned URLs (see
 * apps/worker/src/r2Presign.ts) — the Worker only authorises and completes —
 * with a sliding window of parallel parts, stall detection and per-part
 * retries. When the server has no S3 credentials configured, or the bucket's
 * CORS isn't set up, it transparently falls back to the Worker-proxied part
 * route so uploads never stop working because of infrastructure setup.
 */
import axios from 'axios';
import { startUpload, uploadPart, presignUploadParts, uploadPreviewImage } from '../api';

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

/** Persistable state of an in-progress multipart upload, enough to resume it. */
export interface UploadSession {
  uploadId: string;
  partSize: number;
  parts: UploadedPart[];
}

const MiB = 1024 * 1024;

// ── part sizing ──

/** Direct uploads aren't bounded by Worker memory, so use big parts: fewer
 *  round trips and far less per-request overhead on large videos. */
const DIRECT_PART_SIZE = 16 * MiB;
// R2 allows 10,000 parts per object; stay well clear of it for huge videos.
const MAX_PARTS = 9000;

export function computeDirectPartSize(fileSize: number): number {
  const needed = Math.ceil(fileSize / MAX_PARTS / MiB) * MiB;
  return Math.max(DIRECT_PART_SIZE, needed);
}

// The proxied route buffers each part in a Worker (~128MB memory limit), so
// parts stay small there: 5MB for images, 10MB for videos scaling up to 64MB
// for very large files so the part count stays under R2's ceiling.
const PROXY_IMAGE_PART_SIZE = 5 * MiB;
const PROXY_VIDEO_PART_SIZE = 10 * MiB;
const PROXY_VIDEO_TARGET_MAX_PARTS = 2000;
const PROXY_VIDEO_MAX_PART_SIZE = 64 * MiB;

export function computeProxyPartSize(fileSize: number, isVideo: boolean): number {
  if (!isVideo) return PROXY_IMAGE_PART_SIZE;
  if (fileSize <= PROXY_VIDEO_PART_SIZE * PROXY_VIDEO_TARGET_MAX_PARTS) return PROXY_VIDEO_PART_SIZE;
  return Math.min(Math.ceil(fileSize / PROXY_VIDEO_TARGET_MAX_PARTS), PROXY_VIDEO_MAX_PART_SIZE);
}

// ── error classification ──

const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404; // upload session gone/expired
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE_ENTITY = 422;
const NON_RETRYABLE_STATUS_CODES = new Set([
  HTTP_BAD_REQUEST,
  HTTP_UNAUTHORIZED,
  HTTP_FORBIDDEN,
  HTTP_NOT_FOUND,
  HTTP_PAYLOAD_TOO_LARGE,
  HTTP_UNPROCESSABLE_ENTITY,
]);

/**
 * HTTP status codes that indicate the request itself is invalid/rejected
 * rather than a transient network/server problem — retrying the exact same
 * chunk won't help. Everything else (network errors with no response,
 * timeouts, 5xx, 429 rate limiting) is treated as retryable.
 */
export function isNonRetryableUploadError(err: unknown): boolean {
  if (err instanceof HttpStatusError) {
    return NON_RETRYABLE_STATUS_CODES.has(err.status);
  }
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    return status !== undefined && NON_RETRYABLE_STATUS_CODES.has(status);
  }
  return false;
}

/** A non-2xx (or network-level, status 0) response from a direct PUT to R2. */
export class HttpStatusError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'HttpStatusError';
  }
}

/** Direct upload can't work here (no ETag exposed / CORS blocked): use the proxy. */
export class DirectUploadUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectUploadUnavailableError';
  }
}

export class UploadAbortedError extends Error {
  constructor() {
    super('Upload cancelled');
    this.name = 'UploadAbortedError';
  }
}

const isAbort = (err: unknown): boolean =>
  err instanceof UploadAbortedError ||
  (err instanceof DOMException && err.name === 'AbortError') ||
  axios.isCancel(err);

// ── direct PUT ──

// A direct PUT that makes no progress for this long is considered stalled and
// retried — far tighter than a flat per-request timeout, so a dead mobile
// connection is detected in a minute rather than after a full chunk timeout.
const STALL_TIMEOUT_MS = 60_000;

interface PutResult {
  etag: string;
}

function putBlob(
  url: string,
  body: Blob,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
): Promise<PutResult> {
  return new Promise<PutResult>((resolve, reject) => {
    if (signal.aborted) {
      reject(new UploadAbortedError());
      return;
    }
    const xhr = new XMLHttpRequest();
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        xhr.abort();
        reject(new HttpStatusError(0, 'Upload stalled'));
      }, STALL_TIMEOUT_MS);
    };
    const cleanup = () => {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      xhr.abort();
      reject(new UploadAbortedError());
    };
    signal.addEventListener('abort', onAbort);

    xhr.open('PUT', url);
    xhr.upload.onprogress = (e) => {
      armStallTimer();
      onProgress(e.loaded);
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader('ETag');
        if (!etag) {
          reject(new DirectUploadUnavailableError('R2 did not expose the ETag header (bucket CORS ExposeHeaders)'));
          return;
        }
        resolve({ etag });
      } else {
        reject(new HttpStatusError(xhr.status, `Direct upload failed with HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new HttpStatusError(0, 'Network error during upload'));
    };
    armStallTimer();
    xhr.send(body);
  });
}

// ── retry helper ──

const MAX_PART_ATTEMPTS = 5;
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 15_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new UploadAbortedError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadAbortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function withRetries<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_PART_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (isAbort(err) || err instanceof DirectUploadUnavailableError || isNonRetryableUploadError(err)) {
        throw err;
      }
      if (attempt === MAX_PART_ATTEMPTS - 1) break;
      const delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS);
      await sleep(delay * (0.75 + Math.random() * 0.5), signal);
    }
  }
  throw lastError;
}

// ── presigned URL provider ──

/** How many upcoming part URLs to request alongside the one that's needed. */
const PRESIGN_LOOKAHEAD = 24;

class PartUrlProvider {
  private urls = new Map<number, string>();
  private inflight = new Map<number, Promise<void>>();

  constructor(
    private readonly eventSlug: string,
    private readonly photoId: string,
    private readonly uploadId: string,
    private readonly fileType: string,
    private readonly order: number[],
    initial?: Record<string, string>,
  ) {
    for (const [n, url] of Object.entries(initial ?? {})) this.urls.set(Number(n), url);
  }

  async get(partNumber: number): Promise<string> {
    if (!this.urls.has(partNumber)) await this.refill(partNumber);
    const url = this.urls.get(partNumber);
    if (!url) throw new Error(`No upload URL for part ${partNumber}`);
    return url;
  }

  invalidate(partNumber: number): void {
    this.urls.delete(partNumber);
  }

  private refill(partNumber: number): Promise<void> {
    const existing = this.inflight.get(partNumber);
    if (existing) return existing;

    const start = this.order.indexOf(partNumber);
    const wanted = [partNumber];
    for (let i = start + 1; i < this.order.length && wanted.length <= PRESIGN_LOOKAHEAD; i++) {
      if (!this.urls.has(this.order[i])) wanted.push(this.order[i]);
    }

    const request = presignUploadParts(this.eventSlug, this.photoId, this.uploadId, wanted, { fileType: this.fileType })
      .then((urls) => {
        for (const [n, url] of Object.entries(urls)) this.urls.set(Number(n), url);
      })
      .catch((err) => {
        // 501 = the server has no R2 S3 credentials; use the Worker proxy instead.
        if (axios.isAxiosError(err) && err.response?.status === 501) {
          throw new DirectUploadUnavailableError('Server has direct upload disabled');
        }
        throw err;
      })
      .finally(() => {
        for (const n of wanted) this.inflight.delete(n);
      });
    for (const n of wanted) this.inflight.set(n, request);
    return request;
  }
}

// ── original upload ──

/** Once direct upload proved unusable (CORS/ETag), stay on the proxy for this page session. */
let directUploadDisabled = false;
/** Once any direct part succeeded, a later status-0 failure is a real network problem, not CORS. */
let directUploadEverWorked = false;

export interface StartMetadata {
  filename: string;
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
}

export interface OriginalUploadParams {
  eventSlug: string;
  photoId: string;
  file: Blob;
  fileType: string;
  isVideo: boolean;
  metadata: StartMetadata;
  /** Existing session to resume, if any. */
  resume?: UploadSession;
  signal: AbortSignal;
  /** Called after the session starts and after each completed part, to persist resume state. */
  onSession: (session: UploadSession) => void | Promise<void>;
  /** Fraction (0–1) of the file's bytes uploaded so far. */
  onProgress: (fraction: number) => void;
  concurrency?: number;
}

const DEFAULT_PART_CONCURRENCY = 4;
const INITIAL_PRESIGN_PARTS = 8;

function partNumbersFor(size: number, partSize: number): number[] {
  const total = Math.max(1, Math.ceil(size / partSize));
  return Array.from({ length: total }, (_, i) => i + 1);
}

/**
 * Uploads every part of `file` (resuming a previous session when given) and
 * returns the session with all parts — the caller completes the upload.
 */
export async function uploadOriginalParts(params: OriginalUploadParams): Promise<UploadSession> {
  const { resume } = params;
  if (resume && resume.parts.length > 0) {
    try {
      return await runSession(params, resume);
    } catch (err) {
      if (isAbort(err)) throw err;
      // The resumed multipart upload may have expired or been aborted
      // server-side — fall through to a brand-new one rather than retrying a
      // dead session forever.
    }
  }
  return runSession(params, undefined);
}

async function runSession(params: OriginalUploadParams, resume: UploadSession | undefined): Promise<UploadSession> {
  const { eventSlug, photoId, file, fileType, isVideo, metadata, signal } = params;

  let session: UploadSession;
  let direct: boolean;
  let initialUrls: Record<string, string> | undefined;

  if (resume) {
    session = { ...resume, parts: [...resume.parts] };
    direct = !directUploadDisabled;
  } else {
    const directPartSize = computeDirectPartSize(file.size);
    const started = await startUpload(
      eventSlug, photoId, metadata.filename,
      metadata.captureTime, metadata.width, metadata.height, metadata.iso,
      metadata.aperture, metadata.shutterSpeed, metadata.focalLength,
      metadata.cameraMake, metadata.cameraModel, metadata.lensModel,
      metadata.latitude, metadata.longitude, metadata.blurPlaceholder,
      false, fileType, undefined,
      directUploadDisabled ? undefined : Math.min(INITIAL_PRESIGN_PARTS, partNumbersFor(file.size, directPartSize).length),
    );
    direct = Boolean(started.directUpload) && !directUploadDisabled;
    initialUrls = started.urls;
    session = {
      uploadId: started.uploadId,
      partSize: direct ? directPartSize : computeProxyPartSize(file.size, isVideo),
      parts: [],
    };
    await params.onSession(session);
  }

  const allParts = partNumbersFor(file.size, session.partSize);
  const done = new Set(session.parts.map((p) => p.partNumber));
  const remaining = allParts.filter((n) => !done.has(n));

  const partLength = (n: number) => Math.min(session.partSize, file.size - (n - 1) * session.partSize);
  let completedBytes = session.parts.reduce((sum, p) => sum + partLength(p.partNumber), 0);
  const inFlight = new Map<number, number>();
  const report = () => {
    let loaded = completedBytes;
    for (const v of inFlight.values()) loaded += v;
    params.onProgress(file.size === 0 ? 1 : Math.min(1, loaded / file.size));
  };
  report();

  const urlProvider = direct
    ? new PartUrlProvider(eventSlug, photoId, session.uploadId, fileType, allParts, initialUrls)
    : undefined;

  const pool = new AbortController();
  if (signal.aborted) throw new UploadAbortedError();
  const onOuterAbort = () => pool.abort();
  signal.addEventListener('abort', onOuterAbort);

  const uploadOnePart = async (partNumber: number): Promise<void> => {
    const start = (partNumber - 1) * session.partSize;
    const chunk = file.slice(start, start + partLength(partNumber));

    const etag = await withRetries(async () => {
      inFlight.set(partNumber, 0);
      const onProgress = (loaded: number) => {
        inFlight.set(partNumber, loaded);
        report();
      };
      try {
        if (!urlProvider) {
          const res = await uploadPart(eventSlug, photoId, session.uploadId, partNumber, chunk, false, fileType, onProgress, pool.signal);
          return res.etag;
        }
        try {
          return (await putBlob(await urlProvider.get(partNumber), chunk, pool.signal, onProgress)).etag;
        } catch (err) {
          // 403 = expired/invalid signature: re-presign once and retry right away.
          if (err instanceof HttpStatusError && err.status === 403) {
            urlProvider.invalidate(partNumber);
            return (await putBlob(await urlProvider.get(partNumber), chunk, pool.signal, onProgress)).etag;
          }
          throw err;
        }
      } finally {
        inFlight.delete(partNumber);
      }
    }, pool.signal).catch((err) => {
      // status 0 on a *direct* PUT while the browser is online and no direct
      // part ever succeeded almost always means CORS isn't configured on the
      // bucket — switch to the proxy instead of failing the upload.
      if (
        urlProvider && err instanceof HttpStatusError && err.status === 0 &&
        !directUploadEverWorked && (typeof navigator === 'undefined' || navigator.onLine)
      ) {
        throw new DirectUploadUnavailableError('Direct upload to R2 is blocked (check bucket CORS)');
      }
      throw err;
    });

    if (urlProvider) directUploadEverWorked = true;
    completedBytes += partLength(partNumber);
    session.parts.push({ partNumber, etag });
    report();
    await params.onSession({ ...session, parts: [...session.parts] });
  };

  try {
    await runPool(remaining, params.concurrency ?? DEFAULT_PART_CONCURRENCY, uploadOnePart, pool);
  } catch (err) {
    if (err instanceof DirectUploadUnavailableError) {
      console.warn('[upload] Direct-to-R2 upload unavailable, falling back to the Worker proxy:', err.message);
      directUploadDisabled = true;
      if (signal.aborted) throw new UploadAbortedError();
      return runSession(params, undefined);
    }
    throw err;
  } finally {
    signal.removeEventListener('abort', onOuterAbort);
  }

  session.parts.sort((a, b) => a.partNumber - b.partNumber);
  return session;
}

/** Runs `worker` over `items` with at most `limit` in flight (sliding window, not batches). */
async function runPool(
  items: number[],
  limit: number,
  worker: (item: number) => Promise<void>,
  pool: AbortController,
): Promise<void> {
  let next = 0;
  let firstError: unknown;
  let failed = false;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && !pool.signal.aborted) {
      const index = next++;
      if (index >= items.length) return;
      try {
        await worker(items[index]);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
          pool.abort(); // stop sibling parts instead of letting them run to completion
        }
        return;
      }
    }
  });
  await Promise.all(runners);

  if (failed) throw firstError;
  if (pool.signal.aborted) throw new UploadAbortedError();
}

// ── preview ──

/** Uploads an image's small JPEG preview in a single request, with retries. */
export function uploadPreviewWithRetries(
  eventSlug: string,
  photoId: string,
  preview: Blob,
  signal: AbortSignal,
): Promise<void> {
  return withRetries(() => uploadPreviewImage(eventSlug, photoId, preview, signal), signal);
}
