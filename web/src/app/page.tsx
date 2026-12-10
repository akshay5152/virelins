"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ChatPanel, NoDocuments } from "@/components/ChatPanel";
import { DocumentsPanel } from "@/components/DocumentsPanel";
import { api, ApiError, type ConversationSummary, type DocumentSummary, type User } from "@/lib/api";

type Tab = "documents" | "chat";

export default function HomePage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // null = a new, not yet started conversation about the selected document
  const [conversationId, setConversationId] = useState<string | null>(null);
  // Overview shown or hidden, by document version, when the user chose; otherwise a default.
  const [overviewChoice, setOverviewChoice] = useState<Record<string, boolean>>({});
  // Small screens show one panel at a time; wide screens show both and ignore this.
  const [tab, setTab] = useState<Tab>("chat");
  const [openPicker, setOpenPicker] = useState(0);

  useEffect(() => {
    api<{ user: User }>("/auth/me")
      .then((r) => setUser(r.user))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) router.replace("/login");
      });
  }, [router]);

  const refreshConversations = useCallback(
    () =>
      api<{ conversations: ConversationSummary[] }>("/conversations")
        .then(({ conversations }) => setConversations(conversations))
        .catch(() => {}),
    [],
  );

  // Conversations go with their document: reload them when the set of documents changes
  // (deleting a document deletes its conversations).
  const docIds = documents?.map((d) => d.id).join(",") ?? "";
  useEffect(() => {
    if (!user) return;
    void refreshConversations();
  }, [user, docIds, refreshConversations]);

  async function logout() {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
  }

  if (!user) {
    return <main className="flex min-h-screen items-center justify-center text-slate">Loading</main>;
  }

  // The open document: the one picked, or else the first one (if the picked one was deleted too).
  const selected = documents?.find((d) => d.id === selectedId) ?? documents?.[0] ?? null;
  // An open conversation only counts if it still exists and belongs to the open document.
  const openConversation =
    conversationId && conversations.some((c) => c.id === conversationId && c.documentId === selected?.id)
      ? conversationId
      : null;

  // An overview that was already generated for this version is shown at the start of a new
  // conversation without being asked for: it's stored, so showing it costs no LLM call. Once the
  // user opens or closes it, that choice holds for this version until the page is reloaded.
  const versionId = selected?.current?.id ?? null;
  const overviewOpen =
    versionId !== null &&
    (overviewChoice[versionId] ?? (openConversation === null && selected?.current?.hasOverview === true));
  const chooseOverview = (show: boolean) => {
    if (versionId) setOverviewChoice((choices) => ({ ...choices, [versionId]: show }));
  };

  const open = (doc: DocumentSummary, convId: string | null) => {
    setSelectedId(doc.id);
    setConversationId(convId);
    setTab("chat");
  };

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex items-center justify-between gap-3 border-b border-rule bg-white px-4 py-2.5 md:px-5">
        <h1 className="text-[17px] font-semibold tracking-tight">Virelins</h1>
        <div className="flex min-w-0 items-center gap-3 text-sm">
          <span className="hidden truncate text-slate sm:inline">{user.email}</span>
          <button onClick={logout} className="rounded-md border border-rule px-3 py-1.5 hover:bg-paper">
            Sign out
          </button>
        </div>
      </header>

      <div role="tablist" aria-label="View" className="flex border-b border-rule bg-white md:hidden">
        {(
          [
            ["documents", `Documents${documents?.length ? ` (${documents.length})` : ""}`],
            ["chat", "Chat"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`flex-1 py-2.5 text-sm font-medium ${
              tab === id ? "border-b-2 border-ink text-ink" : "border-b-2 border-transparent text-slate"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex min-h-0 flex-1">
        <aside
          className={`${tab === "documents" ? "flex" : "hidden"} w-full flex-col p-4 md:flex md:w-[22rem] md:shrink-0 md:border-r md:border-rule lg:w-96`}
        >
          <DocumentsPanel
            onChange={setDocuments}
            conversations={conversations}
            selectedId={selected?.id ?? null}
            selectedConversationId={openConversation}
            onOpen={open}
            openPicker={openPicker}
          />
        </aside>
        <main className={`${tab === "chat" ? "block" : "hidden"} min-w-0 flex-1 bg-paper md:block`}>
          {selected ? (
            <ChatPanel
              key={selected.id}
              document={selected}
              conversationId={openConversation}
              onConversationChange={(id, created) => {
                // show a just-started conversation in the list at once; the refresh confirms it
                if (created)
                  setConversations((list) => [created, ...list.filter((c) => c.id !== created.id)]);
                setConversationId(id);
                void refreshConversations();
              }}
              overviewOpen={overviewOpen}
              onOpenOverview={() => chooseOverview(true)}
              onCloseOverview={() => chooseOverview(false)}
            />
          ) : documents ? (
            <NoDocuments
              onAddDocuments={() => {
                setTab("documents");
                setOpenPicker((n) => n + 1);
              }}
            />
          ) : null}
        </main>
      </div>
    </div>
  );
}
