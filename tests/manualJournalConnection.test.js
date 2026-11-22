"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
function fixture() {
  class Core { destroy() { this.stream.destroyed = true; } }
  class PoolCore extends Core {}
  class PromiseConnection {}
  const core = new Core(); core.stream = { destroyed: false, destroy() { this.destroyed = true; } }; core.threadId = 7; core.query = () => {};
  const connection = new PromiseConnection(); connection.connection = core;
  let identity = "7", database = "synthetic", calls = 0;
  connection.query = async sql => { calls++; return sql.startsWith("SELECT CAST(CONNECTION_ID()") ? [[{ connection_id: identity, db: database }]] : [[{ value: 1 }]]; };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../utils/manualJournalConnection.js"), "utf8"), { module, exports: module.exports, require(name) { return name === "mysql2/promise" ? { PromiseConnection } : { Connection: Core, PoolConnection: PoolCore }; } });
  return { connection, core, pin: module.exports.pin, changeIdentity() { identity = "8"; }, changeDatabase() { database = "other"; }, calls: () => calls };
}
test("runtime pin rejects pools and forwarding executors", () => {
  const f = fixture();
  assert.throws(() => f.pin({ query() {}, getConnection() {} }), { code: "MANUAL_JOURNAL_CONNECTION_CHANGED" });
});
test("runtime pin checks connection, socket, thread, database and query identity before posting", async () => {
  for (const mutate of [f => f.changeIdentity(), f => f.changeDatabase(), f => f.core.threadId++, f => f.core.stream = {}, f => f.connection.query = async () => [[]], f => f.core.query = () => {}]) {
    const f = fixture(), pinned = f.pin(f.connection); await pinned.query("SELECT 1"); mutate(f);
    await assert.rejects(pinned.query("INSERT synthetic"), { code: "MANUAL_JOURNAL_CONNECTION_CHANGED" });
  }
});
