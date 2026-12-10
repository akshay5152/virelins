import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { answerQuestion, type Citation, type HistoryMessage } from "../chat/answer.js";
import { cachedAnswer, saveAnswer } from "../chat/cache.js";
import { toHttpError } from "../chat/llm.js";
import { config } from "../config.js";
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
  /** the document a new conversation is about; ignored when continuing a conversation */
  documentId: uuid.optional(),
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
  const body = askSchema.parse(req.body);
  const { question, conversationId } = body;

  // Each conversation is about one document. Continuing a conversation always uses that
  // conversation's document, whatever the request says; a new one needs a document id.
  let documentId: string;
  let history: HistoryMessage[] = [];
  if (conversationId) {
    const conv = await query<{ document_id: string }>(
      "SELECT document_id FROM conversations WHERE id = $1 AND user_id = $2",
      [conversationId, userId],
    );
    if (!conv.rows[0]) throw new HttpError(404, "Conversation not found.");
    documentId = conv.rows[0].document_id;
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
  } else {
    if (!body.documentId) throw new HttpError(400, "Choose a document to ask about.");
    documentId = body.documentId;
  }

  const doc = await query<{ current_version_id: string | null }>(
    "SELECT current_version_id FROM documents WHERE id = $1 AND user_id = $2",
    [documentId, userId],
  );
  if (!doc.rows[0]) throw new HttpError(404, "Document not found.");
  if (!doc.rows[0].current_version_id) {
    throw new HttpError(409, "This document is still being read. Try again in a moment.");
  }

  const versionId = doc.rows[0].current_version_id;
  // The first question of a conversation doesn't depend on earlier messages, so an answer
  // already given for the same question and the same document version can be reused.
  const firstQuestion = history.length === 0;
  let result = firstQuestion ? await cachedAnswer(userId, versionId, question) : null;
  if (result) console.log("[chat] answered from the answer cache · no LLM call");
  if (result && config.debugRetrieval) {
    console.log(JSON.stringify({ debug: "answer-cache", question, hit: true, status: result.status }));
  }
  if (!result) {
    try {
      result = await answerQuestion({ userId, question, history, documentIds: [documentId] });
    } catch (err) {
      throw toHttpError(err);
    }
    if (firstQuestion) await saveAnswer(userId, versionId, question, result);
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
          "INSERT INTO conversations (user_id, document_id, title) VALUES ($1, $2, $3) RETURNING id",
          [userId, documentId, title],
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

/** The user's conversations, optionally only those about one document (?documentId=…). */
chatRouter.get("/conversations", requireAuth, async (req, res) => {
  const documentId = uuid.safeParse(req.query.documentId);
  const { rows } = await query<{ id: string; document_id: string; title: string; updated_at: Date }>(
    `SELECT id, document_id, title, updated_at FROM conversations
      WHERE user_id = $1 AND ($2::uuid IS NULL OR document_id = $2)
      ORDER BY updated_at DESC LIMIT 100`,
    [currentUserId(req), documentId.success ? documentId.data : null],
  );
  res.json({
    conversations: rows.map((r) => ({
      id: r.id,
      documentId: r.document_id,
      title: r.title,
      updatedAt: r.updated_at,
    })),
  });
});

chatRouter.get("/conversations/:id", requireAuth, async (req, res) => {
  const userId = currentUserId(req);
  const id = uuid.safeParse(req.params.id);
  if (!id.success) throw new HttpError(404, "Conversation not found.");
  const conv = await query<{ id: string; documentId: string; title: string }>(
    `SELECT id, document_id AS "documentId", title FROM conversations WHERE id = $1 AND user_id = $2`,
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
