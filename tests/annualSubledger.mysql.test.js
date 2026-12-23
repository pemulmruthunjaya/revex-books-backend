const test = require("node:test");

const enabled = process.env.ANNUAL_SUBLEDGER_TEST_ENABLED === "1";
async function isolatedConnection() {
  const raw = process.env.ANNUAL_SUBLEDGER_TEST_DATABASE_URL;
  if (!raw) throw new Error("ANNUAL_SUBLEDGER_TEST_DATABASE_URL is required when the explicit guard is enabled");
  const url = new URL(raw);
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(url.hostname) || Number(url.port || 3306) === 3306) {
    throw new Error("Annual subledger integration tests require a non-default loopback MySQL port");
  }
  const mysql = require("mysql2/promise");
  const connection = await mysql.createConnection(raw);
  try {
    const [identity] = await connection.query("SELECT VERSION() version, DATABASE() database_name, @@port internal_port");
    if (!/^9\./.test(identity[0].version) || !identity[0].database_name || Number(identity[0].internal_port) !== 3306) {
      throw new Error("Isolated MySQL identity did not match the required guarded test target");
    }
    return connection;
  } catch (error) {
    await connection.end();
    throw error;
  }
}

test("guarded annual subledger schema is installed on the explicitly supplied isolated MySQL database", { skip: !enabled }, async () => {
  const connection = await isolatedConnection();
  try {
    const readiness = await require("../services/annualSubledgerReadinessService").inspectAnnualSchema(connection);
    if (!readiness.ready) throw new Error(`Annual subledger schema is incomplete: ${readiness.blockers.map(x => x.code).join(",")}`);
  } finally {
    await connection.end();
  }
});

// Shadow tables with statement-local rows so settlement tests never mutate the database.
const fixture = `
  WITH bills AS (
    SELECT 1 id,1 company_id,4 vendor_id,'BILL-0001' bill_number,'2026-12-22' bill_date,
      1500 total_amount,500 paid_amount,NULL source_grn_id,NULL source_purchase_order_id
  ), vendors AS (
    SELECT 4 id,1 company_id,'Supplier' name,NULL status,NULL phone,NULL email,NULL gst_number,NULL address
  ), goods_receipts AS (SELECT NULL id,NULL company_id,NULL grn_number),
  purchase_orders AS (SELECT NULL id,NULL company_id,NULL po_number),
  accounts AS (SELECT NULL id,NULL company_id,NULL account_name),
  journal_entries AS (SELECT 2 id,1 company_id,'ACF-test' journal_no),
  vendor_payments AS (
    SELECT 1 id,1 company_id,4 vendor_id,1 bill_id,500 amount,'2026-12-22' payment_date,
      'SUCCESS' status,1 journal_entry_id,NULL paid_from_account_id,NULL payment_method,NULL reference_number,NULL notes
    UNION ALL SELECT 2,1,4,NULL,1200,'2027-04-01','SUCCESS',2,NULL,NULL,NULL,NULL
    UNION ALL SELECT 3,1,4,NULL,400,'2027-04-03','SUCCESS',4,NULL,NULL,NULL,NULL
    UNION ALL SELECT 4,1,4,NULL,600,'2028-04-02','SUCCESS',5,NULL,NULL,NULL,NULL
    UNION ALL SELECT 5,1,4,1,500,'2027-03-31','FAILED',6,NULL,NULL,NULL,NULL
  ), subledger_opening_items AS (
    SELECT 1 id,1 company_id,1 original_bill_id,4 vendor_id,'VENDOR' party_type,
      'ANNUAL_CARRY_FORWARD' origin,'ORIGINAL' entry_kind,'2027-04-01' effective_date,1000 original_amount
    UNION ALL SELECT 2,1,1,4,'VENDOR','ANNUAL_CARRY_FORWARD','ORIGINAL','2028-04-01',600
    UNION ALL SELECT 3,1,9,4,'VENDOR','ANNUAL_CARRY_FORWARD','ORIGINAL','2027-04-01',200
  ), annual_subledger_allocations AS (
    SELECT 1 id,1 opening_item_id,1 company_id,4 vendor_id,'VENDOR' party_type,
      2 vendor_payment_id,1000 amount,'2027-04-01' settlement_date,2 journal_entry_id
    UNION ALL SELECT 2,3,1,4,'VENDOR',2,200,'2027-04-01',2
    UNION ALL SELECT 3,1,1,4,'VENDOR',3,400,'2027-04-03',4
    UNION ALL SELECT 4,2,1,4,'VENDOR',4,600,'2028-04-02',5
    UNION ALL SELECT 5,2,2,4,'VENDOR',4,600,'2028-04-02',5
  ), annual_subledger_allocation_reversals AS (
    SELECT 1 allocation_id,1 company_id,1000 amount,'2027-04-02' reversal_date,3 reversal_journal_entry_id
  )`;

test("bill list, detail and allocated history agree across reversal and repeated carry-forward", { skip: !enabled }, async () => {
  const assert = require("node:assert/strict");
  const { readBillBalances, readBillPaymentHistory } = require("../services/billBalanceService");
  const connection = await isolatedConnection();
  try {
    await connection.query("START TRANSACTION READ ONLY");
    const db = {
      query(sql, args) {
        return connection.query(fixture + sql.replace(/^\s*WITH /, ", "), args);
      },
    };
    for (const [asOf, due, events] of [
      ["2027-03-31", 1000, [500]],
      ["2027-04-01", 0, [1000, 500]],
      ["2027-04-02", 1000, [-1000, 1000, 500]],
      ["2027-04-03", 600, [400, -1000, 1000, 500]],
      ["2028-04-01", 600, [400, -1000, 1000, 500]],
      ["2028-04-02", 0, [600, 400, -1000, 1000, 500]],
    ]) {
      for (const options of [{}, { vendorId: 4 }, { billId: 1 }]) {
        const rows = await readBillBalances(db, 1, { ...options, asOf });
        assert.equal(rows.length, 1);
        assert.equal(Number(rows[0].due_amount), due);
        assert.equal(Number(rows[0].paid_amount), 1500 - due);
        assert.equal(rows[0].carried_forward, asOf >= "2027-04-01");
      }
      const history = await readBillPaymentHistory(db, 1, { bill_id: 1, as_of: asOf });
      assert.deepEqual(history.map(row => Number(row.amount)), events);
      if (asOf === "2027-04-01") assert.equal(history[0].payment_entry_number, "ACF-test");
      if (asOf === "2027-04-02") assert.equal(history[0].kind, "REVERSAL");
    }
    assert.deepEqual(await readBillPaymentHistory(db, 2, { bill_id: 1 }), []);
    assert.deepEqual(await readBillBalances(db, 1, { vendorId: 8 }), []);
  } finally {
    await connection.rollback();
    await connection.end();
  }
});

// The original invoice remains unchanged. All later receipts and reversals
// belong to its opening chain, never to the direct Receipt Entry dropdown.
test("invoice balances and receipt options across close, reversal and second carry", { skip: !enabled }, async () => {
  const assert = require("node:assert/strict");
  const { readInvoiceBalances } = require("../services/invoiceBalanceService");
  const { getCustomerOpenInvoices } = require("../services/receiptEntryService");
  const { listOpenings } = require("../services/annualSubledgerService");
  const connection = await isolatedConnection();
  const fixture = `WITH customers AS (
    SELECT 4 id, 1 company_id, 'Buyer' name, NULL phone, NULL email, NULL shipping_address, NULL billing_address, NULL address
  ), invoices AS (
    SELECT 1 id, 1 company_id, 4 customer_id, 'Buyer' customer_name, 'INV-0001' invoice_number,
      2000 total_amount, 'partial' status, 'PARTIAL' payment_status, '2026-12-22' invoice_date,
      NULL customer_phone, NULL shipping_address
    UNION ALL SELECT 2,1,4,'Buyer','DIRECT',200,'pending','UNPAID','2027-04-01',NULL,NULL
    UNION ALL SELECT 3,1,5,'Buyer','OTHER',200,'pending','UNPAID','2027-04-01',NULL,NULL
  ), payments AS (
    SELECT 1 invoice_id, 1 company_id, 1000 amount, '2026-12-22' payment_date
  ), bills AS (SELECT NULL id,NULL company_id,NULL bill_number),
  financial_years AS (
    SELECT 2 id,1 company_id,'OPEN' status,'2027-04-01' start_date,'2028-03-31' end_date
    UNION ALL SELECT 3,1,'OPEN','2028-04-01','2029-03-31'
  ), subledger_opening_items AS (
    SELECT 1 id,1 company_id,1 original_invoice_id,NULL original_bill_id,4 customer_id,
      'CUSTOMER' party_type,'ANNUAL_CARRY_FORWARD' origin,'ORIGINAL' entry_kind,
      '2027-04-01' effective_date,1000 original_amount,1 original_financial_year_id,2 financial_year_id
    UNION ALL SELECT 2,1,1,NULL,4,'CUSTOMER','ANNUAL_CARRY_FORWARD','ORIGINAL','2028-04-01',600,1,3
    UNION ALL SELECT 3,2,2,NULL,4,'CUSTOMER','ANNUAL_CARRY_FORWARD','ORIGINAL','2027-04-01',200,1,2
  ), annual_subledger_allocations AS (
    SELECT 1 id,1 opening_item_id,1 company_id,1000 amount,'2027-04-01' settlement_date
    UNION ALL SELECT 2,1,1,400,'2027-04-03'
    UNION ALL SELECT 3,2,1,600,'2028-04-02'
  ), annual_subledger_allocation_reversals AS (
    SELECT 1 allocation_id,1 company_id,1000 amount,'2027-04-02' reversal_date
  ) `;
  const db = { query: (sql, args) => connection.query(fixture + sql, args) };
  try {
    await connection.query("START TRANSACTION READ ONLY");
    const options = await getCustomerOpenInvoices(1, 4, db);
    assert.deepEqual(options.invoices.map(row => row.invoice_number), ["DIRECT"]);
    for (const [date, due] of [
      ["2027-03-31", 1000], ["2027-04-01", 0], ["2027-04-02", 1000],
      ["2027-04-03", 600], ["2028-04-01", 600], ["2028-04-02", 0],
    ]) {
      for (const id of [undefined, 1]) {
        const rows = await readInvoiceBalances(db, 1, date, id);
        const matches = rows.filter(row => row.id === 1);
        assert.equal(matches.length, 1);
        assert.equal(Number(matches[0].due_amount), due);
        assert.equal(Number(matches[0].paid_amount), 2000 - due);
      }
      const items = await listOpenings(db, 1, "CUSTOMER", 4, date);
      assert.deepEqual(items.map(item => Number(item.remaining_amount)), date >= "2027-04-01" && due ? [due] : []);
    }
  } finally {
    await connection.rollback();
    await connection.end();
  }
});
