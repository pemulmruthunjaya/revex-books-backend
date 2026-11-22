"use strict";
// Import-inert. The caller owns an idle, dedicated physical connection.
const schema = require("../../services/manualJournalSchema");
const { pin, identity } = require("../../utils/pinnedMysqlConnection");
const CONFIRMATION = "APPLY_MANUAL_JOURNAL_IDEMPOTENCY_V1";
async function migrate(connection, options = {}) {
  if (options.confirmation !== CONFIRMATION || options.transactionOwnership !== "EXCLUSIVE_IDLE_CONNECTION") throw Object.assign(new Error("MANUAL_JOURNAL_MIGRATION_AUTHORIZATION_REQUIRED"), { code: "MANUAL_JOURNAL_MIGRATION_AUTHORIZATION_REQUIRED" });
  const cx = pin(connection);
  await identity(cx, options.identity);
  await schema.inspect(cx, { allowPartial: true });
  let locked = false, stage = "LOCK", warningCodes = [];
  try {
    const [[lock]] = await cx.query("SELECT GET_LOCK('manual_journal_idempotency_migration_v1',0) acquired");
    if (Number(lock.acquired) !== 1) throw Error("MIGRATION_BUSY");
    locked = true;
    stage = "PREFLIGHT";
    const before = await schema.inspect(cx, { allowPartial: true });
    for (const [index, sql] of schema.statements().entries()) {
      if (index === 0 ? before.exists : !before.missing.includes(/^CREATE TRIGGER (\w+)/.exec(sql)[1])) continue;
      stage = `STATEMENT_${index + 1}`;
      const [result, warnings] = await cx.queryWithWarnings(sql);
      warningCodes = warnings;
      if (result.warningStatus !== 0) throw Error("DDL_WARNING");
    }
    stage = "POSTFLIGHT";
    const after = await schema.inspect(cx);
    return { before: before.classification, after: after.classification, sha256: schema.SQL_SHA256 };
  } catch (error) {
    throw Object.assign(new Error("MANUAL_JOURNAL_MIGRATION_STOPPED"), { code: "MANUAL_JOURNAL_MIGRATION_STOPPED", stage, mysqlCode: Number.isInteger(error.errno) ? error.errno : null, warningCodes });
  } finally {
    if (locked) await cx.cleanup("SELECT RELEASE_LOCK('manual_journal_idempotency_migration_v1')");
  }
}
module.exports = { CONFIRMATION, SQL_SHA256: schema.SQL_SHA256, inspect: schema.inspect, migrate };
