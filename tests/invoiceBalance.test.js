"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { projectBalance, readInvoiceBalances } = require("../services/invoiceBalanceService");

const invoice = { total_amount: "2000.00", status: "partial", payment_status: "PARTIAL",
  direct_paid: "1000.00", payment_count: 1 };
const opening = { ...invoice, opening_amount: "1000.00", allocated: "1000.00", reversed: "0.00" };

test("March direct payment and April opening settlement are counted exactly once", () => {
  assert.equal(projectBalance(invoice, true).due_amount, "1000.00");
  const current = projectBalance(opening, false);
  assert.equal(current.due_amount, "0.00");
  assert.equal(current.paid_amount, "2000.00");
  assert.equal(current.status, "paid");
  assert.equal(opening.payment_status, "PARTIAL");
});

test("reversal restores only the reversed amount on the latest carried balance", () => {
  const result = projectBalance({ ...opening, opening_amount: "600.00", allocated: "600.00", reversed: "200.00" }, true);
  assert.equal(result.due_amount, "200.00");
  assert.equal(result.paid_amount, "1800.00");
  assert.equal(result.payment_status, "PARTIAL");
  assert.throws(() => projectBalance({ ...opening, allocated: "1000.01" }), { code: "ANNUAL_BALANCE_INVALID" });
});

test("legacy paid flag cannot backdate a later direct payment", () => {
  const legacy = { ...invoice, status: "paid", payment_status: null, direct_paid: "0.00" };
  assert.equal(projectBalance(legacy, true).due_amount, "2000.00");
  assert.equal(projectBalance({ ...legacy, payment_count: 0 }, true).due_amount, "0.00");
});

test("invalid cutoff fails before querying", async () => {
  await assert.rejects(readInvoiceBalances(null, 1, "2027-02-29"), { code: "ANNUAL_INVALID_DATE" });
});

test("incomplete paid evidence blocks direct collection and does not backdate receipts", () => {
  const row = { ...invoice, status: "paid", payment_status: null };
  assert.equal(projectBalance(row, false).receipt_blocked, true);
  assert.equal(projectBalance({ ...row, direct_paid: "0.00" }, true).due_amount, "2000.00");
  assert.equal(projectBalance(invoice, false).receipt_blocked, false);
  assert.equal(projectBalance({ ...opening, reversed: "100.00" }, false).receipt_blocked, true);
});
