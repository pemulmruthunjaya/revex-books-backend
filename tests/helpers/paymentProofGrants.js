"use strict";
// Test harness only. Compare canonical renderings, never broadly unescape scopes.
const PRIVILEGES = Object.freeze(["ALTER", "ALTER ROUTINE", "CREATE", "CREATE ROUTINE", "DELETE", "DROP", "EXECUTE", "INDEX", "INSERT", "LOCK TABLES", "REFERENCES", "SELECT", "TRIGGER", "UPDATE"]);
function assertPaymentProofGrants(rows, database, user, rendering = "raw") {
  const fail = () => { throw Error("PAYMENT_PROOF_GRANTS_INVALID"); };
  if (!/^payment_proof_[a-f0-9]{32}$/.test(database) || !/^payment_test_[a-f0-9]{16}$/.test(user) || !["raw", "batch"].includes(rendering)) fail();
  let scope = database.replace(/_/g, "\\_");
  if (rendering === "batch") scope = scope.replace(/\\/g, "\\\\");
  const actor = " TO `" + user + "`@`%`";
  let usage = 0, scoped = 0;
  for (const row of rows) {
    if (row === "GRANT USAGE ON *.*" + actor) { usage++; continue; }
    const suffix = " ON `" + scope + "`.*" + actor;
    if (!row.startsWith("GRANT ") || !row.endsWith(suffix)) fail();
    const actual = row.slice(6, -suffix.length).split(", ").sort();
    if (JSON.stringify(actual) !== JSON.stringify([...PRIVILEGES].sort())) fail();
    scoped++;
  }
  if (usage !== 1 || scoped !== 1) fail();
}
module.exports = { assertPaymentProofGrants, PRIVILEGES };
