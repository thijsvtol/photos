import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const startUpload = vi.fn();
const uploadPart = vi.fn();
const presignUploadParts = vi.fn();
const uploadPreviewImage = vi.fn();

vi.mock('../api', () => ({
  startUpload: (...args: unknown[]) => startUpload(...args),
  uploadPart: (...args: unknown[]) => uploadPart(...args),
  presignUploadParts: (...args: unknown[]) => presignUploadParts(...args),
  uploadPreviewImage: (...args: unknown[]) => uploadPreviewImage(...args),
}));

const MiB = 1024 * 1024;

/** A Blob stand-in that reports a huge size without allocating it. */
function fakeFile(size: number): Blob {
  return { size, slice: () => new Blob([new Uint8Array(1)]) } as unknown as Blob;
}

type XhrBehavior = 'ok' | 'network-error' | 'forbidden-once';

class FakeXhr {
  static behavior: XhrBehavior = 'ok';
  static puts: string[] = [];
  static forbiddenSeen = new Set<string>();
  upload: { onprogress?: (e: { loaded: number }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  status = 0;
  private url = '';
  open(_method: string, url: string) { this.url = url; }
  send() {
    FakeXhr.puts.push(this.url);
    queueMicrotask(() => {
      if (FakeXhr.behavior === 'network-error') return this.onerror?.();
      if (FakeXhr.behavior === 'forbidden-once' && !FakeXhr.forbiddenSeen.has(this.url)) {
        FakeXhr.forbiddenSeen.add(this.url);
        this.status = 403;
        return this.onload?.();
      }
      this.status = 200;
      this.onload?.();
    });
  }
  abort() {}
  getResponseHeader(name: string) { return name === 'ETag' ? `"etag-${this.url.split('partNumber=')[1]}"` : null; }
}

const urlsFor = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i + 1), `https://r2.test/obj?partNumber=${i + 1}`]));

async function loadUploader() {
  vi.resetModules();
  return import('../services/multipartUploader');
}

function baseParams(overrides: Record<string, unknown> = {}) {
  return {
    eventSlug: 'ev',
    photoId: 'p1',
    fileType: 'video/mp4',
    isVideo: true,
    metadata: { filename: 'a.mp4' },
    signal: new AbortController().signal,
    onSession: vi.fn(),
    onProgress: vi.fn(),
    ...overrides,
  };
}

describe('multipart uploader', () => {
  beforeEach(() => {
    startUpload.mockReset();
    uploadPart.mockReset();
    presignUploadParts.mockReset();
    FakeXhr.behavior = 'ok';
    FakeXhr.puts = [];
    FakeXhr.forbiddenSeen = new Set();
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('sizes parts for direct and proxied uploads', async () => {
    const { computeDirectPartSize, computeProxyPartSize } = await loadUploader();
    expect(computeDirectPartSize(100 * MiB)).toBe(16 * MiB);
    // Huge files grow the part size so the part count stays under R2's 10,000 ceiling.
    expect(Math.ceil((200 * 1024 * MiB) / computeDirectPartSize(200 * 1024 * MiB))).toBeLessThan(10000);
    expect(computeProxyPartSize(50 * MiB, false)).toBe(5 * MiB);
    expect(computeProxyPartSize(50 * MiB, true)).toBe(10 * MiB);
    expect(computeProxyPartSize(100 * 1024 * MiB, true)).toBeLessThanOrEqual(64 * MiB);
  });

  it('uploads parts straight to the presigned URLs and returns them ordered', async () => {
    const { uploadOriginalParts } = await loadUploader();
    startUpload.mockResolvedValue({ uploadId: 'u1', key: 'k', directUpload: true, urls: urlsFor(3) });
    const params = baseParams();

    const session = await uploadOriginalParts({ ...params, file: fakeFile(40 * MiB) } as never);

    expect(session.partSize).toBe(16 * MiB);
    expect(session.parts.map((p) => p.partNumber)).toEqual([1, 2, 3]);
    expect(session.parts[0].etag).toBe('"etag-1"');
    expect(FakeXhr.puts).toHaveLength(3);
    expect(uploadPart).not.toHaveBeenCalled();
    expect(presignUploadParts).not.toHaveBeenCalled();
    // Resume state is persisted after the start and after every part.
    expect(params.onSession).toHaveBeenCalledTimes(4);
  });

  it('requests more presigned URLs lazily when the file has more parts than the first batch', async () => {
    const { uploadOriginalParts } = await loadUploader();
    startUpload.mockResolvedValue({ uploadId: 'u1', key: 'k', directUpload: true, urls: urlsFor(8) });
    presignUploadParts.mockResolvedValue(urlsFor(12));

    const session = await uploadOriginalParts({ ...baseParams(), file: fakeFile(12 * 16 * MiB) } as never);

    expect(session.parts).toHaveLength(12);
    expect(presignUploadParts).toHaveBeenCalled();
    const requested = presignUploadParts.mock.calls.flatMap((call) => call[3] as number[]);
    expect(requested).toEqual(expect.arrayContaining([9, 10, 11, 12]));
  });

  it('re-presigns and retries a part once when R2 answers 403 (expired URL)', async () => {
    const { uploadOriginalParts } = await loadUploader();
    FakeXhr.behavior = 'forbidden-once';
    startUpload.mockResolvedValue({ uploadId: 'u1', key: 'k', directUpload: true, urls: urlsFor(1) });
    presignUploadParts.mockResolvedValue(urlsFor(1));

    const session = await uploadOriginalParts({ ...baseParams(), file: fakeFile(MiB) } as never);

    expect(session.parts).toHaveLength(1);
    expect(presignUploadParts).toHaveBeenCalledTimes(1);
    expect(FakeXhr.puts).toHaveLength(2);
  });

  it('uses the Worker-proxied route with small parts when the server has direct upload disabled', async () => {
    const { uploadOriginalParts } = await loadUploader();
    startUpload.mockResolvedValue({ uploadId: 'u1', key: 'k', directUpload: false });
    uploadPart.mockImplementation(async (_s, _p, _u, partNumber) => ({ partNumber, etag: `e${partNumber}` }));

    const session = await uploadOriginalParts({
      ...baseParams({ isVideo: false, fileType: 'image/jpeg' }),
      file: fakeFile(12 * MiB),
    } as never);

    expect(session.partSize).toBe(5 * MiB);
    expect(session.parts.map((p) => p.etag)).toEqual(['e1', 'e2', 'e3']);
    expect(FakeXhr.puts).toHaveLength(0);
  });

  it('resumes an existing session, uploading only the missing parts', async () => {
    const { uploadOriginalParts } = await loadUploader();
    presignUploadParts.mockResolvedValue(urlsFor(3));

    const session = await uploadOriginalParts({
      ...baseParams(),
      file: fakeFile(40 * MiB),
      resume: { uploadId: 'u1', partSize: 16 * MiB, parts: [{ partNumber: 1, etag: '"old"' }, { partNumber: 2, etag: '"old2"' }] },
    } as never);

    expect(startUpload).not.toHaveBeenCalled();
    expect(FakeXhr.puts).toHaveLength(1);
    expect(session.parts.map((p) => p.partNumber)).toEqual([1, 2, 3]);
  });

  it('falls back to the proxy when direct PUTs are blocked at the network level (CORS)', async () => {
    vi.useFakeTimers();
    const { uploadOriginalParts } = await loadUploader();
    FakeXhr.behavior = 'network-error';
    startUpload.mockResolvedValue({ uploadId: 'u1', key: 'k', directUpload: true, urls: urlsFor(1) });
    uploadPart.mockImplementation(async (_s, _p, _u, partNumber) => ({ partNumber, etag: `e${partNumber}` }));

    const promise = uploadOriginalParts({ ...baseParams(), file: fakeFile(2 * MiB) } as never);
    await vi.runAllTimersAsync();
    const session = await promise;

    expect(startUpload).toHaveBeenCalledTimes(2); // direct attempt, then a fresh proxied session
    expect(uploadPart).toHaveBeenCalledTimes(1);
    expect(session.parts).toEqual([{ partNumber: 1, etag: 'e1' }]);
  });

  it('stops immediately when cancelled', async () => {
    const { uploadOriginalParts, UploadAbortedError } = await loadUploader();
    const controller = new AbortController();
    startUpload.mockImplementation(async () => {
      controller.abort();
      return { uploadId: 'u1', key: 'k', directUpload: true, urls: urlsFor(1) };
    });

    await expect(
      uploadOriginalParts({ ...baseParams({ signal: controller.signal }), file: fakeFile(MiB) } as never),
    ).rejects.toBeInstanceOf(UploadAbortedError);
    expect(FakeXhr.puts).toHaveLength(0);
  });
});
