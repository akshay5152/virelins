import type { Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config.js";

export const SESSION_COOKIE = "vl_session";
const SESSION_DAYS = 7;

interface SessionPayload {
  sub: string; // user id
}

export function signSession(userId: string): string {
  return jwt.sign({ sub: userId } satisfies SessionPayload, config.jwtSecret, {
    expiresIn: `${SESSION_DAYS}d`,
    algorithm: "HS256",
  });
}

/** Returns the user id, or null if the token is missing, expired or tampered with. */
export function verifySession(token: string | undefined): string | null {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] });
    return typeof payload === "object" && typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true, // not readable from JavaScript
    sameSite: "lax", // not sent on cross-site POSTs (CSRF protection)
    secure: config.cookieSecure,
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
    path: "/",
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}
