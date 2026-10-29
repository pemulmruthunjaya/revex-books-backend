"use strict";
function scenario(){
 const types={1:["1000","Bank","ASSET"],2:["1100","Inventory","ASSET"],3:["1300","Accounts Receivable","ASSET"],4:["1200","Recoverable Input Tax","ASSET"],5:["2000","Accounts Payable","LIABILITY"],6:["2100","GRNI","LIABILITY"],7:["2200","GST Output","LIABILITY"],8:["3000","Owner Capital","EQUITY"],9:["4000","Sales","INCOME"],10:["5100","COGS","EXPENSE"],11:["3100","Retained Earnings","EQUITY"]};
 const accounts=Object.entries(types).map(([id,[account_code,account_name,account_type]])=>({id,company_id:9,account_code,account_name,account_type,opening_balance:"0.00",balance_type:account_type==="ASSET"?"DEBIT":"CREDIT",status:1}));
 const headers=[],details=[];
 const fmt=n=>(BigInt(n)/100n)+"."+String(BigInt(n)%100n).padStart(2,"0");
 function journal(date,source_type,source_id,legs){
  const id=String(headers.length+1),dr=legs.reduce((n,l)=>n+BigInt(l[1]),0n),cr=legs.reduce((n,l)=>n+BigInt(l[2]),0n);
  headers.push({id,company_id:9,financial_year_id:15,date,journal_no:"SYN-"+id,total_debit:fmt(dr),total_credit:fmt(cr),status:1,source_type,source_id});
  legs.forEach(([account_id,debit,credit])=>details.push({id:String(details.length+1),journal_entry_id:id,account_id:String(account_id),account_company_id:9,debit:fmt(debit),credit:fmt(credit),created_at:"2030-01-01"}));
  return id;
 }
 journal("2026-10-17","journal",null,[[1,200000,0],[8,0,200000]]);
 journal("2026-10-18","inventory_valuation:receipt",1,[[2,100000,0],[6,0,100000]]);
 journal("2026-10-19","inventory_valuation:receipt",2,[[2,200000,0],[6,0,200000]]);
 journal("2026-10-20","inventory_valuation:bill",3,[[6,300000,0],[4,54000,0],[5,0,354000]]);
 journal("2026-10-21","vendor_payment",1,[[5,118000,0],[1,0,118000]]);
 const invoiceJournal=journal("2026-10-22","sales_invoice",1,[[3,236000,0],[9,0,200000],[7,0,36000]]);
 journal("2026-10-22","inventory_valuation:issue",4,[[10,120000,0],[2,0,120000]]);
 const receiptJournal=journal("2026-10-23","customer_receipt",1,[[1,118000,0],[3,0,118000]]);
 const fy={id:15,company_id:9,code:"FY2026-27",start_date:"2026-04-01",end_date:"2027-03-31",status:"OPEN"};
 return {accounts,headers,details,fy,journal,invoiceJournal,receiptJournal};
}
module.exports={scenario};
