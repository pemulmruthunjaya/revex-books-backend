"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const schema = require("../services/manualJournalSchema");
function fixture() {
  const f = { exists: true, omitted: new Set(), calls: [], mutate: () => {} };
  f.query = async (sql, args = []) => {
    f.calls.push(sql); let rows;
    if (sql.startsWith("SELECT DATABASE()")) rows = [{ database: "synthetic" }];
    else if (sql.includes("information_schema.TABLES")) rows = schema.TABLES.filter(t => t !== "manual_journal_operations" || f.exists).map(TABLE_NAME => ({ TABLE_NAME, TABLE_TYPE: "BASE TABLE", ENGINE: "InnoDB", TABLE_COLLATION: "utf8mb4_bin", CREATE_OPTIONS: "" }));
    else if (sql.includes("information_schema.COLUMNS")) {
      rows = Object.entries(schema.required).flatMap(([TABLE_NAME, fields]) => Object.entries(fields).map(([COLUMN_NAME, COLUMN_TYPE]) => ({ TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, EXTRA: "", GENERATION_EXPRESSION: "" })));
      if (f.exists) rows.push(...schema.columns.map(([COLUMN_NAME, COLUMN_TYPE, COLUMN_DEFAULT, CHARACTER_SET_NAME, COLLATION_NAME, EXTRA], i) => ({ TABLE_NAME: "manual_journal_operations", COLUMN_NAME, COLUMN_TYPE, COLUMN_DEFAULT, CHARACTER_SET_NAME, COLLATION_NAME, EXTRA, GENERATION_EXPRESSION: "", IS_NULLABLE: "NO", ORDINAL_POSITION: i + 1 })));
    } else if (sql.includes("information_schema.STATISTICS")) {
      if (!args.length) rows = ["companies", "users", "journal_entries", "financial_years"].flatMap(TABLE_NAME => (TABLE_NAME === "financial_years" ? ["id", "company_id"] : ["id"]).map((COLUMN_NAME, i) => ({ TABLE_NAME, INDEX_NAME: "unique_parent", NON_UNIQUE: 0, SEQ_IN_INDEX: i + 1, COLUMN_NAME, SUB_PART: null, EXPRESSION: null, IS_VISIBLE: "YES" })));
      else rows = Object.entries(schema.indexes).flatMap(([INDEX_NAME, [NON_UNIQUE, ...names]]) => names.map((COLUMN_NAME, i) => ({ INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX: i + 1, COLUMN_NAME, SUB_PART: null, EXPRESSION: null, IS_VISIBLE: "YES", INDEX_TYPE: "BTREE" })));
    } else if (sql.includes("information_schema.KEY_COLUMN_USAGE")) rows = Object.entries(schema.fks).flatMap(([CONSTRAINT_NAME, [REFERENCED_TABLE_NAME, ...pairs]]) => pairs.map(([COLUMN_NAME, REFERENCED_COLUMN_NAME], i) => ({ CONSTRAINT_NAME, REFERENCED_TABLE_NAME, COLUMN_NAME, REFERENCED_COLUMN_NAME, ORDINAL_POSITION: i + 1, REFERENCED_TABLE_SCHEMA: "synthetic", UPDATE_RULE: "RESTRICT", DELETE_RULE: "RESTRICT" })));
    else if (sql.includes("information_schema.TABLE_CONSTRAINTS")) rows = [{ CONSTRAINT_NAME: "chk_manual_journal_request", ENFORCED: "YES", CHECK_CLAUSE: "json_valid(`canonical_request`)" }];
    else if (sql.includes("information_schema.TRIGGERS")) rows = f.exists ? schema.statements().slice(1).map(s => {
      const [, TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, ACTION_STATEMENT] = /^CREATE TRIGGER (\w+) (BEFORE|AFTER) (INSERT|UPDATE|DELETE) ON (\w+) FOR EACH ROW\s+([\s\S]+)$/.exec(s);
      return { TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, ACTION_STATEMENT };
    }).filter(r => !f.omitted.has(r.TRIGGER_NAME)) : [];
    else throw Error("Unexpected query");
    f.mutate(sql, rows); return [rows];
  };
  return f;
}
test("SHA-pinned additive plan and fresh, complete, partial schema classification", async () => {
  const f = fixture(); assert.equal((await schema.inspect(f)).classification, "ALREADY_APPLIED");
  f.omitted.add("manual_journal_detail_delete");
  assert.equal((await schema.inspect(f, { allowPartial: true })).classification, "COMPATIBLE_PARTIAL");
  await assert.rejects(schema.inspect(f), { code: "MANUAL_JOURNAL_SCHEMA_NOT_READY" });
  f.exists = false;
  assert.equal((await schema.inspect(f, { allowPartial: true })).classification, "MIGRATION_REQUIRED");
  assert.ok(f.calls.every(s => s.startsWith("SELECT")));
  assert.ok(schema.statements().every(s => /^CREATE (TABLE|TRIGGER) /.test(s)));
});
test("incompatible engine/type/default/index/FK/schema/check/trigger rejects without DDL", async () => {
  const mutations = [
    (s, r) => { if (s.includes("information_schema.TABLES")) r[0].ENGINE = "MyISAM"; },
    (s, r) => { if (s.includes("information_schema.COLUMNS")) r.find(c => c.COLUMN_NAME === "idempotency_key").COLUMN_TYPE = "varchar(36)"; },
    (s, r) => { if (s.includes("information_schema.COLUMNS")) r.find(c => c.TABLE_NAME === "manual_journal_operations").COLUMN_DEFAULT = "1"; },
    (s, r) => { if (s.includes("information_schema.STATISTICS")) r[0].EXPRESSION = "company_id + 0"; },
    (s, r) => { if (s.includes("information_schema.KEY_COLUMN_USAGE")) r[0].REFERENCED_TABLE_SCHEMA = "other"; },
    (s, r) => { if (s.includes("information_schema.TABLE_CONSTRAINTS")) r[0].ENFORCED = "NO"; },
    (s, r) => { if (s.includes("information_schema.TRIGGERS")) r[0].ACTION_STATEMENT = "BEGIN END"; },
  ];
  for (const mutate of mutations) { const f = fixture(); f.mutate = mutate; await assert.rejects(schema.inspect(f, { allowPartial: true }), { code: "MANUAL_JOURNAL_SCHEMA_NOT_READY" }); assert.ok(f.calls.every(s => s.startsWith("SELECT"))); }
});
test("connection/permission/timeouts are not disguised as schema incompatibility", async () => {
  for (const code of ["ETIMEDOUT", "ER_TABLEACCESS_DENIED_ERROR", "ECONNRESET"]) {
    await assert.rejects(schema.inspect({ query: async () => { throw Object.assign(Error(code), { code }); } }), { code });
  }
});
test("trigger formatting normalization never strips literal content", () => {
  assert.equal(schema.norm("`x` = 'manual'"), schema.norm("x='manual'"));
  assert.notEqual(schema.norm("x='man`ual'"), schema.norm("x='manual'"));
  assert.notEqual(schema.norm("x='man  ual'"), schema.norm("x='man ual'"));
});
module.exports = { fixture };
