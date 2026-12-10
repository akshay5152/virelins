import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { config } from "../config.js";

/**
 * Embeddings run locally (transformers.js + ONNX), not through an API:
 *  - document text never leaves the server just to be indexed (privacy);
 *  - no free-tier embedding quota to run out of when someone uploads a 300-page PDF;
 *  - no network dependency at upload time after the first model download (~35 MB, cached).
 *
 * The model is bge-small-en-v1.5 (384 dims). BGE expects an instruction prefix on queries
 * (not on passages), and uses CLS pooling.
 */

export const EMBEDDING_DIMS = 384;
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
const BATCH = 16;

type Extractor = (
  texts: string[],
  opts: { pooling: "cls"; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

let extractorPromise: Promise<Extractor> | null = null;

function getExtractor(): Promise<Extractor> {
  extractorPromise ??= (async () => {
    const { pipeline, env } = await import("@huggingface/transformers");
    env.cacheDir = resolve(config.modelCacheDir);
    const extractor = await pipeline("feature-extraction", config.embeddingModel, { dtype: "q8" });
    return extractor as unknown as Extractor;
  })().catch((err) => {
    extractorPromise = null; // allow a retry, e.g. after a network blip during first download
    throw err;
  });
  return extractorPromise;
}

async function embedBatch(texts: string[]): Promise<number[][]> {
  if (config.embeddingProvider === "hash") return texts.map(hashEmbedding);
  const extractor = await getExtractor();
  const output = await extractor(texts, { pooling: "cls", normalize: true });
  return output.tolist();
}

export async function embedPassages(texts: string[]): Promise<number[][]> {
  // A batch is padded to its longest text, so batching texts of similar length (sorted) wastes
  // far less work than batching in document order, where a short span can sit next to a full
  // chunk. Results go back in the original order.
  const order = texts.map((_, i) => i).sort((a, b) => texts[a]!.length - texts[b]!.length);
  const out = new Array<number[]>(texts.length);
  for (let i = 0; i < order.length; i += BATCH) {
    const ids = order.slice(i, i + BATCH);
    const vectors = await embedBatch(ids.map((id) => texts[id]!));
    ids.forEach((id, j) => (out[id] = vectors[j]!));
  }
  return out;
}

export async function embedQuery(text: string): Promise<number[]> {
  const [vec] = await embedBatch([QUERY_PREFIX + text]);
  return vec!;
}

/** Load the model at startup so the first upload or question isn't slow. Failure is not fatal. */
export function warmUpEmbeddings(): void {
  if (config.embeddingProvider === "hash") return;
  const started = Date.now();
  getExtractor()
    .then(() => console.log(`[embeddings] ${config.embeddingModel} ready in ${Date.now() - started}ms`))
    .catch((err) => console.error("[embeddings] model failed to load:", (err as Error).message));
}

/** pgvector literal, e.g. '[0.1,0.2,...]' */
export function toVectorLiteral(vec: number[]): string {
  return `[${vec.join(",")}]`;
}

/**
 * Offline stand-in used only by tests (EMBEDDING_PROVIDER=hash): hashed bag of words,
 * normalised. Shares vocabulary-overlap behaviour with real embeddings but no semantics.
 */
function hashEmbedding(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMS).fill(0);
  const words =
    text
      .replace(QUERY_PREFIX, "")
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? [];
  for (const w of words) {
    const h = createHash("md5").update(w).digest();
    vec[h.readUInt16BE(0) % EMBEDDING_DIMS]! += h[2]! & 1 ? 1 : -1;
  }
  const norm = Math.hypot(...vec) || 1;
  return vec.map((v) => v / norm);
}
