"use strict";
const q=async(cx,sql,args)=>(await cx.query(sql,args))[0];
async function statement(cx,data,vendorId){
 const {s,lines,headers,proof}=data,{same,money,decimal,fail}=require("./authoritativeAccountingReportService");
 const vendors=await q(cx,"SELECT id,company_id,name FROM vendors WHERE company_id=? AND id=?",[s.company,vendorId]);
 if(vendors.length!==1)fail("REPORT_VENDOR_NOT_FOUND");
 const gl=require("./inventoryGlService"),history=await gl.events(cx,s.company,"GL_POST"),targets=[];
 for(const product of [...new Set(history.map(p=>p.product_id))])targets.push(...(gl.currentTargets(history.filter(p=>p.product_id===product))?.targets||[]));
 const bills=await q(cx,"SELECT id,company_id,vendor_id,bill_number,DATE_FORMAT(bill_date,'%Y-%m-%d') date,CAST(total_amount AS CHAR) amount,financial_year_id FROM bills WHERE company_id=? AND vendor_id=? AND bill_date BETWEEN ? AND ? ORDER BY bill_date,id",[s.company,vendorId,s.fy.start_date,s.to]);
 const events=[];
 for(const b of bills){
  if(!same(b.financial_year_id,s.fy.id))fail("REPORT_BILL_FY_MISMATCH");
  const matched=targets.filter(t=>t.key.startsWith("bill:")&&t.key.endsWith(":"+b.id));
  if(!matched.length)fail("REPORT_BILL_GL_MISSING");
  const legs=matched.flatMap(t=>t.lines).filter(l=>l.role==="ACCOUNTS_PAYABLE");
  const liability=-legs.reduce((n,l)=>n+BigInt(l.signed_minor),0n);
  if(legs.some(l=>l.date!==b.date)||liability!==money(b.amount))fail("REPORT_BILL_GL_MISMATCH");
  events.push({id:"B"+b.id,date:b.date,type:"BILL",reference:b.bill_number,signed:liability});
 }
 const payments=await q(cx,"SELECT *,DATE_FORMAT(payment_date,'%Y-%m-%d') date,CAST(amount AS CHAR) exact_amount FROM vendor_payments WHERE company_id=? AND vendor_id=? AND payment_date BETWEEN ? AND ? ORDER BY payment_date,id",[s.company,vendorId,s.fy.start_date,s.to]);
 const allocations=await q(cx,"SELECT a.*,CAST(a.amount AS CHAR) exact_amount,o.vendor_id opening_vendor_id,o.financial_year_id opening_fy FROM annual_subledger_allocations a JOIN subledger_opening_items o ON o.id=a.opening_item_id AND o.company_id=a.company_id WHERE a.company_id=? AND a.vendor_id=? AND a.financial_year_id=? ORDER BY a.id",[s.company,vendorId,s.fy.id]);
 for(const p of payments){
  const hs=headers.filter(h=>same(h.id,p.journal_entry_id));if(hs.length!==1||hs[0].date!==p.date||!same(p.financial_year_id,s.fy.id)||p.status!=="SUCCESS")fail("REPORT_VENDOR_PAYMENT_LINK_MISSING");
  const h=hs[0],debit=lines.filter(l=>same(l.journal_id,h.id)&&same(l.account_id,proof.account_roles.ACCOUNTS_PAYABLE)).reduce((n,l)=>n+l.signed_minor,0n);
  if(debit!==money(p.exact_amount))fail("REPORT_VENDOR_PAYMENT_GL_MISMATCH");
  if(p.bill_id){
   if(bills.filter(b=>same(b.id,p.bill_id)).length!==1||h.source_type!=="vendor_payment"||!same(h.source_id,p.id))fail("REPORT_VENDOR_PAYMENT_LINK_MISSING");
  }else{
   const as=allocations.filter(a=>same(a.vendor_payment_id,p.id));
   if(h.source_type!=="annual_settlement"||!as.length||as.some(a=>!same(a.opening_vendor_id,vendorId)||!same(a.opening_fy,s.fy.id)||!same(a.journal_entry_id,h.id))||as.reduce((n,a)=>n+money(a.exact_amount),0n)!==debit)fail("REPORT_VENDOR_PAYMENT_LINK_MISSING");
  }
  events.push({id:"P"+p.id,date:p.date,type:"PAYMENT",reference:h.journal_no,signed:-debit});
 }
 const openings=await q(cx,"SELECT *,DATE_FORMAT(effective_date,'%Y-%m-%d') date,CAST(original_amount AS CHAR) exact_amount FROM subledger_opening_items WHERE company_id=? AND vendor_id=? AND financial_year_id=? AND effective_date<=? ORDER BY id",[s.company,vendorId,s.fy.id,s.to]);
 for(const o of openings){
  const h=headers.filter(h=>same(h.id,o.opening_journal_entry_id));
  if(h.length!==1||h[0].date!==o.date)fail("REPORT_VENDOR_OPENING_UNLINKED");
  events.push({id:"O"+o.id,date:o.date,type:"ANNUAL OPENING",reference:o.reference,signed:money(o.exact_amount)*(o.direction==="CREDIT"?1n:-1n)});
 }
 for(const o of data.openings.filter(o=>o.entity_type==="vendor"&&same(o.entity_id,vendorId))){
  const h=headers.filter(h=>same(h.id,o.journal_entry_id));if(!h.length)continue;
  events.push({id:"E"+o.id,date:h[0].date,type:"OPENING ADJUSTMENT",reference:h[0].journal_no,signed:-money(o.signed_delta)});
 }
 const reversals=await q(cx,"SELECT r.id,r.reversal_journal_entry_id,DATE_FORMAT(r.reversal_date,'%Y-%m-%d') date,CAST(r.amount AS CHAR) amount FROM annual_subledger_allocation_reversals r JOIN annual_subledger_allocations a ON a.id=r.allocation_id AND a.company_id=r.company_id WHERE r.company_id=? AND a.vendor_id=? AND r.financial_year_id=? AND r.reversal_date<=? ORDER BY r.id",[s.company,vendorId,s.fy.id,s.to]);
 for(const r of reversals){
  const h=headers.filter(h=>same(h.id,r.reversal_journal_entry_id));
  if(h.length!==1||h[0].source_type!=="annual_settlement_reversal"||h[0].date!==r.date)fail("REPORT_VENDOR_REVERSAL_UNLINKED");
  events.push({id:"R"+r.id,date:r.date,type:"ANNUAL PAYMENT REVERSAL",reference:h[0].journal_no,signed:money(r.amount)});
 }
 events.sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
 let balance=events.filter(e=>e.date<s.from).reduce((n,e)=>n+e.signed,0n);
 const opening=balance;
 const entries=events.filter(e=>e.date>=s.from).map(e=>{balance+=e.signed;return {date:e.date,type:e.type,reference:e.reference,debit:decimal(e.signed>0n?e.signed:0n),credit:decimal(e.signed<0n?-e.signed:0n),balance:decimal(balance)}});
 return {success:true,basis:"AUTHORITATIVE_VENDOR_LINKAGE",money_format:"decimal-string",vendor:vendors[0],financial_year:s.fy,opening_balance:decimal(opening),closing_balance:decimal(balance),data:entries};
}
module.exports={statement};
