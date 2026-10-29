"use strict";
const q=async(cx,sql,args)=>(await cx.query(sql,args))[0];
async function loadSources(cx,data){
 const {s,headers,lines}=data,{same,fail,money}=require("./authoritativeAccountingReportService");
 const invoices=await q(cx,"SELECT i.id,i.company_id,i.customer_id,c.company_id customer_company_id,i.invoice_number,DATE_FORMAT(i.invoice_date,'%Y-%m-%d') date,CAST(i.total_amount AS CHAR) amount,i.financial_year_id FROM invoices i LEFT JOIN customers c ON c.id=i.customer_id AND c.company_id=i.company_id WHERE i.company_id=? AND i.invoice_date BETWEEN ? AND ? ORDER BY i.invoice_date,i.id",[s.company,s.fy.start_date,s.to]);
 const receipts=await q(cx,"SELECT r.*,DATE_FORMAT(r.receipt_date,'%Y-%m-%d') date,CAST(r.amount AS CHAR) exact_amount,c.company_id customer_company_id FROM receipt_entries r LEFT JOIN customers c ON c.id=r.customer_id AND c.company_id=r.company_id WHERE r.company_id=? AND r.receipt_date BETWEEN ? AND ? ORDER BY r.receipt_date,r.id",[s.company,s.fy.start_date,s.to]);
 const payments=await q(cx,"SELECT p.id,p.company_id,p.invoice_id,p.receipt_entry_id,CAST(p.amount AS CHAR) amount,p.financial_year_id,DATE_FORMAT(p.payment_date,'%Y-%m-%d') date FROM payments p WHERE p.company_id=? AND p.payment_date BETWEEN ? AND ? ORDER BY p.id",[s.company,s.fy.start_date,s.to]);
 const allocations=await q(cx,"SELECT a.*,CAST(a.amount AS CHAR) exact_amount,o.customer_id opening_customer_id,o.company_id opening_company_id,o.financial_year_id opening_financial_year_id FROM annual_subledger_allocations a LEFT JOIN subledger_opening_items o ON o.id=a.opening_item_id AND o.company_id=a.company_id WHERE a.company_id=? AND a.financial_year_id=? ORDER BY a.id",[s.company,s.fy.id]);
 const advances=await q(cx,"SELECT id,company_id,customer_id,receipt_entry_id,CAST(original_amount AS CHAR) original_amount FROM customer_advances WHERE company_id=? ORDER BY id",[s.company]);
 const ar=await require("./accountsReceivableResolver").resolveAccountsReceivable(cx,s.company,s.fy.id,{locking:false});
 const events=[],used=new Set();
 function header(id,date){const hs=headers.filter(h=>same(h.id,id));if(hs.length!==1||hs[0].date!==date)fail("REPORT_SOURCE_JOURNAL_MISMATCH");return hs[0];}
 function push(j,customer,type,reference,signed){
  if(used.has(String(j.id)))fail("REPORT_SOURCE_DUPLICATE");used.add(String(j.id));
  events.push({date:j.date,journal_id:String(j.id),id:String(j.id),customer_id:customer,type,voucher_no:reference,signed});
 }
 for(const i of invoices){
  if(!same(i.customer_company_id,s.company)||!same(i.financial_year_id,s.fy.id))fail("REPORT_INVOICE_LINK_MISSING");
  const matches=headers.filter(h=>h.source_type==="sales_invoice"&&same(h.source_id,i.id));
  if(matches.length!==1)fail("REPORT_INVOICE_JOURNAL_MISSING");
  const h=header(matches[0].id,i.date),dr=lines.filter(l=>same(l.journal_id,h.id)&&same(l.account_id,ar.id)).reduce((n,l)=>n+l.signed_minor,0n);
  if(dr!==money(i.amount))fail("REPORT_INVOICE_GL_MISMATCH");
  push(h,i.customer_id,"INVOICE",i.invoice_number,dr);
 }
 for(const r of receipts){
  const h=header(r.journal_entry_id,r.date);
  if(!["customer_receipt","receipt_entry","annual_settlement"].includes(h.source_type))fail("REPORT_RECEIPT_JOURNAL_MISMATCH");
  if(h.source_type!=="annual_settlement"&&!same(h.source_id,r.id))fail("REPORT_RECEIPT_JOURNAL_MISMATCH");
  if(r.receipt_type==="OTHER")continue;
  if(!same(r.customer_company_id,s.company))fail("REPORT_RECEIPT_CUSTOMER_MISMATCH");
  const credited=lines.filter(l=>same(l.journal_id,h.id)&&same(l.account_id,r.received_from_account_id)).reduce((n,l)=>n-l.signed_minor,0n);
  if(credited!==money(r.exact_amount))fail("REPORT_RECEIPT_GL_MISMATCH");
  const ps=payments.filter(p=>same(p.receipt_entry_id,r.id)),as=allocations.filter(a=>same(a.receipt_entry_id,r.id));
  if(r.receipt_type==="CUSTOMER"){
   if(!same(r.received_from_account_id,ar.id))fail("REPORT_RECEIPT_AR_MISMATCH");
   if(ps.length&&as.length)fail("REPORT_RECEIPT_ALLOCATION_AMBIGUOUS");
   let sum=0n;
   for(const p of ps){
    const inv=invoices.filter(i=>same(i.id,p.invoice_id)&&same(i.customer_id,r.customer_id));
    if(inv.length!==1||!same(p.financial_year_id,s.fy.id)||p.date!==r.date)fail("REPORT_PAYMENT_LINK_MISMATCH");
    sum+=money(p.amount);
   }
   for(const a of as){
    if(!same(a.customer_id,r.customer_id)||!same(a.opening_customer_id,r.customer_id)||!same(a.opening_company_id,s.company)||!same(a.opening_financial_year_id,s.fy.id)||!same(a.journal_entry_id,h.id)||!same(a.receipt_journal_entry_id,h.id)||!same(a.receipt_company_id,s.company))fail("REPORT_ANNUAL_ALLOCATION_MISMATCH");
    sum+=money(a.exact_amount);
   }
   if(sum!==credited)fail("REPORT_RECEIPT_ALLOCATION_MISMATCH");
  }else if(r.receipt_type==="ADVANCE"){
   const av=advances.filter(a=>same(a.receipt_entry_id,r.id)&&same(a.customer_id,r.customer_id));
   if(av.length!==1||money(av[0].original_amount)!==credited||ps.length||as.length)fail("REPORT_ADVANCE_LINK_MISMATCH");
  }else fail("REPORT_RECEIPT_TYPE_UNSUPPORTED");
  push(h,r.customer_id,r.receipt_type==="ADVANCE"?"ADVANCE RECEIPT":"PAYMENT",r.receipt_number,-credited);
 }
 if(payments.some(p=>!receipts.some(r=>same(r.id,p.receipt_entry_id))))fail("REPORT_UNLINKED_PAYMENT");
 // Party opening journals are already included in GL; project their exact
 // customer evidence once, never add their amounts again to account reports.
 const openings=await q(cx,"SELECT o.*,DATE_FORMAT(o.effective_date,'%Y-%m-%d') date,CAST(o.original_amount AS CHAR) exact_amount FROM subledger_opening_items o WHERE o.company_id=? AND o.financial_year_id=? AND o.party_type='CUSTOMER' AND o.effective_date<=? ORDER BY o.id",[s.company,s.fy.id,s.to]);
 const grouped=new Map();
 for(const o of openings){
  if(!["ORIGINAL","REVERSAL"].includes(o.entry_kind)||!["DEBIT","CREDIT"].includes(o.direction))fail("REPORT_OPENING_INVALID");
  const h=header(o.opening_journal_entry_id,o.date);
  const signed=money(o.exact_amount)*(o.direction==="DEBIT"?1n:-1n);
  if(o.origin==="ANNUAL_CARRY_FORWARD"&&h.source_type!=="annual_fy_opening")fail("REPORT_OPENING_INVALID");
  events.push({date:o.date,journal_id:String(h.id),id:String(o.id),customer_id:o.customer_id,type:o.origin==="ANNUAL_CARRY_FORWARD"?"ANNUAL OPENING":"OPENING ADJUSTMENT",voucher_no:o.reference,signed});
  grouped.set(String(h.id),(grouped.get(String(h.id))||0n)+signed);used.add(String(h.id));
 }
 for(const [jid,amount]of grouped)if(lines.filter(l=>same(l.journal_id,jid)&&same(l.account_id,ar.id)).reduce((n,l)=>n+l.signed_minor,0n)!==amount)fail("REPORT_CUSTOMER_OPENING_GL_MISMATCH");
 for(const o of data.openings.filter(o=>o.entity_type==="customer")){
  const hs=headers.filter(h=>same(h.id,o.journal_entry_id));if(!hs.length)continue;
  if(used.has(String(hs[0].id)))fail("REPORT_OPENING_DUPLICATED");
  push(hs[0],o.entity_id,"OPENING ADJUSTMENT",hs[0].journal_no,money(o.signed_delta));
 }
 const reversals=await q(cx,"SELECT r.*,CAST(r.amount AS CHAR) exact_amount,DATE_FORMAT(r.reversal_date,'%Y-%m-%d') date,a.customer_id,a.party_type,a.company_id allocation_company_id FROM annual_subledger_allocation_reversals r LEFT JOIN annual_subledger_allocations a ON a.id=r.allocation_id AND a.company_id=r.company_id WHERE r.company_id=? AND r.financial_year_id=? AND r.reversal_date<=? ORDER BY r.id",[s.company,s.fy.id,s.to]);
 const reversalsByJournal=new Map();
 for(const r of reversals.filter(r=>r.party_type==="CUSTOMER")){
  if(!same(r.allocation_company_id,s.company)||!r.customer_id)fail("REPORT_REVERSAL_LINK_MISSING");
  const jid=String(r.reversal_journal_entry_id),entry=reversalsByJournal.get(jid)||{customer:r.customer_id,date:r.date,amount:0n};
  if(!same(entry.customer,r.customer_id)||entry.date!==r.date)fail("REPORT_REVERSAL_LINK_MISSING");
  entry.amount+=money(r.exact_amount);reversalsByJournal.set(jid,entry);
 }
 for(const [jid,r]of reversalsByJournal){
  const h=header(jid,r.date);
  if(h.source_type!=="annual_settlement_reversal"||lines.filter(l=>same(l.journal_id,jid)&&same(l.account_id,ar.id)).reduce((n,l)=>n+l.signed_minor,0n)!==r.amount)fail("REPORT_REVERSAL_GL_MISMATCH");
  push(h,r.customer,"ANNUAL PAYMENT REVERSAL",h.journal_no,r.amount);
 }
 // Unattributed AR journal lines cannot be assigned to a party by guesswork.
 if(ar&&lines.some(l=>same(l.account_id,ar.id)&&l.signed_minor!==0n&&!used.has(String(l.journal_id))))fail("REPORT_CUSTOMER_HISTORY_UNLINKED");
 for(const id of new Set(events.map(e=>String(e.customer_id)))){
  const party=await q(cx,"SELECT id,company_id FROM customers WHERE company_id=? AND id=?",[s.company,id]);
  if(party.length!==1||!same(party[0].id,id)||!same(party[0].company_id,s.company))fail("REPORT_CUSTOMER_LINK_MISSING");
 }
 return events;
}
async function statement(cx,data,customerId){
 const {same,fail,decimal}=require("./authoritativeAccountingReportService"),{s}=data;
 const customers=await q(cx,"SELECT id,company_id,name FROM customers WHERE company_id=? AND id=?",[s.company,customerId]);
 if(customers.length!==1||!same(customers[0].company_id,s.company))fail("REPORT_CUSTOMER_NOT_FOUND");
 const all=data.customerEvents||await loadSources(cx,data),events=all.filter(e=>same(e.customer_id,customerId)).sort((a,b)=>a.date.localeCompare(b.date)||(BigInt(a.journal_id)<BigInt(b.journal_id)?-1:BigInt(a.journal_id)>BigInt(b.journal_id)?1:BigInt(a.id)<BigInt(b.id)?-1:BigInt(a.id)>BigInt(b.id)?1:0));
 const opening=events.filter(e=>e.date<s.from).reduce((n,e)=>n+e.signed,0n);let running=opening,debits=0n,credits=0n;
 const result=events.filter(e=>e.date>=s.from).map(e=>{running+=e.signed;const dr=e.signed>0n?e.signed:0n,cr=e.signed<0n?-e.signed:0n;debits+=dr;credits+=cr;return {date:e.date,journal_id:e.journal_id,type:e.type,voucher_no:e.voucher_no,debit:decimal(dr),credit:decimal(cr),balance:decimal(running)};});
 return {success:true,basis:"AUTHORITATIVE_CUSTOMER_LINKAGE",money_format:"decimal-string",financial_year:s.fy,customer:customers[0],summary:{opening_balance:decimal(opening),total_debit:decimal(debits),total_credit:decimal(credits),closing_balance:decimal(running)},data:result};
}
module.exports={statement,loadSources};
