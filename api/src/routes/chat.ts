import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { answerQuestion, type Citation, type HistoryMessage } from "../chat/answer.js";
import { toHttpError } from "../chat/llm.js";
import { query, withTransaction } from "../db.js";
import { HttpError } from "../lib/errors.js";
import { currentUserId, requireAuth } from "../middleware/requireAuth.js";

export const chatRouter = Router();

const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  keyGenerator: (req) => req.userId ?? "anonymous",
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "You're sending questions too quickly. Please wait a moment." },
});

const uuid = z.string().uuid();
const askSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, "Type a question.")
    .max(2000, "Questions can be at most 2000 characters."),
  conversationId: uuid.optional(),
  documentIds: z.array(uuid).max(50).optional(),
});

interface MessageRow {
  id: string;
  role: "user" | "assistant";
  status: "answered" | "not_found" | "removed";
  content: string;
  citations: Citation[];
  created_at: Date;
}

/** Marks citations whose document has a newer version (or no live version) since the answer was given. */
async function withFreshness(userId: string, messages: MessageRow[]) {
  const docIds = [...new Set(messages.flatMap((m) => m.citations.map((c) => c.documentId)))];
  const current = new Map<string, string | null>();
  if (docIds.length) {
    const { rows } = await query<{ id: string; current_version_id: string | null }>(
      "SELECT id, current_version_id FROM documents WHERE user_id = $1 AND id = ANY($2::uuid[])",
      [userId, docIds],
    );
    rows.forEach((r) => current.set(r.id, r.current_version_id));
  }
  return messages.map((m) => ({
    id: m.id,
    role: m.role,
    status: m.status,
    content: m.content,
    createdAt: m.created_at,
    citations: m.citations.map((c) => ({ ...c, outdated: current.get(c.documentId) !== c.versionId })),
  }));
}

chatRouter.post("/chat", requireAuth, chatLimiter, async (req, res) => {
  const userId = currentUserId(req);
  const { question, conversationId, documentIds } = askSchema.parse(req.body);

  let history: HistoryMessage[] = [];
  if (conversationId) {
    const conv = await query("SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2", [
      conversationId,
      userId,
    ]);
    if (conv.rowCount === 0) throw new HttpError(404, "Conversation not found.");
    const { rows } = await query<MessageRow>(
      `SELECT id, role, status, content, citations, created_at FROM messages
        WHERE conversation_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 12`,
      [conversationId, userId],
    );
    // Don't feed the model answers that were erased or that cite superseded versions:
    // they could carry old facts into a new answer.
    const fresh = await withFreshness(userId, rows.reverse());
    history = fresh
      .filter((m) => m.status !== "removed" && !m.citations.some((c) => c.outdated))
      .map((m) => ({ role: m.role, content: m.content }));
  }

  const ready = await query(
    "SELECT 1 FROM documents WHERE user_id = $1 AND current_version_id IS NOT NULL LIMIT 1",
    [userId],
  );
  if (ready.rowCount === 0) throw new HttpError(400, "Upload a document first, then ask questions about it.");

  let result;
  try {
    result = await answerQuestion({ userId, question, history, documentIds });
  } catch (err) {
    throw toHttpError(err);
  }

  // Store the question and answer only once we have an answer, so a failed attempt leaves nothing behind.
  const saved = await withTransaction(async (client) => {
    let convId = conversationId;
    if (convId) {
      await client.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [convId]);
    } else {
      const title = question.length > 60 ? `${question.slice(0, 57)}…` : question;
      convId = (
        await client.query<{ id: string }>(
          "INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id",
          [userId, title],
        )
      ).rows[0]!.id;
    }
    const userMsg = await client.query<MessageRow>(
      `INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', $3)
       RETURNING id, role, status, content, citations, created_at`,
      [convId, userId, question],
    );
    const botMsg = await client.query<MessageRow>(
      `INSERT INTO messages (conversation_id, user_id, role, status, content, citations, model)
       VALUES ($1, $2, 'assistant', $3, $4, $5, $6)
       RETURNING id, role, status, content, citations, created_at`,
      [convId, userId, result.status, result.content, JSON.stringify(result.citations), result.model],
    );
    const sourceDocs = [...new Set(result.citations.map((c) => c.documentId))];
    for (const docId of sourceDocs) {
      await client.query(
        `INSERT INTO message_sources (message_id, document_id)
         SELECT $1, id FROM documents WHERE id = $2 AND user_id = $3`, // skips a doc deleted meanwhile
        [botMsg.rows[0]!.id, docId, userId],
      );
    }
    return { convId, rows: [userMsg.rows[0]!, botMsg.rows[0]!] };
  });

  const [userMessage, assistantMessage] = await withFreshness(userId, saved.rows);
  res.json({ conversationId: saved.convId, userMessage, assistantMessage });
});

chatRouter.get("/conversations", requireAuth, async (req, res) => {
  const { rows } = await query<{ id: string; title: string; updated_at: Date }>(
    "SELECT id, title, updated_at FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100",
    [currentUserId(req)],
  );
  res.json({ conversations: rows.map((r) => ({ id: r.id, title: r.title, updatedAt: r.updated_at })) });
});

chatRouter.get("/conversations/:id", requireAuth, async (req, res) => {
  const userId = currentUserId(req);
  const id = uuid.safeParse(req.params.id);
  if (!id.success) throw new HttpError(404, "Conversation not found.");
  const conv = await query<{ id: string; title: string }>(
    "SELECT id, title FROM conversations WHERE id = $1 AND user_id = $2",
    [id.data, userId],
  );
  if (!conv.rows[0]) throw new HttpError(404, "Conversation not found.");
  const { rows } = await query<MessageRow>(
    `SELECT id, role, status, content, citations, created_at FROM messages
      WHERE conversation_id = $1 AND user_id = $2 ORDER BY created_at`,
    [id.data, userId],
  );
  res.json({ conversation: conv.rows[0], messages: await withFreshness(userId, rows) });
});

chatRouter.delete("/conversations/:id", requireAuth, async (req, res) => {
  const id = uuid.safeParse(req.params.id);
  if (!id.success) throw new HttpError(404, "Conversation not found.");
  const result = await query("DELETE FROM conversations WHERE id = $1 AND user_id = $2", [
    id.data,
    currentUserId(req),
  ]);
  if (result.rowCount === 0) throw new HttpError(404, "Conversation not found.");
  res.status(204).end();
});
