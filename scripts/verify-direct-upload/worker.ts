/**
 * Minimal Worker used ONLY by run.mjs to check the direct-upload assumptions against a real R2
 * bucket: multipart uploads are created/completed through the Worker's R2 binding (exactly as
 * apps/worker/src/routes/admin/uploads.ts does) while parts are presigned with the production
 * presign code (apps/worker/src/r2Presign.ts).
 */
import { presignUploadParts } from '../../apps/worker/src/r2Presign';

interface Env {
  BUCKET: R2Bucket;
  VERIFY_SECRET: string;
  R2_ACCOUNT_ID: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET_NAME: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.headers.get('x-verify') !== env.VERIFY_SECRET) {
      return new Response('forbidden', { status: 403 });
    }
    const url = new URL(request.url);
    const key = url.searchParams.get('key')!;

    if (url.pathname === '/start') {
      const upload = await env.BUCKET.createMultipartUpload(key);
      return Response.json({ uploadId: upload.uploadId });
    }

    if (url.pathname === '/presign') {
      const { uploadId, partNumbers } = await request.json<{ uploadId: string; partNumbers: number[] }>();
      return Response.json({ urls: await presignUploadParts(env, key, uploadId, partNumbers) });
    }

    if (url.pathname === '/complete') {
      const { uploadId, parts, strip } = await request.json<{
        uploadId: string;
        parts: Array<{ partNumber: number; etag: string }>;
        strip: boolean;
      }>();
      const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
      try {
        // Same normalisation as the /complete route.
        const normalized = parts.map((p) => ({
          partNumber: p.partNumber,
          etag: strip ? p.etag.replace(/^"|"$/g, '') : p.etag,
        }));
        const object = await upload.complete(normalized);
        return Response.json({ ok: true, size: object.size });
      } catch (err) {
        return Response.json({ ok: false, error: String(err) });
      }
    }

    if (url.pathname === '/abort') {
      const { uploadId } = await request.json<{ uploadId: string }>();
      await env.BUCKET.resumeMultipartUpload(key, uploadId).abort().catch(() => {});
      return Response.json({ ok: true });
    }

    if (url.pathname === '/head') {
      const head = await env.BUCKET.head(key);
      return Response.json({ exists: !!head, size: head?.size });
    }

    if (url.pathname === '/delete') {
      await env.BUCKET.delete(key);
      return Response.json({ ok: true });
    }

    return new Response('not found', { status: 404 });
  },
};
