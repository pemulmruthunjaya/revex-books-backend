"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {resolveAnnualSettlementAccount:resolve}=require("../services/annualSettlementAccountResolver");
const annual=require("../services/annualSubledgerService");
const options={companyId:9,fyId:15,accountId:50,businessDate:"2026-10-21"};
const role=()=>({assignment_id:1,company_id:9,account_id:50,role:"CASH",effective_to_financial_year_id:null,from_company_id:9,from_date:"2026-04-01",to_company_id:null,to_date:null});
function fixture(rows=[role()],change={}){
 const calls=[];
 const account={id:50,company_id:9,status:1,account_type:"ASSET",...change};
 const fy={id:15,company_id:9,status:"OPEN",start_date:"2026-04-01",end_date:"2027-03-31"};
 return {calls,async query(sql){
  calls.push(sql);assert.match(sql,/^SELECT/);
  if(sql.includes("assignment_id"))return [rows];
  if(sql.includes("FROM financial_years"))return [[fy]];
  if(sql.includes("FROM accounts"))return [[account]];
  throw Error("unexpected query");
 }};
}
const faults=[
 ["missing",[]],
 ["duplicate",[role(),role()],"ANNUAL_ACCOUNT_ROLE_AMBIGUOUS"],
 ["overlap",[role(),{...role(),assignment_id:2,from_date:"2025-04-01"}],"ANNUAL_ACCOUNT_ROLE_AMBIGUOUS"],
 ["CASH and BANK",[role(),{...role(),assignment_id:2,role:"BANK"}],"ANNUAL_ACCOUNT_ROLE_AMBIGUOUS"],
 ["future",[{...role(),from_date:"2027-04-01"}]],
 ["expired",[{...role(),effective_to_financial_year_id:14,to_company_id:9,to_date:"2026-03-31"}]],
 ["cross-company",[{...role(),company_id:10}]],
 ["wrong start FY tenant",[{...role(),from_company_id:10}]],
 ["wrong end FY tenant",[{...role(),effective_to_financial_year_id:15,to_company_id:10,to_date:"2027-03-31"}]],
 ["missing end FY",[{...role(),effective_to_financial_year_id:15}]],
 ["inactive",[role()],undefined,{status:0}],
 ["non-ASSET",[role()],undefined,{account_type:"LIABILITY"}],
 ["wrong account tenant",[role()],undefined,{company_id:10}]
];
for(const [label,rows,code,change]of faults)test(label+" fails closed in read-only preview and locked resolution",async()=>{
 for(const lock of [false,true]){
  const cx=fixture(rows,change);
  await assert.rejects(resolve(cx,{...options,lock}),{code:code||"ANNUAL_ACCOUNT_ROLE_REQUIRED",status:409});
  assert.ok(cx.calls.every(s=>s.startsWith("SELECT")));
 }
});
test("different selected accounts and ineffective mappings never create ambiguity",async()=>{
 const cx=fixture([role(),{...role(),account_id:51,role:"BANK"},{...role(),company_id:10},{...role(),from_date:"2027-04-01"}]);
 const value=await resolve(cx,{...options,lock:true});
 assert.equal(value.id,50);assert.equal(value.role,"CASH");
 assert.ok(cx.calls.every(s=>s.endsWith("FOR UPDATE")));
 assert.doesNotMatch(cx.calls.join("\n"),/account_code|account_name|LIMIT 1/);
});
test("transaction date outside FY is rejected",async()=>{
 await assert.rejects(resolve(fixture(),{...options,businessDate:"2027-04-01"}),{code:"ANNUAL_ACCOUNT_ROLE_REQUIRED"});
});
const body={customer_id:1,receipt_date:"2026-10-21",received_in_account_id:50,amount:"10.00",payment_mode:"cash",idempotency_key:"22222222-2222-4222-8222-222222222222",opening_allocations:[{opening_item_id:2,amount:"10.00",expected_remaining:"50.00"}]};
test("posting and identical retries revalidate before all writes; failures rollback",async()=>{
 const readiness=require("../services/annualSubledgerReadinessService"),payment=require("../services/paymentTransactionReadiness");
 const oldReady=readiness.inspectAnnualSchema,oldPayment=payment.assertPaymentTransaction;
 readiness.inspectAnnualSchema=async()=>({ready:true});payment.assertPaymentTransaction=async()=>{};
 try{
 for(const [label,rows,code,change] of faults){
  const f=fixture(rows,change),events=[];
  const cx={async beginTransaction(){events.push("begin")},async rollback(){events.push("rollback")},async commit(){events.push("commit")},release(){events.push("release")},async query(sql){
   assert.match(sql,/^SELECT/);
   if(sql.endsWith("LIMIT 0"))return [[]];
   if(sql.includes("SELECT id FROM companies"))return [[{id:9}]];
   if(sql.includes("membership_role FROM"))return [[{membership_role:"owner"}]];
   if(sql.startsWith("SELECT id,status FROM financial_years"))return [[{id:15,status:"OPEN"}]];
   if(sql.includes("annual_subledger_allocations"))assert.fail("role resolution must precede retry lookup");
   return f.query(sql);
  }};
  await assert.rejects(annual.transaction({getConnection:async()=>cx},c=>annual.postSettlement(c,body,{company_id:9,user_id:19},"CUSTOMER")),{code:code||"ANNUAL_ACCOUNT_ROLE_REQUIRED"},label);
  assert.deepEqual(events,["begin","rollback","release"]);
 }
 const f=fixture(),events=[];
 const selection=annual.normalizeSelection(body);
 const fingerprint=annual.digest({partyType:"CUSTOMER",partyId:1,businessDate:body.receipt_date,cashId:50,selection,method:"cash",reference:null});
 const cx={async beginTransaction(){},async commit(){events.push("commit")},async rollback(){assert.fail()},release(){},async query(sql){
  assert.match(sql,/^SELECT/);
  if(sql.endsWith("LIMIT 0"))return [[]];
  if(sql.includes("SELECT id FROM companies"))return [[{id:9}]];
  if(sql.includes("membership_role FROM"))return [[{membership_role:"owner"}]];
  if(sql.startsWith("SELECT id,status FROM financial_years"))return [[{id:15,status:"OPEN"}]];
  if(sql.includes("annual_subledger_allocations")){assert.ok(f.calls.some(s=>s.includes("assignment_id")));return [[{request_fingerprint:fingerprint,receipt_entry_id:7,journal_entry_id:8}]];}
  return f.query(sql);
 }};
 for(let i=0;i<2;i++)assert.deepEqual(await annual.transaction({getConnection:async()=>cx},c=>annual.postSettlement(c,body,{company_id:9,user_id:19},"CUSTOMER")),{duplicate:true,id:7,journal_entry_id:8});
 assert.equal(events.length,2);
 }finally{readiness.inspectAnnualSchema=oldReady;payment.assertPaymentTransaction=oldPayment;}
});
