"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { normalize, fingerprint } = require("../services/manualJournalRequest");
const user = { user_id: 19, company_id: 9 };
const body = () => ({ idempotency_key: "11111111-1111-4111-8111-111111111111", journal_date: "2026-10-17", narration: "Capital", reference: "REF", entries: [{ account_id: 1, debit: "2000.00", credit: "0" }, { account_id: 2, debit: "0", credit: "2000" }] });
test("canonical fixed-point journal and complete ordered fingerprint", () => {
  const a = normalize(body(), user);
  assert.equal(a.total, "2000.00");
  assert.equal(a.request.entries[1].credit, "2000.00");
  const mutations = [b => b.journal_date = "2026-10-18", b => b.narration += "!", b => b.reference += "!", b => b.entries.reverse(), b => b.entries[0].account_id = 3, b => { b.entries[0].debit = "1"; b.entries[1].credit = "1"; }];
  const original = fingerprint(a.request, 1).sha256;
  for (const change of mutations) { const b = body(); change(b); assert.notEqual(fingerprint(normalize(b, user).request, 1).sha256, original); }
  assert.notEqual(fingerprint(a.request, 2).sha256, original);
  assert.notEqual(fingerprint(normalize(body(), { ...user, user_id: 20 }).request, 1).sha256, original);
});
test("explicit caller key is mandatory and conflicting header fails", () => {
  const b = body(); delete b.idempotency_key;
  assert.throws(() => normalize(b, user), { code: "MANUAL_JOURNAL_IDEMPOTENCY_KEY_REQUIRED" });
  assert.throws(() => normalize(body(), user, "22222222-2222-4222-8222-222222222222"), { code: "MANUAL_JOURNAL_IDEMPOTENCY_KEY_CONFLICT" });
});
test("money rejects coercion, excess precision, negatives, exponent, overflow and imbalance", () => {
  for (const value of ["", " ", "1e2", "-1", "+1", "1.001", "10000000000000", {}, [], Infinity]) {
    const b = body(); b.entries[0].debit = value;
    assert.throws(() => normalize(b, user));
  }
  const b = body(); b.entries[0].debit = "1999.99";
  assert.throws(() => normalize(b, user), { code: "MANUAL_JOURNAL_UNBALANCED" });
});
test("normalization is explicit and rejects caller FY, invalid dates and line shapes", () => {
  const b = body(); b.narration = "  Capital\r\nTest  "; assert.equal(normalize(b, user).request.narration, "Capital\nTest");
  assert.throws(() => normalize({ ...body(), financial_year_id: 1 }, user), { code: "CLIENT_FINANCIAL_YEAR_NOT_ALLOWED" });
  assert.throws(() => normalize({ ...body(), journal_date: "2026-02-30" }, user));
  const bad = body(); bad.entries[0].credit = "1"; assert.throws(() => normalize(bad, user));
});
