import type { Env } from './types';
import { EXPECTED_EMBEDDING_LENGTH } from './faceValidation';

/**
 * People/face clustering — the actual vector-similarity math (comparing face descriptors to
 * find matches) runs ENTIRELY CLIENT-SIDE in the admin's browser (see
 * apps/web/src/faceClusteringClient.ts), not in this Worker.
 *
 * HISTORY / WHY: this used to run server-side here, guarded by increasingly elaborate CPU-time
 * budgets (adaptive batch sizes, candidate-cluster caps, wall-clock guards, deterministic
 * dimension-operation budgets, early-exit optimizations...). Every one of those attempts still
 * eventually 503'd with Cloudflare's `Error 1102: Worker exceeded resource limits` once the
 * library grew large enough (the Workers Free plan hard-caps CPU time at just 10ms per request/
 * cron trigger — see developers.cloudflare.com/workers/platform/limits/), because there is no
 * batch size small enough to both (a) make real progress and (b) never risk exceeding 10ms of
 * REAL CPU time for an operation whose cost scales with however large the library has grown.
 * A phone/laptop browser has no such limit, and this is admin-only tooling (not per-visitor
 * page-load code), so the fix is architectural, not another tuning pass: this Worker now only
 * ever does cheap I/O (SELECT/UPDATE/INSERT), never the O(n) or O(n²) vector math itself.
 *
 * This file now only contains:
 *  - Pure I/O helpers to fetch the raw data the client needs (getClusterData) and to persist
 *    the client's already-computed results (applyClusteringResults).
 *  - countUnclusteredFaces(), a trivial COUNT(*) used by the People page for progress display.
 *
 * The distance/similarity formula itself (ported from vladmandic/human's src/face/match.ts) is
 * now duplicated in faceClusteringClient.ts on the web side, since these are two separate npm
 * packages (apps/worker and apps/web) with no shared-code build step in this repo — see that
 * file's own doc comment for the exact same math + rationale as this file used to have.
 */

/**
 * THE REAL ROOT CAUSE of "clustering never groups more than 2 photos, no real matches ever
 * found" (2026-08-03, discovered by directly inspecting production D1 data after 4 rounds of
 * platform-limit fixes still didn't resolve the reported symptoms): `new Float32Array(x)`
 * behaves COMPLETELY differently depending on what `x` actually is at runtime:
 *  - If `x` is a raw `ArrayBuffer`: the bytes are REINTERPRETED as packed 32-bit floats (a
 *    4096-byte buffer becomes 1024 floats) — this is what every BLOB-reading call in this file
 *    always assumed and was typed for (`ArrayBuffer` in every D1 row type below).
 *  - If `x` is instead ANY other typed array / array-like (e.g. a `Uint8Array` VIEW), the
 *    constructor instead COPIES ELEMENT VALUES ONE-FOR-ONE with NO byte reinterpretation — a
 *    4096-byte Uint8Array (4096 elements, each a raw byte 0-255) becomes a Float32Array of
 *    4096 elements, each just that byte's numeric value (0-255) cast to float — i.e. the
 *    individual BYTES of the real embedding, not the real (4-bytes-per-float) embedding values
 *    at all. Confirmed directly against production data: every single stored
 *    `person_clusters.centroid_embedding` was 16384 bytes (4096 floats, 4x too many) and EVERY
 *    ONE of those 4096 values was a plain integer in [0, 255] — the unmistakable signature of
 *    this exact bug, not real embedding data. Whatever D1/runtime detail causes `f.embedding`/
 *    `c.centroid_embedding` to arrive as something other than a plain `ArrayBuffer` in
 *    production (this repo's own D1 mocks in tests always hand back genuine `ArrayBuffer`s, so
 *    none of this feature's many unit tests ever could have caught it), the effect is that
 *    EVERY face/centroid this Worker has ever handed to the browser for clustering has been
 *    pure noise (raw bytes reinterpreted as garbage floats) rather than real face descriptors —
 *    explaining, in one stroke, every previously-reported symptom: clustering never grouping
 *    more than 1-2 photos (comparing noise to noise essentially never "matches"), merge
 *    suggestions finding nothing (same reason), and the escalating 503s (ever-more garbage
 *    clusters accumulating, each still needing to be fetched/converted/serialized every pass).
 *
 * FIX: `blobToFloat32Array()` below normalizes ANY BLOB value D1 hands back — whether it's a
 * genuine `ArrayBuffer` or some other `ArrayBufferView` — into a CORRECTLY byte-reinterpreted
 * Float32Array, by explicitly slicing out the view's own backing bytes before constructing the
 * Float32Array, rather than ever passing an ambiguous value straight into `new Float32Array()`.
 * ALL BLOB reads in this file now go through this helper. As defense-in-depth (in case some
 * other, still-unknown mechanism produces a wrong-length array in the future),
 * `applyClusteringResults()` also now HARD-REJECTS (never writes) any result whose
 * `centroidEmbedding` isn't exactly `EXPECTED_EMBEDDING_LENGTH` — so even if a future bug
 * produces garbage client-side, it can no longer silently reach the database.
 *
 * FOLLOW-UP (confirmed live via `wrangler tail` against production, 2026-08-03): even after the
 * ArrayBuffer/ArrayBufferView handling above, clustering STILL produced zero results — logging
 * the raw value's constructor revealed D1's binding API in THIS runtime actually hands BLOB
 * columns back as a plain JS `Array` of numbers (`constructor=Array`, `isView=false`, i.e.
 * neither an `ArrayBuffer` nor any `ArrayBufferView`) — a THIRD possible shape beyond the two
 * this function originally handled. Each element of that array is one raw BYTE (0-255) of the
 * BLOB, so `new Float32Array(plainArray)` hits the exact same "copy each element's value,
 * don't reinterpret bytes" behavior as the ArrayBufferView case (a plain array is also
 * array-like, so the Float32Array constructor treats it identically) — same 4x-inflated,
 * byte-value corruption, just from yet another possible runtime representation.
 */
export function blobToFloat32Array(blob: ArrayBuffer | ArrayBufferView | number[]): Float32Array {
  if (Array.isArray(blob)) {
    // A plain array of raw byte values (0-255) — build a real Uint8Array from it first, then
    // reinterpret ITS backing buffer as packed floats.
    return new Float32Array(Uint8Array.from(blob).buffer);
  }
  if (ArrayBuffer.isView(blob)) {
    // blob is some other typed array/view (Uint8Array, Buffer, etc.) — slice out exactly its
    // own backing bytes into a fresh, tightly-sized ArrayBuffer before reinterpreting, so the
    // result is correct regardless of the view's element type, offset, or any surrounding
    // buffer padding/pooling.
    return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
  }
  return new Float32Array(blob);
}

/**
 * Cosine similarity of two equal-length embedding vectors, in [-1, 1] (1 = identical
 * direction). Used to sanity-check a tag-based identity suggestion against the actual face
 * geometry before treating it as "confident" — see getUnnamedPeopleWithSuggestions(). Returns
 * 0 for a length mismatch or a zero-magnitude vector rather than throwing/NaN, so a
 * malformed/legacy-dimension centroid simply fails the confidence gate instead of blowing up.
 */
function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

/** Raw data needed to run one full clustering pass — see faceClusteringClient.ts. */
export interface ClusterDataFace {
  id: number;
  photoId: string;
  embedding: number[];
  /** The person this face is currently assigned to (null = still unclustered). Only meaningful
   *  when the caller requested ALL faces (`unclusteredOnly=false`); it's how the read-only
   *  "Recognition diagnostics" tool uses confirmed clusters as ground-truth labels. */
  personId: number | null;
}

export interface ClusterDataCluster {
  id: number;
  centroidEmbedding: number[];
  faceCount: number;
}

export interface ClusterData {
  faces: ClusterDataFace[];
  clusters: ClusterDataCluster[];
  /** Pass as `afterClusterId` on the next call to fetch the next page of clusters; null once
   *  every cluster has been returned. */
  nextClusterCursor: number | null;
  /** Pass as `afterFaceId` on the next call to fetch the next page of faces; null once every
   *  unclustered face has been returned (or `includeFaces` was false). */
  nextFaceCursor: number | null;
}

// Converting a BLOB embedding into a plain number[] (Array.from(new Float32Array(...))) is
// REAL synchronous CPU work — 512 floats per row — and so is JSON-encoding the resulting
// payload; both scale with however many cluster/face ROWS are fetched in one call, even though
// the SQL query itself is cheap I/O. A large library (thousands of clusters and/or unclustered
// faces) can make a single "fetch everything" call alone exceed the Workers Free plan's 10ms
// CPU-time limit purely from this marshalling work, with ZERO vector-similarity math involved —
// this is a DIFFERENT bug from (but the same failure class as) the CPU-time issues that moved
// the actual clustering math to the browser in the first place; see this file's top-of-file
// doc comment and repo memory for that earlier history. Fix: this endpoint is now CURSOR-
// PAGINATED (id-based, ORDER BY id ASC) — each call converts/serializes at most PAGE_SIZE rows
// of each kind, bounding the CPU cost of a SINGLE invocation regardless of total library size.
// The client (apps/web/src/api.ts's getFullClusterData()) loops calling this repeatedly,
// accumulating the full dataset across many small, safe requests before running the actual
// clustering/merge-suggestion math in the browser.
const PAGE_SIZE = 300;

/**
 * Fetches ONE PAGE of currently-unclustered faces and ONE PAGE of existing person clusters —
 * pure I/O plus bounded (PAGE_SIZE-capped) marshalling work, safe regardless of how large the
 * library has grown overall (see PAGE_SIZE's doc comment above for why marshalling itself,
 * not just the SQL query, needed to be bounded). `includeFaces=false` skips fetching faces
 * entirely for callers that only need cluster centroids (e.g. the merge-suggestions scan,
 * which never reads photo_faces at all). `unclusteredOnly=false` (added 2026-08-04 for the
 * "Rebuild All" deep-reclustering mode) drops the `WHERE person_id IS NULL` filter, returning
 * EVERY face regardless of current assignment — used when recomputing every cluster from
 * scratch using each face's REAL embedding (see faceClusteringClient.ts's
 * runDeepRebuildClustering()), rather than only the not-yet-clustered ones incremental
 * clustering cares about.
 */
export async function getClusterData(
  env: Env,
  includeFaces: boolean,
  afterClusterId = 0,
  afterFaceId = 0,
  unclusteredOnly = true
): Promise<ClusterData> {
  const { results: clusterRows } = await env.DB
    .prepare('SELECT id, centroid_embedding, face_count FROM person_clusters WHERE id > ? ORDER BY id ASC LIMIT ?')
    .bind(afterClusterId, PAGE_SIZE)
    .all<{ id: number; centroid_embedding: ArrayBuffer; face_count: number }>();

  const clusterRowsArr = clusterRows || [];
  const clusters: ClusterDataCluster[] = clusterRowsArr.map((c) => ({
    id: c.id,
    centroidEmbedding: Array.from(blobToFloat32Array(c.centroid_embedding)),
    faceCount: c.face_count,
  }));
  const nextClusterCursor = clusterRowsArr.length === PAGE_SIZE ? clusterRowsArr[clusterRowsArr.length - 1].id : null;

  if (!includeFaces) {
    return { faces: [], clusters, nextClusterCursor, nextFaceCursor: null };
  }

  const { results: faceRows } = await env.DB
    .prepare(
      unclusteredOnly
        ? `SELECT id, photo_id, person_id, embedding FROM photo_faces WHERE person_id IS NULL AND id > ? ORDER BY id ASC LIMIT ?`
        : `SELECT id, photo_id, person_id, embedding FROM photo_faces WHERE id > ? ORDER BY id ASC LIMIT ?`
    )
    .bind(afterFaceId, PAGE_SIZE)
    .all<{ id: number; photo_id: string; person_id: number | null; embedding: ArrayBuffer }>();

  const faceRowsArr = faceRows || [];
  const faces: ClusterDataFace[] = faceRowsArr.map((f) => ({
    id: f.id,
    photoId: f.photo_id,
    personId: f.person_id,
    embedding: Array.from(blobToFloat32Array(f.embedding)),
  }));
  const nextFaceCursor = faceRowsArr.length === PAGE_SIZE ? faceRowsArr[faceRowsArr.length - 1].id : null;

  return { faces, clusters, nextClusterCursor, nextFaceCursor };
}

export interface UnattachedPhoto {
  id: string;
  original_filename: string;
  file_type: string;
  capture_time: string;
  width: number | null;
  height: number | null;
  blur_placeholder: string | null;
  cache_version: number | null;
  event_slug: string;
  event_name: string;
  has_unclustered_faces: boolean;
}

/**
 * Returns ONE PAGE of photos with NO PERSON attached at all — neither an auto-detected face
 * assigned to a person (photo_faces.person_id) nor a manual tag (photo_person_tags) — across
 * every event, admin-wide (visibility doesn't matter here; this is admin-only tooling, same as
 * every other /admin/people/* route). This is the "unattached photos" list surfaced by the
 * People admin page so an admin can find photos that clustering/tagging has never touched and
 * bulk-assign them to a person, rather than only ever discovering them one event/photo at a
 * time. Cursor-paginated by `capture_time` (same descending-cursor pattern as GET /api/timeline)
 * since a library can have thousands of qualifying photos.
 *
 * Deliberately includes photos with detected-but-still-unclustered faces (`photo_faces` rows
 * that exist but have `person_id IS NULL`) — those photos are just as "nobody to look up by"
 * from an admin's perspective as photos with zero detected faces (e.g. faces too small/blurry to
 * cluster confidently yet, or the photo simply predates face detection running on it). The
 * returned `has_unclustered_faces` flag lets the UI distinguish the two cases in its messaging
 * (e.g. "3 faces detected, not yet identified" vs. "no faces detected") without changing which
 * photos qualify — both still need an admin to manually assign them to move forward.
 */
export async function getUnattachedPhotos(
  env: Env,
  cursor: string | null,
  limit: number
): Promise<{ photos: UnattachedPhoto[]; nextCursor: string | null }> {
  const cursorClause = cursor ? 'AND p.capture_time < ?' : '';
  const bindings: (string | number)[] = cursor ? [cursor, limit + 1] : [limit + 1];

  // Pin the ordered partial index: production's NULL selectivity estimates
  // otherwise favor deleted_at and sort the entire active library before LIMIT.
  const { results } = await env.DB
    .prepare(`
      SELECT p.id, p.original_filename, p.file_type, p.capture_time, p.width, p.height,
             p.blur_placeholder, p.cache_version, e.slug as event_slug, e.name as event_name,
             EXISTS(SELECT 1 FROM photo_faces pf WHERE pf.photo_id = p.id) as has_unclustered_faces
      FROM photos p INDEXED BY idx_photos_active_capture
      JOIN events e ON p.event_id = e.id
      WHERE p.deleted_at IS NULL
        AND p.upload_complete = 1
        AND NOT EXISTS (
          SELECT 1 FROM photo_faces pf
          WHERE pf.photo_id = p.id AND pf.person_id IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM photo_person_tags pt WHERE pt.photo_id = p.id
        )
        ${cursorClause}
      ORDER BY p.capture_time DESC
      LIMIT ?
    `)
    .bind(...bindings)
    .all<Omit<UnattachedPhoto, 'has_unclustered_faces'> & { has_unclustered_faces: number }>();

  const rows = results || [];
  const photos = rows.slice(0, limit).map((r) => ({ ...r, has_unclustered_faces: !!r.has_unclustered_faces }));
  const hasMore = rows.length > limit;
  const nextCursor = hasMore && photos.length > 0 ? photos[photos.length - 1].capture_time : null;

  return { photos, nextCursor };
}

/**
 * Unassigns every face from its person and deletes every person cluster — used before a full
 * "Rebuild All (Deep)" reclustering pass, which recomputes every cluster from scratch using
 * each face's real embedding rather than incrementally matching against existing (possibly
 * imperfect) clusters. Raw `photo_faces.embedding` rows are NEVER touched/deleted, only the
 * derived `person_id` assignment and `person_clusters` rows — fully recoverable by running
 * clustering again, nothing is permanently lost.
 */
export async function resetAllClusters(env: Env): Promise<{ facesUnassigned: number; clustersDeleted: number }> {
  const unassignResult = await env.DB
    .prepare('UPDATE photo_faces SET person_id = NULL WHERE person_id IS NOT NULL')
    .run();
  const deleteResult = await env.DB.prepare('DELETE FROM person_clusters').run();
  return {
    facesUnassigned: unassignResult.meta.changes ?? 0,
    clustersDeleted: deleteResult.meta.changes ?? 0,
  };
}

/**
 * Resets ONE cluster's auto-detected membership/centroid without deleting the person record
 * itself — unlike `DELETE /people/:personId` (which removes the person entirely, losing its
 * name/linked account/cover photo), this is for "this person's auto-clustering got polluted with
 * wrong faces, let it re-accumulate from scratch" while KEEPING the identity (name,
 * linked_user_email, cover_photo_id) intact so future automatic clustering and any existing
 * manual `photo_person_tags` for this person still resolve to the same named identity. Only
 * `photo_faces` rows (auto-detected) are unassigned — `photo_person_tags` (explicit manual
 * "this photo has this person in it" tags) are deliberately left untouched, since those
 * represent admin-verified ground truth, not a clustering byproduct to discard.
 */
export async function resetSingleCluster(env: Env, personId: number): Promise<{ facesUnassigned: number }> {
  const unassignResult = await env.DB
    .prepare('UPDATE photo_faces SET person_id = NULL WHERE person_id = ?')
    .bind(personId)
    .run();
  // Only zero out face_count — do NOT null the centroid. `centroid_embedding` is `BLOB NOT NULL`
  // (migration 023), so `SET centroid_embedding = NULL` throws SQLITE_CONSTRAINT and made this
  // whole endpoint 500. The stale centroid is now simply IGNORED everywhere it would matter: the
  // client clustering/merge-suggestion scans skip any cluster with `faceCount <= 0` (see
  // faceClusteringClient.ts), and the first face re-assigned to this person overwrites the
  // centroid outright (incorporateEmbedding() uses weight 1 when count is 0). Keeping the row
  // intact preserves the person's identity (name, linked account, cover photo, manual tags),
  // which is the entire point of a per-person reset vs. a full delete.
  await env.DB
    .prepare("UPDATE person_clusters SET face_count = 0, updated_at = datetime('now') WHERE id = ?")
    .bind(personId)
    .run();
  return {
    facesUnassigned: unassignResult.meta.changes ?? 0,
  };
}

/** One cluster's final state after the client's greedy-clustering pass, ready to persist. */
export interface ClusterResult {
  /** null = brand-new cluster (never existed before this pass); otherwise an existing cluster id. */
  clusterId: number | null;
  centroidEmbedding: number[];
  faceCount: number;
  /** photo_faces.id values to assign to this cluster (only the NEWLY assigned ones this pass). */
  addedFaceIds: number[];
  /** Required (and only used) when clusterId is null — becomes the new cluster's cover photo. */
  coverPhotoId?: string;
}

// Same drift-safeguard as apps/web/src/faceClusteringClient.ts's CENTROID_UPDATE_CAP (kept in
// sync manually — see that file's doc comment for the full "runaway 2354-face cluster"
// incident this prevents): once a cluster has this many members, each ADDITIONAL face still
// nudges the centroid by a fixed ~1/30 weight instead of an ever-shrinking 1/n one, so a
// large cluster's centroid stays representative of its RECENT members rather than freezing
// into an over-generic average of its entire history. Used here for manual "assign this photo
// to this person" actions (see assignPhotosToPerson()) so a manual correction "teaches" the
// centroid the same safe way automatic clustering does.
const CENTROID_UPDATE_CAP = 30;

/** Incorporates one new member embedding into a running centroid using the same drift-capped
 *  weighted-average formula as the client-side clustering algorithm (see CENTROID_UPDATE_CAP's
 *  doc comment) — used when a human manually assigns a face to a person, so that correction
 *  actually "teaches" the person's centroid instead of leaving it stale. */
function incorporateEmbedding(centroid: Float32Array, count: number, embedding: Float32Array): { centroid: Float32Array; count: number } {
  const newCount = count + 1;
  const weight = 1 / Math.min(newCount, CENTROID_UPDATE_CAP);
  const newCentroid = new Float32Array(centroid.length);
  for (let d = 0; d < newCentroid.length; d++) {
    newCentroid[d] = centroid[d] + (embedding[d] - centroid[d]) * weight;
  }
  return { centroid: newCentroid, count: newCount };
}

// Defensive cap on how many faces one manual assignment call will process — this is meant for
// "assign a photo (usually 1, occasionally a few faces) to a person", NOT a bulk-reclustering
// tool (that's what "Cluster Now" is for) — each face touched costs a handful of D1 calls
// (read + person_id update + possible old-cluster shrink/delete), so an unbounded list here
// could itself approach the Workers Free plan's 50-subrequests-per-request limit (see repo
// docs for the multi-round history of hitting that exact limit elsewhere in this feature).
export const MAX_MANUAL_ASSIGN_FACES = 40;

/**
 * Manually assigns EVERY photo_faces row belonging to the given photos to `targetPersonId` —
 * used when an admin corrects a mistake (a photo's face was never clustered, or landed under
 * the wrong person) via an "Assign to this person" action in the UI. Takes photo ids (not raw
 * face ids) since that's what the admin actually picks in the UI (a photo, not an individual
 * detected face) — most photos have exactly one face, but this resolves ALL faces on each given
 * photo so a multi-face photo doesn't leave some faces behind. For each face:
 *  1. If it currently belongs to a DIFFERENT cluster, that cluster's face_count is decremented
 *     (and the cluster deleted entirely if it reaches 0) — its centroid is NOT recomputed
 *     backward, since precisely undoing a running average without replaying its full history
 *     isn't possible; a stale centroid missing one member is a negligible, self-correcting
 *     drift (the next full "Cluster Now" recomputes everything from scratch anyway).
 *  2. The face's `person_id` is set to `targetPersonId`.
 *  3. `targetPersonId`'s centroid/face_count are updated via `incorporateEmbedding()` — this is
 *     the "the model should learn from that" behavior: a manual correction directly teaches the
 *     target person's centroid using the exact same drift-safe formula automatic clustering
 *     uses, so future automatic clustering passes benefit from the correction too.
 * Faces already belonging to `targetPersonId` are skipped (no-op, not double-counted).
 */
export async function assignPhotosToPerson(
  env: Env,
  targetPersonId: number,
  photoIds: string[]
): Promise<{ assigned: number; skipped: number }> {
  const target = await env.DB
    .prepare('SELECT centroid_embedding, face_count FROM person_clusters WHERE id = ?')
    .bind(targetPersonId)
    .first<{ centroid_embedding: ArrayBuffer; face_count: number }>();
  if (!target) {
    throw new Error(`Person ${targetPersonId} not found`);
  }

  const boundedPhotoIds = photoIds.slice(0, MAX_MANUAL_ASSIGN_FACES);
  const faceRows: { id: number; embedding: ArrayBuffer; person_id: number | null }[] = [];
  for (const photoIdChunk of chunk(boundedPhotoIds, FACE_ID_CHUNK_SIZE)) {
    if (photoIdChunk.length === 0) continue;
    const placeholders = photoIdChunk.map(() => '?').join(',');
    const { results } = await env.DB
      .prepare(`SELECT id, embedding, person_id FROM photo_faces WHERE photo_id IN (${placeholders})`)
      .bind(...photoIdChunk)
      .all<{ id: number; embedding: ArrayBuffer; person_id: number | null }>();
    faceRows.push(...(results || []));
  }
  // Defense-in-depth: even if a caller passes more photoIds than MAX_MANUAL_ASSIGN_FACES worth
  // of faces (e.g. several multi-face photos), still cap the actual per-face work performed.
  const boundedFaceRows = faceRows.slice(0, MAX_MANUAL_ASSIGN_FACES);

  let centroid = blobToFloat32Array(target.centroid_embedding);
  let count = target.face_count;
  let assigned = 0;
  let skipped = 0;

  for (const face of boundedFaceRows) {
    if (face.person_id === targetPersonId) {
      skipped++;
      continue;
    }
    if (blobToFloat32Array(face.embedding).length !== EXPECTED_EMBEDDING_LENGTH) {
      console.error(`assignPhotosToPerson: skipping face ${face.id} with a malformed embedding length`);
      skipped++;
      continue;
    }

    if (face.person_id !== null) {
      const oldCluster = await env.DB
        .prepare('SELECT face_count FROM person_clusters WHERE id = ?')
        .bind(face.person_id)
        .first<{ face_count: number }>();
      if (oldCluster) {
        const newOldCount = oldCluster.face_count - 1;
        if (newOldCount <= 0) {
          await env.DB.prepare('DELETE FROM person_clusters WHERE id = ?').bind(face.person_id).run();
        } else {
          await env.DB
            .prepare("UPDATE person_clusters SET face_count = ?, updated_at = datetime('now') WHERE id = ?")
            .bind(newOldCount, face.person_id)
            .run();
        }
      }
    }

    await env.DB.prepare('UPDATE photo_faces SET person_id = ? WHERE id = ?').bind(targetPersonId, face.id).run();

    const embedding = blobToFloat32Array(face.embedding);
    const updated = incorporateEmbedding(centroid, count, embedding);
    centroid = updated.centroid;
    count = updated.count;
    assigned++;
  }

  if (assigned > 0) {
    await env.DB
      .prepare("UPDATE person_clusters SET centroid_embedding = ?, face_count = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(centroid.buffer, count, targetPersonId)
      .run();
  }

  return { assigned, skipped };
}

/**
 * Merges one or more source person_clusters into a target cluster (e.g. an admin recognizes
 * two groups are the same real person and combines them) — reassigns every source face to the
 * target and deletes the source clusters.
 *
 * "The model should learn from that": the target's centroid is recomputed as a proper WEIGHTED
 * AVERAGE of the target's and every source's existing centroids, weighted by each one's
 * face_count — mathematically equivalent to averaging every individual member face's embedding
 * directly (since each stored centroid is already the true average of its own members), without
 * needing to re-fetch every individual face's embedding (cheap regardless of how many photos
 * either person has — a merge of two people with thousands of photos each costs the same
 * handful of D1 calls as merging two people with 2 photos each, unlike a naive "average every
 * member face" approach which would scale with total photo count and risk the same CPU-time/
 * subrequest limits documented elsewhere in this feature's history).
 */
export async function mergeClusters(env: Env, targetPersonId: number, sourcePersonIds: number[]): Promise<{ facesMoved: number }> {
  const idsToMerge = sourcePersonIds.filter((id) => id !== targetPersonId);
  if (idsToMerge.length === 0) {
    return { facesMoved: 0 };
  }

  const target = await env.DB
    .prepare('SELECT centroid_embedding, face_count, name, linked_user_email FROM person_clusters WHERE id = ?')
    .bind(targetPersonId)
    .first<{ centroid_embedding: ArrayBuffer; face_count: number; name: string | null; linked_user_email: string | null }>();
  if (!target) {
    throw new Error(`Person ${targetPersonId} not found`);
  }

  const placeholders = idsToMerge.map(() => '?').join(',');
  const { results: sourceRows } = await env.DB
    .prepare(`SELECT id, centroid_embedding, face_count, name, linked_user_email FROM person_clusters WHERE id IN (${placeholders})`)
    .bind(...idsToMerge)
    .all<{ id: number; centroid_embedding: ArrayBuffer; face_count: number; name: string | null; linked_user_email: string | null }>();

  // Which surviving name/linked account to keep after the merge: prefer the target's own value
  // if it already has one (e.g. merging a stray "Unnamed" duplicate into an already-named
  // person shouldn't blank it out), otherwise fall back to the first source that has one set —
  // this is what lets an admin merge an "Unnamed" group into a named one (or vice versa)
  // without having to separately re-type the name/email afterward.
  const resolvedName = target.name ?? sourceRows?.find((s) => s.name)?.name ?? null;
  const resolvedLinkedUserEmail = target.linked_user_email ?? sourceRows?.find((s) => s.linked_user_email)?.linked_user_email ?? null;

  const targetCentroid = blobToFloat32Array(target.centroid_embedding);
  const weightedSum = new Float64Array(targetCentroid.length);
  for (let d = 0; d < targetCentroid.length; d++) {
    weightedSum[d] = targetCentroid[d] * target.face_count;
  }
  let totalCount = target.face_count;

  for (const source of sourceRows || []) {
    const sourceCentroid = blobToFloat32Array(source.centroid_embedding);
    if (sourceCentroid.length !== targetCentroid.length) {
      // A malformed/legacy-dimension source centroid can't be safely averaged in — its faces
      // still get moved below (they're individually valid, correctly-dimensioned rows; only
      // this cluster's OWN centroid was untrustworthy), just excluded from the weighted-average
      // math so it can't corrupt the target's centroid.
      console.error(`mergeClusters: excluding source cluster ${source.id} from centroid averaging (malformed centroid length ${sourceCentroid.length})`);
      continue;
    }
    for (let d = 0; d < weightedSum.length; d++) {
      weightedSum[d] += sourceCentroid[d] * source.face_count;
    }
    totalCount += source.face_count;
  }

  const newCentroid = new Float32Array(weightedSum.length);
  for (let d = 0; d < newCentroid.length; d++) {
    newCentroid[d] = totalCount > 0 ? weightedSum[d] / totalCount : targetCentroid[d];
  }

  await env.DB
    .prepare(`UPDATE photo_faces SET person_id = ? WHERE person_id IN (${placeholders})`)
    .bind(targetPersonId, ...idsToMerge)
    .run();

  // Move manual photo tags (photo_person_tags) from the sources to the target too — without
  // this, a source cluster's manual tags would simply be lost (photo_person_tags.person_id has
  // ON DELETE CASCADE, so deleting the source row below would silently delete its tag rows
  // rather than reassigning them). First remove any (photo, source) tag whose photo ALREADY has
  // a (photo, target) tag, since photo_person_tags's primary key is (photo_id, person_id) and
  // the UPDATE below would otherwise try to create a duplicate for that photo.
  await env.DB
    .prepare(`
      DELETE FROM photo_person_tags
      WHERE person_id IN (${placeholders})
        AND photo_id IN (SELECT photo_id FROM photo_person_tags WHERE person_id = ?)
    `)
    .bind(...idsToMerge, targetPersonId)
    .run();
  await env.DB
    .prepare(`UPDATE photo_person_tags SET person_id = ? WHERE person_id IN (${placeholders})`)
    .bind(targetPersonId, ...idsToMerge)
    .run();

  // Delete the source clusters BEFORE writing the resolved name/linked_user_email onto the
  // target — idx_person_clusters_linked_user_email is a UNIQUE index on linked_user_email, and
  // if a source cluster's email is being carried over to the target (see resolvedLinkedUserEmail
  // above), updating the target FIRST would briefly leave TWO rows (target + not-yet-deleted
  // source) with the SAME non-null linked_user_email, violating that unique constraint and
  // failing the whole merge with a 500 — this bit production (confirmed via a genuine
  // SQLITE_CONSTRAINT error from D1) shortly after the name/email carry-over behavior was
  // added. Deleting the source row first removes the conflict before the target ever holds the
  // duplicate value.
  await env.DB.prepare(`DELETE FROM person_clusters WHERE id IN (${placeholders})`).bind(...idsToMerge).run();

  const countRow = await env.DB
    .prepare('SELECT COUNT(*) as count FROM photo_faces WHERE person_id = ?')
    .bind(targetPersonId)
    .first<{ count: number }>();

  await env.DB
    .prepare("UPDATE person_clusters SET centroid_embedding = ?, face_count = ?, name = ?, linked_user_email = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(newCentroid.buffer, countRow?.count || 0, resolvedName, resolvedLinkedUserEmail, targetPersonId)
    .run();

  return { facesMoved: countRow?.count || 0 };
}

// D1 (SQLite) has a bound-parameter-count limit per statement; chunk large face-id lists the
// same way photoDeletion.ts already does for DELETE statements, to stay well under it.
const FACE_ID_CHUNK_SIZE = 90;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Persists the client's already-computed clustering results — pure I/O (INSERT/UPDATE), no
 * vector math. See ClusterResult above for the shape the client sends.
 *
 * Defense-in-depth: HARD-REJECTS (skips, never writes) any result whose `centroidEmbedding`
 * isn't exactly `EXPECTED_EMBEDDING_LENGTH` (512) — see this file's top-of-file doc comment
 * for the exact production incident this guards against (a read-side bug once silently fed
 * 4x-too-long, garbage "embeddings" all the way through clustering and into the database).
 * Even with that read-side bug now fixed, this guard ensures no future, still-unknown bug can
 * ever again silently write a malformed centroid — better to lose one cluster update/skip one
 * new cluster than to permanently corrupt matching for that person going forward.
 */
export async function applyClusteringResults(env: Env, results: ClusterResult[]): Promise<{ facesAssigned: number; rejected: number }> {
  let facesAssigned = 0;
  let rejected = 0;

  for (const result of results) {
    if (result.centroidEmbedding.length !== EXPECTED_EMBEDDING_LENGTH) {
      console.error(
        `Rejected clustering result with malformed centroidEmbedding length ${result.centroidEmbedding.length} (expected ${EXPECTED_EMBEDDING_LENGTH})`
      );
      rejected++;
      continue;
    }

    let clusterId = result.clusterId;

    if (clusterId === null) {
      const inserted = await env.DB
        .prepare('INSERT INTO person_clusters (centroid_embedding, face_count, cover_photo_id) VALUES (?, ?, ?) RETURNING id')
        .bind(new Float32Array(result.centroidEmbedding).buffer, result.faceCount, result.coverPhotoId ?? null)
        .first<{ id: number }>();
      if (!inserted) continue;
      clusterId = inserted.id;
    } else {
      await env.DB
        .prepare("UPDATE person_clusters SET centroid_embedding = ?, face_count = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(new Float32Array(result.centroidEmbedding).buffer, result.faceCount, clusterId)
        .run();
    }

    for (const idChunk of chunk(result.addedFaceIds, FACE_ID_CHUNK_SIZE)) {
      if (idChunk.length === 0) continue;
      const placeholders = idChunk.map(() => '?').join(',');
      await env.DB
        .prepare(`UPDATE photo_faces SET person_id = ? WHERE id IN (${placeholders})`)
        .bind(clusterId, ...idChunk)
        .run();
      facesAssigned += idChunk.length;
    }
  }

  return { facesAssigned, rejected };
}

/** Count of faces still awaiting clustering — used by the People page for progress display. */
export async function countUnclusteredFaces(env: Env): Promise<number> {
  const row = await env.DB
    .prepare('SELECT COUNT(*) as count FROM photo_faces WHERE person_id IS NULL')
    .first<{ count: number }>();
  return row?.count ?? 0;
}

// Every embedding is a Float32Array BLOB, so its expected byte length is dims * 4 bytes/float.
// The CURRENT model is the ArcFace ONNX recognition model: 512 dims -> 2048 bytes (see
// faceValidation.ts's EXPECTED_EMBEDDING_LENGTH doc comment for the full history). This app
// switched face-embedding models TWICE: face-api.js's 128-dim FaceRecognitionNet (512 bytes) ->
// @vladmandic/human's 1024-dim FaceRes descriptor (4096 bytes) -> the current 512-dim ArcFace
// (2048 bytes). Rows/clusters created under EITHER older model (`faces_processed_at` was already
// set, so the backfill scan never revisits them) are stuck with a differently-sized
// embedding/centroid forever — and comparing two different-length BLOBs is meaningless (they're
// separate models with separately-trained dimensions), which is why humanDistance()/
// humanSimilarity() refuse to compare mismatched lengths at all. In practice a genuine "same
// person" match against a pre-switch cluster scores as near-total strangers, which is exactly
// why merge suggestions/clustering can find literally 0 matches for people who obviously DO
// recur in the library: their older photos are still tagged with an incomparable embedding.
// "Legacy" below therefore means any row whose byte length is NOT the current 2048 — covering
// BOTH earlier formats.
const EXPECTED_EMBEDDING_BYTES = EXPECTED_EMBEDDING_LENGTH * 4;

/** Number of photo_faces rows and person_clusters rows still using a legacy embedding format —
 *  i.e. any row whose byte length isn't the current 512-dim ArcFace 2048 bytes, covering both
 *  the older face-api.js (128-dim) and @vladmandic/human (1024-dim) formats (see
 *  EXPECTED_EMBEDDING_BYTES doc comment above) — surfaced to the admin so they know why "same
 *  person" matches might be silently missing, and so they can trigger resetLegacyFaces() to fix
 *  it. `corruptedClusters` counts a SEPARATE, worse problem:
 *  clusters whose centroid is already the CORRECT byte length but contains `NaN` values — see
 *  findCorruptedClusterIds()'s doc comment below for exactly how this happens. */
export interface LegacyFaceStats {
  legacyFaces: number;
  legacyClusters: number;
  corruptedClusters: number;
}

/**
 * Finds person_clusters whose centroid_embedding is the CORRECT byte length (so
 * getLegacyFaceStats()'s simple LENGTH() check misses them) but contains `NaN` in one or more
 * dimensions — this happens when a legacy (128-dim) face was, before humanDistance()'s
 * dimension-mismatch guard existed (see faceClusteringClient.ts's doc comment on humanDistance
 * for the full incident), incorrectly matched via a truncated 128-dim-only comparison into an
 * otherwise-healthy 1024-dim cluster: the running-average centroid update indexes the new
 * face's embedding by the EXISTING (1024-dim) cluster's length, so reading past the shorter
 * legacy embedding's end produces `undefined`, and `undefined - number` is `NaN` — permanently
 * corrupting that cluster's centroid in every dimension beyond 128, silently breaking ALL
 * future comparisons against it (a `NaN` in any operand makes every comparison false, so a
 * corrupted cluster can never again match a genuinely-matching face, forcing new near-duplicate
 * clusters to form for what should be the same person — the "lots of 2-photo duplicate people"
 * symptom this exists to catch). Deliberately does the NaN check in JS after fetching each
 * candidate cluster's raw bytes, since SQLite has no portable way to test individual float32
 * BLOB elements for NaN.
 */
async function findCorruptedClusterIds(env: Env): Promise<number[]> {
  const { results } = await env.DB
    .prepare('SELECT id, centroid_embedding FROM person_clusters WHERE LENGTH(centroid_embedding) = ?')
    .bind(EXPECTED_EMBEDDING_BYTES)
    .all<{ id: number; centroid_embedding: ArrayBuffer }>();

  return (results || [])
    .filter((row) => blobToFloat32Array(row.centroid_embedding).some((v) => Number.isNaN(v)))
    .map((row) => row.id);
}

export async function getLegacyFaceStats(env: Env): Promise<LegacyFaceStats> {
  const [faceRow, clusterRow, corruptedClusterIds] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) as count FROM photo_faces WHERE LENGTH(embedding) != ?')
      .bind(EXPECTED_EMBEDDING_BYTES)
      .first<{ count: number }>(),
    env.DB.prepare('SELECT COUNT(*) as count FROM person_clusters WHERE LENGTH(centroid_embedding) != ?')
      .bind(EXPECTED_EMBEDDING_BYTES)
      .first<{ count: number }>(),
    findCorruptedClusterIds(env),
  ]);
  return {
    legacyFaces: faceRow?.count ?? 0,
    legacyClusters: clusterRow?.count ?? 0,
    corruptedClusters: corruptedClusterIds.length,
  };
}

/**
 * One-time repair for the legacy-embedding-dimension problem described above. There is no way
 * to "fix" an old 128-dim embedding in place — the original descriptor values are simply the
 * wrong shape for the new model, and can only be regenerated by re-running face DETECTION
 * (client-side, see faceDetection.ts) on the original photo. So this:
 *  1. Deletes every photo_faces row with a legacy-dimension embedding, and resets that photo's
 *     `faces_processed_at` back to NULL so it's picked up again by the next "Scan Library for
 *     Faces" backfill pass (which will re-detect it fresh under the current model).
 *  2. Deletes every person_clusters row with a legacy-dimension centroid (their membership is
 *     gone anyway once step 1 deletes their member faces; a cluster's centroid also can't be
 *     "fixed" in place, since it's an average of embeddings that no longer exist in a
 *     comparable form) — any *other*, correctly-dimensioned faces that had been (incorrectly,
 *     via truncated-comparison) assigned to that legacy cluster are unassigned back to
 *     unclustered (`person_id = NULL`) rather than deleted, so they simply get a chance to
 *     re-cluster correctly on the next "Cluster Now" pass.
 *  3. Deletes every person_clusters row whose centroid is already NaN-corrupted (see
 *     findCorruptedClusterIds() above) — unlike step 2, ALL of that cluster's member faces are
 *     unassigned back to unclustered (not deleted), since those faces themselves are perfectly
 *     valid, correctly-dimensioned data; only the cluster's centroid/grouping is untrustworthy.
 * Pure I/O, safe to run repeatedly (a no-op once no legacy/corrupted rows remain).
 */
export async function resetLegacyFaces(env: Env): Promise<{ facesReset: number; clustersRemoved: number }> {
  const [{ results: legacyClusterRows }, corruptedClusterIds] = await Promise.all([
    env.DB.prepare('SELECT id FROM person_clusters WHERE LENGTH(centroid_embedding) != ?')
      .bind(EXPECTED_EMBEDDING_BYTES)
      .all<{ id: number }>(),
    findCorruptedClusterIds(env),
  ]);
  const legacyClusterIds = [...new Set([...(legacyClusterRows || []).map((r) => r.id), ...corruptedClusterIds])];

  for (const idChunk of chunk(legacyClusterIds, FACE_ID_CHUNK_SIZE)) {
    if (idChunk.length === 0) continue;
    const placeholders = idChunk.map(() => '?').join(',');
    await env.DB
      .prepare(`UPDATE photo_faces SET person_id = NULL WHERE person_id IN (${placeholders})`)
      .bind(...idChunk)
      .run();
    await env.DB
      .prepare(`DELETE FROM person_clusters WHERE id IN (${placeholders})`)
      .bind(...idChunk)
      .run();
  }

  const { results: legacyFaceRows } = await env.DB
    .prepare('SELECT DISTINCT photo_id FROM photo_faces WHERE LENGTH(embedding) != ?')
    .bind(EXPECTED_EMBEDDING_BYTES)
    .all<{ photo_id: string }>();
  const legacyPhotoIds = (legacyFaceRows || []).map((r) => r.photo_id);

  await env.DB
    .prepare('DELETE FROM photo_faces WHERE LENGTH(embedding) != ?')
    .bind(EXPECTED_EMBEDDING_BYTES)
    .run();

  for (const idChunk of chunk(legacyPhotoIds, FACE_ID_CHUNK_SIZE)) {
    if (idChunk.length === 0) continue;
    const placeholders = idChunk.map(() => '?').join(',');
    await env.DB
      .prepare(`UPDATE photos SET faces_processed_at = NULL WHERE id IN (${placeholders})`)
      .bind(...idChunk)
      .run();
  }

  return { facesReset: legacyPhotoIds.length, clustersRemoved: legacyClusterIds.length };
}

/** A single named person tagged on a photo, for display (e.g. PhotoDetail's Info sheet). */
export interface PhotoPerson {
  id: number;
  name: string;
}

/**
 * Returns every NAMED person appearing on a photo, combining both sources of "this person is in
 * this photo": automatically detected faces (photo_faces.person_id) AND manual admin tags
 * (photo_person_tags — see migration 026's doc comment for why manual tags are a separate table
 * rather than fake photo_faces rows). Deliberately excludes still-unnamed clusters (an
 * un-reviewed automatic grouping isn't a meaningful "who is this" answer for a viewer to see),
 * and de-duplicates a person appearing via both an automatic face AND a manual tag on the same
 * photo into a single entry.
 */
export async function getPhotoPeople(env: Env, photoId: string): Promise<PhotoPerson[]> {
  // Keep the membership IDs outermost so SQLite seeks clusters instead of scanning them.
  const { results } = await env.DB
    .prepare(`
      SELECT DISTINCT pc.id, pc.name
      FROM (
        SELECT person_id FROM photo_faces WHERE photo_id = ? AND person_id IS NOT NULL
        UNION
        SELECT person_id FROM photo_person_tags WHERE photo_id = ?
      ) ids
      CROSS JOIN person_clusters pc ON pc.id = ids.person_id
      WHERE pc.name IS NOT NULL
      ORDER BY pc.name COLLATE NOCASE
    `)
    .bind(photoId, photoId)
    .all<PhotoPerson>();
  return results || [];
}

/**
 * Copies people tags across exact-content duplicate photos (same `file_hash`, computed
 * client-side at upload time — see GET /admin/photos/duplicates' doc comment) so tagging/
 * clustering one copy doesn't have to be redone by hand for every other event the same photo
 * was also uploaded to (e.g. a photo shared into both "Evil8" and "TBT Event"). For each group
 * of photos sharing a `file_hash`, computes the UNION of every NAMED person already identified
 * on ANY photo in the group (via either an auto-detected face or a manual tag — the same two
 * sources getPhotoPeople() combines) and adds a manual `photo_person_tags` row for that person
 * on every OTHER photo in the group missing it. Deliberately additive/manual-tag-only (never
 * touches photo_faces or centroids): a duplicate photo may have entirely different photo_faces
 * rows (each is a separately re-detected/uploaded file, even though the bytes are identical),
 * and this operation's job is only to make sure a person already confirmed on one copy is also
 * reflected on its siblings, not to run face-detection math. Safe to re-run repeatedly (a no-op
 * once every duplicate group is already fully in sync) since it uses `INSERT OR IGNORE`.
 */
export async function syncPeopleAcrossDuplicates(env: Env): Promise<{ groupsSynced: number; tagsAdded: number }> {
  // Two ways photos can share an image, and BOTH matter here:
  //
  //  - same file_hash: the same file uploaded twice, independently.
  //  - copy relationship: a bulk-copy row and the photo it points at via
  //    source_photo_id (plus any sibling copies of the same source).
  //
  // The copy case has to be listed explicitly because copies deliberately carry
  // no file_hash — see migration 028 and GET /missing-file-hash. Grouping on the
  // hash alone would silently stop syncing people onto copies, which is the one
  // place copies genuinely SHOULD be treated as the same picture: it is literally
  // the same file, so it shows the same faces.
  //
  // Note the asymmetry this encodes, and it is the point: copies belong together
  // for CONTENT purposes (people), but not for CLEANUP purposes (the duplicates
  // page, which offers to delete all but one of a group).
  const { results: dupPhotoRows } = await env.DB
    .prepare(`
      SELECT id, file_hash, source_photo_id
      FROM photos
      WHERE deleted_at IS NULL
        AND (
          file_hash IN (
            SELECT file_hash FROM photos
            WHERE deleted_at IS NULL AND file_hash IS NOT NULL
            GROUP BY file_hash
            HAVING COUNT(*) > 1
          )
          OR source_photo_id IS NOT NULL
          OR id IN (SELECT source_photo_id FROM photos WHERE source_photo_id IS NOT NULL AND deleted_at IS NULL)
        )
    `)
    .all<{ id: string; file_hash: string | null; source_photo_id: string | null }>();

  // Grouping needs a union, not a single key: a SOURCE photo has a file_hash (it
  // is a real upload) while its copies have none, so keying each row on "hash, or
  // else root id" would file them into separate groups and sync nothing between
  // them — the exact case this function exists for.
  //
  // Union by root id where a copy relationship exists, by hash otherwise, then
  // merge the two whenever one photo carries both (a photo that was uploaded
  // twice AND copied elsewhere).
  const rows = dupPhotoRows || [];
  const rootOf = new Map<string, string>();
  for (const row of rows) rootOf.set(row.id, row.source_photo_id ?? row.id);

  const groupKeyOf = new Map<string, string>();   // photo id -> group key
  const hashGroupKey = new Map<string, string>(); // file_hash -> group key
  for (const row of rows) {
    const root = rootOf.get(row.id)!;
    const key = `root:${root}`;
    groupKeyOf.set(row.id, key);
    // A hash seen on any member ties that whole hash-group to this key too.
    if (row.file_hash && !hashGroupKey.has(row.file_hash)) hashGroupKey.set(row.file_hash, key);
  }
  for (const row of rows) {
    if (!row.file_hash) continue;
    const viaHash = hashGroupKey.get(row.file_hash);
    if (viaHash) groupKeyOf.set(row.id, viaHash);
  }

  const photosByHash = new Map<string, string[]>();
  for (const row of rows) {
    const key = groupKeyOf.get(row.id)!;
    const list = photosByHash.get(key) || [];
    list.push(row.id);
    photosByHash.set(key, list);
  }

  let groupsSynced = 0;
  let tagsAdded = 0;

  for (const photoIds of photosByHash.values()) {
    if (photoIds.length < 2) continue;

    const placeholders = photoIds.map(() => '?').join(',');
    const { results: peopleRows } = await env.DB
      .prepare(`
        SELECT DISTINCT photo_id, person_id FROM (
          SELECT photo_id, person_id FROM photo_faces WHERE photo_id IN (${placeholders}) AND person_id IS NOT NULL
          UNION
          SELECT photo_id, person_id FROM photo_person_tags WHERE photo_id IN (${placeholders})
        )
        WHERE person_id IN (SELECT id FROM person_clusters WHERE name IS NOT NULL)
      `)
      .bind(...photoIds, ...photoIds)
      .all<{ photo_id: string; person_id: number }>();

    const allPersonIds = new Set((peopleRows || []).map((r) => r.person_id));
    if (allPersonIds.size === 0) continue;

    const existingByPhoto = new Map<string, Set<number>>();
    for (const row of peopleRows || []) {
      if (!existingByPhoto.has(row.photo_id)) existingByPhoto.set(row.photo_id, new Set());
      existingByPhoto.get(row.photo_id)!.add(row.person_id);
    }

    let groupChanged = false;
    for (const photoId of photoIds) {
      const existing = existingByPhoto.get(photoId) || new Set<number>();
      for (const personId of allPersonIds) {
        if (existing.has(personId)) continue;
        await env.DB
          .prepare('INSERT OR IGNORE INTO photo_person_tags (photo_id, person_id) VALUES (?, ?)')
          .bind(photoId, personId)
          .run();
        tagsAdded++;
        groupChanged = true;
      }
    }
    if (groupChanged) groupsSynced++;
  }

  return { groupsSynced, tagsAdded };
}

/**
 * Replaces the full set of MANUALLY tagged people on a photo (photo_person_tags only — never
 * touches photo_faces/automatic detections). Used by the admin "Tag people" editor on
 * PhotoDetail, which always submits the complete desired set rather than one-at-a-time add/
 * remove calls, so a plain delete-then-insert is simplest and avoids any drift between the UI's
 * local state and the stored rows.
 */
export async function setManualPhotoPersonTags(env: Env, photoId: string, personIds: number[]): Promise<void> {
  await env.DB.prepare('DELETE FROM photo_person_tags WHERE photo_id = ?').bind(photoId).run();

  const uniqueIds = [...new Set(personIds)];
  for (const id of uniqueIds) {
    await env.DB
      .prepare('INSERT INTO photo_person_tags (photo_id, person_id) VALUES (?, ?)')
      .bind(photoId, id)
      .run();
  }
}

// Cloudflare D1 caps bound parameters per statement; used below to keep each bulk-tag INSERT
// well under that limit even for a large multi-select + multi-person combination.
const BULK_TAG_CHUNK_SIZE = 90;

/**
 * ADDS (never replaces or removes) one or more people as manually-tagged on every given photo —
 * used by the gallery's multi-select "Tag people" bulk action, where an admin/editor selects a
 * batch of photos (e.g. everyone at a group event) and tags one or more people across all of
 * them at once. Deliberately additive rather than a bulk version of setManualPhotoPersonTags()'s
 * replace-the-whole-set behavior: a bulk action must never silently wipe out tags a photo
 * already had from a previous, unrelated tagging pass (e.g. one photo in the batch already had
 * someone else tagged individually on PhotoDetail) just because it happened to also be part of
 * this selection. `INSERT OR IGNORE` naturally no-ops any (photo, person) pair already tagged,
 * so this is safe to call repeatedly / on overlapping selections.
 */
export async function addManualPhotoPersonTags(env: Env, photoIds: string[], personIds: number[]): Promise<void> {
  const uniquePhotoIds = [...new Set(photoIds)];
  const uniquePersonIds = [...new Set(personIds)];
  if (uniquePhotoIds.length === 0 || uniquePersonIds.length === 0) return;

  const pairs: [string, number][] = [];
  for (const photoId of uniquePhotoIds) {
    for (const personId of uniquePersonIds) {
      pairs.push([photoId, personId]);
    }
  }

  for (const pairChunk of chunk(pairs, BULK_TAG_CHUNK_SIZE)) {
    if (pairChunk.length === 0) continue;
    const statements = pairChunk.map(([photoId, personId]) =>
      env.DB
        .prepare('INSERT OR IGNORE INTO photo_person_tags (photo_id, person_id) VALUES (?, ?)')
        .bind(photoId, personId)
    );
    await env.DB.batch(statements);
  }
}

/**
 * Fully removes a person from a single photo — the "unattach" counterpart to
 * addManualPhotoPersonTags()/assignPhotosToPerson(). Undoes BOTH ways a person can be
 * associated with a photo, since getPhotoPeople() (and therefore the PhotoDetail "People"
 * section) shows the union of the two — removing only one would leave the person still
 * visibly attached:
 *  1. Deletes the photo_person_tags row (a manual tag), if any.
 *  2. Unassigns (`person_id = NULL`) any photo_faces row on this photo that the automatic
 *     clustering pipeline had assigned to this person, decrementing that person's face_count
 *     (deleting the person_clusters row entirely if it reaches 0 — same "cluster disappears
 *     once empty" behavior as assignPhotosToPerson()'s move-away path). The centroid is NOT
 *     recomputed backward for the same reason documented on assignPhotosToPerson(): undoing a
 *     running average exactly isn't possible without replaying its full history, and a
 *     centroid missing one member is a negligible, self-correcting drift until the next
 *     "Cluster Now"/"Rebuild All" pass. The unassigned face itself is NOT deleted — it goes
 *     back to being an unclustered face, available to be picked up by a future clustering pass
 *     or manually reassigned elsewhere, exactly like any other never-yet-clustered face.
 */
export async function removePersonFromPhoto(env: Env, photoId: string, personId: number): Promise<void> {
  await env.DB
    .prepare('DELETE FROM photo_person_tags WHERE photo_id = ? AND person_id = ?')
    .bind(photoId, personId)
    .run();

  const { results: faceRows } = await env.DB
    .prepare('SELECT id FROM photo_faces WHERE photo_id = ? AND person_id = ?')
    .bind(photoId, personId)
    .all<{ id: number }>();
  const faceIds = (faceRows || []).map((f) => f.id);
  if (faceIds.length === 0) return;

  const placeholders = faceIds.map(() => '?').join(',');
  await env.DB
    .prepare(`UPDATE photo_faces SET person_id = NULL WHERE id IN (${placeholders})`)
    .bind(...faceIds)
    .run();

  const cluster = await env.DB
    .prepare('SELECT face_count FROM person_clusters WHERE id = ?')
    .bind(personId)
    .first<{ face_count: number }>();
  if (!cluster) return;

  const newCount = cluster.face_count - faceIds.length;
  if (newCount <= 0) {
    await env.DB.prepare('DELETE FROM person_clusters WHERE id = ?').bind(personId).run();
  } else {
    await env.DB
      .prepare("UPDATE person_clusters SET face_count = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(newCount, personId)
      .run();
  }
}

/**
 * Fully removes EVERY person from EVERY given photo at once — the bulk "person: none" action for
 * a multi-selected batch (e.g. undoing an incorrect bulk tag). Mirrors removePersonFromPhoto()'s
 * single-photo/single-person behavior — undoes both manual tags (photo_person_tags) and
 * automatically-detected face assignments (photo_faces.person_id), decrementing/deleting each
 * affected person_clusters row's face_count exactly the same way — just aggregated across many
 * photos and every person on each one, instead of one DB round-trip per (photo, person) pair.
 */
export async function removeAllPeopleFromPhotos(env: Env, photoIds: string[]): Promise<{ photosCleared: number }> {
  const uniquePhotoIds = [...new Set(photoIds)];
  if (uniquePhotoIds.length === 0) return { photosCleared: 0 };

  for (const idChunk of chunk(uniquePhotoIds, FACE_ID_CHUNK_SIZE)) {
    if (idChunk.length === 0) continue;
    const placeholders = idChunk.map(() => '?').join(',');

    await env.DB.prepare(`DELETE FROM photo_person_tags WHERE photo_id IN (${placeholders})`).bind(...idChunk).run();

    const { results: faceRows } = await env.DB
      .prepare(`SELECT id, person_id FROM photo_faces WHERE photo_id IN (${placeholders}) AND person_id IS NOT NULL`)
      .bind(...idChunk)
      .all<{ id: number; person_id: number }>();
    const rows = faceRows || [];
    if (rows.length === 0) continue;

    const faceIds = rows.map((r) => r.id);
    for (const faceIdChunk of chunk(faceIds, FACE_ID_CHUNK_SIZE)) {
      if (faceIdChunk.length === 0) continue;
      const facePlaceholders = faceIdChunk.map(() => '?').join(',');
      await env.DB.prepare(`UPDATE photo_faces SET person_id = NULL WHERE id IN (${facePlaceholders})`).bind(...faceIdChunk).run();
    }

    const removedCountByPerson = new Map<number, number>();
    for (const row of rows) {
      removedCountByPerson.set(row.person_id, (removedCountByPerson.get(row.person_id) || 0) + 1);
    }
    for (const [personId, removedCount] of removedCountByPerson) {
      const cluster = await env.DB
        .prepare('SELECT face_count FROM person_clusters WHERE id = ?')
        .bind(personId)
        .first<{ face_count: number }>();
      if (!cluster) continue;

      const newCount = cluster.face_count - removedCount;
      if (newCount <= 0) {
        await env.DB.prepare('DELETE FROM person_clusters WHERE id = ?').bind(personId).run();
      } else {
        await env.DB
          .prepare("UPDATE person_clusters SET face_count = ?, updated_at = datetime('now') WHERE id = ?")
          .bind(newCount, personId)
          .run();
      }
    }
  }

  return { photosCleared: uniquePhotoIds.length };
}

/**
 * "Learn from manual tags" — lets the admin's own hard-won corrections (manually merging
 * duplicate people, manually tagging photos face-detection missed) actually improve FUTURE
 * automatic clustering, without needing a full "Rebuild All (Deep)" pass. Manual merges already
 * do this automatically (mergeClusters() folds the merged centroids together). Manual
 * photo_person_tags, however, are stored in a completely separate table (see migration 026's
 * doc comment) that clustering never reads — a tagged photo whose face was simply never
 * detected/clustered stays permanently "unlearned" unless something explicitly teaches it.
 *
 * This finds every (photo, person) manual tag where that SAME photo also has exactly one
 * still-UNCLUSTERED detected face (photo_faces.person_id IS NULL) and — ONLY when there is
 * exactly one manual tag AND exactly one unclustered face on that photo — treats that as an
 * unambiguous "this face IS this person" signal and assigns it via the same drift-safe
 * incorporateEmbedding() math as assignPhotosToPerson(). Deliberately conservative: a photo with
 * multiple tagged people and/or multiple unclustered faces is skipped entirely rather than
 * guessing which face belongs to which tag (a wrong guess would actively corrupt that person's
 * centroid, worse than doing nothing).
 *
 * IMPORTANT LIMITATION admins regularly trip over: this can only "teach" the model using a REAL
 * detected face embedding — a manually-tagged photo with ZERO photo_faces rows at all (no face
 * ever detected on it, e.g. the person is small/turned away/partially out of frame, or the
 * photo simply hasn't been through "Scan Library for Faces" yet) has NO embedding data for this
 * function to learn from, no matter how many people are tagged on it. Bulk-tagging via the
 * Unattached Photos page in particular tags MANY faceless photos at once (that's the whole
 * reason they were "unattached" — nothing to look up by), so a large batch of manual tags often
 * produces a "nothing to learn" result even though the tags themselves are perfectly correct —
 * this is expected, not a bug: there's simply no face vector to add to that person's centroid
 * from those photos. The returned `taggedPhotosWithNoFaceData`/`taggedPhotosNeverScannedImages`/
 * `taggedPhotosNeverScannedVideos` counts exist so the caller (see AdminPeople.tsx's "Learn from
 * Tags" result banner) can explain this distinction rather than leaving the admin to wonder why
 * 200+ freshly-tagged photos "did nothing" — `taggedPhotosNeverScannedImages` is the ACTIONABLE
 * part (running "Scan Library for Faces"/"Re-scan Tagged Photos" may detect a face on those);
 * `taggedPhotosNeverScannedVideos` never can be (video face detection isn't supported at all —
 * see faceBackfill.ts), so it's reported separately rather than lumped in as if scanning could
 * help.
 */
export async function learnFromManualTags(env: Env): Promise<{
  personsUpdated: number;
  facesAssigned: number;
  taggedPhotosWithNoFaceData: number;
  taggedPhotosNeverScannedImages: number;
  taggedPhotosNeverScannedVideos: number;
}> {
  const { results: tagRows } = await env.DB
    .prepare(`
      SELECT t.photo_id, t.person_id
      FROM photo_person_tags t
      WHERE (SELECT COUNT(*) FROM photo_person_tags t2 WHERE t2.photo_id = t.photo_id) = 1
        AND (SELECT COUNT(*) FROM photo_faces f WHERE f.photo_id = t.photo_id AND f.person_id IS NULL) = 1
    `)
    .all<{ photo_id: string; person_id: number }>();

  const { results: noFaceDataRows } = await env.DB
    .prepare(`
      SELECT p.id, p.faces_processed_at, p.file_type
      FROM photos p
      WHERE p.id IN (SELECT DISTINCT photo_id FROM photo_person_tags)
        AND p.id NOT IN (SELECT DISTINCT photo_id FROM photo_faces)
    `)
    .all<{ id: string; faces_processed_at: string | null; file_type: string }>();
  const taggedPhotosWithNoFaceData = (noFaceDataRows || []).length;
  const neverScanned = (noFaceDataRows || []).filter((r) => !r.faces_processed_at);
  const taggedPhotosNeverScannedVideos = neverScanned.filter((r) => r.file_type === 'video/mp4').length;
  const taggedPhotosNeverScannedImages = neverScanned.length - taggedPhotosNeverScannedVideos;

  const photoIdsByPerson = new Map<number, Set<string>>();
  for (const row of tagRows || []) {
    if (!photoIdsByPerson.has(row.person_id)) {
      photoIdsByPerson.set(row.person_id, new Set());
    }
    photoIdsByPerson.get(row.person_id)!.add(row.photo_id);
  }

  let personsUpdated = 0;
  let facesAssigned = 0;
  for (const [personId, photoIdSet] of photoIdsByPerson) {
    // assignPhotosToPerson() caps itself at MAX_MANUAL_ASSIGN_FACES per call (a safety limit
    // meant for routine one-photo-at-a-time corrections, not bulk learning) — chunk so a
    // person with many qualifying tagged photos still gets ALL of them learned, just across
    // several calls instead of silently truncating at 40.
    for (const photoIdChunk of chunk(Array.from(photoIdSet), MAX_MANUAL_ASSIGN_FACES)) {
      const { assigned } = await assignPhotosToPerson(env, personId, photoIdChunk);
      if (assigned > 0) {
        facesAssigned += assigned;
      }
    }
    if (photoIdSet.size > 0) {
      personsUpdated++;
    }
  }

  return { personsUpdated, facesAssigned, taggedPhotosWithNoFaceData, taggedPhotosNeverScannedImages, taggedPhotosNeverScannedVideos };
}

/**
 * Resets `faces_processed_at` back to NULL for every manually-tagged photo (image/RAW only —
 * videos are never face-detected at all, see faceBackfill.ts, so resetting them would just
 * make them permanently re-appear in the "pending" count with no way to ever actually clear it)
 * that was already scanned but found ZERO faces, so the next "Scan Library for Faces" pass
 * re-detects them.
 *
 * Exists specifically because of a real backfill-quality bug (fixed 2026-08-06): the backfill
 * scan used to run detection against each photo's 1920px-capped PREVIEW image instead of the
 * full-resolution original that upload-time detection has always used (see faceBackfill.ts's
 * doc comment) — for small/distant faces in group or action-sports shots (this app's dominant
 * content), that resolution loss could genuinely cost the detector faces it would otherwise
 * have found. Re-scanning with the now-fixed original-resolution backfill can recover some of
 * those. Deliberately scoped to MANUALLY-TAGGED photos only (not the whole library) — those are
 * the photos an admin has explicitly confirmed contain a real person, so re-detecting them is
 * high-value; blindly resetting every zero-face photo library-wide would also re-scan the many
 * photos that legitimately have no faces at all (landscapes, objects, etc.), wasting a lot of
 * scan time for no benefit.
 */
export async function resetFacesForFacelessTaggedPhotos(env: Env): Promise<{ photosReset: number }> {
  const { results } = await env.DB
    .prepare(`
      SELECT p.id
      FROM photos p
      WHERE p.id IN (SELECT DISTINCT photo_id FROM photo_person_tags)
        AND p.id NOT IN (SELECT DISTINCT photo_id FROM photo_faces)
        AND p.faces_processed_at IS NOT NULL
        AND p.file_type != 'video/mp4'
    `)
    .all<{ id: string }>();

  const photoIds = (results || []).map((r) => r.id);
  for (const idChunk of chunk(photoIds, FACE_ID_CHUNK_SIZE)) {
    if (idChunk.length === 0) continue;
    const placeholders = idChunk.map(() => '?').join(',');
    await env.DB
      .prepare(`UPDATE photos SET faces_processed_at = NULL WHERE id IN (${placeholders})`)
      .bind(...idChunk)
      .run();
  }

  return { photosReset: photoIds.length };
}

// ── Unnamed-person cleanup ────────────────────────────────────────────────────────────────────
//
// Manual "Tag people" actions (event-gallery bulk tag, PhotoDetail editor) only ever write
// photo_person_tags — they never assign the detected FACE on the photo. So the face stays in
// photo_faces and the clustering pass groups it into a brand-new UNNAMED cluster, even though the
// person in that photo is already known (named) via the manual tag. Over a large library this
// produces hundreds of redundant unnamed clusters. learnFromManualTags() can't fix them: it only
// looks at faces with person_id IS NULL, but these faces are already assigned to the unnamed
// cluster. The correct reconciliation is a cluster-level merge of each redundant unnamed cluster
// into the named person its photos are already tagged with — which mergeClusters() does cleanly
// (folds centroids, reassigns faces, moves tags, keeps the named target's name).

/** Gates for treating a tag-based identity suggestion as "confident" (auto-mergeable in bulk).
 *  Deliberately conservative and kept as named constants so they're easy to tune. */
const UNNAMED_MERGE_MIN_COVERAGE = 0.8;        // top candidate appears on >= 80% of the cluster's photos
const UNNAMED_MERGE_MIN_DOMINANCE = 2;         // ...and on >= 2x as many photos as the runner-up candidate
const UNNAMED_MERGE_MIN_CENTROID_COSINE = 0.6; // ...and is geometrically plausible as the same face
/** Cap merges per merge-unnamed-confident call so one request stays well under Workers' subrequest
 *  budget (each mergeClusters() issues several D1 statements). The caller loops until none remain. */
const UNNAMED_MERGE_BATCH_LIMIT = 50;

/** The named person a redundant unnamed cluster most likely actually is, inferred from the
 *  named people already tagged/identified on that cluster's photos. */
export interface UnnamedPersonSuggestion {
  personId: number;
  name: string;
  /** How many of the cluster's (face) photos this named person also appears on. */
  sharedPhotos: number;
  /** Total distinct (face) photos in the cluster — the coverage denominator. */
  totalPhotos: number;
  /** Cosine similarity between the unnamed cluster's centroid and this person's centroid. */
  centroidSimilarity: number;
}

export interface UnnamedPerson {
  id: number;
  face_count: number;
  /** Distinct photos (auto faces ∪ manual tags), matching GET /people's photo_count semantics. */
  photo_count: number;
  cover_photo_id: string | null;
  cover_file_type: string | null;
  cover_cache_version: number | null;
  cover_event_slug: string | null;
  suggestion: UnnamedPersonSuggestion | null;
  /** True when `suggestion` clears every UNNAMED_MERGE_* gate, i.e. safe to merge in bulk. */
  confident: boolean;
}

/**
 * Pure decision core of getUnnamedPeopleWithSuggestions(): given the named people co-occurring on
 * an unnamed cluster's photos (with shared-photo counts), the cluster's total photo count, its
 * centroid, and the named clusters' names+centroids, returns the suggested identity and whether
 * it's `confident` (bulk-mergeable). Extracted and exported so the three confidence gates can be
 * unit-tested without a database (the surrounding SQL can't be, given the test suite's hand-rolled
 * D1 mocks). The suggestion is the top candidate by shared photos; `confident` additionally
 * requires high coverage, clear dominance over the runner-up, and centroid similarity.
 */
export function computeUnnamedSuggestion(
  candidates: { named_id: number; shared: number }[],
  totalPhotos: number,
  unnamedCentroid: Float32Array,
  namedById: Map<number, { name: string; centroid: Float32Array }>
): { suggestion: UnnamedPersonSuggestion | null; confident: boolean } {
  const sorted = candidates.slice().sort((a, b) => b.shared - a.shared);
  const top = sorted[0];
  const runnerUp = sorted[1];
  if (!top || !namedById.has(top.named_id) || totalPhotos <= 0) {
    return { suggestion: null, confident: false };
  }
  const named = namedById.get(top.named_id)!;
  const centroidSimilarity = cosineSimilarity(unnamedCentroid, named.centroid);
  const suggestion: UnnamedPersonSuggestion = {
    personId: top.named_id,
    name: named.name,
    sharedPhotos: top.shared,
    totalPhotos,
    centroidSimilarity,
  };
  const coverageOk = top.shared / totalPhotos >= UNNAMED_MERGE_MIN_COVERAGE;
  const dominanceOk = !runnerUp || top.shared >= UNNAMED_MERGE_MIN_DOMINANCE * runnerUp.shared;
  const similarityOk = centroidSimilarity >= UNNAMED_MERGE_MIN_CENTROID_COSINE;
  return { suggestion, confident: coverageOk && dominanceOk && similarityOk };
}

/**
 * Every unnamed cluster (name IS NULL, face_count >= 1) with cover metadata, its real distinct
 * photo count, and — where inferrable — a suggested named identity plus a `confident` flag.
 *
 * The suggestion is the named person appearing on the MOST of the cluster's face-photos (via a
 * manual tag or an assigned face). It is shown for one-click review whenever any named candidate
 * exists; `confident` (which gates the bulk "merge all" action) additionally requires high
 * coverage, clear dominance over the runner-up, AND centroid similarity — the last guards the
 * nasty case where an unnamed cluster's photos are tagged with a DIFFERENT named person who just
 * happens to also be in frame (a group shot), which coverage/dominance alone can't distinguish.
 */
export async function getUnnamedPeopleWithSuggestions(env: Env): Promise<UnnamedPerson[]> {
  const { results: unnamedRows } = await env.DB
    .prepare(`
      SELECT pc.id, pc.face_count, pc.centroid_embedding, pc.cover_photo_id,
             p.file_type as cover_file_type, p.cache_version as cover_cache_version,
             e.slug as cover_event_slug
      FROM person_clusters pc
      LEFT JOIN photos p ON pc.cover_photo_id = p.id
      LEFT JOIN events e ON p.event_id = e.id
      WHERE pc.name IS NULL AND pc.face_count >= 1
    `)
    .all<{
      id: number; face_count: number; centroid_embedding: ArrayBuffer; cover_photo_id: string | null;
      cover_file_type: string | null; cover_cache_version: number | null; cover_event_slug: string | null;
    }>();

  const unnamed = unnamedRows || [];
  if (unnamed.length === 0) return [];

  // Distinct photo counts. `photo_count` (union) is for display and matches GET /people; the
  // face-only total is the coverage denominator (candidates are counted over face-photos).
  const { results: photoCountRows } = await env.DB
    .prepare(`
      SELECT cluster_id, COUNT(*) AS photo_count FROM (
        SELECT DISTINCT person_id AS cluster_id, photo_id FROM (
          SELECT person_id, photo_id FROM photo_faces WHERE person_id IN (SELECT id FROM person_clusters WHERE name IS NULL)
          UNION
          SELECT person_id, photo_id FROM photo_person_tags WHERE person_id IN (SELECT id FROM person_clusters WHERE name IS NULL)
        )
      ) GROUP BY cluster_id
    `)
    .all<{ cluster_id: number; photo_count: number }>();
  const photoCountByCluster = new Map<number, number>();
  for (const r of photoCountRows || []) photoCountByCluster.set(r.cluster_id, r.photo_count);

  const { results: faceTotalRows } = await env.DB
    .prepare(`
      SELECT person_id AS cluster_id, COUNT(DISTINCT photo_id) AS total
      FROM photo_faces
      WHERE person_id IN (SELECT id FROM person_clusters WHERE name IS NULL)
      GROUP BY person_id
    `)
    .all<{ cluster_id: number; total: number }>();
  const faceTotalByCluster = new Map<number, number>();
  for (const r of faceTotalRows || []) faceTotalByCluster.set(r.cluster_id, r.total);

  // Named people co-occurring on each unnamed cluster's face-photos, with shared-photo counts.
  const { results: candidateRows } = await env.DB
    .prepare(`
      SELECT u.cluster_id, cand.person_id AS named_id, COUNT(DISTINCT u.photo_id) AS shared
      FROM (
        SELECT person_id AS cluster_id, photo_id
        FROM photo_faces
        WHERE person_id IN (SELECT id FROM person_clusters WHERE name IS NULL)
      ) u
      JOIN (
        SELECT photo_id, person_id FROM photo_person_tags
        UNION
        SELECT photo_id, person_id FROM photo_faces WHERE person_id IS NOT NULL
      ) cand ON cand.photo_id = u.photo_id AND cand.person_id != u.cluster_id
      JOIN person_clusters pc ON pc.id = cand.person_id AND pc.name IS NOT NULL
      GROUP BY u.cluster_id, cand.person_id
    `)
    .all<{ cluster_id: number; named_id: number; shared: number }>();

  const candidatesByCluster = new Map<number, { named_id: number; shared: number }[]>();
  for (const r of candidateRows || []) {
    if (!candidatesByCluster.has(r.cluster_id)) candidatesByCluster.set(r.cluster_id, []);
    candidatesByCluster.get(r.cluster_id)!.push({ named_id: r.named_id, shared: r.shared });
  }

  // Named clusters' names + centroids (for the display name and the cosine guard).
  const { results: namedRows } = await env.DB
    .prepare('SELECT id, name, centroid_embedding FROM person_clusters WHERE name IS NOT NULL')
    .all<{ id: number; name: string; centroid_embedding: ArrayBuffer }>();
  const namedById = new Map<number, { name: string; centroid: Float32Array }>();
  for (const r of namedRows || []) {
    namedById.set(r.id, { name: r.name, centroid: blobToFloat32Array(r.centroid_embedding) });
  }

  const result: UnnamedPerson[] = unnamed.map((cluster) => {
    const candidates = candidatesByCluster.get(cluster.id) || [];
    const totalPhotos = faceTotalByCluster.get(cluster.id) ?? 0;
    const { suggestion, confident } = computeUnnamedSuggestion(
      candidates,
      totalPhotos,
      blobToFloat32Array(cluster.centroid_embedding),
      namedById
    );

    return {
      id: cluster.id,
      face_count: cluster.face_count,
      photo_count: photoCountByCluster.get(cluster.id) ?? 0,
      cover_photo_id: cluster.cover_photo_id,
      cover_file_type: cluster.cover_file_type,
      cover_cache_version: cluster.cover_cache_version,
      cover_event_slug: cluster.cover_event_slug,
      suggestion,
      confident,
    };
  });

  // Confident (mergeable) first, then largest clusters — the most impactful to review — first.
  result.sort((a, b) => {
    if (a.confident !== b.confident) return a.confident ? -1 : 1;
    return b.photo_count - a.photo_count;
  });

  return result;
}

/**
 * Bulk cleanup: merges every `confident` unnamed cluster into its suggested named person,
 * capped at UNNAMED_MERGE_BATCH_LIMIT per call so one request stays within the Workers subrequest
 * budget. Returns how many merged and how many confident matches still remain, so the caller can
 * loop until `remaining` is 0. Idempotent and safe to re-run (it's the ongoing reconciliation for
 * unnamed clusters that manual tagging keeps producing).
 */
export async function mergeConfidentUnnamedIntoTagged(env: Env): Promise<{ merged: number; remaining: number }> {
  const unnamed = await getUnnamedPeopleWithSuggestions(env);
  const confident = unnamed.filter((u) => u.confident && u.suggestion);

  const toMerge = confident.slice(0, UNNAMED_MERGE_BATCH_LIMIT);
  for (const cluster of toMerge) {
    // target = the named person (suggestion), source = this unnamed cluster.
    await mergeClusters(env, cluster.suggestion!.personId, [cluster.id]);
  }

  return { merged: toMerge.length, remaining: confident.length - toMerge.length };
}
