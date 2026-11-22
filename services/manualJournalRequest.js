"use strict";
const { createHash } = require("node:crypto");
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const id = value => {
  const s = String(value ?? "");
  if (!/^[1-9][0-9]*$/.test(s) || BigInt(s) > 2147483647n) fail("MANUAL_JOURNAL_ID_INVALID");
  return s;
};
function amount(value) {
  const s = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  if (typeof s !== "string" || !/^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$/.test(s)) fail("MANUAL_JOURNAL_AMOUNT_INVALID");
  const [whole, fraction = ""] = s.split(".");
  const n = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (n > 999999999999999n) fail("MANUAL_JOURNAL_AMOUNT_INVALID");
  return n;
}
const money = n => `${n / 100n}.${String(n % 100n).padStart(2, "0")}`;
function text(value, limit) {
  if (value == null) return "";
  if (typeof value !== "string") fail("MANUAL_JOURNAL_TEXT_INVALID");
  const result = value.replace(/\r\n?/g, "\n").normalize("NFC").trim();
  if (Buffer.byteLength(result, "utf8") > limit || /\u0000/.test(result)) fail("MANUAL_JOURNAL_TEXT_INVALID");
  return result;
}
function key(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) fail("MANUAL_JOURNAL_IDEMPOTENCY_KEY_REQUIRED");
  return value.toLowerCase();
}
function normalize(body, user, headerKey) {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("MANUAL_JOURNAL_REQUEST_INVALID");
  if (Object.hasOwn(body, "financial_year_id")) fail("CLIENT_FINANCIAL_YEAR_NOT_ALLOWED");
  if (Object.keys(body).some(k => !["idempotency_key", "journal_date", "narration", "reference", "entries"].includes(k))) fail("MANUAL_JOURNAL_REQUEST_INVALID");
  const requestKey = key(headerKey ?? body.idempotency_key);
  if (headerKey !== undefined && body.idempotency_key !== undefined && key(body.idempotency_key) !== requestKey) fail("MANUAL_JOURNAL_IDEMPOTENCY_KEY_CONFLICT");
  const date = body.journal_date;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < "1000-01-01" || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) fail("MANUAL_JOURNAL_DATE_INVALID");
  if (!Array.isArray(body.entries) || body.entries.length < 2 || body.entries.length > 500) fail("MANUAL_JOURNAL_LINES_INVALID");
  let debit = 0n, credit = 0n;
  const entries = body.entries.map(line => {
    if (!line || typeof line !== "object" || Array.isArray(line) || Object.keys(line).some(k => !["account_id", "debit", "credit", "description"].includes(k))) fail("MANUAL_JOURNAL_LINES_INVALID");
    const dr = amount(line.debit ?? "0"), cr = amount(line.credit ?? "0");
    if ((dr === 0n) === (cr === 0n)) fail("MANUAL_JOURNAL_LINES_INVALID");
    debit += dr; credit += cr;
    return { account_id: id(line.account_id), debit: money(dr), credit: money(cr), description: text(line.description, 4000) };
  });
  if (debit !== credit || debit > 999999999999999n) fail("MANUAL_JOURNAL_UNBALANCED");
  return { key: requestKey, request: { version: 1, company_id: id(user?.company_id), actor_id: id(user?.user_id ?? user?.id), journal_date: date, narration: text(body.narration, 16000), reference: text(body.reference, 4000), entries }, total: money(debit) };
}
function fingerprint(request, financialYearId) {
  const canonical = JSON.stringify({ ...request, financial_year_id: String(financialYearId) });
  return { canonical, sha256: createHash("sha256").update(canonical, "utf8").digest("hex") };
}
module.exports = { normalize, fingerprint, amount, money, fail };
