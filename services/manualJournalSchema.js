"use strict";
// Read-only contract. The SQL is read for verification, never executed here.
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const SQL_SHA256 = "3d15bbe0c66cfc3385cdb2f63eb01e1c709fdcde55ace1075f0361e90bf6a604";
const TABLE = "manual_journal_operations";
const TABLES = Object.freeze(["accounts", "companies", "financial_years", "internal_member_invitations", "journal_entries", "journal_entry_details", TABLE, "user_company_memberships", "users"]);
const fail = () => { throw Object.assign(new Error("MANUAL_JOURNAL_SCHEMA_NOT_READY"), { code: "MANUAL_JOURNAL_SCHEMA_NOT_READY", status: 503 }); };
function statements() {
  const sql = fs.readFileSync(path.join(__dirname, "../db/migrations/2026-11-21-manual-journal-idempotency.sql"), "utf8").replace(/\r\n/g, "\n");
  if (crypto.createHash("sha256").update(sql).digest("hex") !== SQL_SHA256) fail();
  return sql.split("-- @statement").slice(1).map(s => s.trim().replace(/;$/, ""));
}
function norm(value) {
  const s = String(value), literals = [];
  if (s.includes("@__MJ_LITERAL_")) fail();
  const masked = s.replace(/'(?:''|\\.|[^'\\])*'/g, literal => { literals.push(literal); return `@__MJ_LITERAL_${literals.length - 1}__`; });
  return masked.replace(/`/g, "").replace(/\s+/g, " ").replace(/\s*([(),=<>;])\s*/g, "$1").trim().replace(/@__MJ_LITERAL_(\d+)__/g, (_, index) => literals[Number(index)]);
}
const required = {
  companies: { id: "int", status: "enum('active','inactive')" },
  users: { id: "int", company_id: "int", role: "enum('owner','admin','staff')", access_role: "varchar(30)", permissions: "longtext", is_active: "tinyint(1)", must_change_password: "tinyint(1)", activation_required: "tinyint(1)" },
  user_company_memberships: { company_id: "int", user_id: "int", is_active: "tinyint(1)" },
  internal_member_invitations: { id: "bigint unsigned", target_user_id: "int" },
  financial_years: { id: "bigint unsigned", company_id: "int", code: "varchar(40)", name: "varchar(120)", start_date: "date", end_date: "date", status: "enum('DRAFT','OPEN','RECONCILIATION','CLOSING','CLOSED','LOCKED')", is_default: "tinyint(1)", source: "varchar(40)", created_by: "int", created_at: "timestamp", updated_at: "timestamp" },
  accounts: { id: "int", company_id: "int", account_type: "enum('ASSET','LIABILITY','INCOME','EXPENSE','EQUITY')", status: "tinyint(1)" },
  journal_entries: { id: "int", company_id: "int", financial_year_id: "bigint unsigned", created_by: "int", journal_no: "varchar(50)", journal_date: "date", narration: "text", total_debit: "decimal(15,2)", total_credit: "decimal(15,2)", status: "tinyint(1)", source_type: "varchar(50)", source_id: "bigint" },
  journal_entry_details: { id: "int", journal_entry_id: "int", account_id: "int", debit: "decimal(15,2)", credit: "decimal(15,2)", description: "text" },
};
const columns = [
  ["company_id", "int", null, null, null, ""],
  ["idempotency_key", "char(36)", null, "ascii", "ascii_bin", ""],
  ["request_fingerprint", "char(64)", null, "ascii", "ascii_bin", ""],
  ["canonical_request", "longtext", null, "utf8mb4", "utf8mb4_bin", ""],
  ["journal_entry_id", "int", null, null, null, ""],
  ["actor_id", "int", null, null, null, ""],
  ["financial_year_id", "bigint unsigned", null, null, null, ""],
  ["created_at", "datetime(6)", "CURRENT_TIMESTAMP(6)", null, null, "DEFAULT_GENERATED"],
];
const indexes = { PRIMARY: [0, "company_id", "idempotency_key"], uq_manual_journal_result: [0, "journal_entry_id"], idx_manual_journal_actor: [1, "actor_id"], idx_manual_journal_fy: [1, "financial_year_id", "company_id"] };
const fks = {
  fk_manual_journal_company: ["companies", ["company_id", "id"]],
  fk_manual_journal_result: ["journal_entries", ["journal_entry_id", "id"]],
  fk_manual_journal_actor: ["users", ["actor_id", "id"]],
  fk_manual_journal_fy: ["financial_years", ["financial_year_id", "id"], ["company_id", "company_id"]],
};
const read = async (cx, sql, args = []) => (await cx.query(sql, args))[0];
async function inspect(cx, { allowPartial = false } = {}) {
  const plan = statements();
  const [{ database }] = await read(cx, "SELECT DATABASE() AS `database`");
  if (!database) fail();
  const tables = await read(cx, `SELECT TABLE_NAME,TABLE_TYPE,ENGINE,TABLE_COLLATION,CREATE_OPTIONS FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${TABLES.map(() => "?").join(",")})`, TABLES);
  for (const name of TABLES) {
    const t = tables.filter(t => t.TABLE_NAME === name);
    if (name === TABLE && !t.length && allowPartial) continue;
    if (t.length !== 1 || t[0].TABLE_TYPE !== "BASE TABLE" || t[0].ENGINE !== "InnoDB") fail();
    if (name === TABLE && (t[0].TABLE_COLLATION !== "utf8mb4_bin" || t[0].CREATE_OPTIONS)) fail();
  }
  const all = await read(cx, `SELECT TABLE_NAME,COLUMN_NAME,ORDINAL_POSITION,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,CHARACTER_SET_NAME,COLLATION_NAME,EXTRA,GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${TABLES.map(() => "?").join(",")}) ORDER BY TABLE_NAME,ORDINAL_POSITION`, TABLES);
  for (const [table, fields] of Object.entries(required)) for (const [name, type] of Object.entries(fields)) {
    const c = all.filter(c => c.TABLE_NAME === table && c.COLUMN_NAME === name);
    if (c.length !== 1 || c[0].COLUMN_TYPE !== type || c[0].GENERATION_EXPRESSION || /(?:VIRTUAL|STORED) GENERATED/.test(c[0].EXTRA)) fail();
  }
  const parentIndexes = await read(cx, "SELECT TABLE_NAME,INDEX_NAME,NON_UNIQUE,SEQ_IN_INDEX,COLUMN_NAME,SUB_PART,EXPRESSION,IS_VISIBLE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('companies','users','financial_years','journal_entries') ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX");
  for (const [table, expected] of [["companies", ["id"]], ["users", ["id"]], ["journal_entries", ["id"]], ["financial_years", ["id", "company_id"]]]) {
    const groups = new Map();
    for (const row of parentIndexes.filter(r => r.TABLE_NAME === table)) { if (!groups.has(row.INDEX_NAME)) groups.set(row.INDEX_NAME, []); groups.get(row.INDEX_NAME).push(row); }
    if (![...groups.values()].some(rows => rows.length === expected.length && rows.every((r, i) => Number(r.NON_UNIQUE) === 0 && Number(r.SEQ_IN_INDEX) === i + 1 && r.COLUMN_NAME === expected[i] && r.SUB_PART === null && r.EXPRESSION === null && r.IS_VISIBLE === "YES"))) fail();
  }
  const exists = tables.some(t => t.TABLE_NAME === TABLE);
  if (exists) {
    const actual = all.filter(c => c.TABLE_NAME === TABLE);
    if (actual.length !== columns.length) fail();
    columns.forEach(([name, type, def, charset, collation, extra], i) => {
      const c = actual[i];
      if (c.COLUMN_NAME !== name || c.COLUMN_TYPE !== type || c.IS_NULLABLE !== "NO" || c.COLUMN_DEFAULT !== def || c.CHARACTER_SET_NAME !== charset || c.COLLATION_NAME !== collation || c.EXTRA !== extra || c.GENERATION_EXPRESSION) fail();
    });
    const ix = await read(cx, "SELECT INDEX_NAME,NON_UNIQUE,SEQ_IN_INDEX,COLUMN_NAME,SUB_PART,EXPRESSION,IS_VISIBLE,INDEX_TYPE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX", [TABLE]);
    if (ix.length !== 6 || Object.keys(indexes).length !== new Set(ix.map(i => i.INDEX_NAME)).size) fail();
    for (const [name, [unique, ...names]] of Object.entries(indexes)) {
      const actual = ix.filter(i => i.INDEX_NAME === name);
      if (actual.length !== names.length || actual.some((i, n) => Number(i.NON_UNIQUE) !== unique || Number(i.SEQ_IN_INDEX) !== n + 1 || i.COLUMN_NAME !== names[n] || i.SUB_PART !== null || i.EXPRESSION !== null || i.IS_VISIBLE !== "YES" || i.INDEX_TYPE !== "BTREE")) fail();
    }
    const fk = await read(cx, "SELECT k.CONSTRAINT_NAME,k.COLUMN_NAME,k.ORDINAL_POSITION,k.REFERENCED_TABLE_SCHEMA,k.REFERENCED_TABLE_NAME,k.REFERENCED_COLUMN_NAME,r.UPDATE_RULE,r.DELETE_RULE FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME AND r.TABLE_NAME=k.TABLE_NAME WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.CONSTRAINT_NAME,k.ORDINAL_POSITION", [TABLE]);
    if (fk.length !== 5) fail();
    for (const [name, [table, ...pairs]] of Object.entries(fks)) {
      const rows = fk.filter(f => f.CONSTRAINT_NAME === name);
      if (rows.length !== pairs.length || rows.some((f, i) => f.REFERENCED_TABLE_SCHEMA !== database || f.REFERENCED_TABLE_NAME !== table || f.COLUMN_NAME !== pairs[i][0] || f.REFERENCED_COLUMN_NAME !== pairs[i][1] || !["RESTRICT", "NO ACTION"].includes(f.UPDATE_RULE) || !["RESTRICT", "NO ACTION"].includes(f.DELETE_RULE))) fail();
    }
    const checks = await read(cx, "SELECT t.CONSTRAINT_NAME,t.ENFORCED,c.CHECK_CLAUSE FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA=t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME=t.CONSTRAINT_NAME WHERE t.TABLE_SCHEMA=DATABASE() AND t.TABLE_NAME=? AND t.CONSTRAINT_TYPE='CHECK'", [TABLE]);
    if (checks.length !== 1 || checks[0].CONSTRAINT_NAME !== "chk_manual_journal_request" || checks[0].ENFORCED !== "YES" || !["json_valid(canonical_request)", "(json_valid(canonical_request))"].includes(norm(checks[0].CHECK_CLAUSE))) fail();
  }
  const names = plan.slice(1).map(s => /^CREATE TRIGGER (\w+)/.exec(s)[1]);
  const triggers = await read(cx, `SELECT TRIGGER_NAME,ACTION_TIMING,EVENT_MANIPULATION,EVENT_OBJECT_TABLE,ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND (EVENT_OBJECT_TABLE=? OR TRIGGER_NAME IN (${names.map(() => "?").join(",")}))`, [TABLE, ...names]);
  if (triggers.some(t => !names.includes(t.TRIGGER_NAME))) fail();
  const missing = [];
  for (const sql of plan.slice(1)) {
    const [, name, timing, event, table, body] = /^CREATE TRIGGER (\w+) (BEFORE|AFTER) (INSERT|UPDATE|DELETE) ON (\w+) FOR EACH ROW\s+([\s\S]+)$/.exec(sql);
    const actual = triggers.filter(t => t.TRIGGER_NAME === name);
    if (!actual.length) { missing.push(name); continue; }
    if (actual.length !== 1 || !exists || actual[0].ACTION_TIMING !== timing || actual[0].EVENT_MANIPULATION !== event || actual[0].EVENT_OBJECT_TABLE !== table || norm(actual[0].ACTION_STATEMENT) !== norm(body)) fail();
  }
  if (!allowPartial && (!exists || missing.length)) fail();
  return { classification: !exists ? "MIGRATION_REQUIRED" : missing.length ? "COMPATIBLE_PARTIAL" : "ALREADY_APPLIED", exists, missing };
}
module.exports = { SQL_SHA256, TABLES, statements, inspect, norm, required, columns, indexes, fks };
