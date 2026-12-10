import { config } from "../config.js";
import type { GateDecision, RetrievedChunk } from "./retrieve.js";

/**
 * Retrieval debug logging, enabled with DEBUG_RETRIEVAL=true.
 *
 * It prints the user's question and document text, which normal logging must never do
 * (CLAUDE.md rule 1), so it is off by default and announces itself loudly at startup.
 * One JSON object per line, so the output can be filtered with grep or jq.
 */

export function warnIfRetrievalDebugOn(): void {
  if (!config.debugRetrieval) return;
  console.warn(
    "[debug] DEBUG_RETRIEVAL is on: questions and document text will be written to the logs. " +
      "Turn it off before real users upload documents.",
  );
}

function log(event: string, data: Record<string, unknown>): void {
  console.log(JSON.stringify({ debug: event, at: new Date().toISOString(), ...data }));
}

/** What retrieval found, the gate's decision, and which chunks go to the model (in prompt order). */
export function debugRetrieval(question: string, chunks: RetrievedChunk[], gate: GateDecision): void {
  if (!config.debugRetrieval) return;
  log("retrieval", {
    question,
    gate,
    sentToModel: gate.relevant && chunks.length > 0,
    chunks: chunks.map((c, i) => ({
      source: i + 1, // the [n] the model sees
      chunkId: c.id,
      documentId: c.documentId,
      document: c.documentName,
      version: c.version,
      pages:
        c.pageStart === null
          ? null
          : c.pageStart === c.pageEnd
            ? `${c.pageStart}`
            : `${c.pageStart}-${c.pageEnd}`,
      section: c.headingPath ?? c.heading,
      kind: c.kind,
      similarity: c.similarity === null ? null : Number(c.similarity.toFixed(4)),
      spanSimilarity: c.spanSimilarity === null ? null : Number(c.spanSimilarity.toFixed(4)),
      keywordMatch: c.keywordHit,
      text: c.content,
    })),
  });
}

/** Which sources the model's answer cited, mapped back to chunk ids. */
export function debugAnswer(
  question: string,
  chunks: RetrievedChunk[],
  outcome: { status: string; model: string | null; citedSources: number[]; unverifiedSentences?: string[] },
): void {
  if (!config.debugRetrieval) return;
  log("answer", {
    question,
    status: outcome.status,
    model: outcome.model,
    // sentences stating numbers that none of their cited passages contain: check these by hand
    unverifiedSentences: outcome.unverifiedSentences ?? [],
    cited: outcome.citedSources.map((n) => ({
      source: n,
      chunkId: chunks[n - 1]?.id ?? null,
      pages: chunks[n - 1] ? `${chunks[n - 1]!.pageStart ?? "-"}-${chunks[n - 1]!.pageEnd ?? "-"}` : null,
      section: chunks[n - 1]?.heading ?? null,
    })),
  });
}
