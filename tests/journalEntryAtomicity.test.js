"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), vm = require("node:vm"), fs = require("node:fs"), path = require("node:path");
function controller(create) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../controllers/journalEntryController.js"), "utf8"), {
    module, exports: module.exports, require(name) {
      if (name === "../services/manualJournalService") return { createManualJournal: create };
      if (name === "../services/financialYearService" || name === "../db/connection") return {};
      throw Error("Unexpected dependency");
    },
  });
  return module.exports;
}
const response = () => ({ locals: {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; } });
test("manual journal controller uses the transactional service and caller key", async () => {
  const request = { user: { company_id: 9, user_id: 19 }, body: {}, headers: { "idempotency-key": "caller-key" } };
  let calls = 0;
  const c = controller(async (body, user, key) => { calls++; assert.equal(body, request.body); assert.equal(user, request.user); assert.equal(key, "caller-key"); return { journal_id: 1, duplicate: false }; });
  const res = response(); await c.createJournalEntry(request, res);
  assert.equal(res.code, 201); assert.equal(calls, 1); assert.equal(res.locals.manualJournalReplay, false);
});
test("validated replay suppresses a repeated HTTP audit and returns the original result", async () => {
  const c = controller(async () => ({ journal_id: 1, duplicate: true })), res = response();
  await c.createJournalEntry({ body: {}, user: {} }, res);
  assert.equal(res.code, 200); assert.equal(res.body.journal_id, 1); assert.equal(res.locals.manualJournalReplay, true);
});
test("service rollback failures are sanitized; stable conflict remains 409", async () => {
  for (const error of [Error("raw SQL payload"), Object.assign(Error("conflict"), { code: "MANUAL_JOURNAL_IDEMPOTENCY_CONFLICT", status: 409 })]) {
    const c = controller(async () => { throw error; }), res = response();
    await c.createJournalEntry({ body: {}, user: {} }, res);
    assert.equal(res.code, error.status || 500); assert.equal(res.body.code, error.code || "MANUAL_JOURNAL_FAILED");
    assert.doesNotMatch(JSON.stringify(res.body), /raw SQL/);
  }
});
test("audit middleware records original creation but not a validated replay", async () => {
  const module = { exports: {} }; let audits = 0;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../middleware/auditLogMiddleware.js"), "utf8"), { module, exports: module.exports, require: () => ({ recordAuditLog: async () => { audits++; } }) });
  for (const replay of [false, true]) {
    let finish;
    module.exports({ method: "POST", originalUrl: "/api/journal-entries" }, { statusCode: replay ? 200 : 201, locals: { manualJournalReplay: replay }, on: (_, fn) => { finish = fn; } }, () => {});
    finish();
  }
  assert.equal(audits, 1);
});
