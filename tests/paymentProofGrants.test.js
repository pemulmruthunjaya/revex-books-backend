"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { assertPaymentProofGrants, PRIVILEGES } = require("./helpers/paymentProofGrants");
const db = "payment_proof_" + "a".repeat(32), user = "payment_test_" + "a".repeat(16);
const actor = " TO `" + user + "`@`%`";
function rows(mode) {
  let scope = db.replace(/_/g, "\\_");
  if (mode === "batch") scope = scope.replace(/\\/g, "\\\\");
  return ["GRANT USAGE ON *.*" + actor, "GRANT " + PRIVILEGES.join(", ") + " ON `" + scope + "`.*" + actor];
}
for (const mode of ["raw", "batch"]) {
  test("exact " + mode + " grant rendering", () => assert.doesNotThrow(() => assertPaymentProofGrants(rows(mode), db, user, mode)));
  test(mode + " rejects excessive, wrong-scope and ambiguous grants", () => {
    const good = rows(mode);
    for (const bad of [
      [good[0], good[1] + " WITH GRANT OPTION"],
      [good[0], good[1].replace("ALTER,", "SUPER,")],
      [good[0], good[1].replace("ALTER,", "FILE,")],
      [good[0], good[1].replace("ALTER,", "PROCESS,")],
      [good[0], good[1].replace("a".repeat(32), "b".repeat(32))],
      [...good, good[1]], [good[1]],
      [good[0].replace("USAGE", "SELECT"), good[1]],
      rows(mode === "raw" ? "batch" : "raw")
    ]) assert.throws(() => assertPaymentProofGrants(bad, db, user, mode), { message: "PAYMENT_PROOF_GRANTS_INVALID" });
  });
}
