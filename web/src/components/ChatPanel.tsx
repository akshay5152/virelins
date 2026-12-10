"use client";

import { useEffect, useRef, useState } from "react";
import { Answer } from "@/components/Answer";
import { OverviewCard } from "@/components/OverviewCard";
import { api, ApiError, type ChatMessage, type ConversationSummary, type DocumentSummary } from "@/lib/api";

interface Props {
  /** the document this panel is about; the parent remounts the panel when it changes */
  document: DocumentSummary;
  /** the open conversation, or null for a new one; chosen in the documents list */
  conversationId: string | null;
  /** a conversation was started (with its summary) or deleted (null) */
  onConversationChange: (id: string | null, created?: ConversationSummary) => void;
  overviewOpen: boolean;
  onOpenOverview: () => void;
  onCloseOverview: () => void;
}

/** One conversation about one document. Every question is answered from that document only. */
export function ChatPanel({
  document: doc,
  conversationId,
  onConversationChange,
  overviewOpen,
  onOpenOverview,
  onCloseOverview,
}: Props) {
  // Messages are stored with the conversation they belong to, so switching conversations never
  // shows another conversation's messages, even for the moment before the new ones load.
  const [thread, setThread] = useState<{ id: string | null; messages: ChatMessage[] }>({
    id: null,
    messages: [],
  });
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<{
    conversationId: string | null;
    text: string;
    question: string;
  } | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  const ready = doc.current !== null;
  const versionKey = doc.current?.id ?? "";
  const messages = thread.id === conversationId ? thread.messages : [];
  const loading = conversationId !== null && thread.id !== conversationId;
  const shownError = error && error.conversationId === conversationId ? error : null;

  // The question box grows with its content, up to about six lines.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [input]);

  // Load the open conversation, and reload it when a new version of the document becomes
  // current so its earlier answers show as outdated straight away.
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    api<{ messages: ChatMessage[] }>(`/conversations/${conversationId}`)
      .then(({ messages }) => !cancelled && setThread({ id: conversationId, messages }))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [conversationId, versionKey]);

  // Scroll to the newest message when one arrives or another conversation opens.
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, conversationId, pending]);

  async function ask(question: string) {
    const q = question.trim();
    if (!q || pending || !ready) return;
    setError(null);
    setPending(q);
    setInput("");
    try {
      const res = await api<{
        conversationId: string;
        userMessage: ChatMessage;
        assistantMessage: ChatMessage;
      }>("/chat", {
        method: "POST",
        body: JSON.stringify({
          question: q,
          conversationId: conversationId ?? undefined,
          documentId: doc.id,
        }),
      });
      setThread((t) => ({
        id: res.conversationId,
        messages: [...(t.id === res.conversationId ? t.messages : []), res.userMessage, res.assistantMessage],
      }));
      const started = res.conversationId !== conversationId;
      onConversationChange(
        res.conversationId,
        started
          ? {
              id: res.conversationId,
              documentId: doc.id,
              title: q.length > 60 ? `${q.slice(0, 57)}…` : q,
              updatedAt: new Date().toISOString(),
            }
          : undefined,
      );
    } catch (err) {
      setError({
        conversationId,
        text: err instanceof ApiError ? err.message : "Something went wrong.",
        question: q,
      });
      setInput(q);
    } finally {
      setPending(null);
    }
  }

  async function deleteConversation() {
    if (!conversationId) return;
    await api(`/conversations/${conversationId}`, { method: "DELETE" }).catch(() => {});
    onConversationChange(null);
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-3 border-b border-rule bg-white px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="truncate font-medium" title={doc.name}>
            {doc.name}
          </h2>
          <p className="truncate text-xs text-slate">
            {ready
              ? `Answers come only from version ${doc.current!.version} of this document`
              : "Still reading this document"}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1 text-sm">
          {ready && !overviewOpen && (
            <button
              onClick={onOpenOverview}
              className="rounded-md px-2.5 py-1.5 font-medium text-cobalt hover:bg-paper"
            >
              Overview
            </button>
          )}
          {conversationId && (
            <button
              onClick={() => void deleteConversation()}
              className="rounded-md px-2.5 py-1.5 text-slate hover:bg-danger-bg hover:text-danger"
            >
              <span className="sm:hidden">Delete</span>
              <span className="hidden sm:inline">Delete conversation</span>
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-6" aria-live="polite">
        <div className="mx-auto max-w-3xl space-y-7">
          {overviewOpen && ready && (
            <OverviewCard key={doc.current!.id} doc={doc} onClose={onCloseOverview} />
          )}

          {loading && <p className="text-sm text-slate">Loading the conversation</p>}

          {!conversationId && messages.length === 0 && !pending && !overviewOpen && (
            <div className="mx-auto max-w-xl py-10">
              {ready ? (
                <>
                  <p className="text-xl font-medium">Ask about this document</p>
                  <p className="mt-2 text-slate">
                    Ask in plain language and follow up as you go. Answers come only from {doc.name}, with the
                    page and passage behind each claim. If it doesn&apos;t say, you&apos;ll be told rather
                    than given a guess.
                  </p>
                  <p className="mt-6 text-sm font-medium">Not sure what&apos;s in it?</p>
                  <button
                    onClick={onOpenOverview}
                    className="mt-2 rounded-full border border-rule bg-white px-3 py-1.5 text-sm hover:border-ink/40"
                  >
                    {doc.current?.hasOverview ? "Show the overview" : "Get an overview first"}
                  </button>
                </>
              ) : (
                <>
                  <p className="text-xl font-medium">Reading the document</p>
                  <p className="mt-2 text-slate">You can ask questions as soon as it&apos;s ready.</p>
                  <div className="working mt-4 max-w-xs" />
                </>
              )}
            </div>
          )}

          {messages.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="flex justify-end">
                <p className="max-w-[85%] rounded-2xl rounded-br-md bg-ink px-4 py-2.5 whitespace-pre-wrap text-white">
                  {m.content}
                </p>
              </div>
            ) : (
              <div key={m.id} className="max-w-[95%]">
                <Answer message={m} />
              </div>
            ),
          )}

          {pending && (
            <>
              <div className="flex justify-end">
                <p className="max-w-[85%] rounded-2xl rounded-br-md bg-ink px-4 py-2.5 whitespace-pre-wrap text-white">
                  {pending}
                </p>
              </div>
              <div className="max-w-xs">
                <p className="text-sm text-slate">Searching the document</p>
                <div className="working mt-2" />
              </div>
            </>
          )}

          {shownError && (
            <div role="alert" className="rounded-lg bg-danger-bg px-4 py-3 text-sm text-danger">
              {shownError.text}{" "}
              <button onClick={() => void ask(shownError.question)} className="ml-1 font-medium underline">
                Try again
              </button>
            </div>
          )}
          <div ref={bottom} />
        </div>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask(input);
        }}
        className="border-t border-rule bg-white px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      >
        <div className="mx-auto max-w-3xl">
          <div className="flex items-end gap-2 rounded-xl border border-rule bg-white p-1.5 focus-within:border-ink/50 focus-within:ring-2 focus-within:ring-cobalt/20">
            <label htmlFor="question" className="sr-only">
              Your question about {doc.name}
            </label>
            <textarea
              id="question"
              ref={box}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void ask(input);
                }
              }}
              rows={1}
              maxLength={2000}
              disabled={!ready}
              placeholder={ready ? "Ask about this document" : "Still reading this document"}
              className="max-h-[168px] min-h-[40px] flex-1 resize-none bg-transparent px-2.5 py-2 outline-none placeholder:text-slate/80 disabled:cursor-not-allowed"
            />
            <button
              type="submit"
              disabled={!input.trim() || !!pending || !ready}
              className="h-10 rounded-lg bg-ink px-4 font-medium text-white hover:bg-ink-soft disabled:bg-rule disabled:text-slate"
            >
              Ask
            </button>
          </div>
          <p className="mt-2 hidden text-right text-xs text-slate sm:block">
            Enter to send, Shift+Enter for a new line
          </p>
        </div>
      </form>
    </div>
  );
}

/** Shown when there is no document yet. */
export function NoDocuments({ onAddDocuments }: { onAddDocuments: () => void }) {
  return (
    <div className="flex h-full items-center justify-center px-4">
      <div className="max-w-md text-center">
        <p className="text-xl font-medium">Start with a document</p>
        <p className="mt-2 text-slate">
          Add a contract, policy or report. Each document has its own conversations, and every answer shows
          the page it came from.
        </p>
        <button
          onClick={onAddDocuments}
          className="mt-5 rounded-lg bg-ink px-4 py-2 font-medium text-white hover:bg-ink-soft"
        >
          Add documents
        </button>
      </div>
    </div>
  );
}
