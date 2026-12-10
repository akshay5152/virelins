"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Answer } from "@/components/Answer";
import { OverviewCard } from "@/components/OverviewCard";
import { api, ApiError, type ChatMessage, type ConversationSummary, type DocumentSummary } from "@/lib/api";

interface Props {
  documents: DocumentSummary[];
  overviewDocId: string | null;
  onCloseOverview: () => void;
}

export function ChatPanel({ documents, overviewDocId, onCloseOverview }: Props) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; question: string } | null>(null);
  const [selectedScope, setScope] = useState<string>("all");
  const bottom = useRef<HTMLDivElement>(null);

  const ready = documents.filter((d) => d.current);
  // If the selected document was deleted, fall back to searching everything.
  const scope = selectedScope !== "all" && ready.some((d) => d.id === selectedScope) ? selectedScope : "all";
  const overviewDoc = documents.find((d) => d.id === overviewDocId && d.current) ?? null;
  const docsKey = documents.map((d) => `${d.id}:${d.current?.id ?? ""}`).join(",");

  const loadConversations = useCallback(async () => {
    const { conversations } = await api<{ conversations: ConversationSummary[] }>("/conversations");
    setConversations(conversations);
  }, []);

  const openConversation = useCallback(async (id: string | null) => {
    setError(null);
    setConversationId(id);
    if (!id) {
      setMessages([]);
      return;
    }
    try {
      const { messages } = await api<{ messages: ChatMessage[] }>(`/conversations/${id}`);
      setMessages(messages);
    } catch {
      setConversationId(null);
      setMessages([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    api<{ conversations: ConversationSummary[] }>("/conversations")
      .then(({ conversations }) => !cancelled && setConversations(conversations))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // When documents change (new version, deletion), refresh the open conversation so
  // "outdated" and "erased" states are shown immediately.
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    api<{ messages: ChatMessage[] }>(`/conversations/${conversationId}`)
      .then(({ messages }) => !cancelled && setMessages(messages))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // Only re-run when the documents change, not when a conversation is opened (openConversation loads it).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docsKey]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, pending]);

  async function ask(question: string) {
    const q = question.trim();
    if (!q || pending) return;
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
          documentIds: scope === "all" ? undefined : [scope],
        }),
      });
      setMessages((m) => [...m, res.userMessage, res.assistantMessage]);
      if (res.conversationId !== conversationId) {
        setConversationId(res.conversationId);
      }
      void loadConversations().catch(() => {});
    } catch (err) {
      setError({ text: err instanceof ApiError ? err.message : "Something went wrong.", question: q });
      setInput(q);
    } finally {
      setPending(null);
    }
  }

  async function deleteConversation() {
    if (!conversationId) return;
    await api(`/conversations/${conversationId}`, { method: "DELETE" }).catch(() => {});
    await openConversation(null);
    await loadConversations().catch(() => {});
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-stone-200 bg-white px-4 py-2 text-sm">
        <select
          value={conversationId ?? ""}
          onChange={(e) => void openConversation(e.target.value || null)}
          className="max-w-xs truncate rounded-md border border-stone-300 bg-white px-2 py-1"
          aria-label="Conversation"
        >
          <option value="">New conversation</option>
          {conversations.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
        {conversationId && (
          <>
            <button
              onClick={() => void openConversation(null)}
              className="rounded-md px-2 py-1 hover:bg-stone-100"
            >
              New
            </button>
            <button
              onClick={() => void deleteConversation()}
              className="rounded-md px-2 py-1 text-red-600 hover:bg-red-50"
            >
              Delete conversation
            </button>
          </>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto max-w-3xl space-y-6">
          {overviewDoc && (
            <OverviewCard key={overviewDoc.current?.id} doc={overviewDoc} onClose={onCloseOverview} />
          )}

          {messages.length === 0 && !pending && !overviewDoc && (
            <div className="py-16 text-center text-stone-500">
              {ready.length === 0 ? (
                <p>Upload a document on the left, then ask questions about it here.</p>
              ) : (
                <>
                  <p className="text-lg font-medium text-stone-700">Ask anything about your documents</p>
                  <p className="mt-1 text-sm">
                    Answers come only from your documents, with the exact source for each claim. If the answer
                    isn't in them, you'll be told.
                  </p>
                </>
              )}
            </div>
          )}

          {messages.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="flex justify-end">
                <p className="max-w-[80%] rounded-2xl rounded-br-sm bg-stone-900 px-4 py-2 whitespace-pre-wrap text-white">
                  {m.content}
                </p>
              </div>
            ) : (
              <div key={m.id} className="max-w-[90%]">
                <Answer message={m} />
              </div>
            ),
          )}

          {pending && (
            <>
              <div className="flex justify-end">
                <p className="max-w-[80%] rounded-2xl rounded-br-sm bg-stone-900 px-4 py-2 whitespace-pre-wrap text-white">
                  {pending}
                </p>
              </div>
              <p className="animate-pulse text-sm text-stone-500">Searching your documents…</p>
            </>
          )}

          {error && (
            <div role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
              {error.text}{" "}
              <button onClick={() => void ask(error.question)} className="ml-1 font-medium underline">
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
        className="border-t border-stone-200 bg-white p-3"
      >
        <div className="mx-auto max-w-3xl">
          <div className="mb-2 flex items-center gap-2 text-xs text-stone-500">
            <label htmlFor="scope">Search in</label>
            <select
              id="scope"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              className="max-w-xs truncate rounded border border-stone-300 bg-white px-1.5 py-0.5"
            >
              <option value="all">All documents ({ready.length})</option>
              {ready.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex gap-2">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void ask(input);
                }
              }}
              rows={2}
              maxLength={2000}
              disabled={ready.length === 0}
              placeholder={ready.length === 0 ? "Upload a document first" : "Ask a question… (Enter to send)"}
              className="flex-1 resize-none rounded-lg border border-stone-300 px-3 py-2 outline-none focus:border-stone-900 focus:ring-1 focus:ring-stone-900 disabled:bg-stone-100"
            />
            <button
              type="submit"
              disabled={!input.trim() || !!pending || ready.length === 0}
              className="rounded-lg bg-stone-900 px-4 font-medium text-white hover:bg-stone-700 disabled:opacity-50"
            >
              Ask
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
