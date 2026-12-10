import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { ZodError } from "zod";
import { config } from "../config.js";
import { IngestError } from "../ingest/types.js";

/** An error whose message is safe to show to the user. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof IngestError) {
    res.status(400).json({ error: err.message });
    return;
  }
  if (err instanceof multer.MulterError) {
    const tooBig = err.code === "LIMIT_FILE_SIZE";
    const maxMb = Math.round(config.maxUploadBytes / 1024 / 1024);
    res
      .status(tooBig ? 413 : 400)
      .json({ error: tooBig ? `File is too large (max ${maxMb} MB).` : "Upload one file at a time." });
    return;
  }
  if (err instanceof ZodError) {
    const first = err.issues[0];
    res.status(400).json({ error: first ? first.message : "Invalid request." });
    return;
  }
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: "Invalid JSON body." });
    return;
  }
  // Unknown error: log the details, never send them (they may contain document text or SQL).
  console.error(err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
}
