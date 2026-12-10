"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, ApiError, type User } from "@/lib/api";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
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
        body: JSON.stringify({ email, password }),
      });
      router.replace("/");
      router.refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
      setBusy(false);
    }
  }

  const field =
    "mt-1.5 w-full rounded-lg border border-rule bg-white px-3 py-2.5 outline-none focus:border-ink/60 focus:ring-2 focus:ring-cobalt/20";

  return (
    <main className="min-h-dvh lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
      <section className="flex min-h-dvh items-center justify-center bg-white px-5 py-12 lg:border-r lg:border-rule">
        <div className="w-full max-w-sm">
          <p className="text-[17px] font-semibold tracking-tight">Virelins</p>
          <h1 className="mt-8 text-2xl font-semibold tracking-tight">
            {isSignup ? "Create your account" : "Sign in"}
          </h1>
          <p className="mt-1.5 text-slate">
            {isSignup
              ? "Your documents and everything taken from them are visible only to you."
              : "Ask questions about your documents and see where every answer came from."}
          </p>

          <form onSubmit={onSubmit} className="mt-7 space-y-4">
            <label className="block">
              <span className="text-sm font-medium">Email</span>
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={field}
              />
            </label>
            <label className="block">
              <span className="text-sm font-medium">Password</span>
              <input
                type="password"
                required
                minLength={8}
                autoComplete={isSignup ? "new-password" : "current-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={field}
              />
              {isSignup && <span className="mt-1.5 block text-xs text-slate">At least 8 characters.</span>}
            </label>

            {error && (
              <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-lg bg-ink px-3 py-2.5 font-medium text-white hover:bg-ink-soft disabled:opacity-60"
            >
              {busy
                ? isSignup
                  ? "Creating account"
                  : "Signing in"
                : isSignup
                  ? "Create account"
                  : "Sign in"}
            </button>
          </form>

          <p className="mt-6 text-sm text-slate">
            {isSignup ? "Already have an account? " : "New here? "}
            <Link
              href={isSignup ? "/login" : "/signup"}
              className="font-medium text-cobalt underline-offset-2 hover:underline"
            >
              {isSignup ? "Sign in" : "Create an account"}
            </Link>
          </p>
        </div>
      </section>

      <section
        aria-label="What an answer looks like"
        className="hidden items-center justify-center px-10 py-12 lg:flex"
      >
        <div className="w-full max-w-md">
          <div className="flex justify-end">
            <p className="rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-white">When are invoices due?</p>
          </div>
          <p className="mt-5 text-[15.5px] leading-relaxed">
            Invoices are due within 30 calendar days of the invoice date, and disputes must be raised within
            10 days of receipt.
            <span className="mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-0.5 items-center justify-center rounded border border-ink/25 px-1 align-middle text-[11px] font-semibold">
              1
            </span>
          </p>
          <div className="mt-4 rounded-lg border border-rule bg-white px-3 py-2.5">
            <div className="flex items-start gap-3">
              <span className="mt-0.5 flex h-5 min-w-5 items-center justify-center rounded bg-ink px-1 text-xs font-semibold text-white">
                1
              </span>
              <div>
                <p className="text-sm font-medium">services-agreement.pdf</p>
                <p className="text-xs text-slate">Page 1, 3. Fees and invoicing</p>
                <p className="mt-1.5 font-serif text-[14.5px] leading-snug text-ink-soft">
                  <mark className="evidence">
                    3.1 Invoices are due within 30 calendar days from the invoice date.
                  </mark>{" "}
                  The Customer must raise a good-faith invoice dispute within 10 calendar days of receipt.
                </p>
              </div>
            </div>
          </div>
          <ul className="mt-8 space-y-2 text-sm text-slate">
            <li>Answers come only from your documents, and say so when they can&apos;t.</li>
            <li>Upload a new version and older answers are marked as outdated.</li>
            <li>Delete a document and everything taken from it is deleted too.</li>
          </ul>
        </div>
      </section>
    </main>
  );
}
