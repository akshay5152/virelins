// Citation checks: the last guard before an answer is shown. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";

// answer.ts reads config at import time; give it a minimal valid environment.
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret-1234";
process.env.DATABASE_URL ??= "postgres://unused";
const { keepValidCitations } = await import("../src/chat/answer.js");

test("citations to sources that don't exist are removed and the rest renumbered 1..n", () => {
  const { content, used } = keepValidCitations("Leave is 18 days [5]. Carry over 5 days [2]. Extra [9].", 6);
  assert.equal(content, "Leave is 18 days [1]. Carry over 5 days [2]. Extra.");
  assert.deepEqual(used, [5, 2]);
});

test("an answer without a single valid citation is not usable", () => {
  assert.deepEqual(keepValidCitations("The answer is 42.", 3).used, []);
  assert.deepEqual(keepValidCitations("The answer is 42 [7].", 3).used, []);
});
