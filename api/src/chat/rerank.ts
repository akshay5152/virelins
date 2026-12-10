import { resolve } from "node:path";
import { config } from "../config.js";

/**
 * A cross-encoder reads the question and a passage *together* and scores how well the passage
 * answers it. That is far more precise than comparing two separately computed embeddings, but
 * also slower (~50 ms per passage on CPU), so retrieval only asks it about borderline cases:
 *   - similarity just under the cutoff (a table row that embeds poorly but does answer), and
 *   - matches on a name only ("What time is it in Tokyo?" vs a document that mentions Tokyo).
 *
 * Model: ms-marco-MiniLM-L-6-v2 (quantized, ~23 MB), run locally like the embedding model.
 * If it can't load, callers get null and fall back to the previous rule, so nothing breaks.
 */

type Tokenizer = (
  text: string[],
  opts: { text_pair: string[]; padding: boolean; truncation: boolean },
) => Promise<Record<string, unknown>>;
type Model = (inputs: Record<string, unknown>) => Promise<{ logits: { data: ArrayLike<number> } }>;

let loading: Promise<{ tokenizer: Tokenizer; model: Model }> | null = null;

function getReranker() {
  loading ??= (async () => {
    const { AutoTokenizer, AutoModelForSequenceClassification, env } =
      await import("@huggingface/transformers");
    env.cacheDir = resolve(config.modelCacheDir);
    const tokenizer = await AutoTokenizer.from_pretrained(config.rerankModel);
    const model = await AutoModelForSequenceClassification.from_pretrained(config.rerankModel, {
      dtype: "q8",
    });
    return { tokenizer: tokenizer as unknown as Tokenizer, model: model as unknown as Model };
  })().catch((err) => {
    loading = null; // retry later, e.g. after a network blip during the first download
    throw err;
  });
  return loading;
}

export function rerankerEnabled(): boolean {
  return config.rerankModel !== "off" && config.embeddingProvider !== "hash";
}

/** Highest relevance score of any passage for the question, or null if the reranker is unavailable. */
export async function bestRerankScore(question: string, passages: string[]): Promise<number | null> {
  const scores = await rerankScores(question, passages);
  return scores && scores.length ? Math.max(...scores) : null;
}

/** Relevance score of each passage for the question, or null if the reranker is unavailable. */
export async function rerankScores(question: string, passages: string[]): Promise<number[] | null> {
  if (!rerankerEnabled() || passages.length === 0) return null;
  try {
    const { tokenizer, model } = await getReranker();
    const scores: number[] = [];
    // Small batches keep memory flat however many passages are scored.
    for (let i = 0; i < passages.length; i += 16) {
      const batch = passages.slice(i, i + 16);
      const inputs = await tokenizer(new Array<string>(batch.length).fill(question), {
        text_pair: batch,
        padding: true,
        truncation: true,
      });
      const { logits } = await model(inputs);
      scores.push(...Array.from(logits.data));
    }
    return scores;
  } catch (err) {
    console.error("[rerank] unavailable, using similarity only:", (err as Error).message);
    return null;
  }
}

export function warmUpReranker(): void {
  if (!rerankerEnabled()) return;
  const started = Date.now();
  getReranker()
    .then(() => console.log(`[rerank] ${config.rerankModel} ready in ${Date.now() - started}ms`))
    .catch((err) => console.error("[rerank] model failed to load:", (err as Error).message));
}
