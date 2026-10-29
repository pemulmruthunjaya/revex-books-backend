"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const r=require("../services/authoritativeAccountingReportService"),{scenario}=require("./helpers/authoritativeReportScenario");
const prepare=()=>{const d=scenario();d.s=r.scope(9,{financial_year_id:15,from_date:"2026-10-17",to_date:"2026-10-24"},[d.fy]);d.lines=r.validateLedger(d.s,d.accounts,d.headers,d.details);return d};
test("deterministic scenario: TB 6720, profit800, assets5520, liabilities2720, equity2800",()=>{
 const d=prepare(),tb=r.render("trial-balance",d.s,d.accounts,d.lines),pl=r.render("profit-loss",d.s,d.accounts,d.lines),bs=r.render("balance-sheet",d.s,d.accounts,d.lines);
 assert.deepEqual(tb.totals,{debit:"6720.00",credit:"6720.00",difference:"0.00"});
 assert.deepEqual(pl.summary,{total_income:"2000.00",total_expense:"1200.00",net_profit:"800.00",status:"PROFIT"});
 assert.deepEqual(bs.totals,{totalAssets:"5520.00",totalLiabilities:"2720.00",totalEquity:"2800.00",totalLiabilitiesAndEquity:"5520.00"});
 assert.equal(bs.currentYearProfit,"800.00");
 const expected={1:"2000.00",2:"1800.00",3:"1180.00",4:"540.00",5:"-2360.00",6:"0.00",7:"-360.00",8:"-2000.00",9:"-2000.00",10:"1200.00"};
 for(const [id,balance]of Object.entries(expected))assert.equal(tb.data.find(x=>x.id===id).closing_balance,balance);
});
test("journal effective date controls opening; detail creation timestamp is irrelevant",()=>{
 const d=prepare();d.s.from="2026-10-22";
 const bank=r.ledger(d.s,d.accounts[0],d.lines);
 assert.equal(bank.opening_balance,"820.00");assert.equal(bank.closing_balance,"2000.00");
 assert.equal(bank.transactions.length,1);assert.equal(bank.transactions[0].date,"2026-10-23");
 const ap=r.ledger(d.s,d.accounts[4],d.lines);assert.equal(ap.closing_balance,"2360.00");assert.equal(ap.normal_balance,"CREDIT");
});
test("balanced annual transfer counts retained profit once; P&L excludes close",()=>{
 const d=scenario();d.journal("2027-03-31","annual_fy_close",1,[[9,200000,0],[10,0,120000],[11,0,80000]]);
 const s=r.scope(9,{financial_year_id:15},[d.fy]),lines=r.validateLedger(s,d.accounts,d.headers,d.details);
 assert.equal(r.render("profit-loss",s,d.accounts,lines).summary.net_profit,"800.00");
 const bs=r.render("balance-sheet",s,d.accounts,lines);assert.equal(bs.currentYearProfit,"0.00");assert.equal(bs.totals.totalEquity,"2800.00");
});
for(const [name,mutate]of [
 ["draft",d=>d.headers[0].status=0],["unbalanced",d=>d.details[0].debit="2000.01"],
 ["cross-tenant detail",d=>d.details[0].account_company_id=10],["cross-tenant account",d=>d.accounts[0].company_id=10],
 ["wrong FY",d=>d.headers[0].financial_year_id=16],["backdated outside FY",d=>d.headers[0].date="2025-01-01"],
 ["future past cutoff",d=>d.headers[0].date="2027-01-01"],["duplicate detail",d=>d.details.push({...d.details[0]})]
])test(name+" fails before apparently valid totals",()=>{const d=prepare();mutate(d);assert.throws(()=>r.validateLedger(d.s,d.accounts,d.headers,d.details));});
test("FY selection never clamps dates or accepts overlap/cross-company",()=>{
 const d=prepare();
 for(const filters of [{},{financial_year_id:17},{financial_year_id:15,from_date:"2025-04-01",to_date:"2026-10-24"}])assert.throws(()=>r.scope(9,filters,[d.fy]));
 assert.throws(()=>r.scope(9,{financial_year_id:15},[d.fy,{...d.fy,id:16}]),{code:"REPORT_FINANCIAL_YEAR_OVERLAP"});
 assert.throws(()=>r.scope(10,{financial_year_id:15},[d.fy]),{code:"REPORT_TENANT_MISMATCH"});
});
test("fixed point and deterministic chronology retain exact cents",()=>{
 assert.equal(r.decimal(r.money("0.10")+r.money("0.20")),"0.30");
 assert.throws(()=>r.money("1.001"));
 const d=prepare();assert.deepEqual(r.validateLedger(d.s,d.accounts,[...d.headers].reverse(),[...d.details].reverse()),d.lines);
});
test("customer statement uses IDs and emits one receipt regardless of allocation count",async()=>{
 const d=prepare();d.openings=[];
 const first=d.headers.find(h=>String(h.id)===String(d.invoiceJournal));first.total_debit='1180.00';first.total_credit='1180.00';
 for(const line of d.details.filter(l=>String(l.journal_entry_id)===String(d.invoiceJournal))){line.debit=r.decimal(r.money(line.debit)/2n);line.credit=r.decimal(r.money(line.credit)/2n);}
 d.journal('2026-10-22','sales_invoice',2,[[3,118000,0],[9,0,100000],[7,0,18000]]);d.lines=r.validateLedger(d.s,d.accounts,d.headers,d.details);
 const ar=require("../services/accountsReceivableResolver"),old=ar.resolveAccountsReceivable;ar.resolveAccountsReceivable=async()=>({id:"3"});
 const calls=[],cx={async query(sql,args){
  calls.push(sql);assert.match(sql,/^SELECT/);assert.doesNotMatch(sql,/customer_name\s*=/);
  if(sql.includes("FROM customers WHERE"))return [[{id:args[1],company_id:9,name:"Identical name"}]];
  if(sql.includes("FROM invoices i"))return [[{id:1,company_id:9,customer_id:1,customer_company_id:9,financial_year_id:15,invoice_number:"SYN-INV",date:"2026-10-22",amount:"1180.00"},{id:2,company_id:9,customer_id:1,customer_company_id:9,financial_year_id:15,invoice_number:"SYN-INV-2",date:"2026-10-22",amount:"1180.00"}]];
  if(sql.includes("FROM receipt_entries r"))return [[{id:1,company_id:9,customer_id:1,customer_company_id:9,journal_entry_id:d.receiptJournal,receipt_type:"CUSTOMER",received_from_account_id:3,date:"2026-10-23",exact_amount:"1180.00",receipt_number:"SYN-REC"}]];
  if(sql.includes("FROM payments p"))return [[{id:1,company_id:9,invoice_id:1,receipt_entry_id:1,amount:"590.00",financial_year_id:15,date:"2026-10-23"},{id:2,company_id:9,invoice_id:2,receipt_entry_id:1,amount:"590.00",financial_year_id:15,date:"2026-10-23"}]];
  return [[]];
 }};
 try{
  const service=require("../services/authoritativeCustomerStatement");
  const out=await service.statement(cx,d,"1");assert.equal(out.summary.closing_balance,"1180.00");assert.equal(out.data.filter(x=>x.type==="PAYMENT").length,1);
  assert.equal((await service.statement(cx,d,"2")).summary.closing_balance,"0.00");
 }finally{ar.resolveAccountsReceivable=old}
});

test('annual opening and partial settlement retain exact party linkage; mismatches fail closed',async()=>{
 const customer=require('../services/authoritativeCustomerStatement'),ar=require('../services/accountsReceivableResolver'),saved=ar.resolveAccountsReceivable;
 ar.resolveAccountsReceivable=async()=>({id:3});
 const base={s:{company:'9',fy:{id:15,start_date:'2026-04-01'},from:'2026-04-01',to:'2026-10-24'},openings:[],headers:[{id:1,date:'2026-04-01',source_type:'annual_fy_opening'},{id:2,date:'2026-10-20',source_type:'annual_settlement'}],lines:[{journal_id:1,account_id:3,signed_minor:10000n},{journal_id:2,account_id:3,signed_minor:-4000n}]};
 const opening={id:1,customer_id:1,entry_kind:'ORIGINAL',direction:'DEBIT',origin:'ANNUAL_CARRY_FORWARD',opening_journal_entry_id:1,date:'2026-04-01',exact_amount:'100.00'};
 const receipt={id:1,customer_id:1,customer_company_id:9,journal_entry_id:2,receipt_type:'CUSTOMER',received_from_account_id:3,date:'2026-10-20',exact_amount:'40.00'};
 const allocation={id:1,customer_id:1,receipt_entry_id:1,opening_customer_id:1,opening_company_id:9,opening_financial_year_id:15,journal_entry_id:2,receipt_journal_entry_id:2,receipt_company_id:9,exact_amount:'40.00'};
 const run=async(mutator=()=>{})=>{const o={...opening},a={...allocation},p={...receipt},d={...base,lines:base.lines.map(l=>({...l}))};mutator(o,a,p,d);
  const cx={async query(sql,args){assert.match(sql,/^SELECT/);if(sql.includes('FROM customers WHERE'))return [[{id:args[1],company_id:9,name:'Same name'}]];if(sql.includes('FROM receipt_entries r'))return [[p]];if(sql.includes('FROM annual_subledger_allocations a'))return [[a]];if(sql.includes('FROM subledger_opening_items o'))return [[o]];return [[]];}};
  return customer.statement(cx,d,'1');};
 try{
  assert.equal((await run()).summary.closing_balance,'60.00');
  for(const change of [(_,a)=>a.opening_company_id=10,(_,a)=>a.opening_customer_id=2,(_,a)=>a.opening_financial_year_id=16,(_,a)=>a.exact_amount='40.01',(_,a)=>a.receipt_journal_entry_id=1,(_,a,p)=>p.received_from_account_id=2,(o)=>o.exact_amount='99.00',(_,a,p,d)=>d.lines.push({journal_id:9,account_id:3,signed_minor:1n})])await assert.rejects(run(change));
 }finally{ar.resolveAccountsReceivable=saved;}
});

test('unsafe numeric IDs fail closed; exact BIGINT strings preserve ordering',()=>{
 const d=prepare();d.details[0].id=9007199254740992;assert.throws(()=>r.validateLedger(d.s,d.accounts,d.headers,d.details),{code:'REPORT_SCOPE_REQUIRED'});
 d.details[0].id='9007199254740993';assert.ok(r.validateLedger(d.s,d.accounts,d.headers,d.details).some(l=>l.id==='9007199254740993'));
});

test('party master openings require exact tenant-scoped immutable event evidence, never an estimate',()=>{
 for(const entity of ['customer','vendor']){
  const party={id:'1',company_id:'9',opening_balance:'200.00',opening_balance_type:'to_collect'};
  const event={entity_type:entity,entity_id:'1',company_id:'9',signed_delta:'200.00'};
  r.validatePartyOpenings('9',entity,[party],[event]);
  r.validatePartyOpenings('9',entity,[{...party,opening_balance_type:'to_pay'}],[{...event,signed_delta:'-200.00'}]);
  r.validatePartyOpenings('9',entity,[{...party,opening_balance:'0.00'}],[]);
  r.validatePartyOpenings('9',entity,[party],[{...event,signed_delta:'250.00'},{...event,signed_delta:'-50.00'}]);
  for(const [parties,events]of [
   [[party],[]],[[party],[{...event,signed_delta:'199.99'}]],[[party],[{...event,company_id:'10'}]],
   [[{...party,company_id:'10'}],[event]],[[{...party,opening_balance:null}],[event]],
   [[{...party,opening_balance_type:'unknown'}],[event]],[[{...party,opening_balance:'-200.00'}],[event]],
   [[party,party],[event]],[[],[event]],[[party],[{...event,entity_id:'2'}]]
  ])assert.throws(()=>r.validatePartyOpenings('9',entity,parties,events),{code:'REPORT_PARTY_OPENING_INCOMPLETE'});
 }
});
