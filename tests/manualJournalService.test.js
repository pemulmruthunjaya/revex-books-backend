"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), vm = require("node:vm"), fs = require("node:fs"), path = require("node:path");
function fixture() {
  const state = { headers: [], lines: [], operations: [] }, calls = [];
  const controls = { failAt: 0, failReservation: false, schemaRace: false, yearStatus: "OPEN", accountCompany: 9, accountStatus: 1, authorized: true };
  let tail = Promise.resolve(), schemaCalls = 0;
  const db = { async getConnection() {
    let work, unlock, company, writes = 0;
    const cx = {
      release() {}, destroy() {},
      async query(sql, args = []) {
        calls.push(sql);
        if (sql === "DO 0") return [{ serverStatus: 2 }];
        if (sql === "START TRANSACTION" || sql.includes("LIMIT 0")) return [{}];
        if (sql === "COMMIT") { Object.assign(state, work); unlock?.(); unlock = null; return [{}]; }
        if (sql === "ROLLBACK") { unlock?.(); unlock = null; return [{}]; }
        if (sql.includes("FROM companies")) {
          if (controls.failReservation) throw Object.assign(Error("INJECTED"), { code: "INJECTED" });
          const previous = tail; tail = new Promise(resolve => { unlock = resolve; }); await previous;
          company = args[0]; work = structuredClone(state); return [[{ id: args[0], status: "active" }]];
        }
        if (sql.includes("FROM users")) return [[{ id: args[0], company_id: company, role: "owner", is_active: controls.authorized ? 1 : 0, activation_required: 0, must_change_password: 0 }]];
        if (sql.includes("FROM user_company_memberships")) return [[{ is_active: 1 }]];
        if (sql.includes("FROM internal_member_invitations")) return [[]];
        if (sql.includes("FROM financial_years")) return [[{ id: 15, company_id: args[0], status: controls.yearStatus }]];
        if (sql.includes("FROM manual_journal_operations")) return [work.operations.filter(o => o.company_id === args[0] && o.idempotency_key === args[1])];
        if (sql.includes("FROM accounts")) return [[{ id: args[0], company_id: controls.accountCompany, status: controls.accountStatus, account_type: "ASSET" }]];
        if (sql.startsWith("INSERT")) {
          writes++; if (controls.failAt === writes) throw Object.assign(Error("INJECTED"), { code: "INJECTED" });
          if (sql.includes("INTO journal_entries")) {
            const [journal_no, journal_date, narration, total_debit, total_credit, created_by, company_id, financial_year_id] = args;
            const id = work.headers.length + 1;
            work.headers.push({ id, journal_no, journal_date, narration, total_debit, total_credit, created_by, company_id, financial_year_id, status: 1, source_type: "manual", source_id: null });
            return [{ insertId: id }];
          }
          if (sql.includes("INTO journal_entry_details")) { const [journal_entry_id, account_id, debit, credit, description] = args; work.lines.push({ journal_entry_id, account_id, debit, credit, description }); return [{ insertId: work.lines.length }]; }
          if (sql.includes("INTO manual_journal_operations")) { const [company_id, idempotency_key, request_fingerprint, canonical_request, journal_entry_id, actor_id, financial_year_id] = args; work.operations.push({ company_id, idempotency_key, request_fingerprint, canonical_request, journal_entry_id, actor_id, financial_year_id }); return [{}]; }
        }
        if (sql.includes("FROM journal_entries")) return [work.headers.filter(h => h.id === args[0])];
        if (sql.includes("FROM journal_entry_details")) return [work.lines.filter(l => l.journal_entry_id === args[0]).map(({ journal_entry_id, ...l }) => ({ ...l, company_id: controls.accountCompany }))];
        throw Error(`Unexpected test query: ${sql}`);
      },
    };
    return cx;
  } };
  const module = { exports: {} };
  const requireMock = name => {
    if (name === "../db/connection") return db;
    if (name === "../utils/manualJournalConnection") return { pin: c => c };
    if (name === "./manualJournalSchema") return { TABLES: ["accounts", "companies", "journal_entries"], async inspect() { schemaCalls++; if (controls.schemaRace && schemaCalls === 2) throw Object.assign(Error("schema"), { code: "MANUAL_JOURNAL_SCHEMA_NOT_READY" }); } };
    if (name === "./financialYearService") return { async requireFinancialYearForPosting() { if (controls.yearStatus !== "OPEN") throw Object.assign(Error("closed"), { code: "FINANCIAL_YEAR_NOT_OPEN" }); return { id: 15 }; } };
    if (name === "./userAccessService") return { parsePermissions: () => ({ accounting: { create: false } }) };
    return require(path.join(__dirname, "../services", name));
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../services/manualJournalService.js"), "utf8"), { require: requireMock, module, exports: module.exports });
  return { state, calls, controls, create: module.exports.createManualJournal };
}
const user = { company_id: 9, user_id: 19 };
const request = () => ({ idempotency_key: "11111111-1111-4111-8111-111111111111", journal_date: "2026-10-17", narration: "Capital", entries: [{ account_id: 1, debit: "2000", credit: "0" }, { account_id: 2, debit: "0", credit: "2000" }] });
test("identical sequential and concurrent requests produce one immutable journal", async () => {
  const f = fixture();
  const results = await Promise.all([f.create(request(), user), f.create(request(), user)]);
  assert.deepEqual(results.map(r => r.duplicate), [false, true]);
  const snapshot = JSON.stringify(f.state), writes = f.calls.filter(s => s.startsWith("INSERT")).length;
  assert.equal((await f.create(request(), user)).duplicate, true);
  assert.equal(JSON.stringify(f.state), snapshot);
  assert.equal(f.calls.filter(s => s.startsWith("INSERT")).length, writes);
  assert.equal(f.state.headers.length, 1); assert.equal(f.state.lines.length, 2); assert.equal(f.state.operations.length, 1);
});
test("changed dates, descriptions, ordered lines, accounts and amounts conflict", async () => {
  for (const change of [b => b.journal_date = "2026-10-18", b => b.narration += "!", b => b.entries.reverse(), b => b.entries[0].account_id = 3, b => { b.entries[0].debit = "1"; b.entries[1].credit = "1"; }]) {
    const f = fixture(); await f.create(request(), user); const before = JSON.stringify(f.state); const b = request(); change(b);
    await assert.rejects(f.create(b, user), { code: "MANUAL_JOURNAL_IDEMPOTENCY_CONFLICT" }); assert.equal(JSON.stringify(f.state), before);
  }
});
test("concurrent conflicting requests produce exactly one success", async () => {
  const f = fixture(), b = request(); b.narration = "Changed";
  const result = await Promise.allSettled([f.create(request(), user), f.create(b, user)]);
  assert.equal(result.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(result.find(r => r.status === "rejected").reason.code, "MANUAL_JOURNAL_IDEMPOTENCY_CONFLICT");
  assert.equal(f.state.headers.length, 1);
});
test("each posting-stage failure rolls back all rows and allows a fresh retry", async () => {
  for (const stage of [1, 2, 3, 4]) {
    const f = fixture(); f.controls.failAt = stage;
    await assert.rejects(f.create(request(), user), { code: "INJECTED" });
    assert.equal(JSON.stringify(f.state), '{"headers":[],"lines":[],"operations":[]}');
    f.controls.failAt = 0; assert.equal((await f.create(request(), user)).duplicate, false);
  }
});
test("schema race, authorization, closed period and invalid account reject before writes", async () => {
  for (const [field, value] of [["failReservation", true], ["schemaRace", true], ["authorized", false], ["yearStatus", "CLOSED"], ["accountCompany", 10], ["accountStatus", 0]]) {
    const f = fixture(); f.controls[field] = value;
    await assert.rejects(f.create(request(), user));
    assert.equal(f.calls.filter(s => s.startsWith("INSERT")).length, 0);
    assert.equal(f.state.operations.length, 0);
  }
});
test("tenant-scoped keys are independent", async () => {
  const f = fixture(); await f.create(request(), user);
  f.controls.accountCompany = 10;
  assert.equal((await f.create(request(), { company_id: 10, user_id: 20 })).duplicate, false);
  assert.equal(f.state.operations.length, 2);
  assert.notEqual(f.state.headers[0].journal_no, f.state.headers[1].journal_no);
});
