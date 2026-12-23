"use strict";
const assert=require("node:assert/strict"),fs=require("fs"),path=require("path"),crypto=require("crypto");
const BASELINE_SHA256="4aeaa5ebbdd168ed3635fc858f36b102958a44e7d423074f543e68656cf624c0";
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
async function installBaseline(cx) {
      const baseline=fs.readFileSync(path.join(__dirname,"..","fixtures/payment-legacy-baseline.sql"),"utf8").replace(/\r\n/g,"\n");
      assert.equal(crypto.createHash("sha256").update(baseline).digest("hex"),BASELINE_SHA256);
      const sql=statements(baseline);assert.equal(sql.length,21);assert.ok(sql.every(s=>/^CREATE TABLE `\w+`/.test(s)));
      for(const s of sql)await cx.query(s);
      const supplement=fs.readFileSync(path.join(__dirname,"..",'fixtures/report-legacy-supplement.sql'),'utf8').replace(/\r\n/g,'\n');
      assert.equal(crypto.createHash('sha256').update(supplement).digest('hex'),'f335ffa27b43c76129b5b8c72fb1c3d44a4c453348b625fab71f8e2fd57a3d2e');
      const extra=statements(supplement);assert.equal(extra.length,7);assert.ok(extra.every(s=>/^CREATE TABLE/.test(s)||s==='ALTER TABLE users ADD UNIQUE KEY report_fixture_users_tenant (id,company_id)'));for(const sql of extra)await cx.query(sql);
}
async function installWorkflowSchema(cx, config, expectedVersion, run) {
  const root=path.resolve(__dirname,"../..");
    await run("committed migration chain, before all synthetic data",async()=>{
      const files=["2026-07-29-receipt-entries.sql","2026-08-01-vendor-payment-workflow.sql","2026-08-02-opening-balance-equity.sql","2026-08-10-purchase-orders-grn.sql","2026-08-12-grn-bill-item-link.sql","2026-08-18-subscription-foundation.sql","2026-08-21-platform-admin-foundation.sql","2026-08-24-sales-invoice-advanced-fields.sql","2026-08-26-cash-credit-sales-invoice-foundation.sql","2026-08-26-sales-invoice-payment-settlement-foundation.sql","2026-08-28-customer-receipt-multi-invoice-allocation.sql","2026-09-05-financial-year-foundation.sql","2026-09-05-core-accounting-financial-year-links.sql","2026-09-09-financial-year-lifecycle-open-event.sql","2026-09-11-report-read-schema-foundation.sql","2026-09-12-financial-year-close-foundation.sql","2026-09-29-trial-request-invitation-activation.sql"];
      for(const file of files)for(const sql of statements(fs.readFileSync(path.join(root,"db/migrations",file),"utf8")))await cx.query(sql);
      const q2=require("../../db/migrations/2026-10-12-operational-quantity-q2");
      await q2.migrate(cx,{confirmation:q2.CONFIRMATION,dedicatedConnection:true});
      await require("../../db/migrations/2026-10-05-immutable-inventory-valuation").migrate(cx);
      await require("../../db/migrations/2026-10-04-annual-subledger-carry-forward").migrate(cx,{confirmation:"APPLY_ANNUAL_CARRY_FORWARD_V1"});
      await require("../../db/migrations/2026-10-09-inventory-gl-protection").migrate(cx,{confirmation:"APPLY_INVENTORY_GL_PROTECTION_V1"});
    });
    const migration = require("../../db/migrations/2026-11-21-manual-journal-idempotency");
    const schema = require("../../services/manualJournalSchema");
    const [[server]] = await cx.query("SELECT @@hostname hostname");
    const options = { confirmation: migration.CONFIRMATION, transactionOwnership: "EXCLUSIVE_IDLE_CONNECTION", identity: { host: "127.0.0.1", port: config.port, serverPort: 3306, version: expectedVersion, hostname: server.hostname, database: config.database } };
    const guards = async () => (await cx.query("SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORIENTATION, ACTION_STATEMENT, CREATED FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='users' ORDER BY TRIGGER_NAME"))[0];
    const originalGuards = await guards();
    await run("inventory protections precede internal-member activation and survive it intact", async () => {
      assert.deepEqual(originalGuards.map(t=>t.TRIGGER_NAME), ["iv_users_protect_delete","iv_users_protect_identity"]);
      const activation = require("../../db/migrations/2026-10-21-internal-member-activation");
      const result = await activation.migrate(cx,{...options,confirmation:"APPLY_INTERNAL_MEMBER_ACTIVATION_V1"});
      assert.equal(result.classification,"ALREADY_APPLIED");
      assert.deepEqual(await guards(),originalGuards);
    });
    await run("manual journal prerequisite installed through its committed runner", async () => {
      assert.equal((await migration.migrate(cx, options)).after, "ALREADY_APPLIED");
      await schema.inspect(cx);
      await require("../../services/internalMemberSchema").inspect(cx);
      assert.deepEqual(await guards(),originalGuards);
      assert.equal((await require("../../services/annualSubledgerReadinessService").inspectAnnualSchema(cx)).ready, true, "ANNUAL_PREREQUISITE_NOT_READY");
      await require("../../services/inventoryGlSchema").assertReady(cx);
      const [invoiceColumns] = await cx.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoices'");
      const present = new Set(invoiceColumns.map(row => row.COLUMN_NAME));
      for (const name of ["company_id", "financial_year_id", "created_by", "invoice_number", "invoice_date", "invoice_type", "customer_id", "customer_name", "customer_phone", "cash_customer_name", "cash_customer_mobile", "credit_days", "due_date", "shipping_address", "subtotal", "discount_amount", "tax_amount", "cgst", "sgst", "igst", "overall_discount_type", "overall_discount_value", "overall_discount_amount", "additional_discount_type", "additional_discount_value", "additional_discount_amount", "round_off_amount", "total_amount", "request_id", "payment_status"]) assert.ok(present.has(name), `WORKFLOW_INVOICE_PREREQUISITE_MISSING:${name}`);
    });
}
module.exports = { installBaseline, installWorkflowSchema };
