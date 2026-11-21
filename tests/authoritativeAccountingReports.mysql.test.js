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
test("guarded authoritative FY reports on real MySQL", {skip:process.env.PAYMENT_MYSQL_PROOF!=="DISPOSABLE_LOOPBACK_ONLY"},async t=>{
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
      const supplement=fs.readFileSync(path.join(__dirname,'fixtures/report-legacy-supplement.sql'),'utf8').replace(/\r\n/g,'\n');
      assert.equal(crypto.createHash('sha256').update(supplement).digest('hex'),'f335ffa27b43c76129b5b8c72fb1c3d44a4c453348b625fab71f8e2fd57a3d2e');
      const extra=statements(supplement);assert.equal(extra.length,7);assert.ok(extra.every(s=>/^CREATE TABLE/.test(s)||s==='ALTER TABLE users ADD UNIQUE KEY report_fixture_users_tenant (id,company_id)'));for(const sql of extra)await cx.query(sql);
    });
    await run("committed migration chain, before all synthetic data",async()=>{
      const files=["2026-07-29-receipt-entries.sql","2026-08-01-vendor-payment-workflow.sql","2026-08-02-opening-balance-equity.sql","2026-08-10-purchase-orders-grn.sql","2026-08-12-grn-bill-item-link.sql","2026-08-18-subscription-foundation.sql","2026-08-21-platform-admin-foundation.sql","2026-08-24-sales-invoice-advanced-fields.sql","2026-08-26-sales-invoice-payment-settlement-foundation.sql","2026-08-28-customer-receipt-multi-invoice-allocation.sql","2026-09-05-financial-year-foundation.sql","2026-09-05-core-accounting-financial-year-links.sql","2026-09-09-financial-year-lifecycle-open-event.sql","2026-09-12-financial-year-close-foundation.sql","2026-09-29-trial-request-invitation-activation.sql"];
      for(const file of files)for(const sql of statements(fs.readFileSync(path.join(root,"db/migrations",file),"utf8")))await cx.query(sql);
      const [[identity]]=await cx.query('SELECT @@hostname hostname');
      await require('../db/migrations/2026-10-21-internal-member-activation').migrate(cx,{confirmation:'APPLY_INTERNAL_MEMBER_ACTIVATION_V1',transactionOwnership:'EXCLUSIVE_IDLE_CONNECTION',identity:{host:'127.0.0.1',port:3407,database:config.database,hostname:identity.hostname,version:'9.7.2',serverPort:3306}});
      const q2=require("../db/migrations/2026-10-12-operational-quantity-q2");
      await q2.migrate(cx,{confirmation:q2.CONFIRMATION,dedicatedConnection:true});
      await require("../db/migrations/2026-10-05-immutable-inventory-valuation").migrate(cx);
      await require("../db/migrations/2026-10-04-annual-subledger-carry-forward").migrate(cx,{confirmation:"APPLY_ANNUAL_CARRY_FORWARD_V1"});
      await require("../db/migrations/2026-10-09-inventory-gl-protection").migrate(cx,{confirmation:"APPLY_INVENTORY_GL_PROTECTION_V1"});
      const [tables]=await cx.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()");
      // Fail the schema prerequisite before any synthetic posting or report case.
      const requiredReportingTables = ['companies','users','user_company_memberships','financial_years','accounts','journal_entries','journal_entry_details','opening_balance_events','customers','vendors','products','invoices','invoice_items','payments','receipt_entries','customer_advances','bills','bill_items','vendor_payments','expenses','goods_receipts','goods_receipt_items','inventory_transactions','delivery_challans','delivery_challan_items','product_returns','return_items','invoice_settings','system_account_role_assignments','financial_year_close_runs','financial_year_close_lines','subledger_opening_items','annual_subledger_allocations','annual_subledger_allocation_reversals','iv_operations','iv_records','iv_product_locks','iv_date_sequences'];
      const present = new Set(tables.map(row=>row.TABLE_NAME));
      assert.deepEqual(requiredReportingTables.filter(name=>!present.has(name)), [], 'REPORT_PROOF_REQUIRED_TABLE_MISSING');
      for(const {TABLE_NAME}of tables){const [[row]]=await cx.query(`SELECT COUNT(*) n FROM \`${TABLE_NAME}\``);assert.equal(Number(row.n),0);}
      await require("../services/paymentRuntimeSchema").assertPaymentSchema(cx,"receipt");
      await require("../services/paymentRuntimeSchema").assertPaymentSchema(cx,"vendor");
      assert.equal((await require("../services/annualSubledgerReadinessService").inspectAnnualSchema(cx)).ready,true);
    });
    pool=mysql.createPool(config);
    const db=require('../db/connection');await db.end();const original={getConnection:db.getConnection,query:db.query};db.getConnection=pool.getConnection.bind(pool);db.query=pool.query.bind(pool);restore=()=>Object.assign(db,original);
    const v=require('../services/inventoryValuationService'),gl=require('../services/inventoryGlService'),components=require('../services/inventoryValuationComponentService');
    const x={company_id:'9',product_id:'1',actor_id:'20'},owner={company_id:'9',actor_id:'19'};
    const tx=async fn=>{const c=await pool.getConnection();try{await c.beginTransaction();const result=await fn(c);await c.commit();return result;}catch(e){await c.rollback();throw e;}finally{c.release();}};
    const approve=async(c,cost,key)=>{await v.submitCost(c,{...x,revision_id:cost.id,reason:'Synthetic submit',idempotency_key:key+'-submit'});await v.approveCost(c,{...x,actor_id:'19',revision_id:cost.id,reason:'Synthetic independent review',idempotency_key:key+'-approve'});};
    const cost=(quantity,purchase,state='FINAL',basis='SUPPLIER_DOCUMENT',taxes=[])=>({currency:'INR',state,basis,reference:'Synthetic cost only',reason:'Isolated report proof',quantity,purchase_minor:purchase,total_minor:purchase,taxes,allocations:[]});
    await run('synthetic tenant, approved zero opening, roles and empty cutover',async()=>{
      await cx.query("INSERT INTO companies(id,name) VALUES(9,'Synthetic Report Proof'),(10,'Synthetic Other Tenant')");
      await cx.query("INSERT INTO users(id,name,password,company_id,role) VALUES(19,'Synthetic Owner','UNUSABLE',9,'owner'),(20,'Synthetic Preparer','UNUSABLE',9,'staff')");
      await cx.query("INSERT INTO financial_years(id,company_id,code,start_date,end_date,status,created_by) VALUES(15,9,'SYN-FY','2026-04-01','2027-03-31','OPEN',19)");
      const accounts=[[1,'1000','Bank','ASSET'],[2,'1100','Inventory','ASSET'],[3,'1300','AR','ASSET'],[4,'1200','Input tax','ASSET'],[5,'2000','AP','LIABILITY'],[6,'2100','GRNI','LIABILITY'],[7,'2200','GST Payable','LIABILITY'],[8,'3000','Capital','EQUITY'],[9,'4000','Sales Revenue','INCOME'],[10,'5100','COGS','EXPENSE'],[11,'3100','Retained earnings','EQUITY'],[12,'1010','Synthetic Cash','ASSET']];
      for(const a of accounts)await cx.query('INSERT INTO accounts(id,account_code,account_name,account_type,company_id) VALUES(?,?,?,?,9)',a);
      await cx.query("INSERT INTO system_account_role_assignments(company_id,role,account_id,effective_from_financial_year_id,created_by) VALUES(9,'ACCOUNTS_RECEIVABLE',3,15,19),(9,'ACCOUNTS_PAYABLE',5,15,19),(9,'BANK',1,15,19),(9,'CASH',12,15,19)");
      await cx.query("INSERT INTO customers(id,company_id,name) VALUES(1,9,'Duplicate synthetic name'),(2,9,'Duplicate synthetic name'),(3,10,'Duplicate synthetic name')");
      await cx.query("INSERT INTO vendors(id,company_id,name) VALUES(1,9,'Synthetic Vendor')");
      await cx.query("INSERT INTO products(id,name,sellingPrice,stock,company_id,purchase_price) VALUES(1,'Synthetic Product',999,0,9,777)");
      await tx(async c=>{const s=await v.createAcquisition(c,{...x,document_type:'OPENING',document_id:'synthetic-opening',source_line:'1',date:'2026-10-17',reference:'Synthetic zero opening',idempotency_key:'opening'});const e=await v.recordCost(c,{...x,source_id:s.id,evidence:cost('0','0','FINAL','OPENING'),idempotency_key:'opening-cost'});await approve(c,e,'opening');await v.postAcquisition(c,{...x,source_id:s.id,revision_id:e.id,idempotency_key:'opening-post'});});
      for(const [role,account]of Object.entries({INVENTORY:2,INPUT_TAX:4,ACCOUNTS_PAYABLE:5,GRNI:6,COGS:10}))await tx(c=>gl.assignRole(c,{...owner,role,account_id:String(account),effective_date:'2026-10-17',idempotency_key:'role-'+role}));
      await tx(c=>gl.approveCutover(c,{...owner,date:'2026-10-17',reason:'Synthetic zero-inventory cutover',idempotency_key:'cutover'}));
      await cx.query("INSERT INTO journal_entries(id,journal_no,journal_date,total_debit,total_credit,company_id,financial_year_id,source_type,source_id) VALUES(1,'SYN-CAPITAL','2026-10-17',2000,2000,9,15,'manual',1)");
      await cx.query("INSERT INTO journal_entry_details(journal_entry_id,account_id,debit,credit) VALUES(1,1,2000,0),(1,8,0,2000)");
    });
    const acquired=[];
    await run('two real immutable GRNs and final bills create original-date linked GL',async()=>{
      for(const [id,date,purchase,price,tax,total]of [[1,'2026-10-18','100000','100.00','18000','1180.00'],[2,'2026-10-19','200000','200.00','36000','2360.00']]){
        await cx.query("INSERT INTO goods_receipts(id,company_id,grn_number,purchase_order_id,vendor_id,grn_date) VALUES(?,9,?,1,1,?)",[id,'SYN-GRN-'+id,date]);
        await cx.query('INSERT INTO goods_receipt_items(id,company_id,goods_receipt_id,purchase_order_item_id,product_id,received_qty,accepted_qty) VALUES(?,9,?,1,1,10,10)',[id,id]);
        await tx(async c=>{
          const source=await v.createAcquisition(c,{...x,document_type:'GRN',document_id:String(id),source_line:String(id),date,reference:'Synthetic GRN',idempotency_key:'source-'+id});
          const provisional=await v.recordCost(c,{...x,source_id:source.id,evidence:cost('10',purchase,'PROVISIONAL','PO_NET'),idempotency_key:'provisional-'+id});await approve(c,provisional,'provisional-'+id);
          await v.postAcquisition(c,{...x,source_id:source.id,revision_id:provisional.id,idempotency_key:'receipt-'+id});
          await c.query("UPDATE goods_receipts SET status='Posted',stock_posted=1 WHERE id=?",[id]);
          await c.query('UPDATE products SET stock=stock+10 WHERE id=1 AND company_id=9');
          await c.query("INSERT INTO inventory_transactions(company_id,product_id,transaction_type,reference_type,reference_id,quantity_in,transaction_date) VALUES(9,1,'GRN','GRN',?,10,?)",[id,date]);
          acquired.push({source,provisional,id,purchase,price,tax,total});
        });
      }
      for(const a of acquired)await tx(async c=>{
        const component=await components.create(c,{...x,kind:'TAX',document_id:'synthetic-tax-'+a.id,component_line:'GST',date:'2026-10-20',reference:'Synthetic GST '+a.id,total_minor:a.tax,basis:'QUANTITY',recoverability:'RECOVERABLE',recipients:[{acquisition_id:a.source.id,weight:'10'}],idempotency_key:'tax-'+a.id});
        const final=await v.recordCost(c,{...x,source_id:a.source.id,supersedes_id:a.provisional.id,evidence:cost('10',a.purchase,'FINAL','SUPPLIER_DOCUMENT',[{component_id:component.id,reference:component.payload.reference,amount_minor:a.tax,recoverability:'RECOVERABLE'}]),idempotency_key:'final-'+a.id});await approve(c,final,'final-'+a.id);
        await c.query("INSERT INTO bills(id,bill_number,bill_date,total_amount,due_amount,company_id,vendor_id,source_grn_id,financial_year_id) VALUES(?,?,'2026-10-20',?,?,9,1,?,15)",[a.id,'SYN-BILL-'+a.id,a.total,a.total,a.id]);
        await c.query('INSERT INTO bill_items(id,bill_id,product_id,quantity,price,total,source_grn_item_id) VALUES(?,?,1,10,?,?,?)',[a.id,a.id,a.price,a.total,a.id]);
        await v.applyBillCost(c,x,{source_id:a.source.id,revision_id:final.id,bill_id:String(a.id),bill_date:'2026-10-20',line_id:String(a.id)});
      });
    });
    await run('vendor payment, sale with immutable COGS, and partial customer receipt',async()=>{
      await require('../services/vendorPaymentService').recordVendorPayment({vendor_id:1,bill_id:2,amount:'1180.00',payment_date:'2026-10-21',payment_method:'Bank Transfer',paid_from_account_id:1,idempotency_key:'synthetic-vendor-payment'},{company_id:9,user_id:19});
      await tx(async c=>{
        await c.query("INSERT INTO invoices(id,company_id,created_by,invoice_number,invoice_date,customer_id,customer_name,subtotal,tax_amount,total_amount,financial_year_id) VALUES(1,9,19,'SYN-INV','2026-10-22',1,'Duplicate synthetic name',2000,360,2360,15)");
        await c.query("INSERT INTO invoice_items(id,invoice_id,company_id,product_id,item_name,quantity,unit_price,total_price) VALUES(1,1,9,1,'Synthetic Product',8,250,2000)");
        await require('../services/salesInvoiceAccountingService').postSalesInvoiceJournal(c,{id:1,company_id:9,created_by:19,financial_year_id:15,invoice_number:'SYN-INV',invoice_date:'2026-10-22',total_amount:'2360.00',tax_amount:'360.00'});
        await v.postMovement(c,{...x,kind:'ISSUE',date:'2026-10-22',document_type:'SALES_INVOICE',document_id:'1',source_line:'1',quantity:'8',idempotency_key:'sale-issue'});
        await c.query('UPDATE products SET stock=stock-8 WHERE id=1 AND company_id=9');
      });
      await require('../services/receiptEntryService').createReceipt({receipt_type:'CUSTOMER',receipt_date:'2026-10-23',customer_id:1,invoice_id:1,received_in_account_id:1,amount:'1180.00',payment_mode:'bank_transfer',idempotency_key:'synthetic-customer-receipt'},{company_id:9,user_id:19});
    });
    const reporting=require('../services/authoritativeAccountingReportService'),filters={financial_year_id:15,from_date:'2026-10-17',to_date:'2026-10-24'};
    const capture=[];
    const readonly={async getConnection(){const c=await pool.getConnection(),original=c.query.bind(c);return {async query(sql,args){assert.ok(/^(SELECT|SHOW)\b|^DO 0$|^SET TRANSACTION ISOLATION LEVEL REPEATABLE READ$|^START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY$/i.test(sql.trim()),'REPORT_NON_READ_STATEMENT');assert.doesNotMatch(sql,/FOR UPDATE|FOR SHARE|INTO OUTFILE|LOCK IN SHARE MODE/i);capture.push(sql);return original(sql,args);},rollback:c.rollback.bind(c),release:c.release.bind(c),destroy:c.destroy.bind(c)};}};
    const report=(kind,extra={})=>reporting.report(readonly,9,{...filters,...extra},kind);
    const fingerprint=async()=>{const [ts]=await cx.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME');const state={};for(const t of ts){const [rs]=await cx.query('SELECT * FROM `'+t.TABLE_NAME+'`');state[t.TABLE_NAME]=crypto.createHash('sha256').update(JSON.stringify(rs.map(r=>JSON.stringify(r)).sort())).digest('hex');}return state;};
    await run('authoritative report scenario: exact balances, readonly repeated snapshot and tenant separation',async()=>{
      const before=await fingerprint();
      const tb=await report('trial-balance');assert.deepEqual(tb.totals,{debit:'6720.00',credit:'6720.00',difference:'0.00'});
      assert.equal((await report('profit-loss')).summary.net_profit,'800.00');
      const bs=await report('balance-sheet');assert.equal(bs.totals.totalAssets,'5520.00');assert.equal(bs.totals.totalLiabilities,'2720.00');assert.equal(bs.totals.totalEquity,'2800.00');
      const stock=await report('inventory');assert.equal(stock.summary.purchase_value,'1800.00');assert.equal(stock.summary.total_stock,'12.000000');assert.equal(stock.data[0].moving_average,'150.00');
      assert.equal((await report('ledger',{account_id:1})).closing_balance,'2000.00');
      assert.equal((await report('customer-statement',{customer_id:1})).summary.closing_balance,'1180.00');
      assert.equal((await report('customer-statement',{customer_id:2})).summary.closing_balance,'0.00');
      await assert.rejects(report('customer-statement',{customer_id:3}),{code:'REPORT_CUSTOMER_NOT_FOUND'});
      assert.equal((await report('vendor-statement',{vendor_id:1})).closing_balance,'2360.00');
      assert.equal((await report('stock-movement')).summary.current_stock,'12.000000');
      assert.deepEqual(await report('trial-balance'),tb);assert.deepEqual(await fingerprint(),before);assert.ok(capture.length>100);
    });
    await run('cash and bank books: transfer, subranges, role separation and unchanged tenants',async()=>{
      const before=await fingerprint();
      const [h]=await cx.query("INSERT INTO journal_entries(journal_no,journal_date,total_debit,total_credit,company_id,financial_year_id,source_type) VALUES('SYN-TRANSFER','2026-10-24',300,300,9,15,'manual')");
      await cx.query('INSERT INTO journal_entry_details(journal_entry_id,account_id,debit,credit) VALUES(?,12,300,0),(?,1,0,300)',[h.insertId,h.insertId]);
      const after=await fingerprint();for(const table of Object.keys(before))if(!['journal_entries','journal_entry_details'].includes(table))assert.equal(after[table],before[table]);
      const bank=await report('bank-book'),cash=await report('cash-book');
      assert.deepEqual(bank.summary,{opening_balance:'0.00',total_receipts:'3180.00',total_payments:'1480.00',closing_balance:'1700.00'});
      assert.equal(cash.summary.closing_balance,'300.00');assert.equal(bank.accounts[0].id,1);assert.equal(cash.accounts[0].id,12);
      assert.deepEqual((await report('bank-book',{from_date:'2026-10-23'})).summary,{opening_balance:'820.00',total_receipts:'1180.00',total_payments:'300.00',closing_balance:'1700.00'});
      assert.equal((await report('bank-book',{from_date:'2026-10-24'})).summary.opening_balance,'2000.00');
      assert.equal((await report('bank-book',{to_date:'2026-10-23'})).summary.closing_balance,'2000.00');
      assert.deepEqual(await fingerprint(),after);
    });
    await run('mutable price divergence cannot affect immutable inventory valuation',async()=>{
      const before=await report('inventory');await cx.query('UPDATE products SET purchase_price=888,sellingPrice=9999 WHERE id=1 AND company_id=9');assert.deepEqual(await report('inventory'),before);
    });
    await run('replay stock drift fails closed without report repair',async()=>{
      await cx.query('UPDATE products SET stock=13 WHERE id=1 AND company_id=9');const before=await fingerprint();try{await assert.rejects(report('trial-balance'),{code:'REPORT_GL_RECONCILIATION_REQUIRED'});assert.deepEqual(await fingerprint(),before);}finally{await cx.query('UPDATE products SET stock=12 WHERE id=1 AND company_id=9');}
    });
    await run('verified annual opening and current-year partial settlement are counted once',async()=>{
      const a=require('../services/annualSubledgerService');
      await cx.query("INSERT INTO financial_years(id,company_id,code,start_date,end_date,status,created_by) VALUES(16,9,'SYN-NEXT','2027-04-01','2028-03-31','OPEN',19)");
      await cx.query("INSERT INTO user_company_memberships(user_id,company_id,membership_role,is_active,is_default) VALUES(19,9,'owner',1,1)");
      await cx.query("INSERT INTO financial_year_close_runs(id,company_id,source_financial_year_id,destination_financial_year_id,generation_uuid,algorithm_version,started_by) VALUES(1,9,15,16,'11111111-1111-4111-8111-111111111111','SYNTHETIC-REPORT-PROOF',19)");
      const create=async(fy,date,type,legs)=>{const total=legs.reduce((n,l)=>n+l[1],0);const [h]=await cx.query('INSERT INTO journal_entries(journal_no,journal_date,company_id,financial_year_id,source_type,source_id,total_debit,total_credit) VALUES(?,?,9,?,?,1,?,?)',['SYN-'+type,date,fy,type,total,total]);const ids={};for(const [account,dr,cr]of legs){const [d]=await cx.query('INSERT INTO journal_entry_details(journal_entry_id,account_id,debit,credit) VALUES(?,?,?,?)',[h.insertId,account,dr,cr]);ids[account]=d.insertId;}return {id:h.insertId,ids};};
      const closing=[[9,2000,0],[10,0,1200],[11,0,800]],opening=[[1,1700,0],[12,300,0],[2,1800,0],[3,1180,0],[4,540,0],[5,0,2360],[7,0,360],[8,0,2000],[11,0,800]];
      const close=await create(15,'2027-03-31','annual_fy_close',closing),open=await create(16,'2027-04-01','annual_fy_opening',opening);
      for(const id of [...new Set([...opening,...closing].map(l=>l[0]))]){
        const c=closing.find(l=>l[0]===id)||[id,0,0],o=opening.find(l=>l[0]===id)||[id,0,0],[[account]]=await cx.query('SELECT account_type FROM accounts WHERE id=?',[id]);
        await cx.query('INSERT INTO financial_year_close_lines(company_id,close_run_id,account_id,account_type,classification,closing_journal_debit,closing_journal_credit,opening_journal_debit,opening_journal_credit,closing_journal_entry_id,closing_journal_detail_id,opening_journal_entry_id,opening_journal_detail_id,fingerprint_component) VALUES(9,1,?,?,?, ?,?,?,?,?,?,?,?,?)',[id,account.account_type,['INCOME','EXPENSE'].includes(account.account_type)?(id===9?'PNL_INCOME':'PNL_EXPENSE'):id===11?'RETAINED_EARNINGS':'PERMANENT',c[1],c[2],o[1],o[2],c[1]||c[2]?close.id:null,close.ids[id]||null,o[1]||o[2]?open.id:null,open.ids[id]||null,'0'.repeat(64)]);
      }
      await cx.query("UPDATE financial_year_close_runs SET status='FINALIZED',closing_journal_entry_id=?,opening_journal_entry_id=? WHERE id=1",[close.id,open.id]);
      await cx.query("INSERT INTO subledger_opening_items(id,company_id,party_type,customer_id,origin,reference,effective_date,original_amount,direction,financial_year_id,source_identity,created_by,original_invoice_id,original_financial_year_id,close_run_id,carry_source_financial_year_id,opening_journal_entry_id) VALUES(1,9,'CUSTOMER',1,'ANNUAL_CARRY_FORWARD','synthetic-carried-ar','2027-04-01',1180,'DEBIT',16,'synthetic-carried-ar',19,1,15,1,15,?)",[open.id]);
      for(const id of [1,2])await cx.query("INSERT INTO subledger_opening_items(company_id,party_type,vendor_id,origin,reference,effective_date,original_amount,direction,financial_year_id,source_identity,created_by,original_bill_id,original_financial_year_id,close_run_id,carry_source_financial_year_id,opening_journal_entry_id) VALUES(9,'VENDOR',1,'ANNUAL_CARRY_FORWARD',?,'2027-04-01',1180,'CREDIT',16,?,19,?,15,1,15,?)",['synthetic-ap-'+id,'synthetic-ap-'+id,id,open.id]);
      const next={financial_year_id:16,from_date:'2027-04-01',to_date:'2027-04-02'};
      assert.equal((await report('customer-statement',{...next,customer_id:1})).summary.closing_balance,'1180.00');
      assert.equal((await report('balance-sheet',next)).totals.totalEquity,'2800.00');assert.equal((await report('profit-loss',next)).summary.net_profit,'0.00');
      const body={receipt_type:'CUSTOMER',customer_id:1,receipt_date:'2027-04-02',received_in_account_id:1,payment_mode:'bank',amount:'180.00',idempotency_key:'22222222-2222-4222-8222-222222222222',opening_allocations:[{opening_item_id:1,amount:'180.00',expected_remaining:'1180.00'}]};
      const receipt=require('../services/receiptEntryService');await receipt.createReceipt(body,{company_id:9,user_id:19});const before=await fingerprint();assert.equal((await receipt.createReceipt(body,{company_id:9,user_id:19})).duplicate,true);assert.deepEqual(await fingerprint(),before);
      assert.equal((await report('customer-statement',{...next,customer_id:1})).summary.closing_balance,'1000.00');assert.equal((await report('vendor-statement',{...next,vendor_id:1})).closing_balance,'2360.00');
      assert.equal((await report('profit-loss',{to_date:'2027-03-31'})).summary.net_profit,'800.00');
      assert.equal((await report('bank-book',next)).summary.closing_balance,'1880.00');
      assert.equal((await report('cash-book',next)).summary.closing_balance,'300.00');
      const [[payment]]=await cx.query("SELECT id FROM receipt_entries WHERE company_id=9 AND idempotency_key=?",[body.idempotency_key]);
      await tx(c=>a.reverseSettlement(c,{party_type:'CUSTOMER',payment_id:payment.id,reversal_date:'2027-04-02',reason:'Synthetic reversal',confirmation:'REVERSE',idempotency_key:'33333333-3333-4333-8333-333333333333'},{company_id:9,user_id:19}));
      const reversed=await fingerprint();assert.equal((await report('bank-book',next)).summary.closing_balance,'1700.00');assert.equal((await report('cash-book',next)).summary.closing_balance,'300.00');assert.deepEqual(await fingerprint(),reversed);
    });
    await run('unlinked expense fails closed without report mutation',async()=>{
      await cx.query("INSERT INTO expenses(company_id,expense_date,amount,category,title) VALUES(9,'2026-10-24',1,'Synthetic','Synthetic expense')");const before=await fingerprint();await assert.rejects(report('profit-loss'),{code:'REPORT_GL_RECONCILIATION_REQUIRED'});assert.deepEqual(await fingerprint(),before);
    });
  }finally{if(restore)restore();if(pool)await pool.end();await cx.end();}
});
