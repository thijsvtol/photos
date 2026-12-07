import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth')>();
  return {
    ...actual,
    requireUploadPermission: async (c: any, next: any) => {
      c.set('user', { id: 'u1', email: 'collaborator@example.com', name: 'Collaborator' });
      await next();
    },
  };
});

import uploadsRouter from '../routes/admin/uploads';
import { Hono } from 'hono';

const S3_ENV = {
  R2_ACCOUNT_ID: 'acct123',
  R2_ACCESS_KEY_ID: 'AKIATEST',
  R2_SECRET_ACCESS_KEY: 'secret',
  R2_BUCKET_NAME: 'my-bucket',
};

function createFakeEnv(extra: Record<string, string> = {}, photo: { file_type: string } | null = { file_type: 'image/jpeg' }) {
  const puts: Array<{ key: string; contentType?: string; bytes: number }> = [];
  const runs: Array<{ query: string; args: unknown[] }> = [];
  const env = {
    ...extra,
    DB: {
      prepare(query: string) {
        let boundArgs: unknown[] = [];
        return {
          bind(...args: unknown[]) {
            boundArgs = args;
            return this;
          },
          async first<T>() {
            if (query.includes('SELECT id FROM events WHERE slug = ?')) return { id: 1 } as T;
            if (query.includes('FROM photos p') && query.includes('JOIN events e')) return photo as T | null;
            return null as T | null;
          },
          async run() {
            runs.push({ query, args: boundArgs });
            return { meta: { changes: 1 } };
          },
        };
      },
    },
    PHOTOS_BUCKET: {
      createMultipartUpload: async (key: string) => ({ uploadId: 'upload-1', key }),
      async put(key: string, body: ArrayBuffer, opts?: { httpMetadata?: { contentType?: string } }) {
        puts.push({ key, contentType: opts?.httpMetadata?.contentType, bytes: body.byteLength });
      },
    },
  };
  return { env, puts, runs };
}

function makeApp() {
  const app = new Hono();
  app.route('/events/:slug/uploads', uploadsRouter);
  return app;
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('direct-to-R2 uploads', () => {
  let app: ReturnType<typeof makeApp>;
  beforeEach(() => {
    app = makeApp();
  });

  describe('POST /start', () => {
    it('reports directUpload=false and no urls when S3 credentials are not configured', async () => {
      const { env } = createFakeEnv();
      const res = await app.request(
        '/events/ev1/uploads/start',
        json({ photoId: 'p1', filename: 'a.jpg', presignParts: 2 }),
        env as any
      );
      const body = await res.json() as any;
      expect(res.status).toBe(200);
      expect(body.directUpload).toBe(false);
      expect(body.urls).toBeUndefined();
    });

    it('returns presigned part URLs inline when configured and requested', async () => {
      const { env } = createFakeEnv(S3_ENV);
      const res = await app.request(
        '/events/ev1/uploads/start',
        json({ photoId: 'p1', filename: 'a.jpg', presignParts: 2 }),
        env as any
      );
      const body = await res.json() as any;
      expect(body.directUpload).toBe(true);
      expect(Object.keys(body.urls)).toEqual(['1', '2']);

      const url = new URL(body.urls['2']);
      expect(url.host).toBe('acct123.r2.cloudflarestorage.com');
      expect(url.pathname).toBe('/my-bucket/original/ev1/p1.jpg');
      expect(url.searchParams.get('partNumber')).toBe('2');
      expect(url.searchParams.get('uploadId')).toBe('upload-1');
      expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy();
    });
  });

  describe('POST /:photoId/presign', () => {
    it('501s when direct upload is not configured so clients fall back to the proxy route', async () => {
      const { env } = createFakeEnv();
      const res = await app.request(
        '/events/ev1/uploads/p1/presign',
        json({ uploadId: 'u', partNumbers: [1] }),
        env as any
      );
      expect(res.status).toBe(501);
    });

    it('signs only the server-derived key, honouring the preview flag and file type', async () => {
      const { env } = createFakeEnv(S3_ENV);
      const res = await app.request(
        '/events/ev1/uploads/vid9/presign',
        json({ uploadId: 'u', partNumbers: [1, 3], fileType: 'video/mp4' }),
        env as any
      );
      const body = await res.json() as any;
      expect(res.status).toBe(200);
      expect(new URL(body.urls['3']).pathname).toBe('/my-bucket/original/ev1/vid9.mp4');

      const preview = await app.request(
        '/events/ev1/uploads/p1/presign',
        json({ uploadId: 'u', partNumbers: [1], isPreview: true }),
        env as any
      );
      expect(new URL(((await preview.json()) as any).urls['1']).pathname).toBe('/my-bucket/preview/ev1/p1.jpg');
    });

    it.each([
      [{ partNumbers: [1] }],
      [{ uploadId: 'u', partNumbers: [] }],
      [{ uploadId: 'u', partNumbers: [0] }],
      [{ uploadId: 'u', partNumbers: [10001] }],
      [{ uploadId: 'u', partNumbers: Array.from({ length: 101 }, (_, i) => i + 1) }],
    ])('rejects invalid input %j', async (payload) => {
      const { env } = createFakeEnv(S3_ENV);
      const res = await app.request('/events/ev1/uploads/p1/presign', json(payload), env as any);
      expect(res.status).toBe(400);
    });
  });

  describe('PUT /:photoId/preview', () => {
    it('stores the preview in one request and marks preview_complete', async () => {
      const { env, puts, runs } = createFakeEnv();
      const res = await app.request(
        '/events/ev1/uploads/p1/preview',
        { method: 'PUT', body: new Uint8Array([1, 2, 3]) },
        env as any
      );
      expect(res.status).toBe(200);
      expect(puts).toEqual([{ key: 'preview/ev1/p1.jpg', contentType: 'image/jpeg', bytes: 3 }]);
      expect(runs.some((r) => r.query.includes('SET preview_complete = 1'))).toBe(true);
    });

    it('404s for an unknown photo and 400s for videos / empty bodies', async () => {
      const missing = createFakeEnv({}, null);
      expect((await app.request('/events/ev1/uploads/p1/preview', { method: 'PUT', body: new Uint8Array([1]) }, missing.env as any)).status).toBe(404);

      const video = createFakeEnv({}, { file_type: 'video/mp4' });
      expect((await app.request('/events/ev1/uploads/p1/preview', { method: 'PUT', body: new Uint8Array([1]) }, video.env as any)).status).toBe(400);

      const empty = createFakeEnv();
      expect((await app.request('/events/ev1/uploads/p1/preview', { method: 'PUT', body: new Uint8Array([]) }, empty.env as any)).status).toBe(400);
      expect(empty.puts).toHaveLength(0);
    });
  });
});
