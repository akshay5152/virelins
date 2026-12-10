export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Calls the Express API through the Next.js proxy. Throws ApiError with a user-facing message. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let res: Response;
  try {
    res = await fetch(`/api${path}`, { ...init, headers, credentials: "same-origin" });
  } catch {
    throw new ApiError(0, "Can't reach the server. Check your connection and try again.");
  }

  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const serverMessage =
      typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
        ? data.error
        : null;
    throw new ApiError(res.status, serverMessage ?? `Request failed (${res.status}).`);
  }
  return data as T;
}

export interface User {
  id: string;
  email: string;
}

export interface DocumentSummary {
  id: string;
  name: string;
  updatedAt: string;
  current: {
    id: string;
    version: number;
    filename: string;
    pageCount: number | null;
    sizeBytes: number;
    chunkCount: number;
    uploadedAt: string;
    /** e.g. text that looks like instructions to an AI */
    warnings: string[];
    /** an overview already exists for this version; showing it costs nothing */
    hasOverview?: boolean;
  } | null;
  latest: { version: number; status: "processing" | "ready" | "failed"; error: string | null };
}

export interface Citation {
  n: number;
  chunkId: string;
  documentId: string;
  documentName: string;
  versionId: string;
  version: number;
  pageStart: number | null;
  pageEnd: number | null;
  heading: string | null;
  /** missing on answers saved before this field existed */
  kind?: "text" | "table";
  quote: string;
  /** the document has a newer version (or was replaced) since this answer was given */
  outdated: boolean;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  status: "answered" | "not_found" | "removed";
  content: string;
  citations: Citation[];
  createdAt: string;
}

export interface Overview {
  content: string;
  citations: Citation[];
  /** share of the document the overview was generated from (1 = all of it) */
  coverage: number;
}

export interface ConversationSummary {
  id: string;
  documentId: string;
  title: string;
  updatedAt: string;
}

export type UploadResult =
  | { documentId: string; unchanged: true }
  | { documentId: string; versionId: string; version: number; status: "processing" };
