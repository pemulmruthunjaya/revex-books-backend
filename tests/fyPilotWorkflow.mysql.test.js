"use strict";
// TEST_ONLY_NON_AUTHORITATIVE. Explicit isolated proof; never imported by runtime.
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const values=require("./helpers/workflowDbValues");
const BASELINE_SHA256="4aeaa5ebbdd168ed3635fc858f36b102958a44e7d423074f543e68656cf624c0";
const PRIVILEGES=["ALTER","ALTER ROUTINE","CREATE","CREATE ROUTINE","DELETE","DROP","EXECUTE","INDEX","INSERT","LOCK TABLES","REFERENCES","SELECT","TRIGGER","UPDATE"];
function statements(text){
  let delimiter=";",buffer="",quote=null,out=[];
  for(const line of text.replace(/\r\n/g,"\n").split("\n")){
    if(!quote && /^\s*--/.test(line))continue;
    const change=/^DELIMITER (.+)$/.exec(line.trim());
    if(change){assert.equal(buffer.trim(),"");delimiter=change[1];continue;}
    for(let i=0;i<line.length;i++){
      const c=line[i];
      if(quote){buffer+=c;if(c==="\\"&&quote!=="`"){buffer+=line[++i]||"";continue;}if(c===quote){if(line[i+1]===quote){buffer+=line[++i];}else quote=null;}continue;}
      if(["'","\"","`"].includes(c)){quote=c;buffer+=c;continue;}
      if(line.slice(i,i+delimiter.length)===delimiter){if(buffer.trim())out.push(buffer.trim());buffer="";i+=delimiter.length-1;}else buffer+=c;
    }
    buffer+="\n";
  }
  assert.equal(buffer.trim(),"");assert.equal(quote,null);return out;
}
test("Company 9 equivalent real-service FY accounting workflow", {skip:process.env.PAYMENT_MYSQL_PROOF!=="DISPOSABLE_LOOPBACK_ONLY"},async t=>{
  const e=process.env;
  const expectedVersion=e.FY_MYSQL_VERSION ?? "9.7.2";
  assert.equal(process.platform,"linux");assert.equal(process.execPath,"/usr/bin/node");
  assert.equal(e.DB_HOST,"127.0.0.1");assert.equal(e.DB_PORT,"3407");
  assert.match(e.DB_NAME||"",/^payment_proof_[a-f0-9]{32}$/);assert.match(e.DB_USER||"",/^payment_test_[a-f0-9]{16}$/);
  assert.match(e.DB_PASSWORD||"",/^[a-f0-9]{64}$/);
  const mysql=require("mysql2/promise"),config={host:e.DB_HOST,port:3407,database:e.DB_NAME,user:e.DB_USER,password:e.DB_PASSWORD,dateStrings:true,supportBigNumbers:true,bigNumberStrings:true};
  const cx=await mysql.createConnection(config);
  assert.ok(!e.FY_WORKFLOW_SCOPE || e.FY_WORKFLOW_SCOPE === "LIFECYCLE_ONLY", "INVALID_FY_WORKFLOW_SCOPE");
  const outsideLifecycle = new Set([
    "real carried AR/AP settlements leave locked source unchanged and Bank 820",
  ]);
  const run=async(name,fn)=>{
    if(e.FY_WORKFLOW_SCOPE === "LIFECYCLE_ONLY" && outsideLifecycle.has(name)) {
      await t.test(name,{skip:"Outside lifecycle-only proof"},fn); return;
    }
    let passed=false;await t.test(name,async()=>{await fn();passed=true;});if(!passed)throw Error("PAYMENT_PROOF_PREREQUISITE_FAILED_STOP");
  };
  const root=path.resolve(__dirname,"..");
  let pool,restore;
  try{
    await run("identity, exact privileges, empty database and frozen baseline",async()=>{
      const [[id]]=await cx.query("SELECT VERSION() version,@@port port,DATABASE() db,CURRENT_USER() actor");
      assert.ok(["9.7.2","9.7.4"].includes(expectedVersion));
      assert.equal(id.version,expectedVersion);assert.equal(values.count(id.port),"3306");assert.equal(id.db,config.database);assert.equal(id.actor,config.user+"@%");
      const [grants]=await cx.query("SHOW GRANTS");let count=0;
      for(const row of grants){const g=Object.values(row)[0];if(/^GRANT USAGE ON \*\.\* TO/.test(g))continue;const m=/^GRANT (.+) ON `([^`]+)`\.\* TO/.exec(g);assert.ok(m&&!g.includes("GRANT OPTION"));assert.equal(m[2].replace(/\\_/g,"_"),config.database);assert.deepEqual(m[1].split(", ").sort(),[...PRIVILEGES].sort());count++;}assert.equal(count,1);
      const [[empty]]=await cx.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()");assert.equal(values.count(empty.n),"0");
      const baseline=fs.readFileSync(path.join(__dirname,"fixtures/payment-legacy-baseline.sql"),"utf8").replace(/\r\n/g,"\n");
      assert.equal(crypto.createHash("sha256").update(baseline).digest("hex"),BASELINE_SHA256);
      const sql=statements(baseline);assert.equal(sql.length,21);assert.ok(sql.every(s=>/^CREATE TABLE `\w+`/.test(s)));
      for(const s of sql)await cx.query(s);
      const supplement=fs.readFileSync(path.join(__dirname,'fixtures/report-legacy-supplement.sql'),'utf8').replace(/\r\n/g,'\n');
      assert.equal(crypto.createHash('sha256').update(supplement).digest('hex'),'f335ffa27b43c76129b5b8c72fb1c3d44a4c453348b625fab71f8e2fd57a3d2e');
      const extra=statements(supplement);assert.equal(extra.length,7);assert.ok(extra.every(s=>/^CREATE TABLE/.test(s)||s==='ALTER TABLE users ADD UNIQUE KEY report_fixture_users_tenant (id,company_id)'));for(const sql of extra)await cx.query(sql);
    });
    await run("committed migration chain, before all synthetic data",async()=>{
      const files=["2026-07-29-receipt-entries.sql","2026-08-01-vendor-payment-workflow.sql","2026-08-02-opening-balance-equity.sql","2026-08-10-purchase-orders-grn.sql","2026-08-12-grn-bill-item-link.sql","2026-08-18-subscription-foundation.sql","2026-08-21-platform-admin-foundation.sql","2026-08-24-sales-invoice-advanced-fields.sql","2026-08-26-cash-credit-sales-invoice-foundation.sql","2026-08-26-sales-invoice-payment-settlement-foundation.sql","2026-08-28-customer-receipt-multi-invoice-allocation.sql","2026-09-05-financial-year-foundation.sql","2026-09-05-core-accounting-financial-year-links.sql","2026-09-09-financial-year-lifecycle-open-event.sql","2026-09-11-report-read-schema-foundation.sql","2026-09-12-financial-year-close-foundation.sql","2026-09-29-trial-request-invitation-activation.sql"];
      for(const file of files)for(const sql of statements(fs.readFileSync(path.join(root,"db/migrations",file),"utf8")))await cx.query(sql);
      const q2=require("../db/migrations/2026-10-12-operational-quantity-q2");
      await q2.migrate(cx,{confirmation:q2.CONFIRMATION,dedicatedConnection:true});
      await require("../db/migrations/2026-10-05-immutable-inventory-valuation").migrate(cx);
      await require("../db/migrations/2026-10-04-annual-subledger-carry-forward").migrate(cx,{confirmation:"APPLY_ANNUAL_CARRY_FORWARD_V1"});
      await require("../db/migrations/2026-10-09-inventory-gl-protection").migrate(cx,{confirmation:"APPLY_INVENTORY_GL_PROTECTION_V1"});
    });
    const migration = require("../db/migrations/2026-11-21-manual-journal-idempotency");
    const schema = require("../services/manualJournalSchema");
    const [[server]] = await cx.query("SELECT @@hostname hostname");
    const options = { confirmation: migration.CONFIRMATION, transactionOwnership: "EXCLUSIVE_IDLE_CONNECTION", identity: { host: "127.0.0.1", port: 3407, serverPort: 3306, version: expectedVersion, hostname: server.hostname, database: config.database } };
    const guards = async () => (await cx.query("SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORIENTATION, ACTION_STATEMENT, CREATED FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='users' ORDER BY TRIGGER_NAME"))[0];
    const originalGuards = await guards();
    await run("inventory protections precede internal-member activation and survive it intact", async () => {
      assert.deepEqual(originalGuards.map(t=>t.TRIGGER_NAME), ["iv_users_protect_delete","iv_users_protect_identity"]);
      const activation = require("../db/migrations/2026-10-21-internal-member-activation");
      const result = await activation.migrate(cx,{...options,confirmation:"APPLY_INTERNAL_MEMBER_ACTIVATION_V1"});
      assert.equal(result.classification,"ALREADY_APPLIED");
      assert.deepEqual(await guards(),originalGuards);
    });
    await run("manual journal prerequisite installed through its committed runner", async () => {
      assert.equal((await migration.migrate(cx, options)).after, "ALREADY_APPLIED");
      await schema.inspect(cx);
      await require("../services/internalMemberSchema").inspect(cx);
      assert.deepEqual(await guards(),originalGuards);
      assert.equal((await require("../services/annualSubledgerReadinessService").inspectAnnualSchema(cx)).ready, true, "ANNUAL_PREREQUISITE_NOT_READY");
      await require("../services/inventoryGlSchema").assertReady(cx);
      const [invoiceColumns] = await cx.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoices'");
      const present = new Set(invoiceColumns.map(row => row.COLUMN_NAME));
      for (const name of ["company_id", "financial_year_id", "created_by", "invoice_number", "invoice_date", "invoice_type", "customer_id", "customer_name", "customer_phone", "cash_customer_name", "cash_customer_mobile", "credit_days", "due_date", "shipping_address", "subtotal", "discount_amount", "tax_amount", "cgst", "sgst", "igst", "overall_discount_type", "overall_discount_value", "overall_discount_amount", "additional_discount_type", "additional_discount_value", "additional_discount_amount", "round_off_amount", "total_amount", "request_id", "payment_status"]) assert.ok(present.has(name), `WORKFLOW_INVOICE_PREREQUISITE_MISSING:${name}`);
    });
    pool = mysql.createPool(config);
    const db = require("../db/connection"); await db.end();
    const original = { query: db.query, getConnection: db.getConnection };
    const writes = [], runtime = []; let inject = null;
    const observe = sql => {
      assert.doesNotMatch(sql.trim(), /^(CREATE|ALTER|DROP|TRUNCATE|CALL|REPAIR)\b/i, "RUNTIME_DDL_FORBIDDEN");
      runtime.push(sql); if (/^(INSERT|UPDATE|DELETE)\b/i.test(sql.trim())) writes.push(sql);
      if (inject && inject.test(sql)) throw Object.assign(Error("SYNTHETIC_POSTING_FAILURE"), { code: "SYNTHETIC_POSTING_FAILURE" });
    };
    const lease = async () => { const c = await pool.getConnection(), query = c.query.bind(c); c.query = async (sql, args) => { observe(sql); return query(sql, args); }; return c; };
    db.getConnection = lease; db.query = async (sql, args) => { observe(sql); return pool.query(sql, args); };
    restore = () => Object.assign(db, original);
    const v = require("../services/inventoryValuationService"), gl = require("../services/inventoryGlService"), components = require("../services/inventoryValuationComponentService");
    const journal = require("../services/manualJournalService"), po = require("../controllers/purchaseOrderController"), grn = require("../controllers/goodsReceiptController"), bills = require("../controllers/billController");
    const invoice = require("../controllers/invoiceController"), receipt = require("../services/receiptEntryService"), payment = require("../services/vendorPaymentService");
    const reporting = require("../services/authoritativeAccountingReportService");
    const owner = { company_id: 9, user_id: 19 }, preparer = { company_id: "9", product_id: "1", actor_id: "20" };
    const tx = async fn => { const c = await lease(); try { await c.beginTransaction(); const result = await fn(c); await c.commit(); return result; } catch (error) { await c.rollback(); throw error; } finally { c.release(); } };
    const call = async (fn, body, id) => {
      const response = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
      await fn({ user: owner, body, params: { id }, headers: {} }, response);
      if (response.code >= 400) throw Object.assign(Error(response.body.code || response.body.message), { code: response.body.code, status: response.code });
      return response.body;
    };
    const snapshot = async () => {
      const [tables] = await cx.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME");
      const out = {}; for (const { TABLE_NAME } of tables) { const [rows] = await cx.query(`SELECT * FROM \`${TABLE_NAME}\``); out[TABLE_NAME] = crypto.createHash("sha256").update(JSON.stringify(rows.map(r => JSON.stringify(r)).sort())).digest("hex"); } return out;
    };
    const readonly = { async getConnection() { const c = await pool.getConnection(), query = c.query.bind(c); return { query: async (sql, args) => { assert.match(sql.trim(), /^(SELECT|SHOW)\b|^DO 0$|^SET TRANSACTION ISOLATION LEVEL REPEATABLE READ$|^START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY$/); assert.doesNotMatch(sql, /FOR UPDATE|FOR SHARE|INTO OUTFILE/i); return query(sql, args); }, rollback: c.rollback.bind(c), release: c.release.bind(c), destroy: c.destroy.bind(c) }; } };
    const report = (kind, extra = {}) => reporting.report(readonly, 9, { financial_year_id: 15, from_date: "2025-10-17", to_date: "2025-10-30", ...extra }, kind);
    const reportStage = async provisional => {
      const before = await snapshot();
      for (const kind of ["trial-balance", "profit-loss", "balance-sheet", "inventory", "cash-book", "bank-book"]) {
        if (provisional) await assert.rejects(report(kind), { code: "REPORT_GL_RECONCILIATION_REQUIRED" });
        else assert.equal((await report(kind)).success, true);
      }
      assert.deepEqual(await snapshot(), before);
    };
    const cost = (quantity, purchase, state = "FINAL", basis = "SUPPLIER_DOCUMENT", taxes = []) => ({ currency: "INR", state, basis, reference: "Synthetic supplier evidence", reason: "Isolated workflow proof", quantity, purchase_minor: purchase, total_minor: purchase, taxes, allocations: [] });
    const approve = async (c, revision, key) => { await v.submitCost(c, { ...preparer, revision_id: revision.id, reason: "Synthetic submission", idempotency_key: `${key}-submit` }); await v.approveCost(c, { ...preparer, actor_id: "19", revision_id: revision.id, reason: "Independent synthetic approval", idempotency_key: `${key}-approve` }); };
    let sentinel;
    await run("bootstrap only tenant masters, then actual approved zero opening and GL cutover", async () => {
      await cx.query("INSERT INTO companies(id,name) VALUES(9,'Synthetic FY Workflow'),(10,'Synthetic Sentinel')");
      await cx.query("INSERT INTO users(id,name,password,company_id,role,access_role) VALUES(19,'Synthetic Owner','UNUSABLE',9,'owner','accountant'),(20,'Synthetic Preparer','UNUSABLE',9,'staff','purchase')");
      await cx.query("INSERT INTO user_company_memberships(user_id,company_id,membership_role,is_active,is_default) VALUES(19,9,'owner',1,1),(20,9,'staff',1,0)");
      await cx.query("INSERT INTO financial_years(id,company_id,code,start_date,end_date,status,created_by) VALUES(15,9,'SYN-FY','2025-04-01','2026-03-31','OPEN',19),(16,9,'SYN-NEXT','2026-04-01','2027-03-31','OPEN',19)");
      const accounts = [[1,"1000","Bank","ASSET"],[2,"1100","Inventory","ASSET"],[3,"1300","Accounts Receivable","ASSET"],[4,"1200","Recoverable Input Tax","ASSET"],[5,"2000","Accounts Payable","LIABILITY"],[6,"2100","GRNI","LIABILITY"],[7,"2200","GST Payable","LIABILITY"],[8,"3000","Owner Capital","EQUITY"],[9,"4000","Sales Revenue","INCOME"],[10,"5100","COGS","EXPENSE"],[11,"3100","Retained Earnings","EQUITY"],[12,"1010","Cash","ASSET"],[13,"3200","Opening Balance Equity","EQUITY"]];
      for (const a of accounts) await cx.query("INSERT INTO accounts(id,account_code,account_name,account_type,company_id) VALUES(?,?,?,?,9)", a);
      await cx.query("INSERT INTO system_account_role_assignments(company_id,role,account_id,effective_from_financial_year_id,created_by) VALUES(9,'ACCOUNTS_RECEIVABLE',3,15,19),(9,'ACCOUNTS_PAYABLE',5,15,19),(9,'BANK',1,15,19),(9,'CASH',12,15,19),(9,'RETAINED_EARNINGS',11,15,19),(9,'OPENING_BALANCE_EQUITY',13,15,19)");
      await cx.query("INSERT INTO customers(id,company_id,name) VALUES(1,9,'Synthetic Customer'),(2,10,'Synthetic Sentinel Customer')");
      await cx.query("INSERT INTO vendors(id,company_id,name) VALUES(1,9,'Synthetic Vendor'),(2,10,'Synthetic Sentinel Vendor')");
      await cx.query("INSERT INTO products(id,name,sellingPrice,stock,company_id,purchase_price) VALUES(1,'Synthetic Product',999,0,9,777),(2,'Synthetic Sentinel Product',888,0,10,666)");
      sentinel = JSON.stringify((await cx.query("SELECT * FROM products WHERE company_id=10"))[0]);
      await tx(async c => {
        const a = await v.createAcquisition(c, { ...preparer, date: "2025-10-17", document_type: "OPENING", document_id: "synthetic-opening", source_line: "1", reference: "Approved zero opening", idempotency_key: "opening" });
        const revision = await v.recordCost(c, { ...preparer, source_id: a.id, evidence: cost("0", "0", "FINAL", "OPENING"), idempotency_key: "opening-cost" });
        await approve(c, revision, "opening"); await v.postAcquisition(c, { ...preparer, source_id: a.id, revision_id: revision.id, idempotency_key: "opening-post" });
      });
      for (const [role, account] of Object.entries({ INVENTORY: 2, INPUT_TAX: 4, ACCOUNTS_PAYABLE: 5, GRNI: 6, COGS: 10 })) await tx(c => gl.assignRole(c, { company_id: "9", actor_id: "19", role, account_id: String(account), effective_date: "2025-10-17", idempotency_key: `role-${role}` }));
      await tx(c => gl.approveCutover(c, { company_id: "9", actor_id: "19", date: "2025-10-17", reason: "Synthetic zero-inventory cutover", idempotency_key: "cutover" }));
      await reportStage(false);
    });
    await run("actual idempotent capital journal, concurrent retry and reports", async () => {
      const body = { idempotency_key: "11111111-1111-4111-8111-111111111111", journal_date: "2025-10-17", narration: "Synthetic capital", entries: [{ account_id: 1, debit: "2000", credit: "0" }, { account_id: 8, debit: "0", credit: "2000" }] };
      const results = await Promise.all([journal.createManualJournal(body, owner), journal.createManualJournal(body, owner)]);
      assert.equal(values.id(results[0].journal_id), values.id(results[1].journal_id));
      const before = await snapshot(); await journal.createManualJournal(body, owner); assert.deepEqual(await snapshot(), before); await reportStage(false);
    });
    const acquired = [], postedBills = [];
    const assertFailureUnchanged = async (fn, expected) => { const before = await snapshot(); await assert.rejects(fn(), expected); assert.deepEqual(await snapshot(), before); };
    await run("referenced inventory preparer cannot change identity or be deleted after both migrations", async () => {
      for (const sql of ["UPDATE users SET id=21", "UPDATE users SET company_id=10", "DELETE FROM users"]) {
        await assertFailureUnchanged(() => cx.query(sql+" WHERE id=20 AND company_id=9"),
          {sqlState:"45000",sqlMessage:"IV_MASTER_REFERENCED"});
      }
    });
    await run("real purchase orders, draft GRNs, independent cost approval, posting and partial bills", async () => {
      for (const [tag, date, price, purchase, parts] of [["A","2025-10-18","100","100000",[5,5]],["B","2025-10-19","200","200000",[10]]]) {
        const order = await call(po.createPurchaseOrder, { vendor_id: 1, po_number: `SYN-PO-${tag}`, po_date: date, items: [{ product_id: 1, quantity: "10", price, gst: "18" }] });
        const [[line]] = await cx.query("SELECT id FROM purchase_order_items WHERE purchase_order_id=?", [order.purchase_order_id]);
        const draft = { idempotency_key: `grn-create-${tag}`, purchase_order_id: order.purchase_order_id, grn_date: date, grn_number: `SYN-GRN-${tag}`, items: [{ purchase_order_item_id: line.id, received_qty: "10", rejected_qty: "0" }] };
        const first = await call(grn.create, draft); const before = await snapshot(); assert.equal(values.id((await call(grn.create, draft)).grn_id), values.id(first.grn_id)); assert.deepEqual(await snapshot(), before);
        const [[item]] = await cx.query("SELECT id FROM goods_receipt_items WHERE goods_receipt_id=?", [first.grn_id]);
        let source, revision;
        await tx(async c => {
          source = await v.createAcquisition(c, { ...preparer, document_type: "GRN", document_id: String(first.grn_id), source_line: String(item.id), date, reference: `Synthetic GRN ${tag}`, idempotency_key: `acquire-${tag}` });
          revision = await v.recordCost(c, { ...preparer, source_id: source.id, evidence: cost("10", purchase, "PROVISIONAL", "PO_NET"), idempotency_key: `provisional-${tag}` });
          await approve(c, revision, `provisional-${tag}`);
        });
        const post = { idempotency_key: `grn-post-${tag}`, valuation_lines: [{ acquisition_id: source.id, revision_id: revision.id, source_grn_item_id: item.id }] };
        inject = /UPDATE products SET stock=stock\+/;
        try { await assertFailureUnchanged(() => call(grn.post, post, first.grn_id)); } finally { inject = null; }
        await Promise.all([call(grn.post, post, first.grn_id), call(grn.post, post, first.grn_id)]);
        await reportStage(true);
        for (const [index, quantity] of parts.entries()) {
          const key = `${tag}-${index}`, base = BigInt(quantity) * BigInt(price) * 100n, tax = base * 18n / 100n;
          await tx(async c => {
            const component = await components.create(c, { ...preparer, kind: "TAX", document_id: `SYN-BILL-${key}`, component_line: "GST", date: "2025-10-20", reference: `Synthetic GST ${key}`, total_minor: String(tax), basis: "QUANTITY", recoverability: "RECOVERABLE", recipients: [{ acquisition_id: source.id, weight: String(quantity) }], idempotency_key: `tax-${key}` });
            revision = await v.recordCost(c, { ...preparer, source_id: source.id, supersedes_id: revision.id, evidence: cost(String(quantity), String(base), "FINAL", "SUPPLIER_DOCUMENT", [{ component_id: component.id, reference: component.payload.reference, amount_minor: String(tax), recoverability: "RECOVERABLE" }]), idempotency_key: `final-${key}` });
            await approve(c, revision, `final-${key}`);
          });
          const body = { idempotency_key: `bill-${key}`, source_grn_id: first.grn_id, vendor_id: 1, bill_number: `SYN-BILL-${key}`, bill_date: "2025-10-20", items: [{ source_grn_item_id: item.id, product_id: 1, qty: String(quantity), price, gst: "18" }], valuation_lines: [{ acquisition_id: source.id, revision_id: revision.id }] };
          inject = /INSERT INTO journal_entry_details/;
          try { await assertFailureUnchanged(() => call(bills.createBillFromGrn, body)); } finally { inject = null; }
          const result = await Promise.all([call(bills.createBillFromGrn, body), call(bills.createBillFromGrn, body)]);
          assert.equal(values.id(result[0].bill_id), values.id(result[1].bill_id)); postedBills.push(result[0].bill_id);
          const beforeRetry = await snapshot(); await call(bills.createBillFromGrn, body); assert.deepEqual(await snapshot(), beforeRetry);
          await reportStage(index < parts.length - 1);
        }
        acquired.push(source.id);
      }
      const replay = await tx(c => v.records(c, preparer).then(v.projection));
      assert.equal(values.quantity(replay.quantity), "20.000000"); assert.equal(values.count(replay.value_minor), "300000");
      const inv = await report("inventory"); assert.equal(inv.data[0].moving_average, "150.00");
      const [links] = await cx.query("SELECT source_id,target_id,payload FROM iv_records WHERE company_id=9 AND kind='BILL_LINK'");
      assert.equal(links.length, 3); assert.equal(links.filter(l => l.source_id === acquired[0]).length, 2); assert.equal(new Set(links.map(l => l.target_id)).size, 3);
    });
    let saleId;
    await run("real vendor payment, invoice with weighted-average COGS, customer receipt and retries", async () => {
      const pay = { vendor_id: 1, bill_id: postedBills[2], amount: "1180.00", payment_date: "2025-10-21", payment_method: "Bank Transfer", paid_from_account_id: 1, idempotency_key: "vendor-payment" };
      inject = /INSERT INTO journal_entry_details/; try { await assertFailureUnchanged(() => payment.recordVendorPayment(pay, owner)); } finally { inject = null; }
      const paid = await Promise.all([payment.recordVendorPayment(pay, owner), payment.recordVendorPayment(pay, owner)]); assert.equal(values.id(paid[0].payment_id), values.id(paid[1].payment_id));
      const paidState = await snapshot(); await payment.recordVendorPayment(pay, owner); assert.deepEqual(await snapshot(), paidState); await reportStage(false);
      const sale = { request_id: "22222222-2222-4222-8222-222222222222", invoice_date: "2025-10-22", invoice_type: "CREDIT", customer_id: 1, items: [{ product_id: 1, name: "Synthetic Product", quantity: "8", unit_price: "250", gst_rate: "18" }] };
      inject = /INSERT INTO journal_entry_details/; try { await assertFailureUnchanged(() => invoice.executeInvoiceCreationRequest({ body: sale, user: owner })); } finally { inject = null; }
      const sold = await Promise.all([invoice.executeInvoiceCreationRequest({ body: sale, user: owner }), invoice.executeInvoiceCreationRequest({ body: sale, user: owner })]); saleId = sold[0].invoice.invoice_id; assert.equal(values.id(saleId), values.id(sold[1].invoice.invoice_id));
      const soldState = await snapshot(); await invoice.executeInvoiceCreationRequest({ body: sale, user: owner }); assert.deepEqual(await snapshot(), soldState); await reportStage(false);
      const receive = { receipt_type: "CUSTOMER", receipt_date: "2025-10-23", customer_id: 1, invoice_id: saleId, received_in_account_id: 1, amount: "1180.00", payment_mode: "bank", idempotency_key: "customer-receipt" };
      for (const boundary of [/INSERT INTO journal_entry_details/, /INSERT INTO payments/]) {
        inject = boundary; try { await assertFailureUnchanged(() => receipt.createReceipt(receive, owner), { code: "SYNTHETIC_POSTING_FAILURE" }); } finally { inject = null; }
      }
      const received = await Promise.all([receipt.createReceipt(receive, owner), receipt.createReceipt(receive, owner)]); assert.equal(values.id(received[0].id), values.id(received[1].id));
      const receivedState = await snapshot(); await receipt.createReceipt(receive, owner); assert.deepEqual(await snapshot(), receivedState); await reportStage(false);
    });
    await run("all authoritative reports reconcile exact final balances and immutable source coverage", async () => {
      const before = await snapshot(), tb = await report("trial-balance"); assert.deepEqual(tb.totals, { debit: "6720.00", credit: "6720.00", difference: "0.00" });
      assert.equal((await report("profit-loss")).summary.net_profit, "800.00");
      const bs = await report("balance-sheet"); assert.equal(bs.totals.totalAssets, "5520.00"); assert.equal(bs.totals.totalLiabilities, "2720.00"); assert.equal(bs.totals.totalEquity, "2800.00");
      const expected = { 1: "2000.00", 2: "1800.00", 3: "1180.00", 4: "540.00", 5: "2360.00", 6: "0.00", 7: "360.00", 8: "2000.00", 9: "2000.00", 10: "1200.00", 12: "0.00" };
      for (const [account_id, balance] of Object.entries(expected)) assert.equal((await report("ledger", { account_id })).closing_balance, balance, account_id);
      assert.equal((await report("bank-book")).summary.closing_balance, "2000.00"); assert.equal((await report("cash-book")).summary.closing_balance, "0.00");
      assert.equal((await report("customer-statement", { customer_id: 1 })).summary.closing_balance, "1180.00"); assert.equal((await report("vendor-statement", { vendor_id: 1 })).closing_balance, "2360.00");
      const inventory = await report("inventory"); assert.equal(inventory.summary.total_stock, "12.000000"); assert.equal(inventory.summary.purchase_value, "1800.00");
      const movement = await report("stock-movement"); assert.equal(movement.summary.current_stock, "12.000000"); assert.equal(movement.data.find(r => r.movement_type === "ISSUE").amount, "1200.00");
      const [statuses] = await cx.query("SELECT status,CAST(paid_amount AS CHAR) paid,CAST(due_amount AS CHAR) due FROM bills WHERE company_id=9 ORDER BY id");
      assert.deepEqual(statuses.map(r => [values.money(r.paid), values.money(r.due)]), [["0.00","590.00"],["0.00","590.00"],["1180.00","1180.00"]]);
      assert.deepEqual(statuses.map(r => r.status), ["Unpaid", "Unpaid", "Partial Paid"]);
      const [[invoiceState]] = await cx.query("SELECT payment_status FROM invoices WHERE company_id=9 AND id=?", [saleId]); assert.equal(invoiceState.payment_status, "PARTIAL");
      const [[allocations]] = await cx.query("SELECT COUNT(*) n,CAST(SUM(amount) AS CHAR) amount FROM payments WHERE company_id=9 AND invoice_id=?", [saleId]); assert.equal(values.count(allocations.n), "1"); assert.equal(values.money(allocations.amount), "1180.00");
      const [orders] = await cx.query("SELECT status FROM purchase_orders WHERE company_id=9 ORDER BY id"); assert.deepEqual(orders.map(r => r.status), ["Fully Received", "Fully Received"]);
      const [[journals]] = await cx.query("SELECT COUNT(*) n FROM journal_entries WHERE company_id=9 AND source_type='sales_invoice' AND source_id=?", [saleId]); assert.equal(values.count(journals.n), "1");
      for (const [table, expectedCount] of [["goods_receipts",2],["bills",3],["invoices",1],["payments",1],["vendor_payments",1],["receipt_entries",1],["inventory_transactions",2]]) {
        const [[count]] = await cx.query(`SELECT COUNT(*) n FROM \`${table}\` WHERE company_id=9`); assert.equal(values.count(count.n), values.count(expectedCount), table);
      }
      const [movementCounts] = await cx.query("SELECT kind,COUNT(*) n FROM iv_records WHERE company_id=9 AND kind IN ('OPENING','RECEIPT','ISSUE','BILL_LINK','COMPONENT') GROUP BY kind ORDER BY kind");
      assert.deepEqual(Object.fromEntries(movementCounts.map(r => [r.kind, values.count(r.n)])), { OPENING: "1", RECEIPT: "2", ISSUE: "1", BILL_LINK: "3", COMPONENT: "3" });
      assert.deepEqual(await snapshot(), before); assert.equal(JSON.stringify((await cx.query("SELECT * FROM products WHERE company_id=10"))[0]), sentinel);
      assert.ok(runtime.length > 100); assert.ok(writes.length > 0);
    });
    await run("cross-tenant IDs, stale evidence, wrong FY and CLOSED FY leave every table unchanged", async () => {
      const sale = { request_id: "33333333-3333-4333-8333-333333333333", invoice_date: "2025-10-24", invoice_type: "CREDIT", customer_id: 1, items: [{ product_id: 2, name: "Synthetic foreign product", quantity: "1", unit_price: "250", gst_rate: "18" }] };
      await assertFailureUnchanged(() => invoice.executeInvoiceCreationRequest({ body: sale, user: owner }), { code: "IV_PRODUCT_NOT_FOUND" });
      const wrongDate = { ...sale, invoice_date: "2024-10-24", items: [{ ...sale.items[0], product_id: 1 }] };
      await assertFailureUnchanged(() => invoice.executeInvoiceCreationRequest({ body: wrongDate, user: owner }), { code: "FINANCIAL_YEAR_NOT_FOUND_FOR_DATE" });
      await assertFailureUnchanged(() => tx(c => v.recordCost(c, { ...preparer, source_id: acquired[0], evidence: cost("10", "90000", "PROVISIONAL", "PO_NET"), idempotency_key: "provisional-A" })), { code: "IV_IDEMPOTENCY_CONFLICT" });
      await assertFailureUnchanged(() => payment.recordVendorPayment({ vendor_id: 2, bill_id: postedBills[2], amount: "1", payment_date: "2025-10-24", payment_method: "Bank Transfer", paid_from_account_id: 1, idempotency_key: "foreign-vendor" }, owner), { status: 404 });
      const [[year]] = await cx.query("SELECT status,updated_at FROM financial_years WHERE id=15");
      await cx.query("UPDATE financial_years SET status='CLOSED' WHERE id=15");
      try {
        const validProduct = { ...sale, items: [{ ...sale.items[0], product_id: 1 }] };
        await assertFailureUnchanged(() => invoice.executeInvoiceCreationRequest({ body: validProduct, user: owner }), { code: "FINANCIAL_YEAR_CLOSED" });
        await assertFailureUnchanged(() => payment.recordVendorPayment({ vendor_id: 1, bill_id: postedBills[2], amount: "1", payment_date: "2025-10-24", payment_method: "Bank Transfer", paid_from_account_id: 1, idempotency_key: "closed-vendor" }, owner), { code: "FINANCIAL_YEAR_CLOSED" });
      } finally { await cx.query("UPDATE financial_years SET status=?,updated_at=? WHERE id=15", [year.status, values.timestamp(year.updated_at)]); }
      await reportStage(false);
      assert.equal(JSON.stringify((await cx.query("SELECT * FROM products WHERE company_id=10"))[0]), sentinel);
    });
    await require("./helpers/fyCloseWorkflowProof")({ run, db, cx, readonly, reporting, owner, snapshot, assertFailureUnchanged, receipt, payment, journal, setInjection: value => { inject = value; } });
  } finally { restore?.(); if (pool) await pool.end(); await cx.end(); }
});
