"use client";

import { useEffect, useState } from "react";
import { Answer } from "@/components/Answer";
import { api, ApiError, type DocumentSummary, type Overview } from "@/lib/api";

/**
 * A cited overview of one document: what it is, key points, numbers, and what to double-check.
 * The parent renders it with key={versionId}, so a new version starts from a fresh state.
 */
export function OverviewCard({ doc, onClose }: { doc: DocumentSummary; onClose: () => void }) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    api<Overview>(`/documents/${doc.id}/overview`, { method: "POST" })
      .then((o) => !cancelled && setOverview(o))
      .catch(
        (err) =>
          !cancelled && setError(err instanceof ApiError ? err.message : "Couldn't load the overview."),
      );
    return () => {
      cancelled = true;
    };
  }, [doc.id, attempt]);

  return (
    <div className="rounded-xl border border-stone-300 bg-white p-4 shadow-sm">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold tracking-wide text-stone-500 uppercase">Overview</p>
          <p className="truncate font-medium" title={doc.name}>
            {doc.name} <span className="text-sm font-normal text-stone-500">v{doc.current?.version}</span>
          </p>
        </div>
        <button
          onClick={onClose}
          className="rounded px-2 py-1 text-sm text-stone-500 hover:bg-stone-100"
          aria-label="Close overview"
        >
          Close
        </button>
      </div>

      {!overview && !error && <p className="animate-pulse text-sm text-stone-500">Reading the document…</p>}
      {error && (
        <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}{" "}
          <button
            onClick={() => {
              setError(null);
              setAttempt((a) => a + 1);
            }}
            className="font-medium underline"
          >
            Try again
          </button>
        </p>
      )}
      {overview && (
        <>
          {overview.coverage < 1 && (
            <p className="mb-2 rounded-md bg-stone-100 px-2 py-1 text-xs text-stone-600">
              This document is long, so the overview is based on an evenly spaced{" "}
              {Math.round(overview.coverage * 100)}% of it. Ask specific questions to search all of it.
            </p>
          )}
          <Answer
            message={{
              id: "overview",
              role: "assistant",
              status: "answered",
              content: overview.content,
              citations: overview.citations,
              createdAt: "",
            }}
          />
        </>
      )}
    </div>
  );
}
