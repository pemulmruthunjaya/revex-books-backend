"use strict";
// TEST_ONLY_NON_AUTHORITATIVE. Explicit isolated proof; never imported by runtime.
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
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
test("guarded real MySQL payment runtime containment", {skip:process.env.PAYMENT_MYSQL_PROOF!=="DISPOSABLE_LOOPBACK_ONLY"},async t=>{
  const e=process.env;
  assert.equal(process.platform,"linux");assert.equal(process.execPath,"/usr/bin/node");
  assert.equal(e.DB_HOST,"127.0.0.1");assert.equal(e.DB_PORT,"3407");
  assert.match(e.DB_NAME||"",/^payment_proof_[a-f0-9]{32}$/);assert.match(e.DB_USER||"",/^payment_test_[a-f0-9]{16}$/);
  assert.match(e.DB_PASSWORD||"",/^[a-f0-9]{64}$/);
  const mysql=require("mysql2/promise"),config={host:e.DB_HOST,port:3407,database:e.DB_NAME,user:e.DB_USER,password:e.DB_PASSWORD,dateStrings:true,supportBigNumbers:true,bigNumberStrings:true};
  const cx=await mysql.createConnection(config);
  const run=async(name,fn)=>{let passed=false;await t.test(name,async()=>{await fn();passed=true;});if(!passed)throw Error("PAYMENT_PROOF_PREREQUISITE_FAILED_STOP");};
  const root=path.resolve(__dirname,"..");
  let pool,restore;
  try{
    await run("identity, exact privileges, empty database and frozen baseline",async()=>{
      const [[id]]=await cx.query("SELECT VERSION() version,@@port port,DATABASE() db,CURRENT_USER() actor");
      assert.equal(id.version,"9.7.2");assert.equal(Number(id.port),3306);assert.equal(id.db,config.database);assert.equal(id.actor,config.user+"@%");
      const [grants]=await cx.query("SHOW GRANTS");let count=0;
      for(const row of grants){const g=Object.values(row)[0];if(/^GRANT USAGE ON \*\.\* TO/.test(g))continue;const m=/^GRANT (.+) ON `([^`]+)`\.\* TO/.exec(g);assert.ok(m&&!g.includes("GRANT OPTION"));assert.equal(m[2].replace(/\\_/g,"_"),config.database);assert.deepEqual(m[1].split(", ").sort(),[...PRIVILEGES].sort());count++;}assert.equal(count,1);
      const [[empty]]=await cx.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()");assert.equal(Number(empty.n),0);
      const baseline=fs.readFileSync(path.join(__dirname,"fixtures/payment-legacy-baseline.sql"),"utf8").replace(/\r\n/g,"\n");
      assert.equal(crypto.createHash("sha256").update(baseline).digest("hex"),BASELINE_SHA256);
      const sql=statements(baseline);assert.equal(sql.length,21);assert.ok(sql.every(s=>/^CREATE TABLE `\w+`/.test(s)));
      for(const s of sql)await cx.query(s);
    });
    await run("committed migration chain, before all synthetic data",async()=>{
      const files=["2026-07-29-receipt-entries.sql","2026-08-01-vendor-payment-workflow.sql","2026-08-10-purchase-orders-grn.sql","2026-08-26-sales-invoice-payment-settlement-foundation.sql","2026-08-28-customer-receipt-multi-invoice-allocation.sql","2026-09-05-financial-year-foundation.sql","2026-09-05-core-accounting-financial-year-links.sql","2026-09-09-financial-year-lifecycle-open-event.sql","2026-09-12-financial-year-close-foundation.sql"];
      for(const file of files)for(const sql of statements(fs.readFileSync(path.join(root,"db/migrations",file),"utf8")))await cx.query(sql);
      const q2=require("../db/migrations/2026-10-12-operational-quantity-q2");
      await q2.migrate(cx,{confirmation:q2.CONFIRMATION,dedicatedConnection:true});
      await require("../db/migrations/2026-10-05-immutable-inventory-valuation").migrate(cx);
      await require("../db/migrations/2026-10-04-annual-subledger-carry-forward").migrate(cx,{confirmation:"APPLY_ANNUAL_CARRY_FORWARD_V1"});
      await require("../db/migrations/2026-10-09-inventory-gl-protection").migrate(cx,{confirmation:"APPLY_INVENTORY_GL_PROTECTION_V1"});
      const [tables]=await cx.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()");
      for(const {TABLE_NAME}of tables){const [[row]]=await cx.query(`SELECT COUNT(*) n FROM \`${TABLE_NAME}\``);assert.equal(Number(row.n),0);}
      await require("../services/paymentRuntimeSchema").assertPaymentSchema(cx,"receipt");
      await require("../services/paymentRuntimeSchema").assertPaymentSchema(cx,"vendor");
      assert.equal((await require("../services/annualSubledgerReadinessService").inspectAnnualSchema(cx)).ready,true);
    });
    await run("synthetic test records only, independent tenant sentinel",async()=>{
      await cx.query("INSERT INTO companies(id,name) VALUES(9,'Synthetic Payment Proof'),(10,'Synthetic Unrelated')");
      await cx.query("INSERT INTO users(id,name,password,company_id,role) VALUES(19,'Synthetic Owner','NOT_AN_AUTHENTICATABLE_HASH',9,'owner')");
      await cx.query("INSERT INTO user_company_memberships(user_id,company_id,membership_role,is_active,is_default) VALUES(19,9,'owner',1,1)");
      await cx.query("INSERT INTO financial_years(id,company_id,code,start_date,end_date,status,created_by) VALUES(14,9,'PROOF-PREV','2025-04-01','2026-03-31','OPEN',19),(15,9,'PROOF-CURRENT','2026-04-01','2027-03-31','OPEN',19)");
      await cx.query("INSERT INTO accounts(id,account_code,account_name,account_type,company_id) VALUES(30,'1100','Inventory','ASSET',9),(32,'1300','Accounts Receivable','ASSET',9),(40,'2000','Accounts Payable','LIABILITY',9),(50,'1000','Cash','ASSET',9)");
      await cx.query("INSERT INTO system_account_role_assignments(company_id,role,account_id,effective_from_financial_year_id,created_by) VALUES(9,'ACCOUNTS_RECEIVABLE',32,14,19),(9,'ACCOUNTS_PAYABLE',40,14,19)");
      await cx.query("INSERT INTO customers(id,company_id,name) VALUES(1,9,'Synthetic Customer')");
      await cx.query("INSERT INTO vendors(id,company_id,name) VALUES(1,9,'Synthetic Vendor')");
      await cx.query("INSERT INTO invoices(id,company_id,created_by,invoice_number,invoice_date,customer_id,customer_name,total_amount,financial_year_id) VALUES(1,9,19,'SYN-1','2026-10-20',1,'Synthetic Customer',100,15)");
      await cx.query("INSERT INTO bills(id,bill_number,bill_date,total_amount,company_id,vendor_id,financial_year_id) VALUES(1,'SYN-B1','2026-10-20',100,9,1,15)");
    });
    const db=require("../db/connection");await db.end();
    pool=mysql.createPool(config);
    const original={getConnection:db.getConnection,query:db.query};
    const captured=[];let fail=false;
    const capture=(sql)=>{
      assert.doesNotMatch(sql.trim(),/^(CREATE|ALTER|DROP|TRUNCATE|CALL)\b/i);
      assert.doesNotMatch(sql,/UPDATE\s+bills\s+b\s+LEFT JOIN/i);
      captured.push(sql);
      if(fail&&/INSERT INTO journal_entry_details/.test(sql))throw Object.assign(Error("synthetic failure"),{code:"SYNTHETIC_FAILURE"});
    };
    db.query=async(sql,args)=>{capture(sql);return pool.query(sql,args);};
    db.getConnection=async()=>{const c=await pool.getConnection(),query=c.query.bind(c);c.query=async(sql,args)=>{capture(sql);return query(sql,args);};return c;};
    restore=()=>Object.assign(db,original);
    const receipt=require("../services/receiptEntryService"),vendor=require("../services/vendorPaymentService");
    const user={company_id:9,user_id:19};
    const rbody={receipt_type:"CUSTOMER",receipt_date:"2026-10-21",customer_id:1,invoice_id:1,received_in_account_id:50,amount:"20.00",payment_mode:"cash",idempotency_key:"synthetic-receipt"};
    const vbody={vendor_id:1,bill_id:1,amount:"20.00",payment_date:"2026-10-21",payment_method:"Cash",paid_from_account_id:50,idempotency_key:"synthetic-vendor"};
    const snapshot=async()=>{
      const [tables]=await cx.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME");
      const out={};for(const {TABLE_NAME}of tables){const [rows]=await cx.query(`SELECT * FROM \`${TABLE_NAME}\``);out[TABLE_NAME]=crypto.createHash("sha256").update(JSON.stringify(rows.map(r=>JSON.stringify(r)).sort())).digest("hex");}return out;
    };
    let base;
    await run("successful receipt/vendor postings, exact retry and balanced journals",async()=>{
      base=await snapshot();
      const r=await receipt.createReceipt(rbody,user),v=await vendor.recordVendorPayment(vbody,user);assert.equal(r.duplicate,false);assert.equal(v.duplicate,false);
      const after=await snapshot();
      assert.equal((await receipt.createReceipt(rbody,user)).duplicate,true);assert.equal((await vendor.recordVendorPayment(vbody,user)).duplicate,true);assert.deepEqual(await snapshot(),after);
      const [journals]=await cx.query("SELECT je.id,je.total_debit,je.total_credit,SUM(jd.debit) d,SUM(jd.credit) c FROM journal_entries je JOIN journal_entry_details jd ON jd.journal_entry_id=je.id GROUP BY je.id");
      assert.equal(journals.length,2);for(const j of journals){assert.equal(j.d,j.c);assert.equal(j.d,"20.00");assert.equal(j.total_debit,j.total_credit);}
      for(const table of Object.keys(base).filter(t=>!["receipt_entries","payments","invoices","vendor_payments","bills","journal_entries","journal_entry_details","ledger_entries"].includes(t)))assert.equal(after[table],base[table],table);
    });
    await run("injected receipt/vendor posting failures rollback every table",async()=>{
      const before=await snapshot();fail=true;
      try{await assert.rejects(receipt.createReceipt({...rbody,idempotency_key:"rollback-receipt"},user),{code:"SYNTHETIC_FAILURE"});await assert.rejects(vendor.recordVendorPayment({...vbody,idempotency_key:"rollback-vendor"},user),{code:"SYNTHETIC_FAILURE"});}finally{fail=false;}
      assert.deepEqual(await snapshot(),before);
    });
    await run("real incompatible type, engine, CHECK and trigger reject before writes",async()=>{
      const checks=[
        ["ALTER TABLE receipt_entries MODIFY narration VARCHAR(499) NULL","ALTER TABLE receipt_entries MODIFY narration VARCHAR(500) NULL","receipt"],
        ["ALTER TABLE customer_advances ENGINE=MyISAM","ALTER TABLE customer_advances ENGINE=InnoDB","receipt"],
        ["ALTER TABLE invoices ALTER CHECK chk_invoices_payment_status NOT ENFORCED","ALTER TABLE invoices ALTER CHECK chk_invoices_payment_status ENFORCED","receipt"],
      ];
      for(const [breakSql,repairSql,kind]of checks){
        await cx.query(breakSql);const before=await snapshot(),start=captured.length;
        try{
          await assert.rejects(receipt.createReceipt({...rbody,idempotency_key:"bad-schema"},user),{code:"RECEIPT_SCHEMA_NOT_READY",status:503});
          let status,payload;const res={status(n){status=n;return this;},json(p){payload=p;}};
          await require("../controllers/receiptEntryController").getReceiptOptions({user},res);
          assert.equal(status,503);assert.equal(payload.code,"RECEIPT_SCHEMA_NOT_READY");
          assert.ok(captured.slice(start).every(s=>/^(SELECT\b|DO 0$|SHOW CREATE TABLE `invoices`$)/.test(s.trim())));assert.deepEqual(await snapshot(),before);
        }finally{await cx.query(repairSql);}
      }
      const [trigger]=await cx.query("SHOW CREATE TRIGGER iv_gl_detail_no_insert");const create=trigger[0]["SQL Original Statement"].replace(/CREATE DEFINER=\S+ TRIGGER/,"CREATE TRIGGER");
      await cx.query("DROP TRIGGER iv_gl_detail_no_insert");
      try{await assert.rejects(vendor.recordVendorPayment({...vbody,idempotency_key:"missing-trigger"},user),{code:"VENDOR_PAYMENT_SCHEMA_NOT_READY",status:503});}finally{await cx.query(create);}
      await cx.query("ALTER TABLE vendor_payments DROP INDEX uq_vendor_payment_submission");
      try{await assert.rejects(vendor.recordVendorPayment({...vbody,idempotency_key:"missing-index"},user),{code:"VENDOR_PAYMENT_SCHEMA_NOT_READY"});}finally{await cx.query("ALTER TABLE vendor_payments ADD UNIQUE KEY uq_vendor_payment_submission(company_id,idempotency_key)");}
      await require("./helpers/paymentProofForeignKey").withWrongPaymentForeignKey(cx,async()=>{
        await assert.rejects(vendor.recordVendorPayment({...vbody,idempotency_key:"wrong-fk"},user),{code:"VENDOR_PAYMENT_SCHEMA_NOT_READY"});
      });
    });
    await run("cross-schema metadata and exact non-schema error classification",async()=>{
      const schema=require("../services/paymentRuntimeSchema");
      const forwarding={async query(sql,args){const result=await cx.query(sql,args);if(sql.includes("KEY_COLUMN_USAGE"))result[0].forEach(r=>r.REFERENCED_TABLE_SCHEMA="not_this_database");return result;}};
      await assert.rejects(schema.assertPaymentSchema(forwarding,"receipt"),{code:"RECEIPT_SCHEMA_NOT_READY"});
      for(const code of ["ETIMEDOUT","ER_ACCESS_DENIED_ERROR","ER_LOCK_DEADLOCK"]){const error=Object.assign(Error("synthetic"),{code});await assert.rejects(schema.assertPaymentSchema({async query(){throw error;}},"vendor"),e=>e===error);}
    });
    await run("annual carried opening settlement, lineage and identical retry",async()=>{
      await cx.query("INSERT INTO subledger_opening_items(id,company_id,party_type,customer_id,origin,reference,effective_date,original_amount,direction,financial_year_id,source_identity,created_by) VALUES(1,9,'CUSTOMER',1,'ONBOARDING','synthetic-root','2025-04-01',50,'DEBIT',14,'synthetic-root',19)");
      await cx.query("INSERT INTO financial_year_close_runs(id,company_id,source_financial_year_id,destination_financial_year_id,generation_uuid,algorithm_version,started_by) VALUES(1,9,14,15,'11111111-1111-4111-8111-111111111111','synthetic',19)");
      await cx.query("INSERT INTO subledger_opening_items(id,company_id,party_type,customer_id,origin,reference,effective_date,original_amount,direction,financial_year_id,source_identity,created_by,original_opening_item_id,original_financial_year_id,predecessor_opening_item_id,close_run_id,carry_source_financial_year_id) VALUES(2,9,'CUSTOMER',1,'ANNUAL_CARRY_FORWARD','synthetic-carried','2026-04-01',50,'DEBIT',15,'synthetic-carried',19,1,14,1,1,14)");
      const body={receipt_type:"CUSTOMER",customer_id:1,receipt_date:"2026-10-21",received_in_account_id:50,payment_mode:"cash",amount:"10.00",idempotency_key:"22222222-2222-4222-8222-222222222222",opening_allocations:[{opening_item_id:2,amount:"10.00",expected_remaining:"50.00"}]};
      const [[cash]]=await cx.query("SELECT id,company_id,status,account_type FROM accounts WHERE id=50");
      assert.equal(Number(cash.company_id),9);assert.equal(Number(cash.status),1);assert.equal(cash.account_type,"ASSET");
      const [existing]=await cx.query("SELECT id FROM system_account_role_assignments WHERE company_id=9 AND account_id=50 AND role IN ('CASH','BANK')");
      assert.equal(existing.length,0);
      const insertRole=(role,from,to)=>cx.query("INSERT INTO system_account_role_assignments(company_id,role,account_id,effective_from_financial_year_id,effective_to_financial_year_id,created_by) VALUES(9,?,50,?,?,19)",[role,from,to]);
      for(const fault of ["missing","expired","future","overlap","cash-bank","wrong-company"]){
        const before=await snapshot();await cx.beginTransaction();
        try{
          if(fault==="future"){
            await cx.query("INSERT INTO financial_years(id,company_id,code,start_date,end_date,status,created_by) VALUES(16,9,'PROOF-FUTURE','2027-04-01','2028-03-31','OPEN',19)");
            await insertRole("CASH",16,null);
          }
          if(fault==="expired")await insertRole("CASH",14,14);
          if(fault==="overlap"||fault==="cash-bank"){
            await insertRole("CASH",14,null);await insertRole(fault==="overlap"?"CASH":"BANK",15,null);
          }
          if(fault==="wrong-company"){
            await assert.rejects(cx.query("INSERT INTO system_account_role_assignments(company_id,role,account_id,effective_from_financial_year_id,created_by) VALUES(10,'CASH',50,15,19)"),{code:"ER_NO_REFERENCED_ROW_2"});
          }
          const originalQuery=cx.query.bind(cx),runtime=[];
          cx.query=async(sql,args)=>{runtime.push(sql);return originalQuery(sql,args);};
          try{
            await assert.rejects(require("../services/annualSubledgerService").postSettlement(cx,body,user,"CUSTOMER"),{code:["overlap","cash-bank"].includes(fault)?"ANNUAL_ACCOUNT_ROLE_AMBIGUOUS":"ANNUAL_ACCOUNT_ROLE_REQUIRED"});
            assert.ok(runtime.every(s=>/^(SELECT\b|SHOW\b|DO 0$)/.test(s.trim())));
          }finally{cx.query=originalQuery;}
        }finally{await cx.rollback();}
        assert.deepEqual(await snapshot(),before);
      }
      await insertRole("CASH",15,null);
      const resolved=await require("../services/annualSettlementAccountResolver").resolveAnnualSettlementAccount(cx,{companyId:9,fyId:15,accountId:50,businessDate:body.receipt_date});
      assert.equal(Number(resolved.id),50);assert.equal(resolved.role,"CASH");assert.ok(resolved.assignment_id);
      assert.equal(resolved.account_code,undefined);assert.equal(resolved.account_name,undefined);
      assert.equal((await receipt.createReceipt(body,user)).duplicate,false);const before=await snapshot();assert.equal((await receipt.createReceipt(body,user)).duplicate,true);assert.deepEqual(await snapshot(),before);
      const [[allocation]]=await cx.query("SELECT receipt_entry_id,receipt_company_id,company_id,receipt_journal_entry_id,journal_entry_id,amount FROM annual_subledger_allocations");
      assert.equal(allocation.receipt_company_id,String(allocation.company_id));assert.equal(allocation.receipt_journal_entry_id,String(allocation.journal_entry_id));assert.equal(allocation.amount,"10.00");
    });
    await run("all runtime statements have zero DDL or historical repair",async()=>{
      assert.ok(captured.length>100);for(const sql of captured){assert.doesNotMatch(sql.trim(),/^(CREATE|ALTER|DROP|TRUNCATE|CALL)\b/i);assert.doesNotMatch(sql,/UPDATE\s+bills\s+b\s+LEFT JOIN/i);}
      const after=await snapshot();assert.equal(after.companies,base.companies);assert.equal(after.users,base.users);assert.equal(after.accounts,base.accounts);
    });
  }finally{if(restore)restore();if(pool)await pool.end();config.password=null;delete process.env.DB_PASSWORD;await cx.end();}
});
