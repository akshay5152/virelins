import cookieParser from "cookie-parser";
import express from "express";
import helmet from "helmet";
import { config } from "./config.js";
import { pool } from "./db.js";
import { errorHandler, HttpError } from "./lib/errors.js";
import { warmUpEmbeddings } from "./ingest/embeddings.js";
import { warmUpReranker } from "./chat/rerank.js";
import { warnIfRetrievalDebugOn } from "./chat/debug.js";
import { failInterruptedVersions } from "./ingest/pipeline.js";
import { runMigrations } from "./migrate.js";
import { authRouter } from "./routes/auth.js";
import { chatRouter } from "./routes/chat.js";
import { documentsRouter } from "./routes/documents.js";

const app = express();

app.set("trust proxy", 1); // requests arrive through the Next.js proxy
app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

app.get("/api/health", async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
});

app.use("/api/auth", authRouter);
app.use("/api/documents", documentsRouter);
app.use("/api", chatRouter);

app.use("/api", (_req, _res, next) => next(new HttpError(404, "Not found.")));
app.use(errorHandler);

async function main() {
  await runMigrations(pool);
  await failInterruptedVersions();
  warmUpEmbeddings();
  warmUpReranker();
  warnIfRetrievalDebugOn();
  app.listen(config.port, () => {
    console.log(`[api] listening on http://localhost:${config.port}`);
  });
}

main().catch((err) => {
  console.error("[api] failed to start:", err);
  process.exit(1);
});
