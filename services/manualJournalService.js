"use strict";
const db = require("../db/connection");
const schema = require("./manualJournalSchema");
const { pin } = require("../utils/manualJournalConnection");
const { normalize, fingerprint, fail } = require("./manualJournalRequest");
const { parsePermissions } = require("./userAccessService");
const { requireFinancialYearForPosting } = require("./financialYearService");
const read = async (cx, sql, args = []) => (await cx.query(sql, args))[0];
async function authorize(cx, request) {
  const companies = await read(cx, "SELECT id,status FROM companies WHERE id=? FOR UPDATE", [request.company_id]);
  if (companies.length !== 1 || companies[0].status !== "active") fail("MANUAL_JOURNAL_FORBIDDEN", 403);
  const users = await read(cx, "SELECT id,company_id,role,access_role,permissions,is_active,activation_required,must_change_password FROM users WHERE id=? FOR SHARE", [request.actor_id]);
  const memberships = await read(cx, "SELECT user_id,company_id,is_active FROM user_company_memberships WHERE user_id=? AND company_id=? FOR SHARE", [request.actor_id, request.company_id]);
  const internal = await read(cx, "SELECT id FROM internal_member_invitations WHERE target_user_id=? FOR SHARE", [request.actor_id]);
  const user = users[0];
  if (users.length !== 1 || memberships.length !== 1 || String(memberships[0].is_active) !== "1" || internal.length || String(user.is_active) !== "1" || String(user.activation_required) !== "0" || String(user.must_change_password) !== "0") fail("MANUAL_JOURNAL_FORBIDDEN", 403);
  if (user.role === "owner" && String(user.company_id) === request.company_id) return;
  if (user.permissions != null) { try { const p = JSON.parse(user.permissions); if (!p || typeof p !== "object" || Array.isArray(p)) fail("MANUAL_JOURNAL_FORBIDDEN", 403); } catch { fail("MANUAL_JOURNAL_FORBIDDEN", 403); } }
  if (parsePermissions(user.permissions, user.access_role)?.accounting?.create !== true) fail("MANUAL_JOURNAL_FORBIDDEN", 403);
}
async function verifyResult(cx, operation, request, total) {
  const headers = await read(cx, "SELECT id,journal_no,company_id,financial_year_id,created_by,DATE_FORMAT(journal_date,'%Y-%m-%d') journal_date,narration,CAST(total_debit AS CHAR) total_debit,CAST(total_credit AS CHAR) total_credit,status,source_type,source_id FROM journal_entries WHERE id=? FOR SHARE", [operation.journal_entry_id]);
  const h = headers[0];
  if (headers.length !== 1 || String(h.company_id) !== request.company_id || String(h.created_by) !== request.actor_id || String(h.financial_year_id) !== String(operation.financial_year_id) || h.journal_date !== request.journal_date || h.narration !== request.narration || h.total_debit !== total || h.total_credit !== total || String(h.status) !== "1" || h.source_type !== "manual" || h.source_id !== null) fail("MANUAL_JOURNAL_PROVENANCE_INVALID", 409);
  const lines = await read(cx, "SELECT CAST(d.account_id AS CHAR) account_id,CAST(d.debit AS CHAR) debit,CAST(d.credit AS CHAR) credit,d.description,a.company_id FROM journal_entry_details d JOIN accounts a ON a.id=d.account_id WHERE d.journal_entry_id=? ORDER BY d.id FOR SHARE", [h.id]);
  if (lines.some(l => String(l.company_id) !== request.company_id) || JSON.stringify(lines.map(({ company_id, ...line }) => line)) !== JSON.stringify(request.entries)) fail("MANUAL_JOURNAL_PROVENANCE_INVALID", 409);
  return { success: true, message: "Journal entry created successfully", journal_id: h.id, journal_no: h.journal_no };
}
async function createManualJournal(body, user, headerKey) {
  const input = normalize(body, user, headerKey), request = input.request;
  const lease = await db.getConnection();
  let cx, transaction = false, destroyed = false, committing = false;
  try {
    cx = pin(lease);
    const [idle] = await cx.query("DO 0");
    if (!Number.isInteger(idle.serverStatus) || (idle.serverStatus & 1) || !(idle.serverStatus & 2)) {
      cx.destroy(); destroyed = true; fail("MANUAL_JOURNAL_IDLE_CONNECTION_REQUIRED", 409);
    }
    await schema.inspect(cx);
    transaction = true; await cx.query("START TRANSACTION");
    // Deterministic metadata locks precede complete locked readiness and business locks.
    for (const table of schema.TABLES) await cx.query(`SELECT * FROM \`${table}\` LIMIT 0`);
    await schema.inspect(cx);
    await authorize(cx, request);
    const existing = await read(cx, "SELECT * FROM manual_journal_operations WHERE company_id=? AND idempotency_key=? FOR UPDATE", [request.company_id, input.key]);
    if (existing.length > 1) fail("MANUAL_JOURNAL_PROVENANCE_INVALID", 409);
    if (existing.length) {
      const prior = fingerprint(request, existing[0].financial_year_id);
      if (existing[0].request_fingerprint !== prior.sha256 || existing[0].canonical_request !== prior.canonical || String(existing[0].actor_id) !== request.actor_id) fail("MANUAL_JOURNAL_IDEMPOTENCY_CONFLICT", 409);
    }
    const years = await read(cx, "SELECT id,company_id,status FROM financial_years WHERE company_id=? AND ? BETWEEN start_date AND end_date ORDER BY id FOR SHARE", [request.company_id, request.journal_date]);
    if (years.length !== 1) fail("MANUAL_JOURNAL_FINANCIAL_YEAR_INVALID", 409);
    const fy = years[0], digest = fingerprint(request, fy.id);
    if (existing.length) {
      if (String(existing[0].financial_year_id) !== String(fy.id)) fail("MANUAL_JOURNAL_PROVENANCE_INVALID", 409);
      const result = await verifyResult(cx, existing[0], request, input.total);
      committing = true; await cx.query("COMMIT"); transaction = false; committing = false;
      return { ...result, duplicate: true };
    }
    const postingYear = await requireFinancialYearForPosting(request.company_id, request.journal_date, cx);
    if (String(postingYear.id) !== String(fy.id)) fail("MANUAL_JOURNAL_FINANCIAL_YEAR_INVALID", 409);
    const ids = [...new Set(request.entries.map(l => l.account_id))].sort((a, b) => Number(a) - Number(b));
    for (const id of ids) {
      const accounts = await read(cx, "SELECT id,company_id,status,account_type FROM accounts WHERE id=? FOR SHARE", [id]);
      if (accounts.length !== 1 || String(accounts[0].company_id) !== request.company_id || String(accounts[0].status) !== "1" || !["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"].includes(accounts[0].account_type)) fail("MANUAL_JOURNAL_ACCOUNT_INVALID", 400);
    }
    const journalNo = `MJ-${request.company_id}-${input.key.replace(/-/g, "")}`;
    const [header] = await cx.query("INSERT INTO journal_entries (journal_no,journal_date,narration,total_debit,total_credit,created_by,company_id,financial_year_id,status,source_type,source_id) VALUES (?,?,?,?,?,?,?,?,1,'manual',NULL)", [journalNo, request.journal_date, request.narration, input.total, input.total, request.actor_id, request.company_id, fy.id]);
    for (const line of request.entries) await cx.query("INSERT INTO journal_entry_details (journal_entry_id,account_id,debit,credit,description) VALUES (?,?,?,?,?)", [header.insertId, line.account_id, line.debit, line.credit, line.description]);
    await cx.query("INSERT INTO manual_journal_operations (company_id,idempotency_key,request_fingerprint,canonical_request,journal_entry_id,actor_id,financial_year_id) VALUES (?,?,?,?,?,?,?)", [request.company_id, input.key, digest.sha256, digest.canonical, header.insertId, request.actor_id, fy.id]);
    const result = await verifyResult(cx, { journal_entry_id: header.insertId, financial_year_id: fy.id }, request, input.total);
    committing = true; await cx.query("COMMIT"); transaction = false; committing = false;
    return { ...result, duplicate: false };
  } catch (error) {
    if (committing || error.code === "MANUAL_JOURNAL_CONNECTION_CHANGED") { cx?.destroy(); destroyed = true; }
    else if (transaction) try { await cx.query("ROLLBACK"); } catch { cx.destroy(); destroyed = true; }
    throw error;
  } finally {
    if (!destroyed) lease.release();
  }
}
module.exports = { createManualJournal };
