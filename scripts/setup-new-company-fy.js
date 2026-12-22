"use strict";
// Local, explicit owner setup for a single empty first year. No migrations or postings.
const { pin, identity } = require("../utils/pinnedMysqlConnection");
const gl = require("../services/inventoryGlService");
const ops = require("../services/inventoryValuationOperationService");
const { id } = require("../services/inventoryValuationService");
const reports = require("../services/authoritativeAccountingReportService");
const CONFIRMATION = "APPROVE_EMPTY_FIRST_YEAR_V1";
const chart = {
  BANK: ["1000", "Bank", "ASSET"],
  CASH: ["1010", "Cash", "ASSET"],
  INVENTORY: ["1100", "Inventory", "ASSET"],
  INPUT_TAX: ["1200", "Recoverable Input Tax", "ASSET"],
  ACCOUNTS_RECEIVABLE: ["1300", "Accounts Receivable", "ASSET"],
  ACCOUNTS_PAYABLE: ["2000", "Accounts Payable", "LIABILITY"],
  GRNI: ["2100", "Goods Received Not Invoiced", "LIABILITY"],
  RETAINED_EARNINGS: ["3100", "Retained Earnings", "EQUITY"],
  OPENING_BALANCE_EQUITY: ["3200", "Opening Balance Equity", "EQUITY"],
  COGS: ["5100", "Cost of Goods Sold", "EXPENSE"],
};
const annual = ["BANK", "CASH", "OPENING_BALANCE_EQUITY", "RETAINED_EARNINGS", "ACCOUNTS_RECEIVABLE", "ACCOUNTS_PAYABLE"];
const setup = new Set(("accounts users user_company_memberships branches user_branch_memberships business_profiles company_business_settings " +
  "company_subscriptions subscription_events subscription_periods trial_invitations audit_logs financial_years financial_year_events " +
  "iv_operations system_account_role_assignments").split(" "));
function check(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}
function matchAccounts(rows) {
  const mapping = {};
  for (const row of rows) {
    const role = Object.keys(chart).find(k => chart[k][0] === row.account_code);
    check(role && !mapping[role] && row.account_name === chart[role][1] && row.account_type === chart[role][2] &&
      row.parent_account_id === null && Number(row.status) === 1 && row.opening_balance !== null &&
      Number(row.opening_balance) === 0, "FY_SETUP_ACCOUNT_CONFLICT");
    mapping[role] = id(row.id);
  }
  return mapping;
}
async function emptyHistory(cx, company) {
  const [tables] = await cx.query(`SELECT c.TABLE_NAME,t.ENGINE FROM information_schema.COLUMNS c
    JOIN information_schema.TABLES t USING (TABLE_SCHEMA,TABLE_NAME)
    WHERE c.TABLE_SCHEMA=DATABASE() AND c.COLUMN_NAME='company_id' ORDER BY c.TABLE_NAME`);
  for (const required of ["journal_entries","ledger_entries","opening_balance_events","invoices","bills","products",
    "goods_receipts","inventory_transactions","expenses","payments","vendor_payments","subledger_opening_items"]) {
    check(tables.some(t => t.TABLE_NAME === required), "FY_SETUP_SCHEMA_INCOMPLETE");
  }
  for (const {TABLE_NAME: table, ENGINE} of tables) {
    check(ENGINE === "InnoDB" && /^\w+$/.test(table), "FY_SETUP_SCHEMA_INCOMPATIBLE");
    if (setup.has(table)) continue;
    const [rows] = await cx.query("SELECT 1 FROM `"+table+"` WHERE company_id=? LIMIT 1 FOR UPDATE", [company]);
    check(!rows.length, "FY_SETUP_HISTORY_EXISTS");
  }
  const [lines] = await cx.query(`SELECT d.id FROM journal_entry_details d JOIN accounts a ON a.id=d.account_id
    WHERE a.company_id=? LIMIT 1 FOR UPDATE`, [company]);
  check(!lines.length, "FY_SETUP_HISTORY_EXISTS");
}
async function setupNewCompany(connection, input) {
  const cx = pin(connection);
  const company = id(input.companyId), owner = id(input.ownerId), year = id(input.yearId);
  const actor = { company_id: company, actor_id: owner };
  const key = "first-fy:" + year;
  const apply = input.confirmation === CONFIRMATION;
  check((apply || input.confirmation === undefined) && input.identity.host === "127.0.0.1" &&
    input.identity.port === 3407 && /^payment_proof_[a-f0-9]{32}$/.test(input.identity.database), "FY_SETUP_LOCAL_ONLY");
  await identity(cx, input.identity);
  await cx.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
  await cx.query("START TRANSACTION");
  let committing = false;
  try {
    await gl.transaction(cx, company);
    await gl.owner(cx, actor);
    const read = async sql => (await cx.query(sql, [company]))[0];
    const [tenant] = await read("SELECT name,status FROM companies WHERE id=?");
    check(tenant.status === "active" && tenant.name === input.companyName, "FY_SETUP_COMPANY_MISMATCH");
    const [members] = await cx.query(`SELECT u.id FROM users u JOIN user_company_memberships m
      ON m.user_id=u.id AND m.company_id=u.company_id WHERE u.company_id=? AND u.id=? AND u.activation_required=0
      AND m.membership_role='owner' AND m.is_active=1 FOR UPDATE`, [company,owner]);
    check(members.length === 1, "FY_SETUP_MEMBERSHIP_REQUIRED");
    const years = await read("SELECT id,status,is_default,DATE_FORMAT(start_date,'%Y-%m-%d') start FROM financial_years WHERE company_id=? FOR UPDATE");
    const date = input.startDate;
    check(years.length === 1 && id(years[0].id) === year && years[0].status === "OPEN" &&
      Number(years[0].is_default) === 1 && years[0].start === date, "FY_SETUP_YEAR_MISMATCH");
    await require("../services/fyPilotRoleSchema").assertReady(cx);
    await require("../services/inventoryGlSchema").assertReady(cx);
    check((await require("../services/annualSubledgerReadinessService").inspectAnnualSchema(cx)).ready, "FY_SETUP_SCHEMA_INCOMPLETE");
    await emptyHistory(cx, company);
    const accounts = async () => matchAccounts(await read("SELECT * FROM accounts WHERE company_id=? ORDER BY id FOR UPDATE"));
    const mapping = await accounts();
    const missing = Object.keys(chart).filter(role => !mapping[role]);
    const roles = () => read("SELECT * FROM system_account_role_assignments WHERE company_id=? FOR UPDATE");
    const events = () => read("SELECT operation_key,actor_id,action FROM iv_operations WHERE company_id=? FOR UPDATE");
    const replay = (await events()).length > 0;
    if (!replay) {
      check(!(await roles()).length, "FY_SETUP_PARTIAL");
      if (!apply) {
        await cx.query("ROLLBACK");
        return {status:"READY", date, mapping, missing};
      }
      for (const role of missing) {
        const [code,name,type] = chart[role];
        const side = ["LIABILITY","EQUITY"].includes(type) ? "CREDIT" : "DEBIT";
        const [result] = await cx.query(`INSERT INTO accounts
          (company_id,account_code,account_name,account_type,balance_type,opening_balance) VALUES (?,?,?,?,?,0)`,
          [company,code,name,type,side]);
        check(result.affectedRows === 1 && !result.warningStatus, "FY_SETUP_INSERT_FAILED");
        mapping[role] = id(result.insertId);
      }
      for (const role of annual) {
        const [result] = await cx.query(`INSERT INTO system_account_role_assignments
          (company_id,role,account_id,effective_from_financial_year_id,created_by) VALUES (?,?,?,?,?)`,
          [company,role,mapping[role],year,owner]);
        check(result.affectedRows === 1 && !result.warningStatus, "FY_SETUP_INSERT_FAILED");
      }
    }
    const assigned = await roles();
    check(assigned.length === annual.length && annual.every(role => assigned.some(r => r.role === role &&
      id(r.account_id) === mapping[role] && id(r.effective_from_financial_year_id) === year &&
      !r.effective_to_financial_year_id && !r.protected_at && !r.protected_by_close_run_id && id(r.created_by) === owner)), "FY_SETUP_PARTIAL");
    const actual = await accounts();
    check(Object.keys(chart).every(k => actual[k] && actual[k] === mapping[k]), "FY_SETUP_PARTIAL");
    const op = await ops.begin(cx,company,owner,key,"FIRST_FY_SETUP",{date,year,mapping});
    check(op.completed === replay, "FY_SETUP_PARTIAL");
    if (!replay) {
      for (const role of Object.keys(gl.roles)) {
        await gl.assignRole(cx,{...actor,role,account_id:mapping[role],effective_date:date,idempotency_key:key+":"+role});
      }
      await gl.approveCutover(cx,{...actor,date,idempotency_key:key+":cutover",reason:"First open FY with verified empty books"});
      await ops.complete(cx,op,gl.seal({date,year,mapping}));
    }
    const evidence = await events();
    const cut = await gl.cutover(cx,company,true);
    const bound = await gl.bindings(cx,company,[date],true);
    check(evidence.length === Object.keys(gl.roles).length+2 && evidence.every(e => id(e.actor_id) === owner) &&
      cut?.date === date && !cut.openings.length && !cut.journals.length && cut.operation_key === key+":cutover" &&
      Object.keys(gl.roles).every(k => bound.get(date+":"+k).account_id === mapping[k]), "FY_SETUP_EVIDENCE_INVALID");
    const data = await reports.load(cx,company,{financial_year_id:year});
    check(!data.lines.length && reports.render("trial-balance",data.s,data.accounts,data.lines).success, "FY_SETUP_REPORT_FAILED");
    for (const role of ["CASH","BANK"]) {
      const book = await require("../services/authoritativeCashBankBook").book(cx,data,role);
      check(book.success && !book.data.length && book.accounts.length === 1 && id(book.accounts[0].id) === mapping[role], "FY_SETUP_REPORT_FAILED");
    }
    committing = !replay;
    await cx.query(replay ? "ROLLBACK" : "COMMIT");
    return {status:replay ? "ALREADY_APPLIED" : "APPLIED", date, mapping};
  } catch (error) {
    if (committing) { cx.destroy(); throw new Error("FY_SETUP_COMMIT_UNCERTAIN"); }
    await cx.cleanup("ROLLBACK");
    throw error;
  }
}
module.exports = {setupNewCompany, CONFIRMATION, matchAccounts};
