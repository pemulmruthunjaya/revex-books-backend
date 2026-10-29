const test=require('node:test'),assert=require('node:assert/strict');
const r=require('../services/authoritativeAccountingReportService');
test('annual opening journal contributes once, never adds mutable account opening again',()=>{
 const fy={id:15,company_id:4,code:'CURRENT',start_date:'2026-04-01',end_date:'2027-03-31'};
 const s=r.scope(4,{financial_year_id:15},[fy]);
 const accounts=[{id:1,company_id:4,account_name:'Bank',account_type:'ASSET',opening_balance:'100.00'},
 {id:2,company_id:4,account_name:'AP',account_type:'LIABILITY',opening_balance:'40.00'},
 {id:3,company_id:4,account_name:'Opening Equity',account_type:'EQUITY',opening_balance:'60.00'}];
 const headers=[{id:1,company_id:4,financial_year_id:15,date:'2026-04-01',status:1,source_type:'annual_fy_opening',total_debit:'100.00',total_credit:'100.00'}];
 const details=[[1,'100.00','0.00'],[2,'0.00','40.00'],[3,'0.00','60.00']].map(([account_id,debit,credit],i)=>({id:i+1,journal_entry_id:1,account_id,account_company_id:4,debit,credit}));
 const lines=r.validateLedger(s,accounts,headers,details);
 assert.deepEqual(r.render('trial-balance',s,accounts,lines).totals,{debit:'100.00',credit:'100.00',difference:'0.00'});
 const bs=r.render('balance-sheet',s,accounts,lines);assert.equal(bs.totals.totalAssets,'100.00');assert.equal(bs.totals.totalEquity,'60.00');
});
