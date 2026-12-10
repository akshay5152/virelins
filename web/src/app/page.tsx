"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ChatPanel } from "@/components/ChatPanel";
import { DocumentsPanel } from "@/components/DocumentsPanel";
import { api, ApiError, type DocumentSummary, type User } from "@/lib/api";

export default function HomePage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [overviewDocId, setOverviewDocId] = useState<string | null>(null);

  useEffect(() => {
    api<{ user: User }>("/auth/me")
      .then((r) => setUser(r.user))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) router.replace("/login");
      });
  }, [router]);

  async function logout() {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
  }

  if (!user) {
    return <main className="flex min-h-screen items-center justify-center text-stone-500">Loading…</main>;
  }

  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center justify-between border-b border-stone-200 bg-white px-5 py-3">
        <h1 className="font-semibold tracking-tight">Virelins</h1>
        <div className="flex items-center gap-3 text-sm">
          <span className="text-stone-500">{user.email}</span>
          <button
            onClick={logout}
            className="rounded-lg border border-stone-300 px-3 py-1.5 hover:bg-stone-100"
          >
            Sign out
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-96 shrink-0 flex-col border-r border-stone-200 p-4">
          <h2 className="mb-3 text-sm font-semibold text-stone-700">Your documents</h2>
          <DocumentsPanel onChange={setDocuments} onOverview={(d) => setOverviewDocId(d.id)} />
        </aside>
        <main className="min-w-0 flex-1">
          <ChatPanel
            documents={documents}
            overviewDocId={overviewDocId}
            onCloseOverview={() => setOverviewDocId(null)}
          />
        </main>
      </div>
    </div>
  );
}
