import { config } from "../config.js";
import { HttpError } from "../lib/errors.js";

/**
 * LLM client (REST, no SDK) for Gemini, with NVIDIA's OpenAI-compatible API as an optional
 * backup. Models are tried in order: the Gemini models of LLM_MODELS, then NVIDIA_MODELS when
 * NVIDIA_API_KEY is set (LLM_PROVIDERS changes the order). Built to answer quickly when one
 * provider struggles:
 *  - 429 (rate limit), 5xx, timeout, 404 (model unavailable), empty or rejected output: move on
 *    to the next model at once instead of waiting and retrying the same one;
 *  - hedging: if a model hasn't answered within LLM_HEDGE_MS, the next model in the list is asked
 *    too and the first answer wins (the other request is cancelled). The next model is always a
 *    different model, and Gemini's rate limits are counted per model, so this never spends the
 *    same model's allowance twice. A model that hangs costs LLM_HEDGE_MS, not LLM_TIMEOUT_MS;
 *  - if every model failed on something temporary (429/5xx/timeout), one more round after a
 *    short wait, so a single-provider setup still rides out a brief overload;
 *  - 401/403 (bad key): that provider is skipped; if no provider works, a configuration error.
 * The answer is still validated by the caller (citations), whichever model wrote it.
 */

export interface ChatTurn {
  role: "user" | "model";
  text: string;
}

export class LlmUnavailableError extends Error {}
export class LlmConfigError extends Error {}

type Provider = "gemini" | "nvidia";
interface Target {
  provider: Provider;
  model: string;
}
interface Request {
  system: string;
  turns: ChatTurn[];
  temperature: number;
  timeoutMs: number;
  hedgeMs: number;
}
type Outcome =
  { ok: true; text: string } | { ok: false; reason: "config" | "temporary" | "skip"; retryAfterMs?: number };

/** The models to try, in order, from the providers that have a key. */
export function llmTargets(): Target[] {
  const byProvider: Record<Provider, Target[]> = {
    gemini: config.geminiApiKey ? config.llmModels.map((model) => ({ provider: "gemini", model })) : [],
    nvidia: config.nvidiaApiKey ? config.nvidiaModels.map((model) => ({ provider: "nvidia", model })) : [],
  };
  const order = [...new Set<Provider>([...config.llmProviders, "gemini", "nvidia"])];
  return order.flatMap((p) => byProvider[p]);
}

export async function generate(opts: {
  system: string;
  turns: ChatTurn[];
  temperature?: number;
  /** For long outputs (the overview): a longer limit per call and a later hedge. */
  timeoutMs?: number;
  hedgeMs?: number;
}): Promise<{ text: string; model: string }> {
  const targets = llmTargets();
  if (targets.length === 0)
    throw new LlmConfigError("No LLM is configured: set GEMINI_API_KEY or NVIDIA_API_KEY.");
  const request: Request = {
    system: opts.system,
    turns: opts.turns,
    temperature: opts.temperature ?? 0.1,
    timeoutMs: opts.timeoutMs ?? config.llmTimeoutMs,
    hedgeMs: opts.hedgeMs ?? config.llmHedgeMs,
  };

  const first = await race(targets, request);
  if (first.answer) return first.answer;

  // Everything failed. If some failures were temporary, wait briefly and try those once more.
  const retry = first.failures.filter((f) => f.outcome.reason === "temporary");
  if (retry.length) {
    const wait = Math.max(1000, ...retry.map((f) => f.outcome.retryAfterMs ?? 0));
    await new Promise((r) => setTimeout(r, Math.min(wait, 5000)));
    const second = await race(
      retry.map((f) => f.target),
      request,
    );
    if (second.answer) return second.answer;
  }
  if (first.failures.every((f) => f.outcome.reason === "config")) {
    throw new LlmConfigError("Every configured LLM key was rejected. Check GEMINI_API_KEY / NVIDIA_API_KEY.");
  }
  throw new LlmUnavailableError("All configured models are unavailable.");
}

type Failure = { target: Target; outcome: Extract<Outcome, { ok: false }> };

/**
 * Tries the targets in order. A failure starts the next target at once; a call still running
 * after hedgeMs also starts the next one. The first successful answer wins; the rest are cancelled.
 */
function race(
  targets: Target[],
  request: Request,
): Promise<{ answer?: { text: string; model: string }; failures: Failure[] }> {
  return new Promise((resolve) => {
    const failures: Failure[] = [];
    const controllers: AbortController[] = [];
    let next = 0;
    let running = 0;
    let settled = false;
    let hedgeTimer: NodeJS.Timeout | undefined;

    const finish = (answer?: { text: string; model: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      for (const c of controllers) c.abort();
      resolve({ answer, failures });
    };

    const launch = () => {
      if (settled || next >= targets.length) return;
      const target = targets[next++]!;
      const controller = new AbortController();
      controllers.push(controller);
      running++;

      clearTimeout(hedgeTimer);
      const backup = targets[next];
      if (request.hedgeMs > 0 && backup) {
        hedgeTimer = setTimeout(() => {
          console.warn(`[llm] ${target.model} is slow (>${request.hedgeMs}ms): also asking ${backup.model}`);
          launch();
        }, request.hedgeMs);
      }

      void call(target, request, controller.signal).then((outcome) => {
        running--;
        if (settled) return;
        if (outcome.ok) return finish({ text: outcome.text, model: target.model });
        failures.push({ target, outcome });
        if (next < targets.length) launch();
        else if (running === 0) finish();
      });
    };

    launch();
  });
}

async function call(target: Target, request: Request, cancel: AbortSignal): Promise<Outcome> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(request.timeoutMs)]);
  const started = Date.now();
  let res: Response;
  try {
    res =
      target.provider === "gemini"
        ? await callGemini(target.model, request, signal)
        : await callNvidia(target.model, request, signal);
  } catch (err) {
    if (!cancel.aborted) {
      // fetch reports network problems as a bare TypeError; the reason (DNS, refused, TLS) is in .cause
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const why = cause ? ` (${cause.code ?? cause.message ?? "network error"})` : "";
      console.warn(`[llm] ${target.model}: ${(err as Error).name}${why} after ${Date.now() - started}ms`);
    }
    return { ok: false, reason: "temporary" };
  }

  if (res.ok) {
    let text = "";
    try {
      text =
        target.provider === "gemini"
          ? geminiText((await res.json()) as GeminiResponse)
          : nvidiaText((await res.json()) as OpenAiResponse);
    } catch (err) {
      if (cancel.aborted) return { ok: false, reason: "temporary" };
      console.warn(`[llm] ${target.model}: unreadable response (${(err as Error).name})`);
    }
    if (text) return { ok: true, text };
    console.warn(`[llm] ${target.model}: empty or blocked response`);
    return { ok: false, reason: "skip" };
  }

  console.warn(`[llm] ${target.model}: HTTP ${res.status} after ${Date.now() - started}ms`);
  if (res.status === 401 || res.status === 403) {
    // The provider's own message says why (revoked, reported as leaked, API not enabled, IP not
    // allowed); it never contains the key.
    const reason = await res
      .json()
      .then((b: { error?: { message?: string } | string }) =>
        typeof b.error === "string" ? b.error : b.error?.message,
      )
      .catch(() => undefined);
    console.error(
      `[llm] the ${target.provider} API key was rejected${reason ? `: ${reason.slice(0, 200)}` : ""}`,
    );
    return { ok: false, reason: "config" };
  }
  if (res.status === 429 || res.status >= 500) {
    const retryAfter = Number(res.headers.get("retry-after"));
    return {
      ok: false,
      reason: "temporary",
      retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
    };
  }
  // 400 (this model rejects the request), 404 (model unavailable to this key): next model.
  if (res.status === 400)
    console.warn(`[llm] ${target.model} rejected the request: ${(await res.text()).slice(0, 300)}`);
  return { ok: false, reason: "skip" };
}

function callGemini(model: string, request: Request, signal: AbortSignal): Promise<Response> {
  return fetch(`${config.geminiBaseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: request.system }] },
      contents: request.turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
      generationConfig: { temperature: request.temperature, maxOutputTokens: 2048 },
    }),
    signal,
  });
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
}

function geminiText(data: GeminiResponse): string {
  return (data.candidates?.[0]?.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("")
    .trim();
}

function callNvidia(model: string, request: Request, signal: AbortSignal): Promise<Response> {
  return fetch(`${config.nvidiaBaseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.nvidiaApiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: request.system },
        ...request.turns.map((t) => ({ role: t.role === "model" ? "assistant" : "user", content: t.text })),
      ],
      temperature: request.temperature,
      max_tokens: 2048,
      stream: false,
    }),
    signal,
  });
}

interface OpenAiResponse {
  choices?: { message?: { content?: string | null } }[];
}

/** Reasoning models may put their thinking in <think>...</think>; only the answer is kept. */
export function nvidiaText(data: OpenAiResponse): string {
  return (data.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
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
