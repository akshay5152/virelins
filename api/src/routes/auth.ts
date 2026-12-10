import bcrypt from "bcryptjs";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { query } from "../db.js";
import { clearSessionCookie, setSessionCookie, signSession } from "../lib/auth.js";
import { HttpError } from "../lib/errors.js";
import { currentUserId, requireAuth } from "../middleware/requireAuth.js";

export const authRouter = Router();

const credentials = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address.").max(254),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters.")
    .max(128, "Password must be at most 128 characters."),
});

// Sign-up also asks for a name (shown in the app's header) and a mobile number. The number is kept
// as digits with an optional leading "+": spaces, dashes, dots and brackets are dropped.
export const signupDetails = credentials.extend({
  name: z
    .string({ required_error: "Enter your name." })
    .trim()
    .min(1, "Enter your name.")
    .max(80, "Name must be at most 80 characters."),
  mobile: z
    .string({ required_error: "Enter your mobile number." })
    .trim()
    .transform((v) => v.replace(/[\s().-]/g, ""))
    .pipe(z.string().regex(/^\+?\d{10,15}$/, "Enter a valid mobile number (10 to 15 digits).")),
});

// Slow down password guessing and mass sign-ups.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many attempts. Please wait a few minutes and try again." },
});

// Compared against when the email doesn't exist, so response time doesn't reveal which emails are registered.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 12);

interface UserRow {
  id: string;
  email: string;
  name: string | null;
  password_hash: string;
}

authRouter.post("/signup", authLimiter, async (req, res) => {
  const { email, password, name, mobile } = signupDetails.parse(req.body);
  const hash = await bcrypt.hash(password, 12);

  const result = await query<{ id: string; email: string; name: string | null }>(
    `INSERT INTO users (email, password_hash, name, mobile) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING
     RETURNING id, email, name`,
    [email, hash, name, mobile],
  );
  const user = result.rows[0];
  if (!user) throw new HttpError(409, "An account with this email already exists.");

  setSessionCookie(res, signSession(user.id));
  res.status(201).json({ user });
});

authRouter.post("/login", authLimiter, async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const result = await query<UserRow>(
    "SELECT id, email, name, password_hash FROM users WHERE lower(email) = $1",
    [email],
  );
  const user = result.rows[0];
  const ok = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) throw new HttpError(401, "Invalid email or password.");

  setSessionCookie(res, signSession(user.id));
  res.json({ user: { id: user.id, email: user.email, name: user.name } });
});

authRouter.post("/logout", (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

authRouter.get("/me", requireAuth, async (req, res) => {
  const result = await query<{ id: string; email: string; name: string | null }>(
    "SELECT id, email, name FROM users WHERE id = $1",
    [currentUserId(req)],
  );
  const user = result.rows[0];
  if (!user) {
    // Session points at a deleted account.
    clearSessionCookie(res);
    throw new HttpError(401, "Please sign in.");
  }
  res.json({ user });
});
