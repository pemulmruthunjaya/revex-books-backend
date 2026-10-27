"use strict";
const keys = {
  financial_years: [["id"],["id","company_id"]],
  companies: [["id"]],
  invoices: [["id"]],
  accounts: [["id"]],
  vendors: [["id"]],
  receipt_entries: [["company_id","receipt_number"],["company_id","idempotency_key"]],
  customer_advances: [["company_id","receipt_entry_id"]],
  payments: [["receipt_entry_id"]],
  vendor_payments: [["company_id","idempotency_key"]],
  journal_entries: [["company_id","source_type","source_id"],["id"]],
  bills: [],
};
function paymentSchemaQuery(sql, args = []) {
  if(sql==="DO 0")return [{serverStatus:1}];
  if(sql.includes("AS payment_connection"))return [[{payment_connection:"42",payment_database:"synthetic"}]];
  if(sql.includes("AS payment_schema"))return [[{payment_schema:"synthetic",foreign_key_checks:1}]];
  if (/^SELECT .* FROM `\w+` LIMIT 0$/.test(sql)) return [[]];
  if (sql.includes("information_schema.TABLES")) return [[{ENGINE:"InnoDB"}]];
  if(sql.includes("information_schema.COLUMNS"))return [Object.entries(require("../../services/paymentSchemaContract").columns[args[0]]).map(([COLUMN_NAME,[COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA]])=>({COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA,GENERATION_EXPRESSION:""}))];
  if(sql.includes("KEY_COLUMN_USAGE") || sql.includes("REFERENTIAL_CONSTRAINTS")){
    const [name,source,target,refs,onDelete]=require("../../services/paymentRuntimeSchema").foreignKeys[args[0]].find(r=>r[0]===args[1]);
    if(sql.includes("KEY_COLUMN_USAGE"))return [source.split(",").map((COLUMN_NAME,i)=>({COLUMN_NAME,REFERENCED_TABLE_SCHEMA:"synthetic",REFERENCED_TABLE_NAME:target,REFERENCED_COLUMN_NAME:refs.split(",")[i],ORDINAL_POSITION:i+1}))];
    return [[{UNIQUE_CONSTRAINT_SCHEMA:"synthetic",REFERENCED_TABLE_NAME:target,DELETE_RULE:onDelete,UPDATE_RULE:"RESTRICT"}]];
  }
  if(sql.includes("TABLE_CONSTRAINTS"))return [[{ENFORCED:"YES",CHECK_CLAUSE:"payment_status IS NULL OR payment_status IN ('UNPAID','PARTIAL','PAID')"}]];
  if(sql.includes("information_schema.TRIGGERS")){
    const t=require("../../services/inventoryGlSchema").triggers.find(t=>t.name===args[0]);
    return [[{EVENT_OBJECT_TABLE:t.table,EVENT_MANIPULATION:t.event,ACTION_TIMING:"BEFORE",ACTION_ORIENTATION:"ROW",ACTION_STATEMENT:t.body}]];
  }
  if (sql.includes("information_schema.STATISTICS")) return [[{INDEX_NAME:"PRIMARY",NON_UNIQUE:0,SEQ_IN_INDEX:1,COLUMN_NAME:"id",SUB_PART:null,EXPRESSION:null},...(keys[args[0]] || []).flatMap((cols,n) => cols.map((c,i) => ({
    INDEX_NAME:`fixture_${n}`,NON_UNIQUE:args[0]==="payments"?1:0,
    SEQ_IN_INDEX:i+1,COLUMN_NAME:c,SUB_PART:null,EXPRESSION:null,
  })))]];
}
function paymentConnectionFixture(value) {
  // No socket is opened. Emulate mysql2's prototype/identity for unit tests.
  Object.setPrototypeOf(value,require("mysql2/promise").PromiseConnection.prototype);
  value.connection=Object.assign(Object.create(require("mysql2").Connection.prototype),{threadId:42,stream:{destroyed:false}});
  return value;
}
module.exports = {paymentSchemaQuery,paymentConnectionFixture};
