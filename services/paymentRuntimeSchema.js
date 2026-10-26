"use strict";

// Runtime validation only. Schema installation and legacy balance reconciliation
// belong to explicitly operated migrations, never to a request or transaction.
const contracts = {
  receipt: {
    receipt_entries: "id receipt_number receipt_date receipt_type customer_id invoice_id received_in_account_id received_from_account_id amount payment_mode reference_number narration company_id created_by journal_entry_id payment_id advance_id idempotency_key created_at",
    customer_advances: "id company_id customer_id receipt_entry_id original_amount unapplied_amount status created_by created_at updated_at",
    payments: "id company_id invoice_id receipt_entry_id amount financial_year_id",
  },
  vendor: {
    vendor_payments: "id company_id vendor_id bill_id amount payment_date payment_method paid_from_account_id reference_number created_by journal_entry_id idempotency_key status financial_year_id",
    bills: "id company_id total_amount paid_amount due_amount status financial_year_id",
    journal_entries: "id company_id vendor_id source_type source_id financial_year_id",
  },
};
const indexes = {
  receipt: [
    ["receipt_entries", "company_id,receipt_number", 0],
    ["receipt_entries", "company_id,idempotency_key", 0],
    ["customer_advances", "company_id,receipt_entry_id", 0],
    ["payments", "receipt_entry_id", 1],
  ],
  vendor: [
    ["vendor_payments", "company_id,idempotency_key", 0],
    ["journal_entries", "company_id,source_type,source_id", 0],
  ],
};
const notReady = kind => Object.assign(new Error(
  "Required payment schema is not ready; apply reviewed migrations before using this workflow"
), { code: kind === "receipt" ? "RECEIPT_SCHEMA_NOT_READY" : "VENDOR_PAYMENT_SCHEMA_NOT_READY", status: 503 });

async function assertPaymentSchema(executor, kind) {
  if (!contracts[kind]) throw new TypeError("Unknown payment schema contract");
  try {
    const allIndexes = new Map();
    for (const [table, columns] of Object.entries(contracts[kind])) {
      // On a transaction connection these reads retain metadata locks until
      // commit/rollback. Check every table before inspecting its metadata.
      await executor.query(`SELECT ${columns.split(" ").map(c => `\`${c}\``).join(",")} FROM \`${table}\` LIMIT 0`);
    }
    for (const table of Object.keys(contracts[kind])) {
      const [tables] = await executor.query(
        "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [table]);
      if (tables.length !== 1 || tables[0].ENGINE !== "InnoDB") throw notReady(kind);
      const [rows] = await executor.query(
        "SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART, EXPRESSION FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME, SEQ_IN_INDEX", [table]);
      const groups = new Map();
      for (const row of rows) {
        if (!groups.has(row.INDEX_NAME)) groups.set(row.INDEX_NAME, []);
        groups.get(row.INDEX_NAME).push(row);
      }
      allIndexes.set(table, [...groups.values()].map(group => ({
        columns: group.map(r => r.COLUMN_NAME).join(","),
        unique: Number(group[0].NON_UNIQUE),
        exact: group.every((r, i) => Number(r.SEQ_IN_INDEX) === i + 1 && r.SUB_PART == null && r.EXPRESSION == null && Number(r.NON_UNIQUE) === Number(group[0].NON_UNIQUE)),
      })));
    }
    for (const [table, columns, unique] of indexes[kind]) {
      if (!allIndexes.get(table).some(i => i.exact && i.columns === columns && i.unique === unique)) throw notReady(kind);
    }
    // The old singleton allocation index prevents multi-invoice receipts.
    if (kind === "receipt" && allIndexes.get("payments").some(i => i.unique === 0 &&
        ["receipt_entry_id", "company_id,receipt_entry_id", "receipt_entry_id,company_id"].includes(i.columns))) throw notReady(kind);
  } catch {
    // Do not attach raw driver errors (SQL, connection details or values).
    throw notReady(kind);
  }
}

module.exports = { assertPaymentSchema };
