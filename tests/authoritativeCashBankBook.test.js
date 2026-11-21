"use strict";
const test=require('node:test'),assert=require('node:assert/strict');
const book=require('../services/authoritativeCashBankBook'),report=require('../services/authoritativeAccountingReportService');
function fixture(){
 const s={company:'9',fy:{id:15,company_id:9,start_date:'2026-04-01',end_date:'2027-03-31',status:'LOCKED'},from:'2026-10-17',to:'2026-10-24'};
 const accounts=[{id:1,company_id:9,account_name:'No inferred name',account_code:'X',account_type:'ASSET',status:1},{id:2,company_id:9,account_name:'Other',account_type:'ASSET',status:1},{id:3,company_id:9,account_type:'EQUITY',status:1}];
 const rows=[['BANK',1],['CASH',2]].map(([role,account_id],i)=>({assignment_id:i+1,company_id:9,role,account_id,from_company_id:9,from_date:'2026-04-01',effective_to_financial_year_id:null}));
 const headers=[],details=[];
 function add(id,date,source,legs){const total=legs.reduce((n,l)=>n+l[1],0);headers.push({id,company_id:9,financial_year_id:15,date,status:1,source_type:source,source_id:id,journal_no:'J'+id,total_debit:String(total),total_credit:String(total)});for(const [account,dr,cr]of legs)details.push({id:details.length+1,journal_entry_id:id,account_id:account,account_company_id:9,debit:String(dr),credit:String(cr)});}
 add(1,'2026-10-17','manual',[[1,2000,0],[3,0,2000]]);
 add(2,'2026-10-20','vendor_payment',[[3,1180,0],[1,0,1180]]);
 add(3,'2026-10-23','customer_receipt',[[1,1180,0],[3,0,1180]]);
 add(4,'2026-10-24','manual',[[2,300,0],[1,0,300]]);
 const lines=report.validateLedger(s,accounts,headers,details);
 const receipts=[{id:3,company_id:9,financial_year_id:15,journal_entry_id:3,received_in_account_id:1,amount:'1180',date:'2026-10-23'}];
 const payments=[{id:2,company_id:9,financial_year_id:15,journal_entry_id:2,paid_from_account_id:1,amount:'1180',date:'2026-10-20',bill_id:1,status:'SUCCESS'}];
 return {s,accounts,rows,headers,details,lines,openings:[],receipts,payments};
}
test('separate bank/cash books reconcile receipts, payments and transfer; opening uses only prior journal dates',()=>{
 const d=fixture(),mapped=book.resolve(d.s,d.accounts,d.rows,'BANK');book.reconcile(d,mapped,d.receipts,d.payments,[]);
 assert.deepEqual(book.render(d,mapped,'BANK').summary,{opening_balance:'0.00',total_receipts:'3180.00',total_payments:'1480.00',closing_balance:'1700.00'});
 assert.equal(book.render(d,mapped,'CASH').summary.closing_balance,'300.00');
 d.s.from='2026-10-23';assert.deepEqual(book.render(d,mapped,'BANK').summary,{opening_balance:'820.00',total_receipts:'1180.00',total_payments:'300.00',closing_balance:'1700.00'});
 d.s.from='2026-10-24';assert.equal(book.render(d,mapped,'BANK').summary.opening_balance,'2000.00');assert.equal(book.render(d,mapped,'CASH').summary.opening_balance,'0.00');
});
test('multiple distinct accounts are separate; no first-row authority and exact bigint ordering',()=>{
 const d=fixture();d.accounts.push({...d.accounts[0],id:4});d.rows.push({...d.rows[0],assignment_id:3,account_id:4});
 const m=book.resolve(d.s,d.accounts,d.rows.reverse(),'BANK');assert.equal(book.render(d,m,'BANK').accounts.length,2);
 d.lines.reverse();const result=book.render(d,m,'BANK');assert.deepEqual(result.data.map(l=>String(l.journal_id)),['1','2','3','4']);
 d.lines.push({...d.lines[0],journal_id:'9007199254740993',id:'9007199254740994',date:'2026-10-24'}, {...d.lines[0],journal_id:'9007199254740992',id:'9007199254740995',date:'2026-10-24'});
 assert.deepEqual(book.render(d,m,'BANK').data.slice(-2).map(l=>l.journal_id),['9007199254740992','9007199254740993']);
});
for(const [name,mutate,code]of [
 ['missing',d=>d.rows=[], 'REPORT_CASH_BANK_MAPPING_REQUIRED'],
 ['expired',d=>Object.assign(d.rows[0],{from_date:'2025-04-01',effective_to_financial_year_id:14,to_company_id:9,to_date:'2026-03-31'}),'REPORT_CASH_BANK_MAPPING_REQUIRED'],
 ['future',d=>d.rows[0].from_date='2027-04-01','REPORT_CASH_BANK_MAPPING_REQUIRED'],
 ['partial FY',d=>d.rows[0].from_date='2026-10-01','REPORT_CASH_BANK_MAPPING_INVALID'],
 ['cross tenant',d=>d.rows[0].company_id=10,'REPORT_CASH_BANK_MAPPING_INVALID'],
 ['foreign FY',d=>d.rows[0].from_company_id=10,'REPORT_CASH_BANK_MAPPING_INVALID'],
 ['inactive',d=>d.accounts[0].status=0,'REPORT_CASH_BANK_ACCOUNT_INCOMPATIBLE'],
 ['wrong account tenant',d=>d.accounts[0].company_id=10,'REPORT_CASH_BANK_ACCOUNT_INCOMPATIBLE'],
 ['wrong type',d=>d.accounts[0].account_type='LIABILITY','REPORT_CASH_BANK_ACCOUNT_INCOMPATIBLE'],
 ['duplicate',d=>d.rows.push({...d.rows[0]}),'REPORT_CASH_BANK_MAPPING_AMBIGUOUS'],
 ['cash and bank same account',d=>d.rows[1].account_id=1,'REPORT_CASH_BANK_MAPPING_AMBIGUOUS']
])test('role contract rejects '+name,()=>{const d=fixture();mutate(d);assert.throws(()=>book.resolve(d.s,d.accounts,d.rows,'BANK'),{code});});
test('source mismatch, missing payment evidence, duplicate linkage and unsupported journal fail closed',()=>{
 for(const mutate of [d=>d.payments=[],d=>d.payments[0].amount='1179',d=>d.receipts[0].received_in_account_id=2,d=>d.receipts[0].company_id=10,d=>d.headers[0].source_type='unsupported']){
  const d=fixture();mutate(d);assert.throws(()=>book.reconcile(d,book.resolve(d.s,d.accounts,d.rows,'BANK'),d.receipts,d.payments,[]),e=>e.code.startsWith('REPORT_CASH_BANK_'));
 }
 const d=fixture();assert.throws(()=>book.reconcile(d,book.resolve(d.s,d.accounts,d.rows,'BANK'),[...d.receipts,...d.receipts],d.payments,[]),{code:'REPORT_CASH_BANK_SOURCE_DUPLICATE'});
});
test('balanced cash-to-bank transfer and annual opening retain exact values; unbalanced journals rejected',()=>{
 const d=fixture();d.headers[0].source_type='annual_fy_opening';
 const transfer=d.lines.filter(l=>String(l.journal_id)==='4');for(const l of transfer){[l.debit_minor,l.credit_minor]=[l.credit_minor,l.debit_minor];l.signed_minor=-l.signed_minor;}
 const m=book.resolve(d.s,d.accounts,d.rows,'BANK');book.reconcile(d,m,d.receipts,d.payments,[]);
 assert.equal(book.render(d,m,'BANK').summary.closing_balance,'2300.00');assert.equal(book.render(d,m,'CASH').summary.closing_balance,'-300.00');
 d.details[0].debit='1999.99';assert.throws(()=>report.validateLedger(d.s,d.accounts,d.headers,d.details),{code:'REPORT_JOURNAL_UNBALANCED'});
});
test('annual reversal ties cash movement to original payment; duplicates or wrong origin rejected',()=>{
 const d=fixture();d.headers[2].source_type='annual_settlement_reversal';d.receipts=[];
 d.lines.filter(l=>String(l.journal_id)==='3').forEach(l=>{l.signed_minor=-l.signed_minor;[l.debit_minor,l.credit_minor]=[l.credit_minor,l.debit_minor]});
 const r={id:1,company_id:9,allocation_company_id:9,financial_year_id:15,reversal_journal_entry_id:3,amount:'1180',allocation_amount:'1180',party_type:'CUSTOMER',received_in_account_id:1,payment_company_id:9,payment_journal_id:99,original_journal_id:99,date:'2026-10-23'};
 const m=book.resolve(d.s,d.accounts,d.rows,'BANK');book.reconcile(d,m,[],d.payments,[r]);
 for(const rs of [[r,r],[{...r,payment_company_id:10}],[{...r,allocation_amount:'1179'}]])assert.throws(()=>book.reconcile(d,m,[],d.payments,rs),{code:'REPORT_CASH_BANK_REVERSAL_MISMATCH'});
});
test('strict FY date/tenant isolation remains shared and controllers delegate without legacy inference',()=>{
 const d=fixture();assert.throws(()=>report.scope(10,{financial_year_id:15},[d.s.fy]),{code:'REPORT_TENANT_MISMATCH'});
 assert.throws(()=>report.scope(9,{financial_year_id:15,from_date:'2026-03-31'},[d.s.fy]),{code:'REPORT_DATE_OUTSIDE_FINANCIAL_YEAR'});
 const fs=require('fs');for(const name of ['cashBookController','bankBookController']){const source=fs.readFileSync(require.resolve('../controllers/'+name),'utf8');assert.match(source,/authoritativeReportController/);assert.doesNotMatch(source,/REGEXP|created_at|db\.query/);}
});
