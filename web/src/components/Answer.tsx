"use client";

import { Fragment, useState } from "react";
import type { ChatMessage, Citation } from "@/lib/api";
import { claimsFor, markRows, markText } from "@/lib/evidence";

/**
 * Renders an assistant message: the answer text with clickable [n] citation markers, and the
 * sources underneath. Each source shows, already in its collapsed state, the sentence or table
 * row that supports the answer, marked like a highlighter, so checking an answer takes no clicks.
 * Text is rendered as React nodes (never as HTML), so nothing in a document or an answer can
 * inject markup or scripts.
 */
export function Answer({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState<number | null>(null);

  if (message.status === "removed") {
    return (
      <p className="text-sm text-slate italic">
        This answer was erased because the document it came from was deleted.
      </p>
    );
  }

  if (message.status === "not_found") {
    return (
      <div className="rounded-lg border border-rule bg-white px-4 py-3">
        <p className="font-medium">Not found in your documents</p>
        <p className="mt-1 text-sm text-slate">{message.content}</p>
      </div>
    );
  }

  const anyOutdated = message.citations.some((c) => c.outdated);
  const showSource = (n: number) => {
    setOpen(n);
    document
      .getElementById(`cite-${message.id}-${n}`)
      ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  return (
    <div>
      {anyOutdated && (
        <p className="mb-3 rounded-md bg-caution-bg px-3 py-2 text-sm text-caution">
          A source document has changed since this answer. Ask again to get an answer from the latest version.
        </p>
      )}
      <div className="space-y-2 text-[15.5px] leading-relaxed">
        {renderBlocks(message.content, showSource)}
      </div>

      {message.citations.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 text-sm font-medium text-slate">
            {message.citations.length === 1 ? "Source" : `Sources (${message.citations.length})`}
          </h3>
          <div className="space-y-2">
            {message.citations.map((c) => (
              <div key={c.n} id={`cite-${message.id}-${c.n}`}>
                <SourceCard
                  citation={c}
                  claims={claimsFor(message.content, c.n)}
                  open={open === c.n}
                  onToggle={() => setOpen(open === c.n ? null : c.n)}
                />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function SourceCard({
  citation: c,
  claims,
  open,
  onToggle,
}: {
  citation: Citation;
  claims: string[];
  open: boolean;
  onToggle: () => void;
}) {
  const page =
    c.pageStart === null
      ? null
      : c.pageStart === c.pageEnd
        ? `Page ${c.pageStart}`
        : `Pages ${c.pageStart}–${c.pageEnd}`;
  // Use the passage's real type; guess only for answers saved before citations carried it.
  const isTable = c.kind
    ? c.kind === "table"
    : c.quote.split("\n").filter((l) => l.includes(" | ")).length >= 2;
  const id = `source-${c.chunkId}-${c.n}`;

  return (
    <div className={`overflow-hidden rounded-lg border bg-white ${open ? "border-ink/40" : "border-rule"}`}>
      <button
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-paper"
      >
        <span className="mt-0.5 flex h-5 min-w-5 items-center justify-center rounded bg-ink px-1 text-xs font-semibold text-white">
          {c.n}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="truncate text-sm font-medium">{c.documentName}</span>
            <span className="text-xs text-slate">version {c.version}</span>
            {c.outdated && (
              <span className="rounded bg-caution-bg px-1.5 text-xs text-caution">outdated</span>
            )}
          </span>
          <span className="mt-0.5 block text-xs text-slate">
            {[page, c.heading].filter(Boolean).join(", ")}
          </span>
          {!open && <Preview citation={c} claims={claims} isTable={isTable} />}
        </span>
        <span className="mt-0.5 shrink-0 text-xs font-medium text-cobalt">
          {open ? "Hide passage" : "Full passage"}
        </span>
      </button>
      {open && (
        <div id={id} className="border-t border-rule bg-white px-4 py-3">
          {isTable ? (
            <QuoteTable text={c.quote} claims={claims} />
          ) : (
            <p className="font-serif text-[15px] leading-relaxed whitespace-pre-wrap text-ink-soft">
              {markText(c.quote, claims).map((s, i) =>
                s.evidence ? (
                  <mark key={i} className="evidence">
                    {s.text}
                  </mark>
                ) : (
                  <Fragment key={i}>{s.text}</Fragment>
                ),
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** The supporting sentence or row, shown under the source title before it's expanded. */
function Preview({
  citation: c,
  claims,
  isTable,
}: {
  citation: Citation;
  claims: string[];
  isTable: boolean;
}) {
  let text: string | null = null;
  if (isTable) {
    const [head, ...body] = c.quote.split("\n").map((r) => r.split(" | "));
    const flags = markRows(body, claims);
    const row = body.find((_, i) => flags[i]);
    if (row && head) {
      const [label, ...values] = row.filter((cell) => cell.trim());
      text = values.length ? `${label}: ${values.join("; ")}` : (label ?? null);
    }
  } else {
    text =
      markText(c.quote, claims)
        .filter((s) => s.evidence)
        .map((s) => s.text.trim())
        .join(" ") || null;
  }
  if (!text) return null;
  return (
    <span className="mt-1.5 line-clamp-2 block font-serif text-[14.5px] leading-snug text-ink-soft">
      <mark className="evidence">{text}</mark>
    </span>
  );
}

function QuoteTable({ text, claims }: { text: string; claims: string[] }) {
  const rows = text.split("\n").map((r) => r.split(" | "));
  const [head, ...body] = rows;
  const flags = markRows(body, claims);
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse font-serif text-[14px]">
        <thead>
          <tr>
            {head?.map((h, i) => (
              <th
                key={i}
                className="border-b-2 border-rule px-2 py-1.5 text-left font-sans text-xs font-semibold text-slate"
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((r, i) => (
            <tr key={i}>
              {r.map((cell, j) => (
                <td
                  key={j}
                  className={`border-b border-rule px-2 py-1.5 align-top ${flags[i] ? "evidence" : ""}`}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Very small markdown subset: paragraphs, "-"/"*"/"1." lists, **bold**, and [n] citations. */
const LIST_ITEM = /^\s*([-*•]|\d+[.)])\s+/;

function renderBlocks(text: string, onCite: (n: number) => void) {
  // Group consecutive lines into runs of list items or paragraph lines; blank lines split paragraphs.
  const runs: { list: boolean; lines: string[] }[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) {
      runs.push({ list: false, lines: [] });
      continue;
    }
    const list = LIST_ITEM.test(raw);
    const last = runs[runs.length - 1];
    if (last && last.list === list && last.lines.length > 0) last.lines.push(raw);
    else runs.push({ list, lines: [raw] });
  }

  return runs
    .filter((r) => r.lines.length > 0)
    .map((run, i) => {
      if (run.list) {
        const ordered = /^\s*\d/.test(run.lines[0] ?? "");
        const items = run.lines.map((l, j) => (
          <li key={j}>{renderInline(l.replace(LIST_ITEM, ""), onCite)}</li>
        ));
        return ordered ? (
          <ol key={i} className="list-decimal space-y-1 pl-5">
            {items}
          </ol>
        ) : (
          <ul key={i} className="list-disc space-y-1 pl-5">
            {items}
          </ul>
        );
      }
      return (
        <p key={i}>
          {run.lines.map((l, j) => (
            <Fragment key={j}>
              {j > 0 && <br />}
              {renderInline(l, onCite)}
            </Fragment>
          ))}
        </p>
      );
    });
}

function renderInline(text: string, onCite: (n: number) => void) {
  const parts = text.split(/(\*\*[^*]+\*\*|\[\d+\])/g);
  return parts.map((part, i) => {
    const cite = part.match(/^\[(\d+)\]$/);
    if (cite) {
      const n = Number(cite[1]);
      return (
        <button
          key={i}
          onClick={() => onCite(n)}
          className="mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-0.5 items-center justify-center rounded border border-ink/25 px-1 align-middle text-[11px] font-semibold text-ink hover:bg-ink hover:text-white"
          aria-label={`Show source ${n}`}
        >
          {n}
        </button>
      );
    }
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    return <Fragment key={i}>{part}</Fragment>;
  });
}
