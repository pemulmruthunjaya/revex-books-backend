"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const r=require('../services/authoritativeAccountingReportService'),{scenario}=require('./helpers/authoritativeReportScenario');
const gl=require('../services/inventoryGlService'),customer=require('../services/authoritativeCustomerStatement');
test('snapshot is one leased connection; errors rollback without mutation or operational estimates',async()=>{
 const old={cutover:gl.cutover,inspect:gl.inspect,source:customer.loadSources};
 const d=scenario();const calls=[];let released=0,rolled=0,ready=true,partyRows=[];
 gl.cutover=async()=>({date:'2026-10-17'});gl.inspect=async()=>({ready,account_roles:{ACCOUNTS_PAYABLE:999,INVENTORY:2},inventory:[{product_id:1,quantity_at_cutoff:'12.00',valuation_amount:'1800.00'}],fingerprint:'synthetic'});customer.loadSources=async()=>[];
 // No AP lines in this isolation fixture: this test exercises snapshot wiring,
 // not the independently covered party/control reconciliation.
 const headers=[],details=[],accounts=d.accounts;
 const cx={async query(sql){calls.push(sql);assert.match(sql,/^(SELECT|SET TRANSACTION|START TRANSACTION)/);assert.doesNotMatch(sql,/FOR UPDATE|FOR SHARE|purchase_price|created_at/);
 if(sql.includes('FROM financial_years WHERE'))return [[d.fy]];
 if(sql.includes('FROM accounts WHERE'))return [accounts];
 if(sql.includes('FROM journal_entries WHERE company_id=? AND financial_year_id'))return [headers];
 if(sql.includes('FROM journal_entry_details d JOIN'))return [details];
 if(sql.includes('opening_balance_type FROM customers'))return [partyRows];
 if(sql.includes('FROM products WHERE'))return [[{id:1,name:'Synthetic',sku:'S',unit:'PCS'}]];
 return [[]];},async rollback(){rolled++},release(){released++},destroy(){throw Error('unexpected destroy')}};
 const pool={async getConnection(){return cx}};
 try{
  const output=await r.report(pool,9,{financial_year_id:15,from_date:'2026-10-17',to_date:'2026-10-24'},'trial-balance');assert.equal(output.totals.difference,'0.00');
  assert.equal(calls[0],'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');assert.equal(calls[1],'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');assert.equal(rolled,1);assert.equal(released,1);
  await assert.rejects(r.report(pool,9,{financial_year_id:15,from_date:'2026-10-17'},'inventory'),{code:'REPORT_INVENTORY_GL_MISMATCH'});
  ready=false;await assert.rejects(r.report(pool,9,{financial_year_id:15,from_date:'2026-10-17'},'profit-loss'),{code:'REPORT_GL_RECONCILIATION_REQUIRED'});assert.equal(rolled,3);assert.equal(released,3);
  ready=true;partyRows=[{id:1,company_id:9,opening_balance:'100.00',opening_balance_type:'to_collect'}];
  await assert.rejects(r.report(pool,9,{financial_year_id:15,from_date:'2026-10-17'},'trial-balance'),{code:'REPORT_PARTY_OPENING_INCOMPLETE'});assert.equal(rolled,4);assert.equal(released,4);
 }finally{gl.cutover=old.cutover;gl.inspect=old.inspect;customer.loadSources=old.source;}
});
test('frozen schema-only supplemental fixture has exact repository provenance and no runtime importer',()=>{
 const root=path.resolve(__dirname,'..'),name='report-legacy-supplement.sql',text=fs.readFileSync(path.join(__dirname,'fixtures',name),'utf8').replace(/\r\n/g,'\n');
 assert.equal(crypto.createHash('sha256').update(text).digest('hex'),'f335ffa27b43c76129b5b8c72fb1c3d44a4c453348b625fab71f8e2fd57a3d2e');
 assert.match(text,/TEST_ONLY_NON_AUTHORITATIVE/);assert.doesNotMatch(text,/^\s*(?:INSERT|UPDATE|DELETE|TRUNCATE|DROP)\b/m);
 const source=fs.readFileSync(path.join(root,'railway-backup-before-po-grn.sql'),'utf8').replace(/\r\n/g,'\n');
 for(const name of ['invoice_items','delivery_challans','delivery_challan_items','product_returns','return_items','invoice_settings']){
  const regex=new RegExp('CREATE TABLE `'+name+'` \\([\\s\\S]*?\\) ENGINE=[^;]+;');assert.equal(text.match(regex)[0],source.match(regex)[0]);
 }
 for(const directory of ['controllers','services','routes','scripts','db']){
  for(const file of fs.readdirSync(path.join(root,directory),{recursive:true}).filter(p=>/\.(js|sql)$/.test(p))){assert.equal(fs.readFileSync(path.join(root,directory,file),'utf8').includes(name),false,directory+'/'+file);}
 }
});
test('guarded proof applies committed GRN bill-line linkage before valuation and synthetic bills',()=>{
 const source=fs.readFileSync(path.join(__dirname,'authoritativeAccountingReports.mysql.test.js'),'utf8');
 const file='2026-08-12-grn-bill-item-link.sql';
 assert.equal(source.split(file).length-1,1);
 assert.ok(source.indexOf('2026-08-10-purchase-orders-grn.sql')<source.indexOf(file));
 assert.ok(source.indexOf(file)<source.indexOf('2026-08-18-subscription-foundation.sql'));
 assert.ok(source.indexOf(file)<source.indexOf('2026-10-05-immutable-inventory-valuation'));
 assert.ok(source.indexOf(file)<source.indexOf('INSERT INTO bill_items'));
 const migration=fs.readFileSync(path.join(__dirname,'../db/migrations',file),'utf8');
 assert.match(migration,/ALTER TABLE bill_items ADD COLUMN source_grn_item_id BIGINT UNSIGNED NULL/);
 assert.match(migration,/CREATE INDEX idx_bill_items_source_grn_item ON bill_items\(source_grn_item_id\)/);
});

test('report proof includes opening-event migration and guards every direct reporting table before cases',()=>{
 const source=fs.readFileSync(path.join(__dirname,'authoritativeAccountingReports.mysql.test.js'),'utf8');
 const migration='2026-08-02-opening-balance-equity.sql';
 assert.equal(source.split(migration).length-1,1);
 assert.ok(source.indexOf('2026-08-01-vendor-payment-workflow.sql')<source.indexOf(migration));
 assert.ok(source.indexOf(migration)<source.indexOf('2026-08-10-purchase-orders-grn.sql'));
 const tableList=source.match(/const requiredReportingTables = \[([^;]+)\];/)[1];
 const required=new Set([...tableList.matchAll(/'([a-z_]+)'/g)].map(m=>m[1]));
 assert.ok(required.has('opening_balance_events'));
 for(const file of ['authoritativeAccountingReportService.js','authoritativeCustomerStatement.js','authoritativeVendorStatement.js','inventoryGlService.js','inventoryValuationService.js','annualJournalService.js']){
  const service=fs.readFileSync(path.join(__dirname,'../services',file),'utf8');
  for(const match of service.matchAll(/\b(?:FROM|JOIN) ([a-z_][a-z_0-9]*)/g))assert.ok(required.has(match[1]),file+': '+match[1]);
 }
 assert.ok(source.indexOf('REPORT_PROOF_REQUIRED_TABLE_MISSING')<source.indexOf("await run('synthetic tenant"));
 assert.match(source,/requiredReportingTables\.filter\(name=>!present\.has\(name\)\)/);
});
