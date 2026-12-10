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
    <div className="rounded-xl border border-rule bg-white p-5">
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-lg font-medium" title={doc.name}>
            Overview of {doc.name}
          </h2>
          <p className="text-sm text-slate">
            Version {doc.current?.version}, written from the document itself
          </p>
        </div>
        <button
          onClick={onClose}
          className="rounded-md px-2.5 py-1 text-sm text-ink-soft hover:bg-paper"
          aria-label="Close overview"
        >
          Close
        </button>
      </div>

      {!overview && !error && (
        <div className="max-w-xs">
          <p className="text-sm text-slate">Reading the document</p>
          <div className="working mt-2" />
        </div>
      )}
      {error && (
        <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger">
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
            <p className="mb-3 rounded-md bg-paper px-3 py-2 text-sm text-slate">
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
