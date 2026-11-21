"use strict";
// One read-only accounting snapshot. No operational-document estimates.
const gl=require("./inventoryGlService"), annual=require("./annualSubledgerService"), math=require("./inventoryValuationMath");
const fail=code=>{throw Object.assign(new Error("Authoritative accounting report is not ready"),{code,status:409});};
const ident=value=>{const s=String(value??"");if((typeof value==="number"&&!Number.isSafeInteger(value))||!/^[1-9]\d*$/.test(s)||BigInt(s)>18446744073709551615n)fail("REPORT_SCOPE_REQUIRED");return s;};
const money=value=>annual.minor(String(value));
const decimal=value=>annual.money(value);
const same=(a,b)=>String(a)===String(b);
const order=(a,b)=>a.date.localeCompare(b.date)||(BigInt(a.journal_id)<BigInt(b.journal_id)?-1:BigInt(a.journal_id)>BigInt(b.journal_id)?1:BigInt(a.id)<BigInt(b.id)?-1:BigInt(a.id)>BigInt(b.id)?1:0);
function scope(company,filters,years){
 company=ident(company);
 if(years.some(y=>!same(y.company_id,company)))fail("REPORT_TENANT_MISMATCH");
 const from=filters.from_date==null?null:math.date(filters.from_date),to=filters.to_date==null?null:math.date(filters.to_date);
 const chosen=filters.financial_year_id==null?years.filter(y=>from&&to&&from>=y.start_date&&to<=y.end_date):years.filter(y=>same(y.id,ident(filters.financial_year_id)));
 if(chosen.length!==1)fail("REPORT_FINANCIAL_YEAR_REQUIRED");
 const fy=chosen[0],start=from||fy.start_date,end=to||fy.end_date;
 if(start>end||start<fy.start_date||end>fy.end_date)fail("REPORT_DATE_OUTSIDE_FINANCIAL_YEAR");
 if(years.some(y=>!same(y.id,fy.id)&&y.start_date<=fy.end_date&&y.end_date>=fy.start_date))fail("REPORT_FINANCIAL_YEAR_OVERLAP");
 return {company,fy,from:start,to:end};
}
function validateLedger(s,accounts,headers,details){
 for(const a of accounts)ident(a.id);
 for(const h of headers){ident(h.id);ident(h.financial_year_id);}
 for(const d of details){ident(d.id);ident(d.journal_entry_id);ident(d.account_id);}
 const accountMap=new Map(accounts.map(a=>[String(a.id),a]));
 if(accountMap.size!==accounts.length||accounts.some(a=>!same(a.company_id,s.company)||!["ASSET","LIABILITY","EQUITY","INCOME","EXPENSE"].includes(a.account_type)))fail("REPORT_ACCOUNT_INCOMPATIBLE");
 const lines=[],seen=new Set();
 for(const h of headers){
  if(!same(h.company_id,s.company)||!same(h.financial_year_id,s.fy.id)||h.date<s.fy.start_date||h.date>s.to||String(h.status)!=="1"||seen.has(String(h.id)))fail("REPORT_JOURNAL_INVALID");
  seen.add(String(h.id));
  let debit=0n,credit=0n;
  const ds=details.filter(d=>same(d.journal_entry_id,h.id));
  if(ds.length<2)fail("REPORT_JOURNAL_INVALID");
  for(const d of ds){
   const a=accountMap.get(String(d.account_id));
   if(!a||!same(d.account_company_id,s.company))fail("REPORT_JOURNAL_TENANT_MISMATCH");
   const dr=money(d.debit),cr=money(d.credit);
   if(dr<0n||cr<0n||(dr>0n&&cr>0n))fail("REPORT_JOURNAL_INVALID");
   debit+=dr;credit+=cr;
   lines.push({...d,date:h.date,journal_id:String(h.id),journal_no:h.journal_no,source_type:h.source_type,source_id:h.source_id,narration:h.narration,debit_minor:dr,credit_minor:cr,signed_minor:dr-cr});
  }
  if(debit!==credit||debit!==money(h.total_debit)||credit!==money(h.total_credit))fail("REPORT_JOURNAL_UNBALANCED");
 }
 if(details.length!==lines.length||new Set(lines.map(l=>String(l.id))).size!==lines.length)fail("REPORT_JOURNAL_INVALID");
 return lines.sort(order);
}
function render(kind,s,accounts,lines){
 const base={success:true,basis:"AUTHORITATIVE_FY_JOURNALS",money_format:"decimal-string",financial_year:{id:s.fy.id,code:s.fy.code,start_date:s.fy.start_date,end_date:s.fy.end_date},filters:{from_date:s.from,to_date:s.to,financial_year_id:s.fy.id}};
 const totals=accounts.map(a=>{
  const own=lines.filter(l=>same(l.account_id,a.id)),opening=own.filter(l=>l.date<s.from).reduce((n,l)=>n+l.signed_minor,0n);
  const period=own.filter(l=>l.date>=s.from),debit=period.reduce((n,l)=>n+l.debit_minor,0n),credit=period.reduce((n,l)=>n+l.credit_minor,0n);
  return {...a,opening,debit,credit,closing:opening+debit-credit};
 });
 if(kind==="trial-balance"){
  const dr=totals.reduce((n,a)=>n+(a.closing>0n?a.closing:0n),0n),cr=totals.reduce((n,a)=>n+(a.closing<0n?-a.closing:0n),0n);
  if(dr!==cr)fail("REPORT_TRIAL_BALANCE_UNBALANCED");
  return {...base,data:totals.map(a=>({id:a.id,account_code:a.account_code,account_name:a.account_name,account_type:a.account_type,opening_balance:decimal(a.opening),period_debit:decimal(a.debit),period_credit:decimal(a.credit),closing_balance:decimal(a.closing),debit:decimal(a.closing>0n?a.closing:0n),credit:decimal(a.closing<0n?-a.closing:0n)})),totals:{debit:decimal(dr),credit:decimal(cr),difference:"0.00"}};
 }
 const profitLines=lines.filter(l=>kind!=="profit-loss"||(l.date>=s.from&&!["annual_fy_opening","annual_fy_close"].includes(l.source_type)));
 const sum=a=>profitLines.filter(l=>same(l.account_id,a.id)).reduce((n,l)=>n+l.signed_minor,0n);
 const income=accounts.filter(a=>a.account_type==="INCOME"),expense=accounts.filter(a=>a.account_type==="EXPENSE");
 const revenue=-income.reduce((n,a)=>n+sum(a),0n),cost=expense.reduce((n,a)=>n+sum(a),0n),profit=revenue-cost;
 if(kind==="profit-loss")return {...base,summary:{total_income:decimal(revenue),total_expense:decimal(cost),net_profit:decimal(profit),status:profit>=0n?"PROFIT":"LOSS"},income_accounts:income.map(a=>({...a,amount:decimal(-sum(a))})),expense_accounts:expense.map(a=>({...a,amount:decimal(sum(a))}))};
 const balance=type=>totals.filter(a=>a.account_type===type).reduce((n,a)=>n+(type==="ASSET"?a.closing:-a.closing),0n);
 const assets=balance("ASSET"),liabilities=balance("LIABILITY"),equity=balance("EQUITY")+profit;
 if(assets!==liabilities+equity)fail("REPORT_BALANCE_SHEET_UNBALANCED");
 const group=type=>totals.filter(a=>a.account_type===type).map(a=>({id:a.id,account_code:a.account_code,account_name:a.account_name,account_type:a.account_type,balance:decimal(type==="ASSET"?a.closing:-a.closing)}));
 return {...base,assets:group("ASSET"),liabilities:group("LIABILITY"),equity:group("EQUITY"),currentYearProfit:decimal(profit),totals:{totalAssets:decimal(assets),totalLiabilities:decimal(liabilities),totalEquity:decimal(equity),totalLiabilitiesAndEquity:decimal(liabilities+equity)}};
}
function ledger(s,account,lines){
 const own=lines.filter(l=>same(l.account_id,account.id)),normal=["ASSET","EXPENSE"].includes(account.account_type)?1n:-1n;
 const opening=own.filter(l=>l.date<s.from).reduce((n,l)=>n+l.signed_minor,0n);
 let running=opening;
 const period=own.filter(l=>l.date>=s.from);
 const transactions=period.map(l=>{running+=l.signed_minor;return {id:l.id,journal_id:l.journal_id,journal_no:l.journal_no,date:l.date,narration:l.description||l.narration,debit:decimal(l.debit_minor),credit:decimal(l.credit_minor),balance:decimal(running*normal),source_type:l.source_type,source_id:l.source_id,financial_year_id:s.fy.id};});
 return {success:true,basis:"AUTHORITATIVE_FY_JOURNALS",money_format:"decimal-string",account,financial_year:s.fy,filters:{from_date:s.from,to_date:s.to},normal_balance:normal===1n?"DEBIT":"CREDIT",opening_balance:decimal(opening*normal),total_debit:decimal(period.reduce((n,l)=>n+l.debit_minor,0n)),total_credit:decimal(period.reduce((n,l)=>n+l.credit_minor,0n)),closing_balance:decimal(running*normal),transactions};
}
function validatePartyOpenings(company,entity,parties,openings){
 const events=openings.filter(o=>o.entity_type===entity),ids=new Set();
 for(const party of parties){
  ident(party.id);
  if(!same(party.company_id,company)||ids.has(String(party.id))||!['to_collect','to_pay'].includes(party.opening_balance_type)||party.opening_balance==null)fail('REPORT_PARTY_OPENING_INCOMPLETE');
  ids.add(String(party.id));
  const amount=money(party.opening_balance);
  if(amount<0n)fail('REPORT_PARTY_OPENING_INCOMPLETE');
  const expected=amount*(party.opening_balance_type==='to_pay'?-1n:1n);
  const own=events.filter(o=>same(o.entity_id,party.id));
  if(own.some(o=>!same(o.company_id,company))||own.reduce((sum,o)=>sum+money(o.signed_delta),0n)!==expected)fail('REPORT_PARTY_OPENING_INCOMPLETE');
 }
 if(events.some(o=>!ids.has(String(o.entity_id))))fail('REPORT_PARTY_OPENING_INCOMPLETE');
}
const rows=async(cx,sql,args)=>(await cx.query(sql,args))[0];
async function load(cx,company,filters){
 const years=await rows(cx,"SELECT id,company_id,code,DATE_FORMAT(start_date,'%Y-%m-%d') start_date,DATE_FORMAT(end_date,'%Y-%m-%d') end_date,status FROM financial_years WHERE company_id=? ORDER BY start_date,id",[company]);
 const s=scope(company,filters,years),cutover=await gl.cutover(cx,company);
 if(!cutover||s.from<cutover.date)fail("REPORT_CUTOVER_REQUIRED");
 const proof=await gl.inspect(cx,company,s.to);
 if(!proof.ready)fail("REPORT_GL_RECONCILIATION_REQUIRED");
 const accounts=await rows(cx,"SELECT id,company_id,account_code,account_name,account_type,CAST(opening_balance AS CHAR) opening_balance,balance_type,status FROM accounts WHERE company_id=? ORDER BY id",[company]);
 const headers=await rows(cx,"SELECT id,company_id,financial_year_id,journal_no,DATE_FORMAT(journal_date,'%Y-%m-%d') date,narration,CAST(total_debit AS CHAR) total_debit,CAST(total_credit AS CHAR) total_credit,status,source_type,source_id FROM journal_entries WHERE company_id=? AND financial_year_id=? AND journal_date<=? ORDER BY journal_date,id",[company,s.fy.id,s.to]);
 const details=await rows(cx,"SELECT d.id,d.journal_entry_id,d.account_id,a.company_id account_company_id,CAST(d.debit AS CHAR) debit,CAST(d.credit AS CHAR) credit,d.description FROM journal_entry_details d JOIN journal_entries j ON j.id=d.journal_entry_id LEFT JOIN accounts a ON a.id=d.account_id AND a.company_id=j.company_id WHERE j.company_id=? AND j.financial_year_id=? AND j.journal_date<=? ORDER BY j.journal_date,j.id,d.id",[company,s.fy.id,s.to]);
 const bad=await rows(cx,"SELECT j.id FROM journal_entries j LEFT JOIN financial_years f ON f.id=j.financial_year_id AND f.company_id=j.company_id WHERE j.company_id=? AND j.journal_date<=? AND (f.id IS NULL OR j.journal_date<f.start_date OR j.journal_date>f.end_date) LIMIT 1",[company,s.to]);
 if(bad.length)fail("REPORT_JOURNAL_FY_MISMATCH");
 const openings=await rows(cx,"SELECT o.*,j.company_id journal_company_id,j.source_type,j.source_id,j.status journal_status FROM opening_balance_events o LEFT JOIN journal_entries j ON j.id=o.journal_entry_id AND j.company_id=o.company_id WHERE o.company_id=? ORDER BY o.id",[company]);
 for(const o of openings){
  if(!same(o.journal_company_id,company)||o.source_type!=="opening_balance"||!same(o.source_id,o.id)||String(o.journal_status)!=="1")fail("REPORT_OPENING_INCOMPLETE");
  const legs=await rows(cx,"SELECT d.account_id,a.company_id,a.account_type,CAST(d.debit AS CHAR) debit,CAST(d.credit AS CHAR) credit FROM journal_entry_details d LEFT JOIN accounts a ON a.id=d.account_id WHERE d.journal_entry_id=? ORDER BY d.id",[o.journal_entry_id]);
  const target=legs.filter(l=>same(l.account_id,o.target_account_id)),other=legs.filter(l=>!same(l.account_id,o.target_account_id));
  if(legs.length!==2||legs.some(l=>!same(l.company_id,company))||target.length!==1||other.length!==1||other[0].account_type!=="EQUITY"||money(target[0].debit)-money(target[0].credit)!==money(o.signed_delta)||money(other[0].debit)-money(other[0].credit)!==-money(o.signed_delta))fail("REPORT_OPENING_INCOMPLETE");
 }
 for(const a of accounts){
  if(!["DEBIT","CREDIT"].includes(a.balance_type)||a.opening_balance==null)fail("REPORT_OPENING_INCOMPLETE");
  const expected=money(a.opening_balance)*(a.balance_type==="CREDIT"?-1n:1n);
  if(expected!==openings.filter(o=>o.entity_type==="account"&&same(o.entity_id,a.id)).reduce((n,o)=>n+money(o.signed_delta),0n))fail("REPORT_OPENING_INCOMPLETE");
 }
 for(const [entity,table]of [['customer','customers'],['vendor','vendors']]){
  const parties=await rows(cx,'SELECT id,company_id,CAST(opening_balance AS CHAR) opening_balance,opening_balance_type FROM '+table+' WHERE company_id=? ORDER BY id',[company]);
  validatePartyOpenings(company,entity,parties,openings);
 }
 const prior=await rows(cx,"SELECT id FROM journal_entries WHERE company_id=? AND journal_date<? LIMIT 1",[company,s.fy.start_date]);
 if(prior.length){
  const runs=await rows(cx,"SELECT id FROM financial_year_close_runs WHERE company_id=? AND destination_financial_year_id=? AND status='FINALIZED'",[company,s.fy.id]);
  if(runs.length!==1)fail("REPORT_ANNUAL_OPENING_REQUIRED");
 }
 const lines=validateLedger(s,accounts,headers,details);
 const vendorPayments=await rows(cx,"SELECT vp.id,vp.company_id,vp.vendor_id,v.company_id vendor_company_id,vp.bill_id,b.company_id bill_company_id,b.vendor_id bill_vendor_id,vp.journal_entry_id,vp.financial_year_id,DATE_FORMAT(vp.payment_date,'%Y-%m-%d') date,CAST(vp.amount AS CHAR) amount,vp.status FROM vendor_payments vp LEFT JOIN vendors v ON v.id=vp.vendor_id AND v.company_id=vp.company_id LEFT JOIN bills b ON b.id=vp.bill_id AND b.company_id=vp.company_id WHERE vp.company_id=? AND vp.payment_date BETWEEN ? AND ? ORDER BY vp.id",[company,s.fy.start_date,s.to]);
 for(const p of vendorPayments){
  const hs=headers.filter(h=>same(h.id,p.journal_entry_id));
  if(!same(p.vendor_company_id,company)||!same(p.financial_year_id,s.fy.id)||p.status!=="SUCCESS"||hs.length!==1||hs[0].date!==p.date||
   (p.bill_id!=null&&(!same(p.bill_company_id,company)||!same(p.bill_vendor_id,p.vendor_id)))||
   lines.filter(l=>same(l.journal_id,p.journal_entry_id)&&same(l.account_id,proof.account_roles.ACCOUNTS_PAYABLE)).reduce((n,l)=>n+l.signed_minor,0n)!==money(p.amount))fail("REPORT_VENDOR_PAYMENT_UNLINKED");
 }
 return {s,accounts,headers,lines,proof,openings};
}
async function report(pool,company,filters,kind){
 company=ident(company);let cx;
 try{
  cx=await pool.getConnection();
  await cx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await cx.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
  const data=await load(cx,company,filters),{s,accounts,lines,proof}=data;
  data.customerEvents=await require("./authoritativeCustomerStatement").loadSources(cx,data);
  const vendors=await rows(cx,"SELECT id FROM vendors WHERE company_id=? ORDER BY id",[company]);
  const vendorReports=new Map();let vendorTotal=0n;
  for(const vendor of vendors){
   const result=await require("./authoritativeVendorStatement").statement(cx,data,String(vendor.id));
   vendorTotal+=money(result.closing_balance);vendorReports.set(String(vendor.id),result);
  }
  const payable=-lines.filter(l=>same(l.account_id,proof.account_roles.ACCOUNTS_PAYABLE)).reduce((n,l)=>n+l.signed_minor,0n);
  if(vendorTotal!==payable)fail("REPORT_VENDOR_CONTROL_MISMATCH");
  if(kind==="cash-book"||kind==="bank-book")return await require("./authoritativeCashBankBook").book(cx,data,kind==="cash-book"?"CASH":"BANK");
  if(kind==="ledger"){
   const matching=accounts.filter(a=>same(a.id,ident(filters.account_id)));
   if(matching.length!==1)fail("REPORT_ACCOUNT_NOT_FOUND");
   return ledger(s,matching[0],lines);
  }
  if(kind==="customer-statement")return await require("./authoritativeCustomerStatement").statement(cx,data,ident(filters.customer_id));
  if(kind==="vendor-statement"){
   const result=vendorReports.get(ident(filters.vendor_id));if(!result)fail("REPORT_VENDOR_NOT_FOUND");return result;
  }
  if(kind==="stock-movement"){
   const v=require("./inventoryValuationService"),products=await rows(cx,"SELECT id,name,sku,unit FROM products WHERE company_id=? ORDER BY id",[company]);
   const selected=filters.product_id==null?products:products.filter(p=>same(p.id,ident(filters.product_id)));
   if(filters.product_id!=null&&selected.length!==1)fail("REPORT_PRODUCT_NOT_FOUND");
   const movements=[];let opening=0n,current=0n,ins=0n,outs=0n;
   for(const product of selected){
    const evidence=await v.records(cx,{company_id:company,product_id:product.id},false),replay=v.projection(evidence);let previous=0n;
    for(const result of replay.results){
     const source=evidence.filter(r=>same(r.id,result.id));if(source.length!==1)fail("REPORT_INVENTORY_LINK_MISSING");
     const record=source[0],date=record.kind==="ISSUE"?record.effective_date:v.appliedBasis(evidence,record).effective_date;
     const quantity=math.quantity(result.quantity),delta=quantity-previous;previous=quantity;
     if(date>s.to)continue;
     current+=delta;if(date<s.from){opening+=delta;continue;}
     const incoming=delta>0n?delta:0n,outgoing=delta<0n?-delta:0n;ins+=incoming;outs+=outgoing;
     movements.push({id:record.id,replay_order:movements.length,product_id:product.id,product_name:product.name,sku:product.sku,unit:product.unit,movement_date:date,movement_type:record.kind,source_type:record.document_type,source_id:record.document_id,source_line:record.source_line,in_qty:math.decimal(incoming),out_qty:math.decimal(outgoing),amount:decimal(BigInt(result.cost_minor)),remaining_quantity:result.quantity,remaining_value:decimal(BigInt(result.value_minor))});
    }
   }
   movements.sort((a,b)=>a.movement_date.localeCompare(b.movement_date)||(BigInt(a.product_id)<BigInt(b.product_id)?-1:BigInt(a.product_id)>BigInt(b.product_id)?1:a.replay_order-b.replay_order));
   return {success:true,basis:"IMMUTABLE_WEIGHTED_AVERAGE_GL",money_format:"decimal-string",financial_year:s.fy,filters:{from_date:s.from,to_date:s.to},summary:{products:selected.length,opening_stock:math.decimal(opening),stock_in:math.decimal(ins),stock_out:math.decimal(outs),net_movement:(ins>=outs?"":"-")+math.decimal(ins>=outs?ins-outs:outs-ins),current_stock:math.decimal(current)},data:movements};
  }
  if(kind==="inventory"){
   const products=await rows(cx,"SELECT id,name,sku,unit FROM products WHERE company_id=? ORDER BY id",[company]);
   let total=0n;
   const items=proof.inventory.map(v=>{
    const product=products.filter(p=>same(p.id,v.product_id));if(product.length!==1)fail("REPORT_INVENTORY_LINK_MISSING");
    const q=math.quantity(v.quantity_at_cutoff),value=money(v.valuation_amount);
    if(value<0n||(!q&&value))fail("REPORT_INVENTORY_INVALID");total+=value;
    const unit=q?math.halfUp(value*1000000n,q):0n;
    return {...product[0],stock:v.quantity_at_cutoff,quantity:v.quantity_at_cutoff,purchase_value:decimal(value),valuation_amount:decimal(value),moving_average:decimal(unit)};
   });
   const actual=lines.filter(l=>same(l.account_id,proof.account_roles.INVENTORY)).reduce((n,l)=>n+l.signed_minor,0n);
   if(actual!==total)fail("REPORT_INVENTORY_GL_MISMATCH");
   return {success:true,basis:"IMMUTABLE_WEIGHTED_AVERAGE_GL",money_format:"decimal-string",financial_year:s.fy,filters:{from_date:s.from,to_date:s.to},summary:{total_products:items.length,total_stock:math.decimal(items.reduce((n,p)=>n+math.quantity(p.quantity),0n)),purchase_value:decimal(total)},data:items,reconciliation_fingerprint:proof.fingerprint};
  }
  const rendered=render(kind==="profit-summary"?"profit-loss":kind,s,accounts,lines);
  if(kind==="profit-summary")return {...rendered,total_sales:rendered.summary.total_income,total_purchase:rendered.summary.total_expense,profit:rendered.summary.net_profit,legacy_field_semantics:{total_purchase:"journal expense including COGS, not purchase-document totals"}};
  return {...rendered,reconciliation_fingerprint:proof.fingerprint};
 }finally{
  if(cx){try{await cx.rollback();}catch{cx.destroy();cx=null;fail("REPORT_SNAPSHOT_CLEANUP_FAILED");}finally{cx?.release();}}
 }
}
module.exports={validatePartyOpenings,report,load,scope,validateLedger,render,ledger,money,decimal,same,fail};
