"use strict";
// Extension of the real-service workflow, never a synthetic final-state seed.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const values = require("./workflowDbValues");
const REQUIRED_PREVIEW_TABLES = Object.freeze([
  "companies", "users", "customers", "vendors", "user_company_memberships", "financial_years", "financial_year_events", "financial_year_close_runs",
  "financial_year_close_lines", "financial_year_inventory_snapshots", "financial_year_inventory_snapshot_items",
  "accounts", "journal_entries", "journal_entry_details", "invoices", "invoice_items", "bills", "bill_items",
  "payments", "payment_reversals", "vendor_payments", "vendor_payment_reversals", "receipt_entries",
  "payroll_entries", "petty_cash_transactions", "products", "inventory_transactions", "goods_receipts", "goods_receipt_items",
  "delivery_challans", "delivery_challan_items", "product_returns", "return_items", "customer_advances",
  "subledger_opening_items", "system_account_role_assignments", "annual_subledger_allocations", "annual_subledger_allocation_reversals",
  "iv_records", "iv_operations", "iv_date_sequences", "iv_product_locks", "expenses",
]);
const blockerCodes = preview => JSON.stringify((Array.isArray(preview?.blockers) ? preview.blockers : [])
  .map(b => typeof b?.code === "string" && /^[A-Z][A-Z0-9_]{0,100}$/.test(b.code) ? b.code : "UNCLASSIFIED_BLOCKER").sort());
async function assertPreviewTables(cx) {
  const [rows] = await cx.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'");
  const present = new Set(rows.map(row => row.TABLE_NAME));
  const missing = REQUIRED_PREVIEW_TABLES.filter(name => !present.has(name));
  assert.deepEqual(missing, [], "FY_CLOSE_PREVIEW_TABLES_MISSING:" + missing.join(","));
}
module.exports = async function closeWorkflow(c) {
  const { run, db, cx, readonly, reporting, owner, snapshot, assertFailureUnchanged, receipt, payment, journal, setInjection } = c;
  const service = require("../../services/financialYearCloseService").createFinancialYearCloseService(db);
  const annual = require("../../services/annualSubledgerService");
  const key = n => `00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
  const request = (preview, n, confirmation) => ({ idempotency_key:key(n), confirmation, reason:"Synthetic isolated close proof", expected_version:preview.version, preview_fingerprint:preview.fingerprint });
  const report = (kind, extra={}) => reporting.report(readonly,9,{financial_year_id:16,from_date:"2026-04-01",to_date:"2026-04-30",...extra},kind);
  let finalized, locked;
  await run("complete close-preview table prerequisites", () => assertPreviewTables(cx));
  await run("real reconciliation and preview, stale rejection and begin-close idempotency", async () => {
    const before = await snapshot();
    const initial = await service.preview(9,15,19);
    assert.equal(initial.ready,false,blockerCodes(initial)); assert.ok(initial.blockers.some(b=>b.code==="FY_RECONCILIATION_REQUIRED"),blockerCodes(initial));
    assert.deepEqual(await snapshot(),before);
    await require("../../services/financialYearService").transitionFinancialYear({companyId:9,financialYearId:15,actorUserId:19,targetStatus:"RECONCILIATION",reason:"Synthetic reconciliation"},db);
    const p = await service.preview(9,15,19);
    assert.equal(p.ready,true,blockerCodes(p)); assert.equal(p.profit,"800.00");
    assert.equal(values.id(p.destination_id),"16");
    assert.equal(p.accounting.find(a=>values.id(a.account_id)==="11").destination_opening_signed_balance,"-800.00");
    for(const id of ["9","10"]) assert.equal(p.accounting.find(a=>values.id(a.account_id)===id).destination_opening_signed_balance,"0.00");
    assert.ok(!p.accounting.some(a=>values.id(a.account_id)==="13" && a.destination_opening_signed_balance!=="0.00"));
    const begin=request(p,100,"BEGIN CLOSE");
    await assertFailureUnchanged(()=>service.begin(9,15,19,{...begin,preview_fingerprint:"f".repeat(64)}),{code:"ANNUAL_STALE_PREVIEW"});
    const started=await service.begin(9,15,19,begin); assert.equal(started.financialYear.status,"CLOSING");
    const state=await snapshot();assert.equal((await service.begin(9,15,19,begin)).replay,true);assert.deepEqual(await snapshot(),state);
  });
  await run("finalization is atomic under injected failures and concurrent identical requests", async () => {
    const p=await service.preview(9,15,19);assert.equal(p.ready,true,blockerCodes(p));
    const body=request(p,101,"FINALIZE CLOSE");
    await assertFailureUnchanged(()=>service.finalize(9,15,19,{...body,preview_fingerprint:"e".repeat(64)}),{code:"ANNUAL_STALE_PREVIEW"});
    for(const boundary of [/INSERT INTO journal_entry_details/,/INSERT INTO financial_year_close_lines/,/INSERT INTO subledger_opening_items/,/INSERT INTO financial_year_inventory_snapshots/,/UPDATE financial_year_close_runs SET status='FINALIZED'/]) {
      setInjection(boundary);
      try { await assertFailureUnchanged(()=>service.finalize(9,15,19,body),{code:"ANNUAL_OPERATION_FAILED"}); }
      finally { setInjection(null); }
    }
    const results=await Promise.all([service.finalize(9,15,19,body),service.finalize(9,15,19,body)]);
    assert.equal(results.filter(r=>r.changed).length,1);assert.equal(results.filter(r=>r.replay).length,1);
    finalized=results.find(r=>r.changed);assert.equal(finalized.financialYear.status,"CLOSED");
    const state=await snapshot();assert.equal((await service.finalize(9,15,19,body)).replay,true);assert.deepEqual(await snapshot(),state);
    await assertFailureUnchanged(()=>service.finalize(9,15,19,{...body,reason:"Changed"}),{code:"ANNUAL_IDEMPOTENCY_CONFLICT"});
    const [[counts]]=await cx.query("SELECT COUNT(*) n FROM financial_year_close_runs WHERE company_id=9 AND status='FINALIZED'");assert.equal(values.count(counts.n),"1");
    const [journals]=await cx.query("SELECT source_type,DATE_FORMAT(journal_date,'%Y-%m-%d') date FROM journal_entries WHERE company_id=9 AND source_type IN ('annual_fy_close','annual_fy_opening') ORDER BY journal_date");
    assert.deepEqual(journals.map(r=>[r.source_type,r.date]),[["annual_fy_close","2026-03-31"],["annual_fy_opening","2026-04-01"]]);
    assert.equal((await require("../../services/annualJournalService").verify(cx,9)).size,2);
  });
  await run("destination opening reconciles and source locks without duplicating carry-forward", async () => {
    const bs=await report("balance-sheet");assert.equal(bs.totals.totalAssets,"5520.00");assert.equal(bs.totals.totalLiabilities,"2720.00");assert.equal(bs.totals.totalEquity,"2800.00");
    const expected={1:"2000.00",2:"1800.00",3:"1180.00",4:"540.00",5:"2360.00",6:"0.00",7:"360.00",8:"2000.00",9:"0.00",10:"0.00",11:"800.00",12:"0.00",13:"0.00"};
    for(const [account_id,amount] of Object.entries(expected)) {
      // This fixture's approved zero-opening/cutover is October 17; reports
      // intentionally reject ranges preceding that authoritative boundary.
      const source = await reporting.report(readonly,9,{financial_year_id:15,from_date:"2025-10-17",to_date:"2026-03-31",account_id},"ledger");
      const opening = await report("ledger",{account_id,to_date:"2026-04-01"});
      assert.equal(source.closing_balance,amount,`source closing account ${account_id}`);
      assert.equal(opening.closing_balance,source.closing_balance,`adjacent opening account ${account_id}`);
    }
    const inv=await report("inventory");assert.equal(inv.summary.total_stock,"12.000000");assert.equal(inv.summary.purchase_value,"1800.00");
    const [items]=await cx.query("SELECT party_type,CAST(SUM(original_amount) AS CHAR) amount,COUNT(*) n FROM subledger_opening_items WHERE company_id=9 AND financial_year_id=16 GROUP BY party_type ORDER BY party_type");
    assert.deepEqual(items.map(r=>[r.party_type,values.money(r.amount),values.count(r.n)]),[["CUSTOMER","1180.00","1"],["VENDOR","2360.00","3"]]);
    const body=request(finalized,102,"LOCK");locked=await service.lock(9,15,19,body);assert.equal(locked.financialYear.status,"LOCKED");
    const state=await snapshot();assert.equal((await service.lock(9,15,19,body)).replay,true);assert.deepEqual(await snapshot(),state);
    await assertFailureUnchanged(()=>journal.createManualJournal({idempotency_key:key(103),journal_date:"2026-03-31",narration:"Rejected locked posting",entries:[{account_id:1,debit:"1",credit:"0"},{account_id:8,debit:"0",credit:"1"}]},owner),{code:"FINANCIAL_YEAR_LOCKED",status:409});
    const [years]=await cx.query("SELECT status FROM financial_years WHERE company_id=9 ORDER BY start_date");
    assert.deepEqual(years.map(y=>y.status),["LOCKED","OPEN"]);
  });
  await run("real carried AR/AP settlements leave locked source unchanged and Bank 820", async () => {
    const sourceEvidence=async()=>{
      const queries=["SELECT * FROM financial_years WHERE company_id=9 AND id=15","SELECT * FROM financial_year_events WHERE company_id=9 AND financial_year_id=15","SELECT * FROM journal_entries WHERE company_id=9 AND financial_year_id=15","SELECT d.* FROM journal_entry_details d JOIN journal_entries j ON j.id=d.journal_entry_id WHERE j.company_id=9 AND j.financial_year_id=15","SELECT * FROM invoices WHERE company_id=9","SELECT * FROM bills WHERE company_id=9","SELECT * FROM iv_records WHERE company_id=9","SELECT * FROM financial_year_close_runs WHERE company_id=9","SELECT * FROM financial_year_close_lines WHERE company_id=9"];
      const evidence=[];for(const sql of queries){const [rows]=await cx.query(sql);evidence.push(rows.map(r=>JSON.stringify(r)).sort());}return crypto.createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
    };
    const source=await sourceEvidence(), beforeAll=await snapshot();
    const [items]=await cx.query("SELECT * FROM subledger_opening_items WHERE company_id=9 AND financial_year_id=16 ORDER BY id");
    const selection=type=>items.filter(i=>i.party_type===type).map(i=>({opening_item_id:values.id(i.id),amount:values.money(i.original_amount),expected_remaining:values.money(i.original_amount)}));
    const receive={idempotency_key:key(104),receipt_type:"CUSTOMER",receipt_date:"2026-04-02",customer_id:1,received_in_account_id:1,payment_mode:"bank",amount:"1180.00",opening_allocations:selection("CUSTOMER")};
    const pay={idempotency_key:key(105),payment_date:"2026-04-03",vendor_id:1,paid_from_account_id:1,payment_method:"Bank Transfer",amount:"2360.00",opening_allocations:selection("VENDOR")};
    for(const [fn,body] of [[receipt.createReceipt,receive],[payment.recordVendorPayment,pay]]) {
      setInjection(/INSERT INTO annual_subledger_allocations/);
      try{await assertFailureUnchanged(()=>fn(body,owner),{code:"ANNUAL_OPERATION_FAILED"});}finally{setInjection(null);}
      const result=await Promise.all([fn(body,owner),fn(body,owner)]);assert.equal(values.id(result[0].id),values.id(result[1].id));
      const state=await snapshot();await fn(body,owner);assert.deepEqual(await snapshot(),state);
    }
    for(const item of items)assert.equal(await annual.remaining(cx,item,"2027-03-31"),"0.00");
    for(const [account_id,amount] of [[1,"820.00"],[3,"0.00"],[5,"0.00"],[11,"800.00"]])assert.equal((await report("ledger",{account_id})).closing_balance,amount);
    assert.equal((await report("bank-book")).summary.closing_balance,"820.00");
    assert.equal((await report("customer-statement",{customer_id:1})).summary.closing_balance,"0.00");
    assert.equal((await report("vendor-statement",{vendor_id:1})).closing_balance,"0.00");
    const [years]=await cx.query("SELECT status FROM financial_years WHERE company_id=9 ORDER BY start_date");assert.deepEqual(years.map(y=>y.status),["LOCKED","OPEN"]);
    assert.equal(await sourceEvidence(),source);
    const afterAll=await snapshot(), permitted=new Set(["journal_entries","journal_entry_details","receipt_entries","vendor_payments","ledger_entries","annual_subledger_allocations"]);
    for(const [table,hash] of Object.entries(beforeAll))if(!permitted.has(table))assert.equal(afterAll[table],hash,table);
    const [[allocations]]=await cx.query("SELECT COUNT(*) n FROM annual_subledger_allocations WHERE company_id=9 AND financial_year_id=16");assert.equal(values.count(allocations.n),"4");
  });
};
module.exports.REQUIRED_PREVIEW_TABLES = REQUIRED_PREVIEW_TABLES;
module.exports.assertPreviewTables = assertPreviewTables;
module.exports.blockerCodes = blockerCodes;
