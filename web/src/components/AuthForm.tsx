"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, ApiError, type User } from "@/lib/api";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [mobile, setMobile] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isSignup = mode === "signup";

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api<{ user: User }>(`/auth/${mode}`, {
        method: "POST",
        body: JSON.stringify(isSignup ? { name, mobile, email, password } : { email, password }),
      });
      router.replace("/");
      router.refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
      setBusy(false);
    }
  }

  const [showPassword, setShowPassword] = useState(false);
  const field =
    "mt-1.5 w-full rounded-lg border border-rule bg-white px-3 py-2.5 outline-none transition-colors placeholder:text-slate/60 focus:border-ink/60 focus:ring-2 focus:ring-cobalt/20";
  const tab = (active: boolean) =>
    `flex-1 rounded-md py-1.5 text-center text-sm font-medium transition-colors ${
      active ? "bg-white text-ink shadow-[0_0_0_1px_var(--color-rule)]" : "text-slate hover:text-ink"
    }`;

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-paper px-5 py-12">
      <div className="flex items-center gap-2.5">
        <Logo />
        <span className="text-[17px] font-semibold tracking-tight">Virelins</span>
      </div>
      <p className="mt-3 max-w-xs text-center font-serif text-[15px] leading-snug text-ink-soft">
        Answers from your documents, with the passage behind every one.
      </p>

      <section className="mt-7 w-full max-w-sm rounded-xl border border-rule bg-white p-6 sm:p-7">
        <nav aria-label="Account" className="flex gap-1 rounded-lg bg-paper p-1">
          <Link href="/login" replace aria-current={isSignup ? undefined : "page"} className={tab(!isSignup)}>
            Sign in
          </Link>
          <Link href="/signup" replace aria-current={isSignup ? "page" : undefined} className={tab(isSignup)}>
            Create account
          </Link>
        </nav>

        <h1 className="sr-only">{isSignup ? "Create your account" : "Sign in"}</h1>

        <form onSubmit={onSubmit} className="mt-6 space-y-4">
          {isSignup && (
            <>
              <label className="block">
                <span className="text-sm font-medium">Name</span>
                <input
                  type="text"
                  required
                  autoFocus
                  maxLength={80}
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className={field}
                />
              </label>
              <label className="block">
                <span className="text-sm font-medium">Mobile number</span>
                <input
                  type="tel"
                  required
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="+91 98765 43210"
                  pattern="[+]?[0-9 ().-]{10,20}"
                  title="10 to 15 digits, optionally starting with +"
                  value={mobile}
                  onChange={(e) => setMobile(e.target.value)}
                  className={field}
                />
              </label>
            </>
          )}
          <label className="block">
            <span className="text-sm font-medium">Email</span>
            <input
              type="email"
              required
              autoFocus={!isSignup}
              autoComplete="email"
              placeholder="you@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={field}
            />
          </label>
          <div>
            <label htmlFor="password" className="text-sm font-medium">
              Password
            </label>
            <div className="relative">
              <input
                id="password"
                type={showPassword ? "text" : "password"}
                required
                minLength={8}
                autoComplete={isSignup ? "new-password" : "current-password"}
                aria-describedby={isSignup ? "password-hint" : undefined}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={`${field} pr-16`}
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-pressed={showPassword}
                className="absolute top-1/2 right-2 mt-[3px] -translate-y-1/2 rounded-md px-2 py-1 text-xs font-medium text-slate hover:bg-paper hover:text-ink"
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
            {isSignup && (
              <p id="password-hint" className="mt-1.5 text-xs text-slate">
                At least 8 characters.
              </p>
            )}
          </div>

          {error && (
            <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-lg bg-ink px-3 py-2.5 font-medium text-white transition-colors hover:bg-ink-soft disabled:opacity-60"
          >
            {busy
              ? isSignup
                ? "Creating account…"
                : "Signing in…"
              : isSignup
                ? "Create account"
                : "Sign in"}
          </button>
        </form>
      </section>

      <p className="mt-5 max-w-sm text-center text-xs leading-relaxed text-slate">
        Your documents are visible only to you. Delete one and everything taken from it is deleted too.
      </p>
    </main>
  );
}

/** A page with one highlighted line: what every answer in the app points back to. */
function Logo() {
  return (
    <svg viewBox="0 0 24 28" width="22" height="26" aria-hidden className="shrink-0">
      <path
        d="M3 1.5h12.5L21 7v19.5H3z"
        fill="white"
        stroke="var(--color-ink)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M15.5 1.5V7H21"
        fill="none"
        stroke="var(--color-ink)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <rect x="6" y="11" width="12" height="2.2" rx="1" fill="var(--color-rule)" />
      <rect x="5.5" y="15.2" width="13" height="4" rx="1" fill="var(--color-mark)" />
      <rect x="6" y="16.1" width="11" height="2.2" rx="1" fill="var(--color-ink)" />
      <rect x="6" y="21.5" width="8" height="2.2" rx="1" fill="var(--color-rule)" />
    </svg>
  );
}
