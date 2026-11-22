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
test("guarded manual journal idempotency on real MySQL", {skip:process.env.PAYMENT_MYSQL_PROOF!=="DISPOSABLE_LOOPBACK_ONLY"},async t=>{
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
    });
    const migration = require("../db/migrations/2026-11-21-manual-journal-idempotency");
    const schema = require("../services/manualJournalSchema");
    const [[server]] = await cx.query("SELECT @@hostname hostname");
    const options = { confirmation: migration.CONFIRMATION, transactionOwnership: "EXCLUSIVE_IDLE_CONNECTION", identity: { host: "127.0.0.1", port: 3407, serverPort: 3306, version: "9.7.2", hostname: server.hostname, database: config.database } };
    const snapshot = async () => {
      const [tables] = await cx.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME");
      const out = {};
      for (const { TABLE_NAME } of tables) { const [rows] = await cx.query(`SELECT * FROM \`${TABLE_NAME}\``); out[TABLE_NAME] = crypto.createHash("sha256").update(JSON.stringify(rows.map(r => JSON.stringify(r)).sort())).digest("hex"); }
      return out;
    };
    await run("fresh migration, exact rerun and compatible interrupted trigger resumption", async () => {
      const before = await snapshot();
      assert.equal((await migration.migrate(cx, options)).after, "ALREADY_APPLIED");
      const after = await snapshot();
      for (const name of Object.keys(before)) assert.equal(before[name], after[name], name);
      assert.equal((await migration.migrate(cx, options)).before, "ALREADY_APPLIED");
      await cx.query("DROP TRIGGER manual_journal_detail_delete");
      assert.equal((await migration.inspect(cx, { allowPartial: true })).classification, "COMPATIBLE_PARTIAL");
      assert.equal((await migration.migrate(cx, options)).before, "COMPATIBLE_PARTIAL");
      assert.deepEqual(await snapshot(), after);
    });
    await run("incompatible partial objects reject before any migration DDL", async () => {
      await cx.query("DROP TRIGGER manual_journal_detail_delete");
      await cx.query("CREATE TRIGGER manual_journal_detail_delete BEFORE DELETE ON journal_entry_details FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='SYNTHETIC_DIFFERENCE'; END");
      const before = await snapshot();
      await assert.rejects(migration.migrate(cx, options), { code: "MANUAL_JOURNAL_SCHEMA_NOT_READY" });
      assert.deepEqual(await snapshot(), before);
      const [triggers] = await cx.query("SHOW CREATE TRIGGER manual_journal_detail_delete");
      assert.match(triggers[0]["SQL Original Statement"], /SYNTHETIC_DIFFERENCE/);
      await cx.query("DROP TRIGGER manual_journal_detail_delete");
      await migration.migrate(cx, options);
    });
    await run("synthetic active owners, memberships, OPEN years and tenant accounts", async () => {
      await cx.query("INSERT INTO companies(id,name) VALUES(9,'Synthetic Manual A'),(10,'Synthetic Manual B')");
      await cx.query("INSERT INTO users(id,name,password,company_id,role) VALUES(19,'Synthetic Owner A','NOT_AN_AUTHENTICATABLE_HASH',9,'owner'),(20,'Synthetic Owner B','NOT_AN_AUTHENTICATABLE_HASH',10,'owner')");
      await cx.query("INSERT INTO user_company_memberships(user_id,company_id,membership_role,is_active,is_default) VALUES(19,9,'owner',1,1),(20,10,'owner',1,1)");
      await cx.query("INSERT INTO financial_years(id,company_id,code,start_date,end_date,status,created_by) VALUES(15,9,'SYN-A','2026-04-01','2027-03-31','OPEN',19),(16,10,'SYN-B','2026-04-01','2027-03-31','OPEN',20)");
      await cx.query("INSERT INTO accounts(id,account_code,account_name,account_type,company_id) VALUES(50,'SYN-A-BANK','Synthetic Bank A','ASSET',9),(51,'SYN-A-EQUITY','Synthetic Equity A','EQUITY',9),(60,'SYN-B-BANK','Synthetic Bank B','ASSET',10),(61,'SYN-B-EQUITY','Synthetic Equity B','EQUITY',10)");
    });
    const db = require("../db/connection"); await db.end(); pool = mysql.createPool(config);
    const original = db.getConnection, captured = []; let failWrite = 0;
    db.getConnection = async () => {
      const c = await pool.getConnection(), query = c.query.bind(c); let writes = 0;
      c.query = async (sql, args) => {
        assert.doesNotMatch(sql.trim(), /^(CREATE|ALTER|DROP|TRUNCATE|CALL)\b/i);
        captured.push(sql);
        if (/^INSERT /.test(sql) && ++writes === failWrite) throw Object.assign(Error("SYNTHETIC_FAILURE"), { code: "SYNTHETIC_FAILURE" });
        return query(sql, args);
      };
      // The wrapper belongs to this lease; restore it before pool reuse.
      const release = c.release.bind(c); c.release = () => { c.query = query; release(); };
      return c;
    };
    restore = () => { db.getConnection = original; };
    const service = require("../services/manualJournalService");
    const owner = { company_id: 9, user_id: 19 };
    const request = (key = "11111111-1111-4111-8111-111111111111") => ({ idempotency_key: key, journal_date: "2026-10-17", narration: "Synthetic capital", reference: "SYN", entries: [{ account_id: 50, debit: "2000", credit: "0" }, { account_id: 51, debit: "0", credit: "2000" }] });
    let first;
    await run("concurrent and sequential identical requests produce one journal with no repeated effects", async () => {
      const before = await snapshot();
      const results = await Promise.all([service.createManualJournal(request(), owner), service.createManualJournal(request(), owner)]);
      assert.deepEqual(results.map(r => r.duplicate).sort(), [false, true]);
      assert.equal(results[0].journal_id, results[1].journal_id); first = results[0];
      const after = await snapshot();
      assert.equal((await service.createManualJournal(request(), owner)).duplicate, true);
      assert.deepEqual(await snapshot(), after);
      const [[counts]] = await cx.query("SELECT (SELECT COUNT(*) FROM journal_entries) headers,(SELECT COUNT(*) FROM journal_entry_details) details,(SELECT COUNT(*) FROM manual_journal_operations) operations");
      assert.deepEqual(Object.values(counts).map(Number), [1, 2, 1]);
      for (const name of Object.keys(before).filter(n => !["journal_entries", "journal_entry_details", "manual_journal_operations"].includes(n))) assert.equal(after[name], before[name], name);
    });
    await run("conflicting concurrent attempts and all accounting-significant changes fail deterministically", async () => {
      const a = request("22222222-2222-4222-8222-222222222222"), b = { ...a, narration: "Changed" };
      const result = await Promise.allSettled([service.createManualJournal(a, owner), service.createManualJournal(b, owner)]);
      assert.equal(result.filter(r => r.status === "fulfilled").length, 1);
      assert.equal(result.find(r => r.status === "rejected").reason.code, "MANUAL_JOURNAL_IDEMPOTENCY_CONFLICT");
      for (const change of [r => r.journal_date = "2026-10-18", r => r.journal_date = "2025-10-17", r => r.narration += "!", r => r.reference += "!", r => r.entries.reverse(), r => r.entries[0].account_id = 51, r => { r.entries[0].debit = "1"; r.entries[1].credit = "1"; }]) {
        const before = await snapshot(), r = request(); change(r);
        await assert.rejects(service.createManualJournal(r, owner), { code: "MANUAL_JOURNAL_IDEMPOTENCY_CONFLICT" }); assert.deepEqual(await snapshot(), before);
      }
    });
    await run("rollback at each journal/detail/operation write preserves every table", async () => {
      for (const stage of [1, 2, 3, 4]) {
        const before = await snapshot(); failWrite = stage;
        await assert.rejects(service.createManualJournal(request("33333333-3333-4333-8333-333333333333"), owner), { code: "SYNTHETIC_FAILURE" });
        failWrite = 0; assert.deepEqual(await snapshot(), before);
      }
      assert.equal((await service.createManualJournal(request("33333333-3333-4333-8333-333333333333"), owner)).duplicate, false);
    });
    await run("cross-tenant key reuse is independent; cross-tenant accounts and wrong FY fail without writes", async () => {
      const r = request(); r.entries[0].account_id = 60; r.entries[1].account_id = 61;
      assert.equal((await service.createManualJournal(r, { company_id: 10, user_id: 20 })).duplicate, false);
      const before = await snapshot();
      r.idempotency_key = "44444444-4444-4444-8444-444444444444";
      await assert.rejects(service.createManualJournal(r, owner), { code: "MANUAL_JOURNAL_ACCOUNT_INVALID" });
      const date = request(r.idempotency_key); date.journal_date = "2025-10-17";
      await assert.rejects(service.createManualJournal(date, owner), { code: "MANUAL_JOURNAL_FINANCIAL_YEAR_INVALID" });
      const unbalanced = request(r.idempotency_key); unbalanced.entries[0].debit = "1";
      await assert.rejects(service.createManualJournal(unbalanced, owner), { code: "MANUAL_JOURNAL_UNBALANCED" });
      assert.deepEqual(await snapshot(), before);
    });
    await run("completed provenance, journal headers, details and tenant/account identity are immutable", async () => {
      const before = await snapshot();
      for (const [sql, args] of [
        ["UPDATE manual_journal_operations SET request_fingerprint=REPEAT('0',64) WHERE journal_entry_id=?", [first.journal_id]],
        ["DELETE FROM manual_journal_operations WHERE journal_entry_id=?", [first.journal_id]],
        ["UPDATE journal_entries SET narration='changed' WHERE id=?", [first.journal_id]],
        ["DELETE FROM journal_entries WHERE id=?", [first.journal_id]],
        ["UPDATE journal_entry_details SET debit=1 WHERE journal_entry_id=?", [first.journal_id]],
        ["DELETE FROM journal_entry_details WHERE journal_entry_id=?", [first.journal_id]],
        ["INSERT INTO journal_entry_details(journal_entry_id,account_id,debit,credit) VALUES(?,50,1,0)", [first.journal_id]],
        ["UPDATE accounts SET company_id=10 WHERE id=50", []],
      ]) await assert.rejects(cx.query(sql, args), e => e.errno === 1644 && e.sqlMessage === "MANUAL_JOURNAL_PROVENANCE_IMMUTABLE");
      assert.deepEqual(await snapshot(), before);
    });
    await run("closed FY blocks new writes but completed replay remains side-effect free", async () => {
      await cx.query("UPDATE financial_years SET status='RECONCILIATION' WHERE id=15");
      const before = await snapshot();
      await assert.rejects(service.createManualJournal(request("55555555-5555-4555-8555-555555555555"), owner));
      assert.equal((await service.createManualJournal(request(), owner)).duplicate, true);
      assert.deepEqual(await snapshot(), before);
      assert.ok(captured.every(s => !/^(CREATE|ALTER|DROP|TRUNCATE|CALL|UPDATE|DELETE)\b/i.test(s)));
    });
  } finally { restore?.(); if (pool) await pool.end(); await cx.end(); }
});
