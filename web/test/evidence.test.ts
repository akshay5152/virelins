// Highlighting of supporting evidence in source passages. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { claimsFor, markRows, markText } from "../src/lib/evidence";

const passage =
  "4.1 The Provider will issue a monthly report by the fifth business day of each month. It must include ticket volumes by priority.\n\n4.2 The parties will hold an operational review monthly and a service review quarterly.";

const tidy = (xs: string[]) => xs.map((x) => x.replace(/\s+/g, " ").replace(/\s+\./g, ".").trim());

test("a citation before or after the full stop belongs to its sentence", () => {
  assert.deepEqual(tidy(claimsFor("The report is due by the fifth business day [1].", 1)), [
    "The report is due by the fifth business day.",
  ]);
  assert.deepEqual(tidy(claimsFor("The report is due by the fifth business day. [1]", 1)), [
    "The report is due by the fifth business day.",
  ]);
  assert.deepEqual(tidy(claimsFor("First point [2]. Second point [1].", 2)), ["First point."]);
});

test("clause numbers and decimals don't split a sentence", () => {
  const marked = markText("Interest is 1.5% per month under clause 3.2 of the contract.", [
    "Interest is 1.5% per month.",
  ]);
  assert.equal(marked.filter((s) => s.evidence).length, 1);
  assert.equal(
    marked.find((s) => s.evidence)?.text.trim(),
    "Interest is 1.5% per month under clause 3.2 of the contract.",
  );
});

test("the sentence that supports the claim is marked, the others are not", () => {
  const marked = markText(passage, claimsFor("The monthly report is due by the fifth business day [1].", 1));
  assert.deepEqual(
    marked.filter((s) => s.evidence).map((s) => s.text.trim()),
    ["4.1 The Provider will issue a monthly report by the fifth business day of each month."],
  );
  assert.equal(marked.map((s) => s.text).join(""), passage, "no text is lost or changed");
});

test("figures decide which table row is marked", () => {
  const rows = [
    ["Monthly managed service fee", "■1,20,000", "Monthly, in advance"],
    ["Additional on-site engineer", "■2,500 per engineer per day", "As used, monthly in arrears"],
  ];
  assert.deepEqual(markRows(rows, ["An extra engineer costs 2,500 per day."]), [false, true]);
});

test("nothing is marked when nothing clearly matches", () => {
  const marked = markText(passage, ["The weather is pleasant."]);
  assert.ok(marked.every((s) => !s.evidence));
});
