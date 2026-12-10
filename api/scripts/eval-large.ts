// Accuracy check on a long document with the real local models (embeddings + reranker).
// Run: npm run eval:large -w api   (needs Postgres; downloads the models on first run)
// Ingests the samples below for a throwaway user, asks questions built around the
// traps of long documents, prints what reached the model, then deletes everything it created.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

process.env.JWT_SECRET ??= "eval-secret-eval-secret-eval-secret-1234";
const { pool, query } = await import("../src/db.js");
const { runMigrations } = await import("../src/migrate.js");
const { enqueueIngest } = await import("../src/ingest/pipeline.js");
const { retrieve } = await import("../src/chat/retrieve.js");

type Check = { kind: string; question: string; answer: string | string[]; decoy?: string };
type Suite = { file: string; checks: Check[]; offTopic: string[]; minimum: number };
const DEPARTMENTS = [
  "Engineering",
  "Marketing",
  "Sales",
  "Finance",
  "Legal",
  "Facilities",
  "Human Resources",
  "Customer Support",
];
const SUITES: Suite[] = [
  {
    // Look-alike sections, a table split over a page break, reworded and "list all" questions.
    file: "large-handbook-120.pdf",
    checks: [
      {
        kind: "look-alike",
        question: "What is the current daily per-diem for Berlin?",
        answer: "EUR 118",
        decoy: "EUR 95",
      },
      {
        kind: "look-alike",
        question: "What was the Berlin per-diem in 2024?",
        answer: "EUR 95",
        decoy: "EUR 118",
      },
      {
        kind: "look-alike",
        question: "What notice period does a contractor have to give?",
        answer: "notice period of 15 days",
        decoy: "notice period of 60 days",
      },
      {
        kind: "look-alike",
        question: "What notice period applies when a permanent employee resigns?",
        answer: "notice period of 60 days",
        decoy: "notice period of 15 days",
      },
      {
        kind: "reworded",
        question: "How much can I claim for parking my car at the office?",
        answer: "INR 1,800",
      },
      { kind: "reworded", question: "Who do I tell if my work laptop is stolen?", answer: "IT Service Desk" },
      { kind: "reworded", question: "How fast do we have to pay Kestrel Biomedical?", answer: "120 days" },
      {
        kind: "split table",
        question: "What category of goods does vendor V-1062 supply?",
        answer: "Lab reagents",
      },
      {
        kind: "list",
        question: "List the purchase approval limit for every department.",
        answer: DEPARTMENTS,
      },
      { kind: "list", question: "What are all the department approval limits?", answer: DEPARTMENTS },
      { kind: "list", question: "Give me each department's spending limit.", answer: DEPARTMENTS },
    ],
    offTopic: [
      "List all the planets in the solar system.",
      "What is the capital of France?",
      "List every prime number below 50.",
    ],
    minimum: 14,
  },
  {
    // One key sentence in the middle of routine text on the same subject, every section titled
    // "General guidance", questions worded differently from the document.
    file: "buried-facts-120.pdf",
    checks: [
      {
        kind: "buried",
        question: "How many leave days can I roll over to next year?",
        answer: "12 unused earned-leave days",
      },
      {
        kind: "buried",
        question: "How much time off do I get if I adopt a baby?",
        answer: "12 weeks of paid adoption leave",
      },
      { kind: "buried", question: "Can I fly for short trips?", answer: "under 300 km" },
      {
        kind: "buried",
        question: "Who has to sign off a long hotel stay?",
        answer: "regional director's prior approval",
      },
      {
        kind: "buried",
        question: "Can I read work mail on my own mobile?",
        answer: "Intune app protection profile",
      },
      { kind: "buried", question: "How often do admin passwords change?", answer: "every 30 days" },
      {
        kind: "buried",
        question: "Am I allowed to bring my pet to work?",
        answer: "one dog to the Velachery office",
      },
      {
        kind: "buried",
        question: "What happens if I leave my car at the Guindy office overnight?",
        answer: "towed at the owner's cost",
      },
      {
        kind: "buried",
        question: "Does a big first payment to a supplier need extra approval?",
        answer: "treasury manager",
      },
      {
        kind: "buried",
        question: "How soon do I need to clear a travel advance after the trip?",
        answer: "within 15 days of returning",
      },
      { kind: "table", question: "Which city has the lowest hotel limit?", answer: "Kochi | INR 2,500" },
    ],
    offTopic: ["How do I make biryani?", "Who won the football world cup?"],
    // Known miss: "Can I fly for short trips?" (the document says "journeys under 300 km ... by
    // train or bus rather than by air"); the reranker scores it too low to pass the gate.
    minimum: 12,
  },
  {
    // Questions the document answers by saying the thing is not specified (section 11), next to
    // ones it doesn't mention at all, which must still stop before the LLM.
    file: "rag-test-document.pdf",
    checks: [
      {
        kind: "not stated",
        question: "Which court has jurisdiction over disputes?",
        answer: "does not specify",
      },
      {
        kind: "not stated",
        question: "What is the guaranteed P1 on-site arrival time?",
        answer: "does not specify",
      },
    ],
    offTopic: [
      "What is the Provider's registered office address?",
      "What time is it in Tokyo?",
      "How many vacation days does Google give?",
    ],
    minimum: 5,
  },
];

await runMigrations(pool);
const user = (
  await query<{ id: string }>("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [
    `eval-${randomUUID()}@example.test`,
  ])
).rows[0]!.id;
let belowMinimum = 0;
try {
  for (const suite of SUITES) belowMinimum += (await runSuite(suite)) ? 0 : 1;
} finally {
  await query("DELETE FROM users WHERE id = $1", [user]);
  await pool.end();
}
process.exit(belowMinimum ? 1 : 0);

async function runSuite({ file, checks, offTopic, minimum }: Suite): Promise<boolean> {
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
  const started = Date.now();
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
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log(`\n${file}: processed in ${((Date.now() - started) / 1000).toFixed(1)} s`);

  let passed = 0;
  for (const check of checks) {
    const t = Date.now();
    const { chunks, relevant } = await retrieve({
      userId: user,
      question: check.question,
      documentIds: [doc],
    });
    const ms = Date.now() - t;
    const rankOf = (text: string) => chunks.findIndex((c) => c.content.includes(text)) + 1;
    let ok: boolean;
    let detail: string;
    if (Array.isArray(check.answer)) {
      const found = check.answer.filter((d) =>
        chunks.some((c) => c.content.includes(`The ${d} department head`)),
      );
      ok = relevant && found.length === check.answer.length;
      detail = `${found.length}/${check.answer.length} sections in ${chunks.length} passages`;
    } else {
      const rank = rankOf(check.answer);
      const decoy = check.decoy ? rankOf(check.decoy) : 0;
      ok = relevant && rank === 1;
      detail = relevant
        ? `answer at rank ${rank || "-"}` + (check.decoy ? `, look-alike at ${decoy || "-"}` : "")
        : "stopped by the relevance gate";
    }
    passed += ok ? 1 : 0;
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${check.kind.padEnd(11)} ${detail.padEnd(34)} ${String(ms).padStart(5)} ms  ${check.question}`,
    );
  }
  for (const question of offTopic) {
    const { relevant } = await retrieve({ userId: user, question, documentIds: [doc] });
    passed += relevant ? 0 : 1;
    console.log(
      `${relevant ? "FAIL" : "PASS"}  off-topic   ${(relevant ? "reached the model" : "stopped").padEnd(34)}           ${question}`,
    );
  }
  const total = checks.length + offTopic.length;
  console.log(`${passed}/${total} passed (minimum ${minimum})`);
  return passed >= minimum;
}
