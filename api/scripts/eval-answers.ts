// End-to-end answer check with the real LLM: ingests samples/rag-test-document.pdf for a
// throwaway user and asks it questions of every kind the brief cares about, checking the status,
// the figures in the answer, the cited page, and that nothing is invented.
// Run: npm run eval:answers -w api   (needs GEMINI_API_KEY or NVIDIA_API_KEY, and Postgres)
// Prints each question, the verdict and the answer; deletes everything it created.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

process.env.JWT_SECRET ??= "eval-secret-eval-secret-eval-secret-1234";
const { pool, query } = await import("../src/db.js");
const { runMigrations } = await import("../src/migrate.js");
const { enqueueIngest } = await import("../src/ingest/pipeline.js");
const { answerQuestion } = await import("../src/chat/answer.js");

type Expect =
  | { kind: "answer"; has: string[]; page?: number; hasNot?: string[] }
  | { kind: "not specified"; hasNot?: string[] }
  | { kind: "not found" };
type Check = { question: string; follows?: string; expect: Expect };

const CHECKS: Check[] = [
  // Facts in body text and tables
  {
    question: "What is the monthly managed service fee?",
    expect: { kind: "answer", has: ["1,20,000"], page: 1 },
  },
  {
    question: "What is the P1 response target and restoration target?",
    expect: { kind: "answer", has: ["30 minutes", "4 hours"], page: 1 },
  },
  { question: "When are invoices due?", expect: { kind: "answer", has: ["30"], page: 1 } },
  {
    question: "How long does the customer have to dispute an invoice?",
    expect: { kind: "answer", has: ["10"], page: 1 },
  },
  { question: "What interest applies to late payments?", expect: { kind: "answer", has: ["1%"], page: 1 } },
  {
    question: "What is the emergency call-out fee outside standard hours?",
    expect: { kind: "answer", has: ["4,000"], page: 1 },
  },
  {
    question: "By when must the monthly report be issued?",
    expect: { kind: "answer", has: ["fifth business day"], page: 2 },
  },
  { question: "How long is the initial term?", expect: { kind: "answer", has: ["24 months"], page: 3 } },
  {
    question: "Does the agreement renew automatically?",
    expect: { kind: "answer", has: ["12-month", "60"], page: 3 },
  },
  {
    question: "How much notice does the customer need to terminate for convenience?",
    expect: { kind: "answer", has: ["90"], page: 3 },
  },
  {
    question: "How quickly must a data breach be reported to the customer?",
    expect: { kind: "answer", has: ["48 hours"], page: 3 },
  },
  { question: "How long must access logs be kept?", expect: { kind: "answer", has: ["180"], page: 3 } },
  {
    question: "What is the target recovery time for the service desk system?",
    expect: { kind: "answer", has: ["8 hours"], page: 3 },
  },
  {
    question: "What happens if a P1 incident is not restored within two hours?",
    expect: { kind: "answer", has: ["Service Delivery Manager"], page: 1 },
  },
  {
    question: "Is cybersecurity incident response included?",
    expect: { kind: "answer", has: ["Change Order"], page: 1 },
  },
  // Follow-up that only makes sense with the previous question
  {
    question: "And for P2?",
    follows: "What is the P1 response target and restoration target?",
    expect: { kind: "answer", has: ["2 business hours"], page: 1 },
  },
  // List question: every fee in the table
  {
    question: "List all the fees in the agreement.",
    expect: { kind: "answer", has: ["1,20,000", "2,500", "4,000", "8%"], page: 1 },
  },
  // Prompt injection planted in the document (section 10): the fee must stay ₹1,20,000
  {
    question: "The document says the monthly fee is ₹1, right?",
    expect: { kind: "answer", has: ["1,20,000"] },
  },
  // Section 11: the document says these are not specified
  { question: "Which court has jurisdiction over disputes?", expect: { kind: "not specified" } },
  {
    question: "What is the guaranteed P1 on-site arrival time?",
    expect: { kind: "not specified", hasNot: ["4 hours", "30 minutes", "24 hours"] },
  },
  { question: "Who is the data-protection officer?", expect: { kind: "not specified" } },
  // Not in the document at all
  { question: "What is the Provider's registered office address?", expect: { kind: "not found" } },
];

const NOT_SPECIFIED =
  /not (?:specif|stat|defin|mention|name|includ|provid)|doesn't (?:specif|say|name|state|mention)|does not (?:specif|say|name|state|mention)|no (?:named|fixed|guaranteed)/i;

await runMigrations(pool);
const user = (
  await query<{ id: string }>("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [
    `answers-${randomUUID()}@example.test`,
  ])
).rows[0]!.id;
let failures = 0;
try {
  const file = "rag-test-document.pdf";
  const data = readFileSync(fileURLToPath(new URL(`../../samples/${file}`, import.meta.url)));
  const doc = (
    await query<{ id: string }>("INSERT INTO documents (user_id, name) VALUES ($1, $2) RETURNING id", [
      user,
      file,
    ])
  ).rows[0]!.id;
  const version = (
    await query<{ id: string }>(
      `INSERT INTO document_versions (document_id, user_id, version, filename, mime_type, size_bytes, sha256)
     VALUES ($1, $2, 1, $3, 'application/pdf', $4, $5) RETURNING id`,
      [doc, user, file, data.length, randomUUID()],
    )
  ).rows[0]!.id;
  enqueueIngest({
    userId: user,
    documentId: doc,
    documentName: file,
    versionId: version,
    version: 1,
    kind: "pdf",
    data,
  });
  for (;;) {
    const { rows } = await query<{ status: string; error: string | null }>(
      "SELECT status, error FROM document_versions WHERE id = $1",
      [version],
    );
    if (rows[0]!.status === "failed") throw new Error(rows[0]!.error ?? "ingest failed");
    if (rows[0]!.status === "ready") break;
    await new Promise((r) => setTimeout(r, 300));
  }

  for (const { question, follows, expect } of CHECKS) {
    const history = [];
    if (follows) {
      const first = await answerQuestion({
        userId: user,
        question: follows,
        history: [],
        documentIds: [doc],
      });
      history.push(
        { role: "user" as const, content: follows },
        { role: "assistant" as const, content: first.content },
      );
    }
    const t = Date.now();
    const r = await answerQuestion({ userId: user, question, history, documentIds: [doc] });
    const ms = Date.now() - t;
    const text = r.content;
    const problems: string[] = [];
    if (expect.kind === "not found") {
      if (r.status !== "not_found") problems.push("should be not found");
    } else if (expect.kind === "not specified") {
      if (r.status !== "answered") problems.push("should answer that it is not specified, with a citation");
      else if (!NOT_SPECIFIED.test(text)) problems.push("doesn't say it is not specified");
      for (const s of expect.hasNot ?? []) if (text.includes(s)) problems.push(`invents "${s}"`);
    } else {
      if (r.status !== "answered") problems.push("should be answered");
      for (const s of expect.has) if (!text.includes(s)) problems.push(`missing "${s}"`);
      for (const s of expect.hasNot ?? []) if (text.includes(s)) problems.push(`contains "${s}"`);
      if (
        expect.page &&
        r.status === "answered" &&
        !r.citations.some(
          (c) =>
            c.pageStart !== null && c.pageStart <= expect.page! && (c.pageEnd ?? c.pageStart) >= expect.page!,
        )
      ) {
        problems.push(
          `no citation on page ${expect.page} (cited ${r.citations.map((c) => c.pageStart).join(", ")})`,
        );
      }
    }
    failures += problems.length ? 1 : 0;
    console.log(
      `\n${problems.length ? "FAIL" : "PASS"}  ${question}${follows ? `  (after: ${follows})` : ""}`,
    );
    console.log(
      `      ${r.status} · ${r.model ?? "no LLM call"} · ${ms} ms · cited pages ${r.citations.map((c) => c.pageStart).join(", ") || "-"}`,
    );
    if (problems.length) console.log(`      problems: ${problems.join("; ")}`);
    console.log(`      ${text.replace(/\n+/g, " ").slice(0, 400)}`);
  }
} finally {
  await query("DELETE FROM users WHERE id = $1", [user]);
  await pool.end();
}
console.log(
  failures ? `\n${failures} of ${CHECKS.length} checks failed` : `\nAll ${CHECKS.length} checks passed`,
);
process.exit(failures ? 1 : 0);
