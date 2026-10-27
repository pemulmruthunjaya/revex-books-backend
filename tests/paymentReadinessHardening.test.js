"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {assertPaymentSchema}=require("../services/paymentRuntimeSchema");
const {assertPaymentTransaction}=require("../services/paymentTransactionReadiness");
const {paymentSchemaQuery,paymentConnectionFixture}=require("./helpers/paymentSchemaFixture");
function fixture(alter=()=>{}){
  const calls=[];
  return paymentConnectionFixture({calls,async query(sql,args=[]){
    calls.push(sql);assert.match(sql,/^(SELECT|DO 0)/);
    const result=paymentSchemaQuery(sql,args);
    assert.ok(result,"Unexpected test query");
    return alter(sql,args,result)||result;
  }});
}
test("pools and forwarding executors are rejected without a query",async()=>{
  const query=async()=>assert.fail("must not query");
  await assert.rejects(assertPaymentTransaction({query,getConnection(){}}, "receipt"),{code:"PAYMENT_TRANSACTION_CONNECTION_CHANGED"});
  await assert.rejects(assertPaymentTransaction({query}, "receipt"),{code:"PAYMENT_TRANSACTION_CONNECTION_CHANGED"});
});
for(const code of ["ER_NO_SUCH_TABLE","ER_BAD_FIELD_ERROR"])test(code+" is sanitized as schema failure",async()=>{
  const original=Object.assign(Error("sensitive SQL"),{code});
  await assert.rejects(assertPaymentSchema({async query(){throw original;}},"receipt"),e=>e.code==="RECEIPT_SCHEMA_NOT_READY"&&e.status===503&&!e.cause&&!e.message.includes("sensitive"));
});
for(const code of ["ECONNREFUSED","ETIMEDOUT","ER_ACCESS_DENIED_ERROR","ER_TABLEACCESS_DENIED_ERROR","ER_LOCK_DEADLOCK","ER_LOCK_WAIT_TIMEOUT","ER_PARSE_ERROR","UNKNOWN",undefined])test(String(code)+" is propagated unchanged",async()=>{
  const error=Object.assign(Error("synthetic"),{code});
  await assert.rejects(assertPaymentSchema({async query(){throw error;}},"vendor"),e=>e===error);
});
for(const [field,value] of [["COLUMN_TYPE","double"],["COLUMN_TYPE","decimal(10,3)"],["COLUMN_TYPE","int unsigned"],["IS_NULLABLE","YES"],["COLUMN_DEFAULT","1"],["EXTRA","STORED GENERATED"],["GENERATION_EXPRESSION","1"]]){
  test("column mismatch "+field+"="+value+" rejects",async()=>{
    const cx=fixture((sql,args,result)=>{if(sql.includes("information_schema.COLUMNS")&&args[0]==="receipt_entries"){const r=result[0].find(r=>r.COLUMN_NAME==="amount");r[field]=value;}});
    await assert.rejects(assertPaymentSchema(cx,"receipt"),{code:"RECEIPT_SCHEMA_NOT_READY"});
  });
}
for(const fault of ["foreign schema","foreign rule schema","wrong action","foreign key order","disabled FK","unenforced check","changed check","missing trigger","changed trigger"]){
  test(fault+" fails before writes",async()=>{
    const cx=fixture((sql,args,result)=>{
      if(fault==="disabled FK"&&sql.includes("AS payment_schema"))result[0][0].foreign_key_checks=0;
      if(sql.includes("KEY_COLUMN_USAGE")){
        if(fault==="foreign schema")result[0][0].REFERENCED_TABLE_SCHEMA="elsewhere";
        if(fault==="foreign key order")result[0][0].ORDINAL_POSITION=9;
      }
      if(sql.includes("REFERENTIAL_CONSTRAINTS")){
        if(fault==="foreign rule schema")result[0][0].UNIQUE_CONSTRAINT_SCHEMA="elsewhere";
        if(fault==="wrong action")result[0][0].UPDATE_RULE="CASCADE";
      }
      if(sql.includes("TABLE_CONSTRAINTS")){
        if(fault==="unenforced check")result[0][0].ENFORCED="NO";
        if(fault==="changed check")result[0][0].CHECK_CLAUSE="1=1";
      }
      if(sql.includes("information_schema.TRIGGERS")){
        if(fault==="missing trigger")return [[]];
        if(fault==="changed trigger")result[0][0].ACTION_STATEMENT="BEGIN END";
      }
    });
    await assert.rejects(assertPaymentSchema(cx,"receipt"),{code:"RECEIPT_SCHEMA_NOT_READY"});
  });
}
test("transaction readiness checks all metadata only after deterministic table locks",async()=>{
  const cx=fixture();await assertPaymentTransaction(cx,"receipt");
  const reads=cx.calls.filter(s=>s.endsWith("LIMIT 0"));
  assert.deepEqual(reads,[...reads].sort((a,b)=>a.match(/FROM (.*) LIMIT/)[1].localeCompare(b.match(/FROM (.*) LIMIT/)[1])));
  assert.ok(cx.calls.indexOf(reads.at(-1))<cx.calls.findIndex(s=>s.includes("information_schema.TABLES")));
});
for(const literal of ["UN PAID","unpaid"]){
  test("CHECK literal changes are not normalized away: "+literal,async()=>{
    const cx=fixture((sql,args,result)=>{if(sql.includes("TABLE_CONSTRAINTS"))result[0][0].CHECK_CLAUSE=result[0][0].CHECK_CLAUSE.replace("UNPAID",literal);});
    await assert.rejects(assertPaymentSchema(cx,"receipt"),{code:"RECEIPT_SCHEMA_NOT_READY"});
  });
}
test("missing primary identity is rejected",async()=>{
  const cx=fixture((sql,args,result)=>{if(sql.includes("STATISTICS"))return [result[0].filter(r=>r.INDEX_NAME!=="PRIMARY")];});
  await assert.rejects(assertPaymentSchema(cx,"receipt"),{code:"RECEIPT_SCHEMA_NOT_READY"});
});
for(const fault of ["switch","inactive","replace query"]){
  test("transaction "+fault+" fails without writes",async()=>{
    let calls=0;const cx=fixture((sql,args,result)=>{
      if(sql.includes("AS payment_connection") && ++calls>2 && fault==="switch")result[0][0].payment_connection="43";
      if(sql==="DO 0"&&fault==="inactive")result[0].serverStatus=2;
      if(sql.endsWith("LIMIT 0")&&fault==="replace query")cx.query=async()=>[[]];
    });
    await assert.rejects(assertPaymentTransaction(cx,"receipt"),{code:"PAYMENT_TRANSACTION_CONNECTION_CHANGED"});
  });
}
test("embedded invoice detects schema loss after initial preflight before any business write",async()=>{
  const {runInvoiceCreationTransaction}=require("../controllers/invoiceController");
  const {roleRow,isRoleQuery}=require("./helpers/accountsReceivableFixture");
  const ready=fixture();await assertPaymentSchema(ready,"receipt");
  const events=[],writes=[];
  const cx=paymentConnectionFixture({
    async beginTransaction(){events.push("begin");},async rollback(){events.push("rollback");},async commit(){events.push("commit");},
    async query(sql,args){
      if(/^(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)/i.test(sql.trim())){writes.push(sql);throw Error("unexpected write");}
      if(isRoleQuery(sql))return [[roleRow()]];
      if(sql.includes("FROM companies"))return [[{id:9}]];
      if(sql.includes("FROM financial_years"))return [[{id:15,company_id:9,status:"OPEN",start_date:"2026-04-01",end_date:"2027-03-31"}]];
      if(sql.includes("information_schema.COLUMNS"))return [[]];
      return paymentSchemaQuery(sql,args);
    }
  });
  await assert.rejects(runInvoiceCreationTransaction({connection:cx,body:{invoice_date:"2026-10-26",items:[{}],settlement:{amount:1,account_id:1}},user:{company_id:9,user_id:19}}),{code:"RECEIPT_SCHEMA_NOT_READY"});
  assert.deepEqual(events,["begin","rollback"]);assert.deepEqual(writes,[]);
});
