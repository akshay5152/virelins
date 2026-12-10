import { config } from "../config.js";
import { HttpError } from "../lib/errors.js";

/**
 * Minimal Gemini client (REST, no SDK) with resilience for the free tier:
 *  - 429 / 5xx / timeouts: retry the same model with backoff, then fall through to the next
 *    model in LLM_MODELS;
 *  - 404 (model retired or unavailable to this key): skip straight to the next model;
 *  - 400 (bad request) / 401 / 403 (bad key): stop. Another model won't fix it.
 */

export interface ChatTurn {
  role: "user" | "model";
  text: string;
}

export class LlmUnavailableError extends Error {}
export class LlmConfigError extends Error {}

const ATTEMPTS_PER_MODEL = 2;
const TIMEOUT_MS = 45_000;

interface GeminiResponse {
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
}

export async function generate(opts: {
  system: string;
  turns: ChatTurn[];
  temperature?: number;
}): Promise<{ text: string; model: string }> {
  if (!config.geminiApiKey) throw new LlmConfigError("GEMINI_API_KEY is not set.");

  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: opts.turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
    generationConfig: { temperature: opts.temperature ?? 0.1, maxOutputTokens: 2048 },
  });

  for (const model of config.llmModels) {
    for (let attempt = 1; attempt <= ATTEMPTS_PER_MODEL; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${config.geminiBaseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        console.warn(`[llm] ${model} attempt ${attempt}: ${(err as Error).name}`);
        await backoff(attempt);
        continue;
      }

      if (res.ok) {
        const data = (await res.json()) as GeminiResponse;
        const candidate = data.candidates?.[0];
        const text = (candidate?.content?.parts ?? [])
          .filter((p) => !p.thought && typeof p.text === "string")
          .map((p) => p.text)
          .join("")
          .trim();
        if (text) return { text, model };
        // Blocked or empty output: retrying the same prompt elsewhere rarely helps, but try the next model.
        console.warn(
          `[llm] ${model}: empty response (finish=${candidate?.finishReason}, block=${data.promptFeedback?.blockReason})`,
        );
        break;
      }

      console.warn(`[llm] ${model} attempt ${attempt}: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) {
        throw new LlmConfigError("The Gemini API key was rejected. Check GEMINI_API_KEY.");
      }
      if (res.status === 400) throw new Error(`Gemini rejected the request: ${await res.text()}`);
      if (res.status === 404) break; // model not available: next model
      // 429 or 5xx: back off and retry, honouring Retry-After when it's short
      const retryAfter = Number(res.headers.get("retry-after"));
      await backoff(
        attempt,
        Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 5 ? retryAfter * 1000 : 0,
      );
    }
  }
  throw new LlmUnavailableError("All configured models are unavailable.");
}

function backoff(attempt: number, minMs = 0): Promise<void> {
  const ms = Math.max(minMs, 800 * 2 ** (attempt - 1) + Math.random() * 300);
  return new Promise((r) => setTimeout(r, ms));
}

/** Converts LLM failures into user-facing HTTP errors (details stay in the server log). */
export function toHttpError(err: unknown): unknown {
  if (err instanceof LlmUnavailableError) {
    return new HttpError(503, "The AI service is busy right now. Please try again in a minute.");
  }
  if (err instanceof LlmConfigError) {
    console.error("[llm]", err.message);
    return new HttpError(503, "The AI service isn't configured correctly. Please contact the administrator.");
  }
  return err;
}
