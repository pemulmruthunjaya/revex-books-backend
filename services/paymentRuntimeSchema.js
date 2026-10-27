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
const { columns: definitions } = require("./paymentSchemaContract");
const common = ["accounts", "journal_entries", "journal_entry_details"];
for (const kind of Object.keys(contracts)) {
  for (const table of [...common, ...(kind === "receipt" ? ["invoices"] : ["ledger_entries"])]) {
    contracts[kind][table] = Object.keys(definitions[table]).join(" ");
  }
  for (const table of Object.keys(contracts[kind])) contracts[kind][table] = Object.keys(definitions[table]).join(" ");
}
const foreignKeys = {
  payments: [["fk_payment_invoice","invoice_id","invoices","id","CASCADE"],["fk_payment_company","company_id","companies","id","CASCADE"]],
  bills: [["bills_ibfk_1","company_id","companies","id","RESTRICT"],["fk_vendor","vendor_id","vendors","id","SET NULL"]],
  accounts: [["accounts_ibfk_1","parent_account_id","accounts","id","SET NULL"]],
  journal_entry_details: [["journal_entry_details_ibfk_1","journal_entry_id","journal_entries","id","CASCADE"],["journal_entry_details_ibfk_2","account_id","accounts","id","RESTRICT"]],
};
for (const table of ["payments","bills","vendor_payments","journal_entries","ledger_entries","invoices"]) {
  (foreignKeys[table] ||= []).push([`fk_${table}_company_fy`,"financial_year_id,company_id","financial_years","id,company_id","RESTRICT"]);
}
const normalizeRule = rule => rule === "NO ACTION" ? "RESTRICT" : rule;
const normalizeType = type => String(type).replace(/^tinyint\(1\)/,"tinyint");
const paymentCheck = "payment_status IS NULL OR payment_status IN ('UNPAID','PARTIAL','PAID')";
const nativePaymentCheck = "((`payment_status` is null) or (`payment_status` in (_utf8mb4'UNPAID',_utf8mb4'PARTIAL',_utf8mb4'PAID')))";
// Preserve quoted contents and parentheses. Only these reviewed complete shapes
// are equivalent; do not strip arbitrary introducers, escapes or expressions.
const checkShape = clause => (String(clause).match(/'(?:''|\\.|[^'])*'|[^']+/g)||[])
  .map(token=>token.startsWith("'")?token:token.replace(/\s/g,"").toUpperCase()).join("");
async function paymentCheckMatches(executor, clause) {
  if ([paymentCheck,nativePaymentCheck].some(expected=>checkShape(clause)===checkShape(expected))) return true;
  const escaped = nativePaymentCheck.replace(/'/g,"\\'");
  if (clause !== escaped) return false;
  const [rows] = await executor.query("SHOW CREATE TABLE `invoices`");
  if (rows.length!==1 || rows[0].Table!=="invoices" || typeof rows[0]["Create Table"]!=="string") return false;
  const lines=rows[0]["Create Table"].split(/\r?\n/).filter(line=>line.includes("`chk_invoices_payment_status`"));
  if(lines.length!==1)return false;
  const match=/^\s*CONSTRAINT `chk_invoices_payment_status` CHECK \((.*)\),?\s*$/.exec(lines[0]);
  return !!match && checkShape(match[1])===checkShape(nativePaymentCheck);
}

async function assertPaymentSchema(executor, kind) {
  if (!contracts[kind]) throw new TypeError("Unknown payment schema contract");
  try {
    const [[identity]] = await executor.query("SELECT DATABASE() AS payment_schema,@@foreign_key_checks AS foreign_key_checks");
    if (!identity?.payment_schema || Number(identity.foreign_key_checks)!==1) throw notReady(kind);
    const allIndexes = new Map();
    for (const table of Object.keys(contracts[kind]).sort()) {
      const columns = contracts[kind][table];
      // On a transaction connection these reads retain metadata locks until
      // commit/rollback. Check every table before inspecting its metadata.
      await executor.query(`SELECT ${columns.split(" ").map(c => `\`${c}\``).join(",")} FROM \`${table}\` LIMIT 0`);
    }
    for (const table of Object.keys(contracts[kind])) {
      const [tables] = await executor.query(
        "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [table]);
      if (tables.length !== 1 || tables[0].ENGINE !== "InnoDB") throw notReady(kind);
      const [fields] = await executor.query("SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA,GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [table]);
      for (const [name, expected] of Object.entries(definitions[table])) {
        const rows = fields.filter(r => r.COLUMN_NAME === name);
        const r = rows[0];
        if (rows.length !== 1 || normalizeType(r.COLUMN_TYPE) !== expected[0] || r.IS_NULLABLE !== expected[1] ||
            r.COLUMN_DEFAULT !== expected[2] || r.EXTRA !== expected[3] || (r.GENERATION_EXPRESSION || "") !== "") throw notReady(kind);
      }
      const [rows] = await executor.query(
        "SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART, EXPRESSION FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME, SEQ_IN_INDEX", [table]);
      const groups = new Map();
      for (const row of rows) {
        if (!groups.has(row.INDEX_NAME)) groups.set(row.INDEX_NAME, []);
        groups.get(row.INDEX_NAME).push(row);
      }
      const primary=groups.get("PRIMARY");
      if(primary?.length!==1 || primary[0].COLUMN_NAME!=="id" || Number(primary[0].NON_UNIQUE)!==0 ||
        Number(primary[0].SEQ_IN_INDEX)!==1 || primary[0].SUB_PART!=null || primary[0].EXPRESSION!=null)throw notReady(kind);
      allIndexes.set(table, [...groups.values()].map(group => ({
        columns: group.map(r => r.COLUMN_NAME).join(","),
        unique: Number(group[0].NON_UNIQUE),
        exact: group.every((r, i) => Number(r.SEQ_IN_INDEX) === i + 1 && r.SUB_PART == null && r.EXPRESSION == null && Number(r.NON_UNIQUE) === Number(group[0].NON_UNIQUE)),
      })));
      for (const [name, source, target, refs, onDelete] of foreignKeys[table] || []) {
        const [keys] = await executor.query("SELECT COLUMN_NAME,REFERENCED_TABLE_SCHEMA,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME,ORDINAL_POSITION FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=? ORDER BY ORDINAL_POSITION", [table,name]);
        const [rules] = await executor.query("SELECT UNIQUE_CONSTRAINT_SCHEMA,REFERENCED_TABLE_NAME,DELETE_RULE,UPDATE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=?", [table,name]);
        if (keys.map(r=>r.COLUMN_NAME).join(",") !== source || keys.map(r=>r.REFERENCED_COLUMN_NAME).join(",") !== refs ||
            keys.some((r,i)=>r.REFERENCED_TABLE_SCHEMA !== identity.payment_schema || r.REFERENCED_TABLE_NAME !== target || Number(r.ORDINAL_POSITION)!==i+1) ||
            rules.length!==1 || rules[0].UNIQUE_CONSTRAINT_SCHEMA!==identity.payment_schema || rules[0].REFERENCED_TABLE_NAME!==target ||
            normalizeRule(rules[0].DELETE_RULE)!==onDelete || normalizeRule(rules[0].UPDATE_RULE)!=="RESTRICT") throw notReady(kind);
        const [targetIndexes] = await executor.query("SELECT INDEX_NAME,NON_UNIQUE,SEQ_IN_INDEX,COLUMN_NAME,SUB_PART,EXPRESSION FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX",[target]);
        const names=[...new Set(targetIndexes.map(r=>r.INDEX_NAME))];
        if(!names.some(name=>{
          const rows=targetIndexes.filter(r=>r.INDEX_NAME===name);
          return rows.map(r=>r.COLUMN_NAME).join(",")===refs && rows.every((r,i)=>Number(r.NON_UNIQUE)===0 && Number(r.SEQ_IN_INDEX)===i+1 && r.SUB_PART==null && r.EXPRESSION==null);
        }))throw notReady(kind);
      }
    }
    for (const [table, columns, unique] of indexes[kind]) {
      if (!allIndexes.get(table).some(i => i.exact && i.columns === columns && i.unique === unique)) throw notReady(kind);
    }
    // The old singleton allocation index prevents multi-invoice receipts.
    if (kind === "receipt" && allIndexes.get("payments").some(i => i.unique === 0 &&
        ["receipt_entry_id", "company_id,receipt_entry_id", "receipt_entry_id,company_id"].includes(i.columns))) throw notReady(kind);
    if (kind === "receipt") {
      const [checks] = await executor.query("SELECT tc.ENFORCED,cc.CHECK_CLAUSE FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA=tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME=tc.CONSTRAINT_NAME WHERE tc.CONSTRAINT_SCHEMA=DATABASE() AND tc.TABLE_NAME='invoices' AND tc.CONSTRAINT_NAME='chk_invoices_payment_status' AND tc.CONSTRAINT_TYPE='CHECK'");
      if (checks.length!==1 || checks[0].ENFORCED!=="YES" || !await paymentCheckMatches(executor,checks[0].CHECK_CLAUSE)) throw notReady(kind);
    }
    const { triggers } = require("./inventoryGlSchema");
    for (const expected of triggers.filter(t=>["journal_entries","journal_entry_details"].includes(t.table))) {
      const [rows] = await executor.query("SELECT EVENT_OBJECT_TABLE,EVENT_MANIPULATION,ACTION_TIMING,ACTION_ORIENTATION,ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=?", [expected.name]);
      const normalize = s => String(s).replace(/`/g,"").replace(/\s+/g," ").trim();
      if(rows.length!==1 || rows[0].EVENT_OBJECT_TABLE!==expected.table || rows[0].EVENT_MANIPULATION!==expected.event ||
          rows[0].ACTION_TIMING!=="BEFORE" || rows[0].ACTION_ORIENTATION!=="ROW" || normalize(rows[0].ACTION_STATEMENT)!==normalize(expected.body)) throw notReady(kind);
    }
  } catch (error) {
    // Do not attach raw driver errors (SQL, connection details or values).
    if (["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR", "RECEIPT_SCHEMA_NOT_READY", "VENDOR_PAYMENT_SCHEMA_NOT_READY"].includes(error.code)) throw notReady(kind);
    throw error;
  }
}

module.exports = { assertPaymentSchema, foreignKeys };
