const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db/connection");
const vendorPayments = require("../services/vendorPaymentService");
const journal = require("../controllers/journalEntryController");

test("journal history, detail and payment voucher preserve the SQL calendar date", async t => {
  const day = "2026-12-22";
  const midnight = new Date("2026-12-21T18:30:00.000Z");
  const created = new Date("2026-12-22T10:20:09.000Z");
  const request = { user: { company_id: 17 }, params: { id: 6 }, query: {} };
  let body;
  const response = {
    status(n) { assert.equal(n, 200); return this; },
    json(data) { body = JSON.parse(JSON.stringify(data)); },
  };
  t.mock.method(db, "execute", async (sql, values) => {
    if (sql.includes("FROM journal_entry_details")) return [[]];
    assert.match(sql, /DATE_FORMAT\(je\.journal_date, '%Y-%m-%d'\) AS (journal_date|business_date)/);
    if (sql.includes("AS business_date")) {
      assert.deepEqual(values, [6, 17]);
      return [[{ journal_date: midnight, business_date: day, created_at: created, history_source_type: "vendor_payment" }]];
    }
    return [[{ journal_date: day }]];
  });
  await journal.getAllJournalEntries(request, response);
  assert.equal(body.data[0].journal_date, day);
  await journal.getSingleJournalEntry(request, response);
  assert.deepEqual(body.journal, { journal_date: day, created_at: created.toISOString(), source_type: "vendor_payment" });
  t.mock.method(vendorPayments, "ensureVendorPaymentSchema", async () => {});
  t.mock.method(db, "query", async (sql, values) => {
    assert.match(sql, /DATE_FORMAT\(je\.journal_date, '%Y-%m-%d'\) AS payment_date/);
    assert.deepEqual(values, [6, 17]);
    return [[{ payment_date: day }]];
  });
  await require("../controllers/paymentEntryController").getPaymentEntryById(request, response);
  assert.equal(body.data.payment_date, day);
});
