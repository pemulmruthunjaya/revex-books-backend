"use strict";
// Reporting counterpart of the annual effective-FY CASH/BANK contract.
// Closed years remain reportable; no posting locks or OPEN-only posting gate.
const {same,money,decimal,fail}=require('./authoritativeAccountingReportService');
const date=require('./inventoryValuationMath').date;
function resolve(s,accounts,rows,role){
 const effective=new Map();
 for(const r of rows){
  if(!same(r.company_id,s.company)||!same(r.from_company_id,s.company)||!['CASH','BANK'].includes(r.role))fail('REPORT_CASH_BANK_MAPPING_INVALID');
  const from=date(r.from_date),to=r.effective_to_financial_year_id==null?null:date(r.to_date);
  if(to&&(!same(r.to_company_id,s.company)||to<from))fail('REPORT_CASH_BANK_MAPPING_INVALID');
  if(from>s.fy.end_date||(to&&to<s.fy.start_date))continue;
  if(from>s.fy.start_date||(to&&to<s.fy.end_date))fail('REPORT_CASH_BANK_MAPPING_INVALID');
  const account=accounts.filter(a=>same(a.id,r.account_id));
  if(account.length!==1||!same(account[0].company_id,s.company)||String(account[0].status)!=='1'||account[0].account_type!=='ASSET')fail('REPORT_CASH_BANK_ACCOUNT_INCOMPATIBLE');
  const id=String(r.account_id);
  if(effective.has(id))fail('REPORT_CASH_BANK_MAPPING_AMBIGUOUS');
  effective.set(id,{...account[0],role:r.role,assignment_id:r.assignment_id});
 }
 if(![...effective.values()].some(a=>a.role===role))fail('REPORT_CASH_BANK_MAPPING_REQUIRED');
 return effective;
}
function reconcile(data,mapped,receipts,payments,reversals){
 const {s,headers,lines,openings}=data,expected=new Map();
 const add=(jid,account,amount,day,type,id)=>{
  const h=headers.filter(h=>same(h.id,jid));
  if(h.length!==1||h[0].date!==day||!type.includes(h[0].source_type)||(id!=null&&!same(h[0].source_id,id))||!mapped.has(String(account)))fail('REPORT_CASH_BANK_SOURCE_MISMATCH');
  if(expected.has(String(jid)))fail('REPORT_CASH_BANK_SOURCE_DUPLICATE');
  expected.set(String(jid),new Map([[String(account),amount]]));
 };
 for(const r of receipts){
  if(money(r.amount)<=0n||!same(r.company_id,s.company)||!same(r.financial_year_id,s.fy.id))fail('REPORT_CASH_BANK_SOURCE_MISMATCH');
  const h=headers.find(h=>same(h.id,r.journal_entry_id));
  add(r.journal_entry_id,r.received_in_account_id,money(r.amount),r.date,['customer_receipt','receipt_entry','annual_settlement'],h?.source_type==='annual_settlement'?null:r.id);
 }
 for(const p of payments){
  if(money(p.amount)<=0n||!same(p.company_id,s.company)||!same(p.financial_year_id,s.fy.id)||p.status!=='SUCCESS')fail('REPORT_CASH_BANK_SOURCE_MISMATCH');
  add(p.journal_entry_id,p.paid_from_account_id,-money(p.amount),p.date,[p.bill_id==null?'annual_settlement':'vendor_payment'],p.bill_id==null?null:p.id);
 }
 const groups=new Map(),seen=new Set();
 for(const r of reversals){
  if(money(r.amount)<=0n||seen.has(String(r.id))||!same(r.company_id,s.company)||!same(r.allocation_company_id,s.company)||!same(r.financial_year_id,s.fy.id)||money(r.amount)!==money(r.allocation_amount))fail('REPORT_CASH_BANK_REVERSAL_MISMATCH');
  seen.add(String(r.id));
  const cash=r.party_type==='CUSTOMER'?r.received_in_account_id:r.party_type==='VENDOR'?r.paid_from_account_id:null;
  if(!cash||!same(r.payment_company_id,s.company)||!same(r.payment_journal_id,r.original_journal_id))fail('REPORT_CASH_BANK_REVERSAL_MISMATCH');
  const key=String(r.reversal_journal_entry_id),g=groups.get(key)||{account:cash,date:r.date,amount:0n};
  if(!same(g.account,cash)||g.date!==r.date)fail('REPORT_CASH_BANK_REVERSAL_MISMATCH');
  g.amount+=money(r.amount)*(r.party_type==='CUSTOMER'?-1n:1n);groups.set(key,g);
 }
 for(const [jid,g]of groups)add(jid,g.account,g.amount,g.date,['annual_settlement_reversal'],null);
 for(const h of headers){
  const cashLines=lines.filter(l=>same(l.journal_id,h.id)&&mapped.has(String(l.account_id)));
  if(!cashLines.length)continue;
  const e=expected.get(String(h.id));
  if(e){
   // Receipt/payment services post exactly one cash/bank leg.
   if(cashLines.length!==e.size||cashLines.some(l=>!e.has(String(l.account_id))||l.signed_minor!==e.get(String(l.account_id))))fail('REPORT_CASH_BANK_SOURCE_MISMATCH');
  }else if(h.source_type==='opening_balance'){
   if(openings.filter(o=>same(o.journal_entry_id,h.id)).length!==1)fail('REPORT_CASH_BANK_SOURCE_MISMATCH');
  }else if(![null,undefined,'','manual','annual_fy_opening','annual_fy_close'].includes(h.source_type))fail('REPORT_CASH_BANK_SOURCE_UNSUPPORTED');
 }
 for(const jid of expected.keys())if(!lines.some(l=>same(l.journal_id,jid)&&mapped.has(String(l.account_id))))fail('REPORT_CASH_BANK_SOURCE_MISMATCH');
}
function render(data,mapped,role){
 const {s,lines}=data,accounts=[...mapped.values()].filter(a=>a.role===role).sort((a,b)=>BigInt(a.id)<BigInt(b.id)?-1:1);
 const selected=new Map(accounts.map(a=>[String(a.id),a])),activity=lines.filter(l=>selected.has(String(l.account_id))).sort((a,b)=>a.date.localeCompare(b.date)||(BigInt(a.journal_id)<BigInt(b.journal_id)?-1:BigInt(a.journal_id)>BigInt(b.journal_id)?1:BigInt(a.id)<BigInt(b.id)?-1:BigInt(a.id)>BigInt(b.id)?1:0));
 const totals=new Map(accounts.map(a=>[String(a.id),{opening:0n,receipt:0n,payment:0n,balance:0n}]));
 for(const l of activity.filter(l=>l.date<s.from)){const t=totals.get(String(l.account_id));t.opening+=l.signed_minor;t.balance+=l.signed_minor;}
 const entries=activity.filter(l=>l.date>=s.from&&l.date<=s.to).map(l=>{
  const a=selected.get(String(l.account_id)),t=totals.get(String(l.account_id));t.receipt+=l.debit_minor;t.payment+=l.credit_minor;t.balance+=l.signed_minor;
  return {id:l.journal_id,journal_id:l.journal_id,detail_id:l.id,journal_no:l.journal_no,journal_date:l.date,narration:l.description||l.narration,account_id:a.id,account_name:a.account_name,receipt:decimal(l.debit_minor),payment:decimal(l.credit_minor),balance:decimal(t.balance),source_type:l.source_type,source_id:l.source_id};
 });
 const summary=t=>({opening_balance:decimal(t.opening),total_receipts:decimal(t.receipt),total_payments:decimal(t.payment),closing_balance:decimal(t.balance)});
 const combined=[...totals.values()].reduce((n,t)=>({opening:n.opening+t.opening,receipt:n.receipt+t.receipt,payment:n.payment+t.payment,balance:n.balance+t.balance}),{opening:0n,receipt:0n,payment:0n,balance:0n});
 return {success:true,basis:'AUTHORITATIVE_FY_JOURNALS',money_format:'decimal-string',financial_year:s.fy,filters:{financial_year_id:s.fy.id,from_date:s.from,to_date:s.to},summary:summary(combined),accounts:accounts.map(a=>({id:a.id,account_name:a.account_name,account_code:a.account_code,role:a.role,...summary(totals.get(String(a.id)))})),data:entries};
}
async function book(cx,data,role){
 const {s}=data;
 const [assignments]=await cx.query(`SELECT r.id assignment_id,r.company_id,r.role,r.account_id,r.effective_to_financial_year_id,
 f.company_id from_company_id,DATE_FORMAT(f.start_date,'%Y-%m-%d') from_date,
 t.company_id to_company_id,DATE_FORMAT(t.end_date,'%Y-%m-%d') to_date
 FROM system_account_role_assignments r LEFT JOIN financial_years f ON f.id=r.effective_from_financial_year_id
 LEFT JOIN financial_years t ON t.id=r.effective_to_financial_year_id WHERE r.company_id=? AND r.role IN ('CASH','BANK') ORDER BY r.id`,[s.company]);
 const mapped=resolve(s,data.accounts,assignments,role),args=[s.company,s.fy.start_date,s.to];
 const [receipts]=await cx.query("SELECT r.id,r.company_id,j.financial_year_id,r.journal_entry_id,r.received_in_account_id,CAST(r.amount AS CHAR) amount,DATE_FORMAT(r.receipt_date,'%Y-%m-%d') date FROM receipt_entries r LEFT JOIN journal_entries j ON j.id=r.journal_entry_id AND j.company_id=r.company_id WHERE r.company_id=? AND r.receipt_date BETWEEN ? AND ? ORDER BY r.id",args);
 const [payments]=await cx.query("SELECT id,company_id,financial_year_id,journal_entry_id,paid_from_account_id,bill_id,status,CAST(amount AS CHAR) amount,DATE_FORMAT(payment_date,'%Y-%m-%d') date FROM vendor_payments WHERE company_id=? AND payment_date BETWEEN ? AND ? ORDER BY id",args);
 const [reversals]=await cx.query(`SELECT r.id,r.company_id,r.financial_year_id,r.reversal_journal_entry_id,CAST(r.amount AS CHAR) amount,DATE_FORMAT(r.reversal_date,'%Y-%m-%d') date,
 a.company_id allocation_company_id,a.party_type,a.journal_entry_id original_journal_id,CAST(a.amount AS CHAR) allocation_amount,
 re.received_in_account_id,vp.paid_from_account_id,
 CASE WHEN a.party_type='CUSTOMER' THEN re.company_id ELSE vp.company_id END payment_company_id,
 CASE WHEN a.party_type='CUSTOMER' THEN re.journal_entry_id ELSE vp.journal_entry_id END payment_journal_id
 FROM annual_subledger_allocation_reversals r LEFT JOIN annual_subledger_allocations a ON a.id=r.allocation_id AND a.company_id=r.company_id
 LEFT JOIN receipt_entries re ON re.id=a.receipt_entry_id AND re.company_id=a.company_id
 LEFT JOIN vendor_payments vp ON vp.id=a.vendor_payment_id AND vp.company_id=a.company_id
 WHERE r.company_id=? AND r.reversal_date BETWEEN ? AND ? ORDER BY r.id`,args);
 reconcile(data,mapped,receipts,payments,reversals);
 return render(data,mapped,role);
}
module.exports={book,resolve,reconcile,render};
