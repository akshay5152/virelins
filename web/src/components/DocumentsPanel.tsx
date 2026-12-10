"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type ConversationSummary, type DocumentSummary, type UploadResult } from "@/lib/api";

const ACCEPT = ".pdf,.docx,.txt,.md";

interface Notice {
  kind: "info" | "error";
  text: string;
}

export function DocumentsPanel({
  onChange,
  conversations = [],
  selectedId,
  selectedConversationId,
  onOpen,
  openPicker,
}: {
  onChange?: (docs: DocumentSummary[]) => void;
  /** all the user's conversations; each document lists its own */
  conversations?: ConversationSummary[];
  /** the document whose conversation is open */
  selectedId?: string | null;
  /** the open conversation, or null for a new one */
  selectedConversationId?: string | null;
  /** open a document's conversation (null = start a new one) */
  onOpen?: (doc: DocumentSummary, conversationId: string | null) => void;
  /** increments when another part of the page asks to open the file picker */
  openPicker?: number;
}) {
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null);
  const [uploading, setUploading] = useState<string[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [dragging, setDragging] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const replaceTarget = useRef<string | null>(null);

  const load = useCallback(
    () =>
      api<{ documents: DocumentSummary[] }>("/documents").then(
        ({ documents }) => {
          setDocs(documents);
          onChange?.(documents);
        },
        (err: unknown) =>
          setNotice({
            kind: "error",
            text: err instanceof ApiError ? err.message : "Couldn't load documents.",
          }),
      ),
    [onChange],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Poll while anything is still processing.
  const processing = docs?.some((d) => d.latest.status === "processing") ?? false;
  useEffect(() => {
    if (!processing) return;
    const t = setInterval(() => void load(), 1500);
    return () => clearInterval(t);
  }, [processing, load]);

  useEffect(() => {
    if (!openPicker) return;
    replaceTarget.current = null;
    fileInput.current?.click();
  }, [openPicker]);

  function pick(documentId: string | null) {
    replaceTarget.current = documentId;
    fileInput.current?.click();
  }

  async function uploadFiles(files: File[], documentId?: string) {
    if (!files.length) return;
    setNotice(null);
    for (const file of files) {
      setUploading((u) => [...u, file.name]);
      const form = new FormData();
      form.append("file", file);
      if (documentId) form.append("documentId", documentId);
      try {
        const res = await api<UploadResult>("/documents", { method: "POST", body: form });
        if ("unchanged" in res) {
          setNotice({ kind: "info", text: `${file.name} is identical to the version you already have.` });
        }
      } catch (err) {
        setNotice({
          kind: "error",
          text: `${file.name}: ${err instanceof ApiError ? err.message : "Upload failed."}`,
        });
      } finally {
        setUploading((u) => u.filter((n) => n !== file.name));
      }
    }
    await load();
  }

  async function remove(id: string) {
    setConfirmDelete(null);
    try {
      await api(`/documents/${id}`, { method: "DELETE" });
      await load();
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof ApiError ? err.message : "Delete failed." });
    }
  }

  const empty = docs?.length === 0 && uploading.length === 0;

  return (
    <section
      aria-label="Your documents"
      className={`relative flex h-full flex-col ${dragging ? "rounded-xl ring-2 ring-cobalt ring-offset-4 ring-offset-paper" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void uploadFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <div className="flex items-center justify-between">
        <h2 className="font-medium">
          Documents{docs && docs.length > 0 && <span className="ml-1.5 text-slate">{docs.length}</span>}
        </h2>
        {!empty && (
          <button
            onClick={() => pick(null)}
            className="rounded-md bg-ink px-3 py-1.5 text-sm font-medium text-white hover:bg-ink-soft"
          >
            Add files
          </button>
        )}
      </div>

      <input
        ref={fileInput}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          void uploadFiles(files, replaceTarget.current ?? undefined);
          replaceTarget.current = null;
        }}
      />

      {empty && (
        <button
          onClick={() => pick(null)}
          className="mt-4 rounded-xl border-2 border-dashed border-rule bg-white px-5 py-8 text-center hover:border-slate"
        >
          <span className="block font-medium">Add your first document</span>
          <span className="mt-1 block text-sm text-slate">
            Drop files here, or choose them from your computer.
          </span>
          <span className="mt-3 block text-xs text-slate">
            PDF, Word (.docx), text or Markdown, up to 25 MB each
          </span>
        </button>
      )}

      {notice && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={`mt-3 rounded-md px-3 py-2 text-sm ${
            notice.kind === "error" ? "bg-danger-bg text-danger" : "bg-white text-slate ring-1 ring-rule"
          }`}
        >
          {notice.text}
        </p>
      )}

      <ul className="-mx-1 mt-3 flex-1 space-y-2 overflow-y-auto px-1 pb-2">
        {uploading.map((name) => (
          <li key={`up-${name}`} className="rounded-lg border border-rule bg-white px-3 py-2.5">
            <p className="truncate text-sm font-medium">{name}</p>
            <p className="mt-0.5 text-xs text-slate">Uploading</p>
            <div className="working mt-2" />
          </li>
        ))}

        {docs === null && <li className="text-sm text-slate">Loading your documents</li>}

        {docs?.map((d) => (
          <li
            key={d.id}
            className={`rounded-lg border bg-white px-3 py-2.5 ${
              selectedId === d.id ? "border-ink/60 ring-1 ring-ink/60" : "border-rule"
            }`}
          >
            <button
              onClick={() => onOpen?.(d, null)}
              aria-current={selectedId === d.id && !selectedConversationId ? "page" : undefined}
              className="flex w-full items-start gap-2.5 rounded-md text-left"
              title={`Ask about ${d.name}`}
            >
              <FileType name={d.name} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{d.name}</span>
                <Facts doc={d} />
              </span>
            </button>
            <div className="pl-[34px]">
              <DocStatus doc={d} />
              {d.current && (
                <Conversations
                  items={conversations.filter((c) => c.documentId === d.id)}
                  openId={selectedId === d.id ? (selectedConversationId ?? null) : null}
                  onOpen={(id) => onOpen?.(d, id)}
                />
              )}
            </div>

            {confirmDelete === d.id ? (
              <div className="mt-2.5 rounded-md bg-danger-bg p-2.5 text-sm text-danger">
                <p>
                  Delete this document, its text, its overview and all its conversations taken from it? This
                  can't be undone.
                </p>
                <div className="mt-2 flex gap-2">
                  <button
                    onClick={() => void remove(d.id)}
                    className="rounded-md bg-danger px-3 py-1.5 font-medium text-white hover:opacity-90"
                  >
                    Delete permanently
                  </button>
                  <button
                    onClick={() => setConfirmDelete(null)}
                    className="rounded-md px-3 py-1.5 text-ink hover:bg-white"
                  >
                    Keep it
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-2 flex items-center gap-1 pl-[34px] text-sm">
                <button
                  onClick={() => pick(d.id)}
                  className="rounded-md px-2 py-1 text-ink-soft hover:bg-paper"
                >
                  Upload new version
                </button>
                <button
                  onClick={() => setConfirmDelete(d.id)}
                  className="ml-auto rounded-md px-2 py-1 text-slate hover:bg-danger-bg hover:text-danger"
                >
                  Delete
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function FileType({ name }: { name: string }) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const label = ext === "docx" ? "DOC" : ext === "md" ? "MD" : ext === "txt" ? "TXT" : "PDF";
  return (
    <span
      aria-hidden
      className="mt-0.5 flex h-7 w-6 shrink-0 items-end justify-center rounded-[3px] border border-rule bg-paper pb-0.5 text-[8.5px] font-semibold text-slate"
    >
      {label}
    </span>
  );
}

/** A document's conversations, newest first, with a button to start a new one. */
function Conversations({
  items,
  openId,
  onOpen,
}: {
  items: ConversationSummary[];
  openId: string | null;
  onOpen: (conversationId: string | null) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const LIMIT = 5;
  const shown = showAll ? items : items.slice(0, LIMIT);
  return (
    <div className="mt-2">
      {items.length > 0 && (
        <ul aria-label="Conversations" className="space-y-0.5">
          {shown.map((c) => (
            <li key={c.id}>
              <button
                onClick={() => onOpen(c.id)}
                aria-current={openId === c.id ? "page" : undefined}
                title={c.title}
                className={`block w-full truncate rounded-md px-2 py-1 text-left text-sm ${
                  openId === c.id ? "bg-ink text-white" : "text-ink-soft hover:bg-paper"
                }`}
              >
                {c.title}
              </button>
            </li>
          ))}
        </ul>
      )}
      {items.length > LIMIT && (
        <button
          onClick={() => setShowAll((v) => !v)}
          className="mt-0.5 rounded-md px-2 py-1 text-xs text-slate hover:bg-paper"
        >
          {showAll ? "Show fewer" : `Show all ${items.length}`}
        </button>
      )}
      <button
        onClick={() => onOpen(null)}
        className="mt-1 rounded-md px-2 py-1 text-sm font-medium text-cobalt hover:bg-paper"
      >
        New conversation
      </button>
    </div>
  );
}

function Facts({ doc }: { doc: DocumentSummary }) {
  const { current } = doc;
  if (!current) return null;
  const facts = [`Version ${current.version}`];
  if (current.pageCount) facts.push(`${current.pageCount} page${current.pageCount === 1 ? "" : "s"}`);
  facts.push(formatBytes(current.sizeBytes));
  return <span className="mt-0.5 block text-xs text-slate">{facts.join(", ")}</span>;
}

function DocStatus({ doc }: { doc: DocumentSummary }) {
  const { current, latest } = doc;
  const [showWarnings, setShowWarnings] = useState(false);
  const newer = !current || latest.version > current.version;
  const warnings = current?.warnings ?? [];

  return (
    <div className="text-xs">
      {newer && latest.status === "processing" && (
        <div className="mt-1.5">
          <p className="text-ink-soft">
            Reading version {latest.version}
            {current ? `; answers use version ${current.version} until it's ready` : ""}
          </p>
          <div className="working mt-1.5" />
        </div>
      )}
      {newer && latest.status === "failed" && (
        <p className="mt-1 text-danger">
          {current ? `Version ${latest.version} couldn't be read: ` : "Couldn't be read: "}
          {latest.error}
        </p>
      )}

      {warnings.length > 0 && (
        <div className="mt-1.5 rounded-md bg-caution-bg px-2 py-1.5 text-caution">
          <button
            onClick={() => setShowWarnings((v) => !v)}
            aria-expanded={showWarnings}
            className="flex w-full items-center justify-between gap-2 text-left"
          >
            <span>Contains text addressed to an AI. It is never followed.</span>
            <span className="shrink-0 font-medium underline">{showWarnings ? "Hide" : "Details"}</span>
          </button>
          {showWarnings && (
            <ul className="mt-1.5 space-y-1 border-t border-caution/20 pt-1.5">
              {warnings.map((w, i) => (
                <li key={i} className="break-words">
                  {w}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
