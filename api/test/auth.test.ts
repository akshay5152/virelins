// What sign-up accepts: name and mobile number are required, and the number is normalised.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret-1234";
process.env.DATABASE_URL ??= "postgres://virelins:virelins@localhost:5432/virelins";
const { signupDetails } = await import("../src/routes/auth.js");

const valid = {
  email: "Priya@Example.com",
  password: "password123",
  name: "  Priya Raman ",
  mobile: "+91 98765-43210",
};

test("sign-up keeps a trimmed name and the mobile number as digits with its +", () => {
  const parsed = signupDetails.parse(valid);
  assert.equal(parsed.name, "Priya Raman");
  assert.equal(parsed.mobile, "+919876543210");
  assert.equal(parsed.email, "priya@example.com");
  assert.equal(signupDetails.parse({ ...valid, mobile: "(044) 2345 6789" }).mobile, "04423456789");
});

test("sign-up rejects a missing name and an invalid mobile number, with a readable message", () => {
  const message = (input: object) => signupDetails.safeParse(input).error?.issues[0]?.message;
  assert.equal(message({ ...valid, name: "   " }), "Enter your name.");
  assert.equal(message({ ...valid, mobile: "12345" }), "Enter a valid mobile number (10 to 15 digits).");
  assert.equal(message({ ...valid, mobile: "98765abcde" }), "Enter a valid mobile number (10 to 15 digits).");
  assert.equal(
    message({ ...valid, mobile: "+1234567890123456" }),
    "Enter a valid mobile number (10 to 15 digits).",
  );
  assert.equal(
    message({ email: valid.email, password: valid.password, mobile: valid.mobile }),
    "Enter your name.",
  );
  assert.equal(
    message({ email: valid.email, password: valid.password, name: valid.name }),
    "Enter your mobile number.",
  );
});
