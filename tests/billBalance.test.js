"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { projectBillBalance, readBillBalances } = require("../services/billBalanceService");

const bill = Object.freeze({ id: 1, total_amount: "1500.00", paid_amount: "500.00",
  due_amount: "1000.00", status: "Partial Paid", direct_paid: "500.00" });
const opening = Object.freeze({ ...bill, opening_amount: "1000.00", allocated: "1000.00", reversed: "0.00" });

test("closed bill stays partial and April opening settlement is counted once", () => {
  const march = projectBillBalance(bill, true);
  assert.equal(march.due_amount, "1000.00");
  for (const historical of [true, false]) {
    const april = projectBillBalance(opening, historical);
    assert.equal(april.paid_amount, "1500.00");
    assert.equal(april.due_amount, "0.00");
    assert.equal(april.status, "Paid");
    assert.equal("allocated" in april, false);
  }
});

test("a reversal restores only the amount reversed on the latest opening", () => {
  const result = projectBillBalance({ ...opening, opening_amount: "600.00", allocated: "600.00", reversed: "200.25" }, true);
  assert.equal(result.due_amount, "200.25");
  assert.equal(result.paid_amount, "1299.75");
  assert.equal(result.status, "Partial Paid");
  assert.equal(projectBillBalance({ ...opening, reversed: "1000.00" }, false).due_amount, "1000.00");
});

test("stored current totals cannot backdate a later payment", () => {
  const before = { ...bill, direct_paid: "0.00" };
  assert.equal(projectBillBalance(before, true).status, "Unpaid");
  assert.equal(projectBillBalance(before, true).due_amount, "1500.00");
  assert.equal(projectBillBalance(before, false).due_amount, "1000.00");
});

test("inconsistent opening allocations fail closed", () => {
  assert.throws(() => projectBillBalance({ ...opening, allocated: "1000.01" }), { code: "ANNUAL_BALANCE_INVALID" });
});

test("invalid date is rejected before the query", async () => {
  await assert.rejects(readBillBalances(null, 1, { asOf: "2027-02-29" }), { code: "ANNUAL_INVALID_DATE" });
});
