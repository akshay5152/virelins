// Retrieval through the real database: paragraph and table questions on a multi-page PDF must
// return the passage that answers them, with that passage's own page and section.
// Needs Postgres (npm run db:up). Without it these tests are skipped, not failed.
// Uses the deterministic test embedder, so no model download is needed; keyword search carries
// these exact-wording questions.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

process.env.EMBEDDING_PROVIDER = "hash";
process.env.RERANK_MODEL = "off";
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret-1234";
process.env.DATABASE_URL ??= "postgres://virelins:virelins@localhost:5432/virelins";

const { pool, query } = await import("../src/db.js");
const { runMigrations } = await import("../src/migrate.js");
const { enqueueIngest } = await import("../src/ingest/pipeline.js");
const { isListQuestion, retrieve } = await import("../src/chat/retrieve.js");
const { buildPrompt, LIST_NOTE, toCitations } = await import("../src/chat/answer.js");
const { cachedAnswer, normaliseQuestion, saveAnswer } = await import("../src/chat/cache.js");

const dbUp = await pool
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
const skip = dbUp ? false : "Postgres is not reachable (start it with npm run db:up)";

const users: string[] = [];
let owner = "";
let stranger = "";

async function createUser(): Promise<string> {
  const { rows } = await query<{ id: string }>(
    "INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id",
    [`test-${randomUUID()}@example.test`],
  );
  users.push(rows[0]!.id);
  return rows[0]!.id;
}

async function ingest(userId: string, file: string): Promise<string> {
  const data = readFileSync(fileURLToPath(new URL(`../../samples/${file}`, import.meta.url)));
  const doc = await query<{ id: string }>(
    "INSERT INTO documents (user_id, name) VALUES ($1, $2) RETURNING id",
    [userId, file],
  );
  const version = await query<{ id: string }>(
    `INSERT INTO document_versions (document_id, user_id, version, filename, mime_type, size_bytes, sha256)
     VALUES ($1, $2, 1, $3, 'application/pdf', $4, $5) RETURNING id`,
    [doc.rows[0]!.id, userId, file, data.length, randomUUID()],
  );
  const versionId = version.rows[0]!.id;
  enqueueIngest({
    userId,
    documentId: doc.rows[0]!.id,
    documentName: file,
    versionId,
    version: 1,
    kind: "pdf",
    data,
  });
  for (let i = 0; i < 100; i++) {
    const { rows } = await query<{ status: string; error: string | null }>(
      "SELECT status, error FROM document_versions WHERE id = $1",
      [versionId],
    );
    if (rows[0]?.status === "ready") return doc.rows[0]!.id;
    if (rows[0]?.status === "failed") throw new Error(`ingest failed: ${rows[0].error}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("ingest timed out");
}

before(async () => {
  if (!dbUp) return;
  await runMigrations(pool);
  owner = await createUser();
  stranger = await createUser();
  await ingest(owner, "rag-test-document.pdf");
});

after(async () => {
  if (dbUp && users.length) await query("DELETE FROM users WHERE id = ANY($1::uuid[])", [users]);
  await pool.end();
});

test(
  "paragraph retrieval: the answering paragraph comes back with its own page and section",
  { skip },
  async () => {
    const { chunks, relevant } = await retrieve({
      userId: owner,
      question: "By which business day must the provider issue the monthly report?",
    });
    assert.ok(relevant);
    const top = chunks[0]!;
    assert.match(top.content, /monthly report by the fifth business day/);
    assert.equal(top.heading, "4. Governance and reporting");
    // the section heading is on page 1 but its text is on page 2: the citation must say page 2
    assert.deepEqual([top.pageStart, top.pageEnd], [2, 2]);
  },
);

test("table retrieval: a fee question returns the fees table, not another section", { skip }, async () => {
  const { chunks, relevant } = await retrieve({
    userId: owner,
    question: "What is the handling charge for replacement parts?",
  });
  assert.ok(relevant);
  const top = chunks[0]!;
  assert.equal(top.kind, "table");
  assert.equal(top.heading, "3. Fees and invoicing");
  assert.match(top.content, /Replacement parts \| At documented purchase cost, plus 8% handling/);
  assert.deepEqual([top.pageStart, top.pageEnd], [1, 1]);
});

test("multi-page document: results from different pages keep their own page numbers", { skip }, async () => {
  const { chunks } = await retrieve({
    userId: owner,
    question: "notice period termination renewal invoice dispute",
  });
  const pagesById = new Map<string, string>(
    (
      await query<{ id: string; p: string }>(
        "SELECT id, page_start || '-' || page_end AS p FROM chunks WHERE user_id = $1",
        [owner],
      )
    ).rows.map((r) => [r.id, r.p]),
  );
  assert.ok(new Set(chunks.map((c) => c.pageStart)).size > 1, "expected results from more than one page");
  for (const c of chunks) assert.equal(`${c.pageStart}-${c.pageEnd}`, pagesById.get(c.id));
});

test(
  "source citations carry each retrieved passage's document, page, section and exact text",
  { skip },
  async () => {
    const { chunks } = await retrieve({
      userId: owner,
      question: "What interest applies to late undisputed payments?",
    });
    const [citation] = toCitations([1], chunks);
    assert.ok(citation);
    assert.equal(citation.documentName, "rag-test-document.pdf");
    assert.equal(citation.heading, "3. Fees and invoicing");
    assert.equal(citation.pageStart, 1);
    assert.match(citation.quote, /1% per month/);
    assert.equal(citation.quote, chunks[0]!.content);
  },
);

test("another user's search never returns this user's passages", { skip }, async () => {
  const { chunks, relevant } = await retrieve({
    userId: stranger,
    question: "What is the monthly managed service fee?",
  });
  assert.equal(chunks.length, 0);
  assert.equal(relevant, false);
});

test("deleting a document deletes every conversation about it, messages included", { skip }, async () => {
  const doc = await query<{ id: string }>(
    "INSERT INTO documents (user_id, name) VALUES ($1, $2) RETURNING id",
    [owner, `to-delete-${randomUUID()}.pdf`],
  );
  const conv = await query<{ id: string }>(
    "INSERT INTO conversations (user_id, document_id, title) VALUES ($1, $2, 'q') RETURNING id",
    [owner, doc.rows[0]!.id],
  );
  await query("INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', 'q')", [
    conv.rows[0]!.id,
    owner,
  ]);
  await query("DELETE FROM documents WHERE id = $1", [doc.rows[0]!.id]);
  const left = await query("SELECT 1 FROM messages WHERE conversation_id = $1", [conv.rows[0]!.id]);
  const convLeft = await query("SELECT 1 FROM conversations WHERE id = $1", [conv.rows[0]!.id]);
  assert.equal(convLeft.rowCount, 0);
  assert.equal(left.rowCount, 0);
});

test(
  "answer cache: same question and version hit; other users, versions and deletes don't",
  { skip },
  async () => {
    assert.equal(normaliseQuestion("  When are INVOICES   due?? "), "when are invoices due");
    const doc = await query<{ id: string }>(
      "INSERT INTO documents (user_id, name) VALUES ($1, $2) RETURNING id",
      [owner, `cache-${randomUUID()}.pdf`],
    );
    const version = async (n: number) =>
      (
        await query<{ id: string }>(
          `INSERT INTO document_versions (document_id, user_id, version, filename, mime_type, size_bytes, sha256)
         VALUES ($1, $2, $3, 'f.pdf', 'application/pdf', 1, $4) RETURNING id`,
          [doc.rows[0]!.id, owner, n, randomUUID()],
        )
      ).rows[0]!.id;
    const v1 = await version(1);
    const answer = { status: "answered" as const, content: "Within 30 days [1].", citations: [], model: "m" };
    await saveAnswer(owner, v1, "When are invoices due?", answer);

    assert.equal((await cachedAnswer(owner, v1, "when are invoices due"))?.content, "Within 30 days [1].");
    assert.equal(
      await cachedAnswer(stranger, v1, "When are invoices due?"),
      null,
      "never shared between users",
    );
    const v2 = await version(2);
    assert.equal(await cachedAnswer(owner, v2, "When are invoices due?"), null, "a new version starts empty");

    await saveAnswer(owner, v2, "Gate said no", {
      status: "not_found",
      content: "x",
      citations: [],
      model: null,
    });
    assert.equal(
      await cachedAnswer(owner, v2, "Gate said no"),
      null,
      "not-found without an LLM call isn't cached",
    );

    await query("DELETE FROM documents WHERE id = $1", [doc.rows[0]!.id]);
    const left = await query("SELECT 1 FROM answer_cache WHERE version_id = ANY($1::uuid[])", [[v1, v2]]);
    assert.equal(left.rowCount, 0, "deleting the document deletes its cached answers");
  },
);

test("list questions are recognised, and their prompt forbids claiming the list is complete", () => {
  for (const q of ["List the approval limits.", "What are all the leave types?", "Per-diem for each city?"]) {
    assert.ok(isListQuestion(q), q);
    assert.ok(buildPrompt(q, []).includes(LIST_NOTE), q);
  }
  for (const q of [
    "What is the notice period?",
    "Who signs the sustainability report?",
    "Is parking allowed?",
  ]) {
    assert.ok(!isListQuestion(q), q);
    assert.ok(!buildPrompt(q, []).includes(LIST_NOTE), q);
  }
});

// A 120-page handbook with traps: superseded and current per-diem tables, notice periods for
// employees (p.22) and contractors (p.98), a vendor table that runs over a page break, and one
// approval limit per department in eight sections spread over the document.
// (The same document with the real models: npm run eval:large.)
test(
  "large document: late pages, look-alike sections, split tables and list questions",
  { skip },
  async () => {
    const docId = await ingest(owner, "large-handbook-120.pdf");
    const ask = (question: string) => retrieve({ userId: owner, question, documentIds: [docId] });

    const vendor = await ask("What category of goods does vendor V-1062 supply?");
    const row = vendor.chunks.find((c) => c.content.includes("V-1062"));
    assert.ok(vendor.relevant && row, "row on the continued page is found");
    assert.match(
      row.content,
      /^Vendor ID \| Vendor \| Category \| Payment term/,
      "it keeps the table header",
    );
    assert.match(row.content, /V-1062 \| Kestrel Biomedical \| Lab reagents/);
    assert.ok(
      (row.pageStart ?? 0) >= 56,
      `cited page ${row.pageStart} is where the row is, not where the table starts`,
    );

    const contractor = await ask("What notice period does a contractor have to give?");
    assert.match(
      contractor.chunks[0]!.content,
      /contractor may end the engagement by giving a notice period of 15 days/,
    );
    assert.equal(contractor.chunks[0]!.pageStart, 98, "page 98 in the PDF (the vendor table adds a page)");

    const list = await ask("List the purchase approval limit for every department.");
    const departments = [
      "Engineering",
      "Marketing",
      "Sales",
      "Finance",
      "Legal",
      "Facilities",
      "Human Resources",
      "Customer Support",
    ];
    const found = departments.filter((d) =>
      list.chunks.some((c) => c.content.includes(`The ${d} department head`)),
    );
    assert.equal(list.chunks.length, 16, "list questions get a wider set of passages");
    assert.deepEqual(found, departments, "every department's section reaches the model");
  },
);

test("sentence index: spans are stored for each chunk and deleted with the document", { skip }, async () => {
  const docId = await ingest(owner, "buried-facts-120.pdf");
  const spans = await query<{ n: number; chunks: number; orphans: number }>(
    `SELECT count(*)::int AS n, count(DISTINCT s.chunk_id)::int AS chunks,
            count(*) FILTER (WHERE c.document_id <> $1 OR c.version_id <> s.version_id)::int AS orphans
       FROM chunk_spans s JOIN chunks c ON c.id = s.chunk_id WHERE c.document_id = $1`,
    [docId],
  );
  assert.ok(spans.rows[0]!.n > spans.rows[0]!.chunks, "several spans per chunk");
  assert.equal(spans.rows[0]!.orphans, 0, "every span belongs to a chunk of the same version");

  const { chunks, relevant } = await retrieve({
    userId: owner,
    question: "Weeks of paid adoption leave?",
    documentIds: [docId],
  });
  assert.ok(relevant);
  assert.match(chunks[0]!.content, /12 weeks of paid adoption leave/);
  assert.equal(chunks[0]!.headingPath, "Chapter 1. Leave and time off › 1.18 General guidance");

  await query("DELETE FROM documents WHERE id = $1", [docId]);
  const left = await query(
    "SELECT 1 FROM chunk_spans s JOIN document_versions v ON v.id = s.version_id WHERE v.document_id = $1",
    [docId],
  );
  const leftAll = await query(
    "SELECT count(*)::int AS n FROM chunk_spans WHERE user_id = $1 AND version_id NOT IN (SELECT id FROM document_versions)",
    [owner],
  );
  assert.equal(left.rowCount, 0);
  assert.equal(leftAll.rows[0]!.n, 0, "deleting the document leaves no spans behind");
});
