// Citation checks: the last guard before an answer is shown. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";

// answer.ts reads config at import time; give it a minimal valid environment.
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret-1234";
process.env.DATABASE_URL ??= "postgres://unused";
const { keepValidCitations, checkCitationSupport, toCitations } = await import("../src/chat/answer.js");
const { notSpecifiedSubjects } = await import("../src/chat/retrieve.js");
type Chunk = Parameters<typeof toCitations>[1][number];

test("citations to sources that don't exist are removed and the rest renumbered 1..n", () => {
  const { content, used } = keepValidCitations("Leave is 18 days [5]. Carry over 5 days [2]. Extra [9].", 6);
  assert.equal(content, "Leave is 18 days [1]. Carry over 5 days [2]. Extra.");
  assert.deepEqual(used, [5, 2]);
});

test("an answer without a single valid citation is not usable", () => {
  assert.deepEqual(keepValidCitations("The answer is 42.", 3).used, []);
  assert.deepEqual(keepValidCitations("The answer is 42 [7].", 3).used, []);
});

const fees = "Monthly managed service fee | ■1,20,000 | Monthly, in advance";
const governance = "4.1 The Provider will issue a monthly report by the fifth business day of each month.";

test("a citation to a passage that doesn't contain the sentence's figures is removed", () => {
  const { text, unverified } = checkCitationSupport("The monthly fee is ₹1,20,000 [1][2].", [
    fees,
    governance,
  ]);
  assert.equal(text, "The monthly fee is ₹1,20,000 [1].");
  assert.deepEqual(unverified, []);
});

test("figures are matched however they are grouped (1,20,000 = 120000)", () => {
  assert.equal(checkCitationSupport("Fee: 120000 [2, 1]", [fees, governance]).text, "Fee: 120000 [1]");
});

test("a figure found in no cited passage is reported, not silently trusted", () => {
  const { text, unverified } = checkCitationSupport("The fee is 999 per month [1].", [fees, governance]);
  assert.equal(text, "The fee is 999 per month [1].");
  assert.deepEqual(unverified, ["The fee is 999 per month [1]."]);
});

test("sentences without figures keep their citations", () => {
  const input = "Reports are monthly [2]. The fee is billed in advance [1].";
  assert.equal(checkCitationSupport(input, [fees, governance]).text, input);
});

test("each citation keeps its own document, version, pages, section and exact text", () => {
  const chunk = (id: string, page: number, heading: string, content: string): Chunk => ({
    id,
    documentId: "doc",
    documentName: "contract.pdf",
    versionId: "v",
    version: 1,
    pageStart: page,
    pageEnd: page,
    heading,
    headingPath: heading,
    kind: "text",
    content,
    similarity: 0.7,
    spanSimilarity: null,
    keywordHit: false,
  });
  const chunks = [
    chunk("a", 1, "3. Fees and invoicing", fees),
    chunk("b", 2, "4. Governance and reporting", governance),
  ];
  const citations = toCitations([2, 1], chunks);
  assert.deepEqual(
    citations.map((c) => [c.n, c.chunkId, c.pageStart, c.pageEnd, c.heading, c.kind, c.quote]),
    [
      [1, "b", 2, 2, "4. Governance and reporting", "text", governance],
      [2, "a", 1, 1, "3. Fees and invoicing", "text", fees],
    ],
  );
});

test("a sentence saying the document doesn't specify the question's subject is recognised", () => {
  const clause =
    "This agreement does not specify a named data-protection officer, a fixed cap on aggregate liability, a governing court location, or a guaranteed on-site arrival time for P1 incidents.";
  assert.deepEqual(notSpecifiedSubjects("Which court has jurisdiction over disputes?", clause), ["court"]);
  assert.deepEqual(notSpecifiedSubjects("Which courts hear disputes?", clause), ["court"], "plurals match");
  assert.deepEqual(
    notSpecifiedSubjects("What is the Provider's registered office address?", clause),
    [],
    '"office" is not "officer"',
  );
  assert.deepEqual(
    notSpecifiedSubjects(
      "Does the provider handle cybersecurity incidents?",
      "The Provider does not provide cybersecurity incident response.",
    ),
    [],
    "a service the provider doesn't offer is a fact, not a gap in the document",
  );
});
