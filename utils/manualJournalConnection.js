"use strict";
// Runtime lease, not a pool/forwarding executor. Pin both socket and query methods.
function pin(connection) {
  const { PromiseConnection } = require("mysql2/promise"), { Connection, PoolConnection } = require("mysql2");
  const core = connection?.connection, stream = core?.stream, thread = core?.threadId;
  const query = connection?.query, rawQuery = core?.query;
  const fail = () => { if (stream && typeof stream.destroy === "function") stream.destroy(); throw Object.assign(new Error("MANUAL_JOURNAL_CONNECTION_CHANGED"), { code: "MANUAL_JOURNAL_CONNECTION_CHANGED" }); };
  if (!(connection instanceof PromiseConnection) || typeof connection.getConnection === "function" || !(core instanceof Connection || core instanceof PoolConnection) || !stream || !Number.isSafeInteger(thread) || thread <= 0) fail();
  let database;
  function unchanged() { if (connection.connection !== core || connection.query !== query || core.query !== rawQuery || core.stream !== stream || core.threadId !== thread || stream.destroyed) fail(); }
  async function verify() {
    unchanged();
    const [[row]] = await query.call(connection, "SELECT CAST(CONNECTION_ID() AS CHAR) connection_id,DATABASE() db");
    unchanged();
    if (!row || String(row.connection_id) !== String(thread) || !row.db || (database && row.db !== database)) fail();
    database = row.db;
  }
  return {
    async query(sql, args) { await verify(); const result = await query.call(connection, sql, args); unchanged(); return result; },
    destroy() { core.destroy(); },
  };
}
module.exports = { pin };
