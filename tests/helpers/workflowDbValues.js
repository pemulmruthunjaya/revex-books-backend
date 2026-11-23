"use strict";
const assert = require("node:assert/strict");
const math = require("../../services/inventoryValuationMath");
function integer(value, positive = false) {
  if (typeof value === "number") assert.ok(Number.isSafeInteger(value) && !Object.is(value, -0), "Unsafe database integer");
  else assert.ok(typeof value === "string" || typeof value === "bigint", "Invalid database integer type");
  const text = String(value);
  assert.match(text, /^(0|[1-9]\d*)$/, "Invalid database integer");
  const result = BigInt(text);
  assert.ok(result <= 18446744073709551615n && (!positive || result > 0n), "Database integer range");
  return result.toString();
}
const id = value => integer(value, true);
const count = value => integer(value);
function money(value) {
  if (typeof value === "number") assert.ok(Number.isSafeInteger(value) && !Object.is(value, -0), "Inexact database money");
  return math.moneyDecimal(math.money(value));
}
function quantity(value) {
  if (typeof value === "number") assert.ok(Number.isSafeInteger(value) && !Object.is(value, -0), "Inexact database quantity");
  assert.ok(typeof value === "string" || typeof value === "number");
  return math.decimal(math.quantity(String(value)));
}
function boolean(value) {
  assert.ok([true, false, 0, 1, "0", "1"].includes(value) && !Object.is(value, -0), "Invalid database boolean");
  return value === true || value === 1 || value === "1";
}
function timestamp(value) {
  assert.equal(typeof value, "string");
  const match = /^(\d{4}-\d{2}-\d{2}) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?$/.exec(value);
  assert.ok(match, "Invalid database timestamp");
  math.date(match[1]);
  return `${match[1]} ${match[2]}:${match[3]}:${match[4]}.${(match[5] || "").padEnd(6, "0")}`;
}
module.exports = { id, count, money, quantity, boolean, timestamp };
