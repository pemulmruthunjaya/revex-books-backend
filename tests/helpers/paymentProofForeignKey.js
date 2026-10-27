"use strict";
// Disposable proof harness only; never imported by runtime.
const name = "fk_vendor_payments_company_fy";
const table = "vendor_payments";
const dropSql = `ALTER TABLE ${table} DROP FOREIGN KEY ${name}`;
async function inspect(cx) {
  const [columns] = await cx.query("SELECT COLUMN_NAME,REFERENCED_TABLE_SCHEMA,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME,ORDINAL_POSITION FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=? ORDER BY ORDINAL_POSITION", [table,name]);
  const [rules] = await cx.query("SELECT UNIQUE_CONSTRAINT_SCHEMA,REFERENCED_TABLE_NAME,DELETE_RULE,UPDATE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=?", [table,name]);
  return { columns, rules };
}
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
async function withWrongPaymentForeignKey(cx, body) {
  const [[identity]] = await cx.query("SELECT DATABASE() AS db");
  const original = await inspect(cx);
  const rule = original.rules[0], columns = original.columns;
  if (!/^payment_proof_[a-f0-9]{32}$/.test(identity.db) || original.rules.length!==1 || columns.length!==2 ||
      columns.map(r=>r.COLUMN_NAME).join(",")!=="financial_year_id,company_id" ||
      columns.map(r=>r.REFERENCED_COLUMN_NAME).join(",")!=="id,company_id" ||
      columns.some((r,i)=>Number(r.ORDINAL_POSITION)!==i+1 || r.REFERENCED_TABLE_SCHEMA!==identity.db || r.REFERENCED_TABLE_NAME!=="financial_years") ||
      rule.UNIQUE_CONSTRAINT_SCHEMA!==identity.db || rule.REFERENCED_TABLE_NAME!=="financial_years" ||
      !["RESTRICT","NO ACTION"].includes(rule.DELETE_RULE) || !["RESTRICT","NO ACTION"].includes(rule.UPDATE_RULE)) {
    throw Error("PAYMENT_PROOF_ORIGINAL_FK_INVALID");
  }
  const add = onDelete => `ALTER TABLE ${table} ADD CONSTRAINT ${name} FOREIGN KEY(financial_year_id,company_id) REFERENCES \`${identity.db}\`.\`financial_years\`(id,company_id) ON DELETE ${onDelete} ON UPDATE ${rule.UPDATE_RULE}`;
  async function dropVerified() {
    await cx.query(dropSql);
    const absent = await inspect(cx);
    if (absent.columns.length || absent.rules.length) throw Error("PAYMENT_PROOF_FK_DROP_NOT_CONFIRMED");
  }
  try {
    await dropVerified();
    await cx.query(add("CASCADE"));
    const changed = await inspect(cx);
    const expected = {columns:original.columns,rules:[{...rule,DELETE_RULE:"CASCADE"}]};
    if (!equal(changed,expected)) throw Error("PAYMENT_PROOF_WRONG_FK_NOT_CONFIRMED");
    await body();
  } finally {
    try {
      const current = await inspect(cx);
      if (!equal(current,original)) {
        if (current.columns.length || current.rules.length) await dropVerified();
        await cx.query(add(rule.DELETE_RULE));
      }
      if (!equal(await inspect(cx),original)) throw Error("RESTORATION_MISMATCH");
    } catch (_) {
      throw Error("PAYMENT_PROOF_FK_RESTORATION_UNCERTAIN");
    }
  }
}
module.exports = { withWrongPaymentForeignKey };
