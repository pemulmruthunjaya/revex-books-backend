"use strict";
const keys = {
  receipt_entries: [["company_id","receipt_number"],["company_id","idempotency_key"]],
  customer_advances: [["company_id","receipt_entry_id"]],
  payments: [["receipt_entry_id"]],
  vendor_payments: [["company_id","idempotency_key"]],
  journal_entries: [["company_id","source_type","source_id"]],
  bills: [],
};
function paymentSchemaQuery(sql, args = []) {
  if (/^SELECT .* FROM `\w+` LIMIT 0$/.test(sql)) return [[]];
  if (sql.includes("information_schema.TABLES")) return [[{ENGINE:"InnoDB"}]];
  if (sql.includes("information_schema.STATISTICS")) return [(keys[args[0]] || []).flatMap((cols,n) => cols.map((c,i) => ({
    INDEX_NAME:`fixture_${n}`,NON_UNIQUE:args[0]==="payments"?1:0,
    SEQ_IN_INDEX:i+1,COLUMN_NAME:c,SUB_PART:null,EXPRESSION:null,
  })))];
}
module.exports = {paymentSchemaQuery};
