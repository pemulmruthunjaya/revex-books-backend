"use strict";
const fail = code => { throw Object.assign(new Error("Annual settlement account role is unavailable"), {code,status:409}); };
const missing = () => fail("ANNUAL_ACCOUNT_ROLE_REQUIRED");
const day = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value+"T00:00:00Z")) && new Date(value+"T00:00:00Z").toISOString().slice(0,10)===value;
// The read-only preview and transaction-held posting/retry use the same rule.
async function resolveAnnualSettlementAccount(cx, {companyId,fyId,accountId,businessDate,lock=false}) {
  if (![companyId,fyId,accountId].every(v=>Number.isSafeInteger(Number(v))&&Number(v)>0) || !day(businessDate)) missing();
  const suffix=lock?" FOR UPDATE":"";
  const [years]=await cx.query("SELECT id,company_id,status,DATE_FORMAT(start_date,'%Y-%m-%d') start_date,DATE_FORMAT(end_date,'%Y-%m-%d') end_date FROM financial_years WHERE company_id=? AND id=?"+suffix,[companyId,fyId]);
  const fy=years[0];
  if(years.length!==1 || Number(fy.id)!==Number(fyId) || Number(fy.company_id)!==Number(companyId) || fy.status!=="OPEN" ||
      !day(fy.start_date)||!day(fy.end_date)||businessDate<fy.start_date||businessDate>fy.end_date) missing();
  const [accounts]=await cx.query("SELECT id,company_id,status,account_type FROM accounts WHERE company_id=? AND id=?"+suffix,[companyId,accountId]);
  const account=accounts[0];
  if(accounts.length!==1 || Number(account.id)!==Number(accountId)||Number(account.company_id)!==Number(companyId)||Number(account.status)!==1||account.account_type!=="ASSET") missing();
  const [rows]=await cx.query(`SELECT r.id assignment_id,r.company_id,r.account_id,r.role,r.effective_to_financial_year_id,
    f.company_id from_company_id,DATE_FORMAT(f.start_date,'%Y-%m-%d') from_date,
    t.company_id to_company_id,DATE_FORMAT(t.end_date,'%Y-%m-%d') to_date
    FROM system_account_role_assignments r
    JOIN financial_years f ON f.id=r.effective_from_financial_year_id AND f.company_id=r.company_id
    LEFT JOIN financial_years t ON t.id=r.effective_to_financial_year_id AND t.company_id=r.company_id
    WHERE r.company_id=? AND r.account_id=? AND r.role IN ('CASH','BANK') ORDER BY r.id${suffix}`,[companyId,accountId]);
  const effective=rows.filter(r=>Number(r.company_id)===Number(companyId)&&Number(r.account_id)===Number(accountId)&&
    ["CASH","BANK"].includes(r.role)&&Number(r.from_company_id)===Number(companyId)&&day(r.from_date)&&r.from_date<=fy.start_date&&
    (r.effective_to_financial_year_id===null || (Number(r.to_company_id)===Number(companyId)&&day(r.to_date)&&r.to_date>=fy.end_date)));
  if(!effective.length) missing();
  // Never deduplicate join results: duplicated evidence is itself ambiguous.
  if(effective.length!==1) fail("ANNUAL_ACCOUNT_ROLE_AMBIGUOUS");
  return {...account,role:effective[0].role,assignment_id:effective[0].assignment_id};
}
module.exports={resolveAnnualSettlementAccount};
