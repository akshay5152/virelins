"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type DocumentSummary, type UploadResult } from "@/lib/api";

const ACCEPT = ".pdf,.docx,.txt,.md";

interface Notice {
  kind: "info" | "error";
  text: string;
}

export function DocumentsPanel({
  onChange,
  onOverview,
}: {
  onChange?: (docs: DocumentSummary[]) => void;
  onOverview?: (doc: DocumentSummary) => void;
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
          setNotice({ kind: "info", text: `"${file.name}" is identical to the version you already have.` });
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

  return (
    <section className="flex h-full flex-col">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void uploadFiles(Array.from(e.dataTransfer.files));
        }}
        onClick={() => {
          replaceTarget.current = null;
          fileInput.current?.click();
        }}
        className={`cursor-pointer rounded-xl border-2 border-dashed p-5 text-center transition ${
          dragging ? "border-stone-900 bg-stone-100" : "border-stone-300 hover:border-stone-500"
        }`}
      >
        <p className="font-medium">Drop files here or click to upload</p>
        <p className="mt-1 text-xs text-stone-500">PDF, Word (.docx), .txt or .md, up to 25 MB.</p>
        <p className="mt-1 text-xs text-stone-500">
          Uploading a file with the same name replaces the old version.
        </p>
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

      {notice && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={`mt-3 rounded-lg px-3 py-2 text-sm ${
            notice.kind === "error" ? "bg-red-50 text-red-700" : "bg-stone-100 text-stone-700"
          }`}
        >
          {notice.text}
        </p>
      )}

      <ul className="mt-4 flex-1 space-y-2 overflow-y-auto">
        {uploading.map((name) => (
          <li key={`up-${name}`} className="rounded-lg border border-stone-200 bg-white px-3 py-2 text-sm">
            <span className="font-medium">{name}</span>
            <span className="ml-2 text-stone-500">uploading…</span>
          </li>
        ))}

        {docs === null && <li className="text-sm text-stone-500">Loading…</li>}
        {docs?.length === 0 && uploading.length === 0 && (
          <li className="py-6 text-center text-sm text-stone-500">No documents yet.</li>
        )}

        {docs?.map((d) => (
          <li key={d.id} className="rounded-lg border border-stone-200 bg-white px-3 py-2">
            <p className="truncate text-sm font-medium" title={d.name}>
              {d.name}
            </p>
            <DocStatus doc={d} />
            <div className="mt-1 flex gap-1">
              {d.current && onOverview && (
                <button
                  title="What's in this document?"
                  onClick={() => onOverview(d)}
                  className="rounded px-2 py-0.5 text-xs text-stone-600 hover:bg-stone-100"
                >
                  Overview
                </button>
              )}
              <button
                title="Upload a new version"
                onClick={() => {
                  replaceTarget.current = d.id;
                  fileInput.current?.click();
                }}
                className="rounded px-2 py-0.5 text-xs text-stone-600 hover:bg-stone-100"
              >
                New version
              </button>
              <button
                onClick={() => setConfirmDelete(d.id)}
                className="ml-auto rounded px-2 py-0.5 text-xs text-red-600 hover:bg-red-50"
              >
                Delete
              </button>
            </div>
            {confirmDelete === d.id && (
              <div className="mt-2 rounded-md bg-red-50 p-2 text-xs text-red-800">
                <p>
                  Permanently delete this document and everything extracted from it? This can't be undone.
                </p>
                <div className="mt-2 flex gap-2">
                  <button
                    onClick={() => void remove(d.id)}
                    className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-700"
                  >
                    Delete permanently
                  </button>
                  <button
                    onClick={() => setConfirmDelete(null)}
                    className="rounded px-2 py-1 hover:bg-red-100"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function DocStatus({ doc }: { doc: DocumentSummary }) {
  const { current, latest } = doc;
  const parts: string[] = [];
  if (current) {
    parts.push(`v${current.version}`);
    if (current.pageCount) parts.push(`${current.pageCount} page${current.pageCount === 1 ? "" : "s"}`);
    parts.push(formatBytes(current.sizeBytes));
  }
  const newer = !current || latest.version > current.version;

  return (
    <div className="mt-0.5 space-y-0.5 text-xs">
      {parts.length > 0 && <p className="text-stone-500">{parts.join(" · ")}</p>}
      {current?.warnings.map((w, i) => (
        <p key={i} className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-800" title={w}>
          ⚠ {w.length > 140 ? `${w.slice(0, 140)}…` : w}
        </p>
      ))}
      {newer && latest.status === "processing" && (
        <p className="text-amber-700">
          Processing v{latest.version}…{current ? ` Answers use v${current.version} until it's ready.` : ""}
        </p>
      )}
      {newer && latest.status === "failed" && (
        <p className="text-red-700">
          {current ? `v${latest.version} failed: ` : "Failed: "}
          {latest.error}
        </p>
      )}
    </div>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
