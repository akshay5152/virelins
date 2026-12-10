"use client";

import { Fragment, useState } from "react";
import type { ChatMessage, Citation } from "@/lib/api";

/**
 * Renders an assistant message: the answer text with clickable [n] citation markers, and the
 * list of sources underneath. Text is rendered as React nodes (never as HTML), so nothing in a
 * document or an answer can inject markup or scripts.
 */
export function Answer({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState<number | null>(null);

  if (message.status === "removed") {
    return (
      <p className="text-sm text-stone-500 italic">
        This answer was erased because the document it came from was deleted.
      </p>
    );
  }

  if (message.status === "not_found") {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
        {message.content}
      </div>
    );
  }

  const anyOutdated = message.citations.some((c) => c.outdated);

  return (
    <div>
      {anyOutdated && (
        <p className="mb-2 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-800">
          A source document has changed since this answer. Ask again to get an answer from the latest version.
        </p>
      )}
      <div className="space-y-2 text-[15px] leading-relaxed">
        {renderBlocks(message.content, (n) => setOpen(open === n ? null : n))}
      </div>

      {message.citations.length > 0 && (
        <div className="mt-3 space-y-1.5">
          <p className="text-xs font-semibold tracking-wide text-stone-500 uppercase">Sources</p>
          {message.citations.map((c) => (
            <SourceCard
              key={c.n}
              citation={c}
              open={open === c.n}
              onToggle={() => setOpen(open === c.n ? null : c.n)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SourceCard({
  citation: c,
  open,
  onToggle,
}: {
  citation: Citation;
  open: boolean;
  onToggle: () => void;
}) {
  const where = [
    c.pageStart === null
      ? null
      : c.pageStart === c.pageEnd
        ? `p. ${c.pageStart}`
        : `pp. ${c.pageStart}–${c.pageEnd}`,
    c.heading,
  ].filter(Boolean);
  const isTable = c.quote.split("\n").filter((l) => l.includes(" | ")).length >= 2;

  return (
    <div className={`rounded-lg border bg-white text-sm ${open ? "border-stone-400" : "border-stone-200"}`}>
      <button
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
        aria-expanded={open}
      >
        <span className="flex h-5 min-w-5 items-center justify-center rounded bg-stone-900 px-1 text-xs font-semibold text-white">
          {c.n}
        </span>
        <span className="truncate font-medium">{c.documentName}</span>
        <span className="shrink-0 text-xs text-stone-500">v{c.version}</span>
        {where.length > 0 && <span className="truncate text-xs text-stone-500">· {where.join(" · ")}</span>}
        {c.outdated && (
          <span className="shrink-0 rounded bg-amber-100 px-1.5 text-xs text-amber-800">outdated</span>
        )}
        <span className="ml-auto shrink-0 text-xs text-stone-400">{open ? "Hide" : "Show text"}</span>
      </button>
      {open && (
        <div className="border-t border-stone-200 px-3 py-2">
          <p className="mb-1 text-xs text-stone-500">Exact text the answer is based on:</p>
          {isTable ? (
            <QuoteTable text={c.quote} />
          ) : (
            <p className="whitespace-pre-wrap text-stone-700">{c.quote}</p>
          )}
        </div>
      )}
    </div>
  );
}

function QuoteTable({ text }: { text: string }) {
  const rows = text.split("\n").map((r) => r.split(" | "));
  const [head, ...body] = rows;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-xs">
        <thead>
          <tr>
            {head?.map((h, i) => (
              <th key={i} className="border border-stone-200 bg-stone-50 px-2 py-1 text-left font-semibold">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((r, i) => (
            <tr key={i}>
              {r.map((cell, j) => (
                <td key={j} className="border border-stone-200 px-2 py-1">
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
          className="mx-0.5 inline-flex h-4 min-w-4 -translate-y-0.5 items-center justify-center rounded bg-stone-200 px-1 align-middle text-[10px] font-semibold text-stone-700 hover:bg-stone-900 hover:text-white"
          title={`Show source ${n}`}
        >
          {n}
        </button>
      );
    }
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    return <Fragment key={i}>{part}</Fragment>;
  });
}
