import type pg from "pg";
import { query, withTransaction } from "../db.js";
import { chunkBlocks, spansOf } from "./chunk.js";
import { embedPassages, toVectorLiteral } from "./embeddings.js";
import { type FileKind, parseFile } from "./parse.js";
import { type Chunk, IngestError } from "./types.js";
import { findInjectionWarnings } from "./warnings.js";

export interface IngestJob {
  userId: string;
  documentId: string;
  documentName: string;
  versionId: string;
  version: number;
  kind: FileKind;
  data: Buffer;
}

const MAX_CHUNKS = 5000;

/**
 * Jobs run one at a time in this process. Embedding is CPU-bound, so running uploads in
 * parallel would only make each slower. (A real queue is listed in the README as future work.)
 */
let tail: Promise<void> = Promise.resolve();

export function enqueueIngest(job: IngestJob): void {
  tail = tail.then(() => processVersion(job)).catch(() => {});
}

/** On boot, nothing can still be processing: those jobs died with the old process. */
export async function failInterruptedVersions(): Promise<void> {
  await query(
    `UPDATE document_versions SET status = 'failed',
       error = 'Processing was interrupted. Please upload the file again.'
     WHERE status = 'processing'`,
  );
}

async function processVersion(job: IngestJob): Promise<void> {
  const started = Date.now();
  try {
    const parsed = await parseFile(job.kind, job.data);
    const chunks = chunkBlocks(parsed.blocks);
    if (chunks.length === 0) throw new IngestError("No readable text was found in this file.");
    if (chunks.length > MAX_CHUNKS) {
      throw new IngestError("This document is too large to index. Try splitting it into smaller files.");
    }

    // The document name and section heading are embedded with the chunk so a question like
    // "what does the leave policy say about..." can match on them.
    const vectors = await embedPassages(
      chunks.map((c) => [job.documentName, c.headingPath ?? c.heading, c.content].filter(Boolean).join("\n")),
    );
    // Sentence-level index ("search small, answer big"): each span is embedded on its own,
    // with its heading path, and points back to its chunk.
    const spans = chunks.flatMap((c) => spansOf(c).map((content) => ({ chunk: c.index, content })));
    const spanVectors = await embedPassages(
      spans.map((s) => [chunks[s.chunk]!.headingPath, s.content].filter(Boolean).join("\n")),
    );

    await withTransaction((client) =>
      publishVersion(client, job, chunks, vectors, { spans, vectors: spanVectors }, parsed.pageCount),
    );
    // Log counts and timings only, never document content.
    console.log(
      `[ingest] version ${job.versionId}: ${chunks.length} chunks, ${spans.length} spans in ${Date.now() - started}ms`,
    );
  } catch (err) {
    const message =
      err instanceof IngestError ? err.message : "Processing failed. Please try uploading the file again.";
    if (!(err instanceof IngestError)) console.error(`[ingest] version ${job.versionId} failed:`, err);
    await query("UPDATE document_versions SET status = 'failed', error = $2 WHERE id = $1", [
      job.versionId,
      message,
    ]).catch(() => {});
  }
}

/**
 * Stores the chunks and makes this version the one that answers questions, atomically.
 * Older versions (and, by cascade, their chunks and embeddings) are deleted in the same
 * transaction, so there is no moment where old and new content are both searchable.
 */
async function publishVersion(
  client: pg.PoolClient,
  job: IngestJob,
  chunks: Chunk[],
  vectors: number[][],
  spanIndex: { spans: { chunk: number; content: string }[]; vectors: number[][] },
  pageCount: number | null,
): Promise<void> {
  // Lock the document so a concurrent delete or upload can't interleave with us.
  const doc = await client.query<{ current_version: number | null }>(
    `SELECT cv.version AS current_version
       FROM documents d LEFT JOIN document_versions cv ON cv.id = d.current_version_id
      WHERE d.id = $1 AND d.user_id = $2
        FOR UPDATE OF d`,
    [job.documentId, job.userId],
  );
  if (doc.rowCount === 0) return; // document was deleted while we were processing

  const stillExists = await client.query("SELECT 1 FROM document_versions WHERE id = $1", [job.versionId]);
  if (stillExists.rowCount === 0) return;

  const current = doc.rows[0]!.current_version;
  if (current !== null && current > job.version) {
    // A newer version already went live; this one is obsolete.
    await client.query("DELETE FROM document_versions WHERE id = $1", [job.versionId]);
    return;
  }

  const chunkIds = new Map<number, string>(); // chunk index -> id
  for (let i = 0; i < chunks.length; i += 100) {
    const batch = chunks.slice(i, i + 100);
    const params: unknown[] = [];
    const rows = batch.map((c, j) => {
      params.push(
        job.userId,
        job.documentId,
        job.versionId,
        c.index,
        c.pageStart,
        c.pageEnd,
        c.kind,
        c.heading,
        c.headingPath,
        c.content,
        toVectorLiteral(vectors[i + j]!),
      );
      const b = j * 11;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11}::vector)`;
    });
    const inserted = await client.query<{ id: string; chunk_index: number }>(
      `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, page_start, page_end,
                           kind, heading, heading_path, content, embedding)
       VALUES ${rows.join(",")}
       RETURNING id, chunk_index`,
      params,
    );
    for (const r of inserted.rows) chunkIds.set(r.chunk_index, r.id);
  }

  for (let i = 0; i < spanIndex.spans.length; i += 200) {
    const batch = spanIndex.spans.slice(i, i + 200);
    const params: unknown[] = [];
    const rows = batch.map((s, j) => {
      params.push(
        chunkIds.get(s.chunk),
        job.userId,
        job.versionId,
        s.content,
        toVectorLiteral(spanIndex.vectors[i + j]!),
      );
      const b = j * 5;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5}::vector)`;
    });
    await client.query(
      `INSERT INTO chunk_spans (chunk_id, user_id, version_id, content, embedding) VALUES ${rows.join(",")}`,
      params,
    );
  }

  await client.query(
    "UPDATE document_versions SET status = 'ready', page_count = $2, error = NULL, warnings = $3 WHERE id = $1",
    [job.versionId, pageCount, findInjectionWarnings(chunks)],
  );
  await client.query("UPDATE documents SET current_version_id = $1, updated_at = now() WHERE id = $2", [
    job.versionId,
    job.documentId,
  ]);
  await client.query("DELETE FROM document_versions WHERE document_id = $1 AND version < $2", [
    job.documentId,
    job.version,
  ]);
}
