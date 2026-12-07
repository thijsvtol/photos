#!/usr/bin/env node
/**
 * Verifies the direct-to-R2 upload assumptions against a REAL bucket:
 *
 *   1. a multipart upload created through the Worker R2 *binding* accepts parts PUT to
 *      presigned S3 URLs (same uploadId), with no Authorization header;
 *   2. the S3 ETag header (quoted) can be handed to binding `complete()` (with our
 *      quote-stripping) and the assembled object is byte-identical;
 *   3. R2's "all parts except the last must be equal size" rule is real;
 *   4. tampered / expired signatures are rejected;
 *   5. bucket CORS: preflight allowed and `ETag` exposed to browsers.
 *
 * Use a throw-away bucket and a token scoped to it. Required env vars:
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
 * Optional: CORS_ORIGIN (default https://localhost) — set to "skip" to skip the CORS checks.
 *
 *   node scripts/verify-direct-upload/run.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AwsClient } from '../../apps/worker/node_modules/aws4fetch/dist/aws4fetch.esm.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MiB = 1024 * 1024;
const PORT = 8799;
const base = `http://127.0.0.1:${PORT}`;

for (const name of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME']) {
  if (!process.env[name]) {
    console.error(`Missing env var ${name}`);
    process.exit(2);
  }
}
const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = process.env;
const corsOrigin = process.env.CORS_ORIGIN || 'https://localhost';
const secret = randomBytes(16).toString('hex');
const runId = randomBytes(4).toString('hex');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// ── temp wrangler project (secrets live only in a temp dir that is deleted afterwards) ──
const tmp = mkdtempSync(join(tmpdir(), 'verify-direct-upload-'));
writeFileSync(
  join(tmp, 'wrangler.toml'),
  `name = "verify-direct-upload"
main = ${JSON.stringify(resolve(here, 'worker.ts'))}
compatibility_date = "2024-09-23"
compatibility_flags = ["nodejs_compat"]

[[r2_buckets]]
binding = "BUCKET"
bucket_name = ${JSON.stringify(R2_BUCKET_NAME)}
remote = true
`,
);
writeFileSync(
  join(tmp, '.dev.vars'),
  [
    `VERIFY_SECRET=${secret}`,
    `R2_ACCOUNT_ID=${R2_ACCOUNT_ID}`,
    `R2_ACCESS_KEY_ID=${R2_ACCESS_KEY_ID}`,
    `R2_SECRET_ACCESS_KEY=${R2_SECRET_ACCESS_KEY}`,
    `R2_BUCKET_NAME=${R2_BUCKET_NAME}`,
  ].join('\n'),
  { mode: 0o600 },
);

const wrangler = spawn('npx', ['wrangler', 'dev', '-c', join(tmp, 'wrangler.toml'), '--port', String(PORT), '--ip', '127.0.0.1'], {
  cwd: resolve(here, '../../apps/worker'),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let wranglerLog = '';
wrangler.stdout.on('data', (d) => (wranglerLog += d));
wrangler.stderr.on('data', (d) => (wranglerLog += d));

function cleanup() {
  wrangler.kill();
  rmSync(tmp, { recursive: true, force: true });
}
process.on('SIGINT', () => { cleanup(); process.exit(130); });

async function waitForWorker() {
  for (let i = 0; i < 90; i++) {
    try {
      const res = await fetch(`${base}/head?key=x`, { headers: { 'x-verify': secret } });
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`wrangler dev did not start:\n${wranglerLog}`);
}

const call = async (path, key, body) => {
  const res = await fetch(`${base}${path}?key=${encodeURIComponent(key)}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-verify': secret, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
};

const s3 = new AwsClient({ accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' });
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** Starts via binding, presigns, uploads `sizes` as parts concurrently, returns parts + data. */
async function uploadParts(key, sizes) {
  const { uploadId } = await call('/start', key, {});
  const partNumbers = sizes.map((_, i) => i + 1);
  const { urls } = await call('/presign', key, { uploadId, partNumbers });
  const chunks = sizes.map((s) => randomBytes(s));
  const parts = await Promise.all(
    chunks.map(async (chunk, i) => {
      const n = i + 1;
      const res = await fetch(urls[n], { method: 'PUT', body: chunk }); // no Authorization header
      return { partNumber: n, status: res.status, etag: res.headers.get('etag'), text: res.ok ? '' : await res.text() };
    }),
  );
  return { uploadId, urls, parts, data: Buffer.concat(chunks) };
}

async function main() {
  await waitForWorker();
  console.log('Worker up. Running checks against bucket', R2_BUCKET_NAME, '\n');

  // 1+2: binding-created multipart, presigned parts, quoted ETags, byte-identical result.
  const key1 = `verify/${runId}/multipart.bin`;
  const up = await uploadParts(key1, [16 * MiB, 16 * MiB, 1 * MiB]);
  check('presigned UploadPart works on a binding-created multipart upload', up.parts.every((p) => p.status === 200),
    up.parts.map((p) => p.status + (p.text ? ` ${p.text.slice(0, 120)}` : '')).join(','));
  check('part responses carry an ETag header', up.parts.every((p) => !!p.etag), up.parts.map((p) => p.etag).join(','));
  check('ETag header is quoted (so the server must strip quotes)', up.parts.every((p) => /^".*"$/.test(p.etag ?? '')));
  const done = await call('/complete', key1, {
    uploadId: up.uploadId, strip: true,
    parts: up.parts.map(({ partNumber, etag }) => ({ partNumber, etag })),
  });
  check('binding complete() accepts the S3 ETags after quote-stripping', done.ok === true, done.error);
  check('assembled object has the expected size', done.size === up.data.length, `${done.size} vs ${up.data.length}`);
  const got = await s3.fetch(`https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET_NAME}/${key1}`);
  check('assembled object is byte-identical (sha256)', got.ok && sha(Buffer.from(await got.arrayBuffer())) === sha(up.data));

  // Quoted ETags straight into complete(): documents whether stripping is actually needed.
  const key2 = `verify/${runId}/quoted.bin`;
  const q = await uploadParts(key2, [5 * MiB, 1 * MiB]);
  const quotedDone = await call('/complete', key2, {
    uploadId: q.uploadId, strip: false,
    parts: q.parts.map(({ partNumber, etag }) => ({ partNumber, etag })),
  });
  console.log(`INFO  binding complete() with QUOTED etags: ${quotedDone.ok ? 'accepted (stripping is harmless)' : `rejected (${quotedDone.error}) — stripping is required`}`);

  // 3: equal-size rule.
  const key3 = `verify/${runId}/unequal.bin`;
  const u = await uploadParts(key3, [5 * MiB, 6 * MiB, 1 * MiB]);
  const unequal = await call('/complete', key3, {
    uploadId: u.uploadId, strip: true,
    parts: u.parts.map(({ partNumber, etag }) => ({ partNumber, etag })),
  });
  check('R2 rejects multipart with unequal non-final parts (equal-size rule is real)',
    u.parts.every((p) => p.status === 200) && unequal.ok === false, unequal.error);
  await call('/abort', key3, { uploadId: u.uploadId });

  // single small part (a small photo)
  const key4 = `verify/${runId}/small.bin`;
  const s = await uploadParts(key4, [300 * 1024]);
  const smallDone = await call('/complete', key4, {
    uploadId: s.uploadId, strip: true, parts: s.parts.map(({ partNumber, etag }) => ({ partNumber, etag })),
  });
  check('single small part (< 5 MiB, last part) completes', smallDone.ok === true && smallDone.size === 300 * 1024, smallDone.error);

  // 4: signature checks.
  const key5 = `verify/${runId}/sig.bin`;
  const { uploadId: uid5 } = await call('/start', key5, {});
  const { urls: urls5 } = await call('/presign', key5, { uploadId: uid5, partNumbers: [1] });
  const tampered = urls5[1].replace('partNumber=1', 'partNumber=2');
  const tamperedRes = await fetch(tampered, { method: 'PUT', body: randomBytes(1024) });
  check('tampered presigned URL is rejected', tamperedRes.status === 403, `HTTP ${tamperedRes.status}`);
  const wrongKey = urls5[1].replace(`verify/${runId}/sig.bin`.split('/').map(encodeURIComponent).join('/'), `verify/${runId}/other.bin`);
  const wrongKeyRes = await fetch(wrongKey, { method: 'PUT', body: randomBytes(1024) });
  check('presigned URL cannot be reused for a different key', wrongKeyRes.status === 403, `HTTP ${wrongKeyRes.status}`);
  await call('/abort', key5, { uploadId: uid5 });

  // 5: CORS.
  if (corsOrigin !== 'skip') {
    const key6 = `verify/${runId}/cors.bin`;
    const { uploadId: uid6 } = await call('/start', key6, {});
    const { urls: urls6 } = await call('/presign', key6, { uploadId: uid6, partNumbers: [1] });
    const pre = await fetch(urls6[1], {
      method: 'OPTIONS',
      headers: { Origin: corsOrigin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-type' },
    });
    check(`CORS preflight allows PUT from ${corsOrigin}`, pre.ok && (pre.headers.get('access-control-allow-origin') ?? '') !== '',
      `HTTP ${pre.status} allow-origin=${pre.headers.get('access-control-allow-origin')}`);
    const put = await fetch(urls6[1], { method: 'PUT', body: randomBytes(1024), headers: { Origin: corsOrigin } });
    const exposed = (put.headers.get('access-control-expose-headers') ?? '').toLowerCase();
    check('bucket CORS exposes the ETag header to browsers', exposed.includes('etag'), `expose-headers="${exposed}"`);
    await call('/abort', key6, { uploadId: uid6 });
  }

  // cleanup objects
  for (const k of [key1, key2, key4]) await call('/delete', k, {});
}

try {
  await main();
} catch (err) {
  console.error(err);
  results.push({ name: 'harness', ok: false });
} finally {
  cleanup();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
