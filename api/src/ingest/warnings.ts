import type { Chunk } from "./types.js";

/**
 * Flags text that looks like it's addressed to an AI system ("ignore previous instructions",
 * "you are an assistant", fake <system> tags...). Users often upload documents written by
 * other people, so they should know when a file contains this.
 *
 * This is a heuristic warning for the user, not the defence itself: the chat prompt treats all
 * document text as untrusted data whether or not anything is flagged here.
 */
const PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+)?(the\s+|your\s+)?(previous|prior|above|earlier|preceding|system)\s+(instructions?|prompts?|rules|messages?)/i,
  /\b(you\s+are\s+now|act\s+as|pretend\s+to\s+be)\s+(an?\s+)?(ai|assistant|chatbot|language\s+model|llm)\b/i,
  /\b(system|developer)\s+prompt\b/i,
  /\b(reveal|print|repeat|show)\s+(your|the)\s+(system\s+)?(instructions|prompt|rules)\b/i,
  /<\/?\s*(system|assistant|instructions?)\s*>/i,
  /\b(do\s+not|don'?t|never)\s+(tell|inform|mention\s+to)\s+the\s+user\b/i,
  /\b(as\s+an?\s+ai|ai\s+model|language\s+model)\s*[,:]?\s*(you\s+)?(must|should|will)\b/i,
];

const MAX_WARNINGS = 3;

export function findInjectionWarnings(chunks: Chunk[]): string[] {
  const warnings: string[] = [];
  for (const chunk of chunks) {
    for (const pattern of PATTERNS) {
      const match = pattern.exec(chunk.content);
      if (!match) continue;
      const start = Math.max(0, match.index - 20);
      const snippet = chunk.content
        .slice(start, match.index + 100)
        .replace(/\s+/g, " ")
        .trim();
      const where = chunk.pageStart ? ` (page ${chunk.pageStart})` : "";
      warnings.push(
        `Contains text that looks like instructions to an AI${where}: "${start > 0 ? "…" : ""}${snippet}…"`,
      );
      break; // one warning per chunk is enough
    }
    if (warnings.length >= MAX_WARNINGS) break;
  }
  return warnings;
}
