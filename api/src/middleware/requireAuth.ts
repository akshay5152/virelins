import type { NextFunction, Request, Response } from "express";
import { SESSION_COOKIE, verifySession } from "../lib/auth.js";
import { HttpError } from "../lib/errors.js";

declare module "express-serve-static-core" {
  interface Request {
    userId?: string;
  }
}

/** Rejects the request unless it carries a valid session cookie. Sets req.userId. */
export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const token = cookies?.[SESSION_COOKIE];
  const userId = verifySession(typeof token === "string" ? token : undefined);
  if (!userId) {
    next(new HttpError(401, "Please sign in."));
    return;
  }
  req.userId = userId;
  next();
}

/**
 * The only way route handlers should get the current user's id.
 * The user id always comes from the verified session, never from the request body or URL.
 */
export function currentUserId(req: Request): string {
  if (!req.userId) throw new HttpError(401, "Please sign in.");
  return req.userId;
}
