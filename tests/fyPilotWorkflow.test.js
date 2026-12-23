"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const values = require("./helpers/workflowDbValues");
test("database IDs and counts preserve exact integer identity across driver representations", () => {
  assert.equal(values.id(3), values.id("3"));
  assert.equal(values.id(3n), values.id("3"));
  assert.equal(values.id("9007199254740993"), "9007199254740993");
  assert.notEqual(values.id("9007199254740993"), values.id("9007199254740992"));
  for (const v of [0, "0", 0n]) assert.equal(values.count(v), "0");
  for (const v of [null, undefined, true, [], {}, "", " 3", "03", "+3", "3.0", "3e0", -1, -0, 1.5, 9007199254740992, "18446744073709551616"]) assert.throws(() => values.count(v));
  assert.throws(() => values.id(0));
  const source = fs.readFileSync(path.join(__dirname, "fyPilotWorkflow.mysql.test.js"), "utf8");
  assert.match(source, /values.id\(received\[0\].id\), values.id\(received\[1\].id\)/);
  assert.doesNotMatch(source + fs.readFileSync(path.join(__dirname, "helpers/workflowSchema.js"), "utf8"), /Number\(/);
});
test("database decimals, booleans and timestamps normalize only exact representations", () => {
  for (const v of [1180, "1180", "1180.0", "1180.00"]) assert.equal(values.money(v), "1180.00");
  for (const v of [12, "12", "12.00", "12.000000"]) assert.equal(values.quantity(v), "12.000000");
  for (const v of ["1e2", " 1", "+1", "01", [], {}, null, -0, 1.25]) { assert.throws(() => values.money(v)); assert.throws(() => values.quantity(v)); }
  assert.throws(() => values.money("1.001"));
  assert.throws(() => values.quantity("1.0000001"));
  for (const v of [true, 1, "1"]) assert.equal(values.boolean(v), true);
  for (const v of [false, 0, "0"]) assert.equal(values.boolean(v), false);
  for (const v of [2, "true", "01", null, -0]) assert.throws(() => values.boolean(v));
  assert.equal(values.timestamp("2026-10-24 12:34:56"), "2026-10-24 12:34:56.000000");
  assert.equal(values.timestamp("2026-10-24 12:34:56.1"), "2026-10-24 12:34:56.100000");
  for (const v of ["2026-02-30 12:34:56", "2026-10-24T12:34:56Z", "2026-10-24 24:00:00", "2026-10-24 12:34:56.0000001", new Date()]) assert.throws(() => values.timestamp(v));
});
test("purchase-order schema checks are read-only and fail before business writes", async () => {
  for (const condition of ["missing", "engine", "ready"]) {
    const calls = [], db = { async query(sql, args) {
      calls.push(sql);
      assert.doesNotMatch(sql, /\b(CREATE|ALTER|DROP|TRUNCATE)\b/);
      if (sql.includes("information_schema.TABLES")) return [condition === "missing" ? [] : [{ ENGINE: condition === "engine" ? "MyISAM" : "InnoDB" }]];
      if (sql.includes("information_schema.COLUMNS")) return [args.slice(1).map(COLUMN_NAME => ({ COLUMN_NAME }))];
      if (sql.includes("FROM vendors")) return [[{ id: 1 }]];
      if (sql.includes("FROM products")) return [[{ id: 1, name: "Synthetic" }]];
      if (sql.includes("LIMIT 0")) return [[]];
      if (sql.startsWith("INSERT") || sql.trim().startsWith("INSERT")) return [{ insertId: 1 }];
      throw Error("Unexpected query");
    } };
    db.getConnection = async () => ({ query: db.query, beginTransaction: async () => {}, rollback: async () => {}, commit: async () => {}, release() {} });
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../controllers/purchaseOrderController.js"), "utf8"), { module, exports: module.exports, console: { error() {} }, require(name) {
      if (name === "../db/connection") return db;
      if (name === "../services/financialYearService") return {};
      if (name === "../services/schemaReadinessService") return require(name);
      throw Error("Unexpected dependency");
    } });
    const res = { status(n) { this.code = n; return this; }, json(body) { this.body = body; return this; } };
    await module.exports.createPurchaseOrder({ user: { company_id: 9, user_id: 19 }, body: { vendor_id: 1, po_number: "SYN", po_date: "2026-10-18", items: [{ product_id: 1, quantity: "10", price: "100", gst: "18" }] } }, res);
    if (condition !== "ready") { assert.equal(res.code, 503); assert.equal(res.body.code, "PURCHASE_ORDER_SCHEMA_NOT_READY"); assert.ok(!calls.some(s => /INSERT|UPDATE|DELETE/.test(s))); }
    else { assert.equal(res.code, 201); assert.equal(calls.filter(s => s.includes("information_schema.TABLES")).length, 4); }
  }
});
test("workflow fixture uses the committed posting services rather than synthetic accounting rows", () => {
  const source = fs.readFileSync(path.join(__dirname, "fyPilotWorkflow.mysql.test.js"), "utf8");
  for (const name of ["createManualJournal", "createPurchaseOrder", "createBillFromGrn", "executeInvoiceCreationRequest", "recordVendorPayment", "createReceipt", "createAcquisition", "recordCost", "approveCost", "postAcquisition"]) assert.ok(source.includes(name));
  assert.doesNotMatch(source, /(?:cx|c)\.query\(["'`]INSERT INTO (?:journal_entries|journal_entry_details|bills|bill_items|invoices|invoice_items|payments|vendor_payments|receipt_entries|inventory_transactions|iv_records)\b/);
  const schema = fs.readFileSync(path.join(__dirname, "helpers/workflowSchema.js"), "utf8");
  assert.match(schema, /2026-11-21-manual-journal-idempotency/);
  const advanced = schema.indexOf('"2026-08-24-sales-invoice-advanced-fields.sql"');
  const cashCredit = schema.indexOf('"2026-08-26-cash-credit-sales-invoice-foundation.sql"');
  const settlement = schema.indexOf('"2026-08-26-sales-invoice-payment-settlement-foundation.sql"');
  assert.ok(advanced >= 0 && cashCredit > advanced && settlement > cashCredit);
  assert.ok(schema.includes("WORKFLOW_INVOICE_PREREQUISITE_MISSING"));
  const install = source.indexOf("await installWorkflowSchema(cx,");
  assert.ok(install >= 0 && install < source.indexOf("bootstrap only tenant masters"));
});
test("deterministic scenario independently balances fixed-point accounting", () => {
  const purchase = 10n * 10000n + 10n * 20000n, tax = purchase * 18n / 100n;
  const average = purchase / 20n, cogs = 8n * average, stock = 12n * average;
  const sales = 8n * 25000n, output = sales * 18n / 100n;
  const bank = 200000n - 118000n + 118000n, ar = sales + output - 118000n, ap = purchase + tax - 118000n;
  assert.equal(average, 15000n); assert.equal(stock, 180000n); assert.equal(cogs, 120000n);
  assert.equal(bank + stock + ar + tax + cogs, 672000n); assert.equal(ap + output + 200000n + sales, 672000n);
  assert.equal(bank + stock + ar + tax, 552000n); assert.equal(ap + output, 272000n); assert.equal(200000n + sales - cogs, 280000n);
});
