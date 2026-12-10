import { createHash } from "node:crypto";
import { basename } from "node:path";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import multer from "multer";
import { z } from "zod";
import { config } from "../config.js";
import { query, withTransaction } from "../db.js";
import { toHttpError } from "../chat/llm.js";
import { getOverview } from "../chat/summarize.js";
import { enqueueIngest } from "../ingest/pipeline.js";
import { detectKind } from "../ingest/parse.js";
import { HttpError } from "../lib/errors.js";
import { currentUserId, requireAuth } from "../middleware/requireAuth.js";

export const documentsRouter = Router();
documentsRouter.use(requireAuth);

const upload = multer({
  storage: multer.memoryStorage(), // files are parsed in memory and never written to disk
  limits: { fileSize: config.maxUploadBytes, files: 1, fields: 5 },
});

const uploadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 60,
  keyGenerator: (req) => req.userId ?? "anonymous",
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many uploads. Please wait a few minutes." },
});

const uuid = z.string().uuid();

interface DocumentRow {
  id: string;
  name: string;
  updated_at: Date;
  cv_id: string | null;
  cv_version: number | null;
  cv_filename: string | null;
  cv_page_count: number | null;
  cv_size_bytes: number | null;
  cv_created_at: Date | null;
  cv_warnings: string[] | null;
  chunk_count: string | null;
  has_overview: boolean;
  lv_version: number;
  lv_status: "processing" | "ready" | "failed";
  lv_error: string | null;
}

documentsRouter.get("/", async (req, res) => {
  const { rows } = await query<DocumentRow>(
    `SELECT d.id, d.name, d.updated_at,
            cv.id AS cv_id, cv.version AS cv_version, cv.filename AS cv_filename,
            cv.page_count AS cv_page_count, cv.size_bytes AS cv_size_bytes, cv.created_at AS cv_created_at,
            cv.warnings AS cv_warnings,
            (SELECT count(*) FROM chunks c WHERE c.version_id = cv.id) AS chunk_count,
            EXISTS (SELECT 1 FROM document_summaries s
                     WHERE s.version_id = cv.id AND s.user_id = d.user_id) AS has_overview,
            lv.version AS lv_version, lv.status AS lv_status, lv.error AS lv_error
       FROM documents d
       LEFT JOIN document_versions cv ON cv.id = d.current_version_id
       JOIN LATERAL (
         SELECT version, status, error FROM document_versions v
          WHERE v.document_id = d.id ORDER BY version DESC LIMIT 1
       ) lv ON true
      WHERE d.user_id = $1
      ORDER BY d.updated_at DESC`,
    [currentUserId(req)],
  );

  res.json({
    documents: rows.map((r) => ({
      id: r.id,
      name: r.name,
      updatedAt: r.updated_at,
      // the version that answers questions right now (null until the first one is ready)
      current: r.cv_id
        ? {
            id: r.cv_id,
            version: r.cv_version,
            filename: r.cv_filename,
            pageCount: r.cv_page_count,
            sizeBytes: r.cv_size_bytes,
            chunkCount: Number(r.chunk_count ?? 0),
            uploadedAt: r.cv_created_at,
            warnings: r.cv_warnings ?? [],
            // an overview was already generated for this version (opening it costs no LLM call)
            hasOverview: r.has_overview,
          }
        : null,
      // the newest upload, which may still be processing or may have failed
      latest: { version: r.lv_version, status: r.lv_status, error: r.lv_error },
    })),
  });
});

documentsRouter.post("/", uploadLimiter, upload.single("file"), async (req, res) => {
  const userId = currentUserId(req);
  const file = req.file;
  if (!file) throw new HttpError(400, "Choose a file to upload.");
  if (file.size === 0) throw new HttpError(400, "This file is empty.");

  const name = cleanFilename(file.originalname);
  const { kind, mime } = detectKind(name, file.buffer);
  const sha256 = createHash("sha256").update(file.buffer).digest("hex");

  // multipart form fields arrive untyped; only a string field is a candidate document id
  const body = req.body as Record<string, unknown> | undefined;
  const documentId = typeof body?.documentId === "string" ? body.documentId : null;
  const targetId = documentId ? uuid.safeParse(documentId) : null;
  if (targetId && !targetId.success) throw new HttpError(404, "Document not found.");

  const result = await withTransaction(async (client) => {
    let doc: { id: string; name: string } | undefined;
    if (targetId?.success) {
      // explicit "upload a new version of this document"
      doc = (
        await client.query<{ id: string; name: string }>(
          "SELECT id, name FROM documents WHERE id = $1 AND user_id = $2 FOR UPDATE",
          [targetId.data, userId],
        )
      ).rows[0];
      if (!doc) throw new HttpError(404, "Document not found.");
    } else {
      // same file name as an existing document = a new version of it
      await client.query(
        `INSERT INTO documents (user_id, name) VALUES ($1, $2)
         ON CONFLICT (user_id, (lower(name))) DO NOTHING`,
        [userId, name],
      );
      doc = (
        await client.query<{ id: string; name: string }>(
          "SELECT id, name FROM documents WHERE user_id = $1 AND lower(name) = lower($2) FOR UPDATE",
          [userId, name],
        )
      ).rows[0]!;
    }

    const latest = (
      await client.query<{ version: number; sha256: string; status: string }>(
        `SELECT version, sha256, status FROM document_versions
          WHERE document_id = $1 ORDER BY version DESC LIMIT 1`,
        [doc.id],
      )
    ).rows[0];
    if (latest && latest.sha256 === sha256 && latest.status !== "failed") {
      return { unchanged: true as const, documentId: doc.id, documentName: doc.name };
    }

    const version = (latest?.version ?? 0) + 1;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO document_versions (document_id, user_id, version, filename, mime_type, size_bytes, sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [doc.id, userId, version, name, mime, file.size, sha256],
    );
    await client.query("UPDATE documents SET updated_at = now() WHERE id = $1", [doc.id]);
    return {
      unchanged: false as const,
      documentId: doc.id,
      documentName: doc.name,
      versionId: inserted.rows[0]!.id,
      version,
    };
  });

  if (result.unchanged) {
    res.json({ documentId: result.documentId, unchanged: true });
    return;
  }

  enqueueIngest({
    userId,
    documentId: result.documentId,
    documentName: result.documentName,
    versionId: result.versionId,
    version: result.version,
    kind,
    data: file.buffer,
  });
  res.status(202).json({
    documentId: result.documentId,
    versionId: result.versionId,
    version: result.version,
    status: "processing",
  });
});

const overviewLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  keyGenerator: (req) => req.userId ?? "anonymous",
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many requests. Please wait a moment." },
});

documentsRouter.post("/:id/overview", overviewLimiter, async (req, res) => {
  const id = uuid.safeParse(req.params.id);
  if (!id.success) throw new HttpError(404, "Document not found.");
  try {
    res.json(await getOverview(currentUserId(req), id.data));
  } catch (err) {
    throw toHttpError(err);
  }
});

documentsRouter.delete("/:id", async (req, res) => {
  const id = uuid.safeParse(req.params.id);
  if (!id.success) throw new HttpError(404, "Document not found.");
  const userId = currentUserId(req);
  const deleted = await withTransaction(async (client) => {
    // Answers quote the document, so they are "something taken from it" too: erase the text
    // and citations of every answer that used this document (the question stays, marked removed).
    await client.query(
      `UPDATE messages SET status = 'removed', content = '', citations = '[]'
        WHERE user_id = $2
          AND id IN (SELECT message_id FROM message_sources WHERE document_id = $1)`,
      [id.data, userId],
    );
    // Hard delete. ON DELETE CASCADE removes every version, chunk, embedding and source link.
    const result = await client.query("DELETE FROM documents WHERE id = $1 AND user_id = $2", [
      id.data,
      userId,
    ]);
    return result.rowCount ?? 0;
  });
  if (deleted === 0) throw new HttpError(404, "Document not found.");
  res.status(204).end();
});

/** Multer reports names as latin1; recover UTF-8 names (e.g. "Política.pdf") and strip any path. */
function cleanFilename(raw: string): string {
  const utf8 = Buffer.from(raw, "latin1").toString("utf8");
  const name = basename((utf8.includes("�") ? raw : utf8).replace(/\\/g, "/"))
    // strip control characters (intentional control-character range)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f]/g, "")
    .trim();
  return (name || "document").slice(0, 200);
}
