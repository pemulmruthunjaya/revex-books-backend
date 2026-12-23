"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {buildPreview}=require("../services/financialYearCloseService");
test("real close planner carries permanent balances and transfers 800 profit without an equity plug",()=>{
  const amounts=[[1,"ASSET",200000n],[2,"ASSET",180000n],[3,"ASSET",118000n],[4,"ASSET",54000n],[5,"LIABILITY",-236000n],[6,"LIABILITY",0n],[7,"LIABILITY",-36000n],[8,"EQUITY",-200000n],[9,"INCOME",-200000n],[10,"EXPENSE",120000n],[11,"EQUITY",0n],[13,"EQUITY",0n]];
  const a=require("../services/annualSubledgerService");
  const years=[{id:15,start_date:"2025-04-01",end_date:"2026-03-31",status:"RECONCILIATION"},{id:16,start_date:"2026-04-01",end_date:"2027-03-31",status:"OPEN"}];
  const input={source:years[0],years,accounts:amounts.map(([id,account_type])=>({id,account_type,status:1})),roles:[["ACCOUNTS_RECEIVABLE",3],["ACCOUNTS_PAYABLE",5],["RETAINED_EARNINGS",11],["OPENING_BALANCE_EQUITY",13]].map(([role,account_id])=>({role,account_id,from_date:"2025-04-01",to_date:null})),journals:[{id:1,financial_year_id:15,journal_date:"2025-10-23",status:1,total_debit:"6720.00",total_credit:"6720.00"}],details:amounts.filter(([, ,n])=>n).map(([account_id,,n])=>({journal_entry_id:1,account_id,debit:a.money(n>0n?n:0n),credit:a.money(n<0n?-n:0n)})),invoices:[{id:1,financial_year_id:15,status:"pending",party_id:1,total_amount:"2360.00",allocated_amount:"1180.00",business_date:"2025-10-22",reference:"synthetic"}],bills:[{id:2,financial_year_id:15,status:"Partial Paid",party_id:1,total_amount:"3540.00",allocated_amount:"1180.00",business_date:"2025-10-20",reference:"synthetic"}],openings:[],products:[{id:1}],movements:[],records:[],inventory_gl:{ready:true,fingerprint:"a".repeat(64),account_roles:{ACCOUNTS_PAYABLE:"5"},inventory:[{product_id:"1",quantity_at_cutoff:"12.00",valuation_amount:"1800.00"}]},fingerprint_inputs:{synthetic:true}};
  const p=buildPreview(input);assert.equal(p.ready,true,JSON.stringify(p.blockers));assert.equal(p.profit,"800.00");
  const sum=type=>p.accounting.filter(r=>r.account_type===type).reduce((n,r)=>n+a.minor(r.destination_opening_signed_balance),0n);
  assert.equal(sum("ASSET"),552000n);assert.equal(sum("LIABILITY"),-272000n);assert.equal(sum("EQUITY"),-280000n);assert.equal(sum("INCOME"),0n);assert.equal(sum("EXPENSE"),0n);
  assert.equal(p.accounting.find(r=>r.account_id===11).destination_opening_signed_balance,"-800.00");assert.ok(!p.accounting.some(r=>r.account_id===13&&r.destination_opening_signed_balance!=="0.00"));
  input.years[1].status="CLOSED";assert.ok(buildPreview(input).blockers.some(b=>b.code==="FY_DESTINATION_STATUS_INCOMPATIBLE"));
});
test("lifecycle extends the passed service workflow and retains guarded migration prerequisites",()=>{
  const source=fs.readFileSync(path.join(__dirname,"fyPilotWorkflow.mysql.test.js"),"utf8"),close=fs.readFileSync(path.join(__dirname,"helpers/fyCloseWorkflowProof.js"),"utf8");
  const schema=fs.readFileSync(path.join(__dirname,"helpers/workflowSchema.js"),"utf8");
  assert.ok(source.includes("await installWorkflowSchema(cx,"));
  for(const name of ["2026-08-02-opening-balance-equity.sql","2026-08-26-cash-credit-sales-invoice-foundation.sql","2026-10-04-annual-subledger-carry-forward","2026-10-09-inventory-gl-protection","2026-11-21-manual-journal-idempotency"])assert.ok(schema.includes(name));
  assert.ok(source.indexOf('await require("./helpers/fyCloseWorkflowProof")')>source.indexOf("all authoritative reports reconcile exact final balances"));
  assert.doesNotMatch(close,/cx\.query\(["'`](?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)/);
  for(const call of ["transitionFinancialYear","service.preview","service.begin","service.finalize","service.lock","receipt.createReceipt","payment.recordVendorPayment"])assert.ok(close.includes(call));
});
test("report-read foundation precedes close foundation and all preview reads have table prerequisites",()=>{
  const workflow=fs.readFileSync(path.join(__dirname,"helpers/workflowSchema.js"),"utf8");
  const report=workflow.indexOf('"2026-09-11-report-read-schema-foundation.sql"');
  assert.ok(report>workflow.indexOf('"2026-09-09-financial-year-lifecycle-open-event.sql"'));
  assert.ok(report<workflow.indexOf('"2026-09-12-financial-year-close-foundation.sql"'));
  const source=fs.readFileSync(path.join(__dirname,"../services/financialYearCloseService.js"),"utf8");
  const {REQUIRED_PREVIEW_TABLES}=require("./helpers/fyCloseWorkflowProof");
  const batch=JSON.parse(source.match(/const tables = (\[[^;]+\]);/)[1]);
  const direct=[...source.matchAll(/\b(?:FROM|JOIN) ([a-z_]+)/g)].map(m=>m[1]);
  for(const table of new Set([...batch,...direct]))assert.ok(REQUIRED_PREVIEW_TABLES.includes(table),table);
  assert.equal(new Set(REQUIRED_PREVIEW_TABLES).size,REQUIRED_PREVIEW_TABLES.length);
});
test("every missing preview table rejects before lifecycle with a safe complete inventory",async()=>{
  const {REQUIRED_PREVIEW_TABLES,assertPreviewTables}=require("./helpers/fyCloseWorkflowProof");
  const executor=names=>({query:async sql=>{assert.match(sql,/^SELECT TABLE_NAME FROM information_schema.TABLES/);return[names.map(TABLE_NAME=>({TABLE_NAME}))];}});
  await assertPreviewTables(executor(REQUIRED_PREVIEW_TABLES));
  for(const table of REQUIRED_PREVIEW_TABLES)await assert.rejects(()=>assertPreviewTables(executor(REQUIRED_PREVIEW_TABLES.filter(t=>t!==table))),e=>e.message.includes("FY_CLOSE_PREVIEW_TABLES_MISSING:"+table));
});
test("preview diagnostics expose codes only and redact arbitrary blocker content",()=>{
  const {blockerCodes}=require("./helpers/fyCloseWorkflowProof");
  assert.equal(blockerCodes({blockers:[{code:"FY_SOURCE_INSPECTION_FAILED",message:"private fixture data"},{code:"sensitive payload"},{code:"FY_RECONCILIATION_REQUIRED"}]}),'["FY_RECONCILIATION_REQUIRED","FY_SOURCE_INSPECTION_FAILED","UNCLASSIFIED_BLOCKER"]');
});
