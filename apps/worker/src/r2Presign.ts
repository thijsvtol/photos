import { AwsClient } from 'aws4fetch';
import type { Env } from './types';

/**
 * Presigned direct-to-R2 uploads.
 *
 * Without this, every multipart part travels client → Worker → R2: the Worker
 * buffers the whole part in memory (hard-capping the part size), adds a hop of
 * latency and burns request/CPU budget on bytes it never inspects. With
 * presigned S3 URLs the client PUTs parts straight to R2's S3 endpoint; the
 * Worker only authorises (picks the object key itself, so a caller can never
 * sign a key outside the event they may upload to) and completes the upload.
 *
 * Optional: only active when the R2 S3 API credentials are configured. When
 * they aren't, clients transparently fall back to the Worker-proxied part route.
 */

export const PRESIGN_EXPIRES_SECONDS = 3600;
export const MAX_PRESIGN_PARTS_PER_REQUEST = 100;

type PresignEnv = Pick<Env, 'R2_ACCOUNT_ID' | 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY' | 'R2_BUCKET_NAME'>;

export function isDirectUploadConfigured(env: PresignEnv): boolean {
  return Boolean(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY);
}

function objectUrl(env: PresignEnv, key: string): URL {
  const bucket = env.R2_BUCKET_NAME || 'photos-storage';
  const path = key.split('/').map(encodeURIComponent).join('/');
  return new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${bucket}/${path}`);
}

/** Returns a map of partNumber → presigned PUT URL for one multipart upload. */
export async function presignUploadParts(
  env: PresignEnv,
  key: string,
  uploadId: string,
  partNumbers: number[],
  expiresIn: number = PRESIGN_EXPIRES_SECONDS,
): Promise<Record<number, string>> {
  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID!,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
    service: 's3',
    region: 'auto',
  });

  const entries = await Promise.all(
    partNumbers.map(async (partNumber) => {
      const url = objectUrl(env, key);
      url.searchParams.set('partNumber', String(partNumber));
      url.searchParams.set('uploadId', uploadId);
      url.searchParams.set('X-Amz-Expires', String(expiresIn));
      const signed = await client.sign(new Request(url, { method: 'PUT' }), {
        aws: { signQuery: true },
      });
      return [partNumber, signed.url] as const;
    }),
  );

  return Object.fromEntries(entries);
}
