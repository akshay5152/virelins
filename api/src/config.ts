import { existsSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

// Load the repo-root .env for local dev (`npm run dev` runs from api/).
// In Docker, env vars come from compose and no file exists here.
for (const p of [resolve(process.cwd(), ".env"), resolve(process.cwd(), "../.env")]) {
  if (existsSync(p)) {
    dotenv.config({ path: p });
    break;
  }
}

const schema = z.object({
  NODE_ENV: z.string().default("development"),
  API_PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  GEMINI_API_KEY: z.string().default(""),
  LLM_MODELS: z.string().default("gemini-3.5-flash-lite"),
  // Optional backup provider: NVIDIA's OpenAI-compatible API. Used only when a key is set.
  NVIDIA_API_KEY: z.string().default(""),
  NVIDIA_MODELS: z.string().default("meta/llama-3.3-70b-instruct"),
  NVIDIA_BASE_URL: z.string().url().default("https://integrate.api.nvidia.com/v1"),
  // Order in which providers are tried.
  LLM_PROVIDERS: z.string().default("gemini,nvidia"),
  // If a model hasn't answered after this long, also ask the next model in the list and use
  // whichever answers first. 0 turns it off.
  LLM_HEDGE_MS: z.coerce.number().int().min(0).default(5000),
  // A single call slower than this counts as failed and the next model is tried.
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  COOKIE_SECURE: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true"),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(25),
  // "local" = on-device model (default). "hash" = deterministic toy embedder for offline tests only.
  EMBEDDING_PROVIDER: z.enum(["local", "hash"]).default("local"),
  EMBEDDING_MODEL: z.string().default("Xenova/bge-small-en-v1.5"),
  MODEL_CACHE_DIR: z.string().default(".cache/models"),
  // Below this cosine similarity, and with no keyword match, we answer "not found" without asking the LLM.
  RETRIEVAL_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.62),
  // Borderline questions (similarity in [RERANK_FROM_SCORE, RETRIEVAL_MIN_SCORE), or a match on a
  // name only) are decided by a local cross-encoder. "off" disables it.
  RERANK_MODEL: z.string().default("Xenova/ms-marco-MiniLM-L-6-v2"),
  RERANK_FROM_SCORE: z.coerce.number().min(0).max(1).default(0.5),
  RERANK_MIN_SCORE: z.coerce.number().default(-7.5),
  // Logs each question, the retrieved chunks (with text) and what was sent to the LLM.
  // Off by default: it writes users' questions and document text to the logs.
  DEBUG_RETRIEVAL: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true"),
  GEMINI_BASE_URL: z.string().url().default("https://generativelanguage.googleapis.com/v1beta"),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid configuration. Check your .env file (see .env.example):");
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

const env = parsed.data;

export const config = {
  isProd: env.NODE_ENV === "production",
  port: env.API_PORT,
  databaseUrl: env.DATABASE_URL,
  jwtSecret: env.JWT_SECRET,
  geminiApiKey: env.GEMINI_API_KEY,
  llmModels: env.LLM_MODELS.split(",")
    .map((m) => m.trim())
    .filter(Boolean),
  cookieSecure: env.COOKIE_SECURE,
  maxUploadBytes: Math.floor(env.MAX_UPLOAD_MB * 1024 * 1024),
  embeddingProvider: env.EMBEDDING_PROVIDER,
  embeddingModel: env.EMBEDDING_MODEL,
  modelCacheDir: env.MODEL_CACHE_DIR,
  retrievalMinScore: env.RETRIEVAL_MIN_SCORE,
  rerankModel: env.RERANK_MODEL,
  rerankFromScore: env.RERANK_FROM_SCORE,
  rerankMinScore: env.RERANK_MIN_SCORE,
  debugRetrieval: env.DEBUG_RETRIEVAL,
  geminiBaseUrl: env.GEMINI_BASE_URL,
  nvidiaApiKey: env.NVIDIA_API_KEY,
  nvidiaModels: env.NVIDIA_MODELS.split(",")
    .map((m) => m.trim())
    .filter(Boolean),
  nvidiaBaseUrl: env.NVIDIA_BASE_URL.replace(/\/+$/, ""),
  llmProviders: env.LLM_PROVIDERS.split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p): p is "gemini" | "nvidia" => p === "gemini" || p === "nvidia"),
  llmHedgeMs: env.LLM_HEDGE_MS,
  llmTimeoutMs: env.LLM_TIMEOUT_MS,
} as const;
