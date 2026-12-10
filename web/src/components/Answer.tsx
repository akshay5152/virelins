"use client";

import { Fragment, useState } from "react";
import type { ChatMessage, Citation } from "@/lib/api";
import { claimsFor, markRows, markText } from "@/lib/evidence";

/**
 * Renders an assistant message as a reply: the answer first, with clickable [n] citation markers,
 * then one compact "Based on" line naming each source (section and page). The exact passage,
 * with the supporting sentence or table row highlighted, opens from a marker or a source chip,
 * so checking an answer is one click away without the excerpts crowding the reply.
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
  const panelId = `evidence-${message.id}`;
  const toggle = (n: number) => setOpen((current) => (current === n ? null : n));
  const showSource = (n: number) => {
    setOpen(n);
    // After React renders the panel, bring it into view if it's below the fold.
    requestAnimationFrame(() =>
      document.getElementById(panelId)?.scrollIntoView({ behavior: "smooth", block: "nearest" }),
    );
  };
  const opened = message.citations.find((c) => c.n === open);

  return (
    <div>
      {anyOutdated && (
        <p className="mb-3 rounded-md bg-caution-bg px-3 py-2 text-sm text-caution">
          A source document has changed since this answer. Ask again to get an answer from the latest version.
        </p>
      )}
      <div className="space-y-2 text-[15.5px] leading-relaxed">
        {renderBlocks(message.content, showSource, open)}
      </div>

      {message.citations.length > 0 && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 text-xs text-slate">Based on</span>
            {message.citations.map((c) => (
              <SourceChip
                key={c.n}
                citation={c}
                open={open === c.n}
                controls={panelId}
                onClick={() => toggle(c.n)}
              />
            ))}
          </div>
          {opened && (
            <Evidence
              id={panelId}
              citation={opened}
              claims={claimsFor(message.content, opened.n)}
              onClose={() => setOpen(null)}
            />
          )}
        </div>
      )}
    </div>
  );
}

function pageLabel(c: Citation, long = false): string | null {
  if (c.pageStart === null) return null;
  if (c.pageStart === c.pageEnd) return `${long ? "Page" : "p."} ${c.pageStart}`;
  return `${long ? "Pages" : "pp."} ${c.pageStart}–${c.pageEnd}`;
}

/** One source in the "Based on" line: its number, section and page. */
function SourceChip({
  citation: c,
  open,
  controls,
  onClick,
}: {
  citation: Citation;
  open: boolean;
  controls: string;
  onClick: () => void;
}) {
  const page = pageLabel(c);
  return (
    <button
      onClick={onClick}
      aria-expanded={open}
      aria-controls={controls}
      title={`${c.documentName}, version ${c.version}${page ? `, ${pageLabel(c, true)}` : ""}${c.heading ? `, ${c.heading}` : ""}`}
      className={`inline-flex max-w-full items-center gap-1.5 rounded-full border py-0.5 pr-2.5 pl-0.5 text-xs transition-colors ${
        open ? "border-ink bg-ink text-white" : "border-rule bg-white text-ink hover:border-ink/40"
      }`}
    >
      <span
        className={`flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[11px] font-semibold ${
          open ? "bg-white text-ink" : "bg-ink text-white"
        }`}
      >
        {c.n}
      </span>
      <span className="max-w-[16rem] truncate">{c.heading ?? c.documentName}</span>
      {page && <span className={open ? "text-white/75" : "text-slate"}>{page}</span>}
      {c.outdated && <span className="rounded bg-caution-bg px-1 text-[11px] text-caution">outdated</span>}
    </button>
  );
}

/** The cited passage, opened from a chip or an [n] marker, with the supporting text highlighted. */
function Evidence({
  id,
  citation: c,
  claims,
  onClose,
}: {
  id: string;
  citation: Citation;
  claims: string[];
  onClose: () => void;
}) {
  // Use the passage's real type; guess only for answers saved before citations carried it.
  const isTable = c.kind
    ? c.kind === "table"
    : c.quote.split("\n").filter((l) => l.includes(" | ")).length >= 2;
  return (
    <div id={id} className="mt-2 rounded-lg border border-rule bg-white">
      <div className="flex items-start gap-3 border-b border-rule px-4 py-2">
        <p className="min-w-0 flex-1 text-xs text-slate">
          <span className="font-medium text-ink">{c.documentName}</span>
          {[`version ${c.version}`, pageLabel(c, true), c.heading].filter(Boolean).map((part) => (
            <Fragment key={part}> · {part}</Fragment>
          ))}
        </p>
        <button onClick={onClose} className="shrink-0 text-xs font-medium text-cobalt hover:underline">
          Close
        </button>
      </div>
      <div className="px-4 py-3">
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
    </div>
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

function renderBlocks(text: string, onCite: (n: number) => void, open: number | null) {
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
          <li key={j}>{renderInline(l.replace(LIST_ITEM, ""), onCite, open)}</li>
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
              {renderInline(l, onCite, open)}
            </Fragment>
          ))}
        </p>
      );
    });
}

function renderInline(text: string, onCite: (n: number) => void, open: number | null) {
  const parts = text.split(/(\*\*[^*]+\*\*|\[\d+\])/g);
  return parts.map((part, i) => {
    const cite = part.match(/^\[(\d+)\]$/);
    if (cite) {
      const n = Number(cite[1]);
      return (
        <button
          key={i}
          onClick={() => onCite(n)}
          className={`mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-0.5 items-center justify-center rounded-full border px-1 align-middle text-[11px] font-semibold ${
            open === n
              ? "border-ink bg-ink text-white"
              : "border-ink/25 text-ink hover:bg-ink hover:text-white"
          }`}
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
