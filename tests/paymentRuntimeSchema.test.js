"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { assertPaymentSchema } = require("../services/paymentRuntimeSchema");
const { paymentSchemaQuery } = require("./helpers/paymentSchemaFixture");
const db = require("../db/connection");
const { createReceipt, ensureReceiptEntrySchema } = require("../services/receiptEntryService");
const { recordVendorPayment, ensureVendorPaymentSchema } = require("../services/vendorPaymentService");

function fixture(change = () => {}) {
  const calls = [];
  return { calls, async query(sql, args = []) {
    calls.push({sql,args});
    assert.match(sql, /^SELECT\b/);
    const result = paymentSchemaQuery(sql,args);
    assert.ok(result, "Unexpected schema query");
    return change(sql,args,result) || result;
  }};
}
for (const kind of ["receipt","vendor"]) {
  const code = kind === "receipt" ? "RECEIPT_SCHEMA_NOT_READY" : "VENDOR_PAYMENT_SCHEMA_NOT_READY";
  test(kind + ": repeated readiness is read-only, uncached and checks FY linkage", async () => {
    const cx = fixture();
    await assertPaymentSchema(cx,kind);
    const count=cx.calls.length;
    await assertPaymentSchema(cx,kind);
    assert.equal(cx.calls.length, count*2);
    assert.ok(cx.calls.some(c=>c.sql.includes("financial_year_id")));
  });
  for (const fault of ["missing column","wrong engine","missing index","prefix index","expression index","wrong index order"]) {
    test(kind + ": " + fault + " fails closed without repair",async()=>{
      const cx=fixture((sql,args,result)=>{
        if(fault==="missing column" && sql.endsWith("LIMIT 0")) throw Error("private driver SQL");
        if(fault==="wrong engine" && sql.includes("information_schema.TABLES")) return [[{ENGINE:"MyISAM"}]];
        if(sql.includes("information_schema.STATISTICS")){
          if(fault==="missing index")return [[]];
          if(fault==="prefix index")result[0].forEach(r=>r.SUB_PART=10);
          if(fault==="expression index")result[0].forEach(r=>r.EXPRESSION="private expression");
          if(fault==="wrong index order")result[0].forEach(r=>r.SEQ_IN_INDEX=7);
        }
      });
      await assert.rejects(assertPaymentSchema(cx,kind),e=>{
        assert.equal(e.code,code);assert.equal(e.status,503);
        assert.equal(e.cause,undefined);assert.doesNotMatch(JSON.stringify(e),/private/);
        return true;
      });
    });
  }
}
test("legacy unique receipt allocation index is rejected, not dropped",async()=>{
  const cx=fixture((sql,args,result)=>{
    if(sql.includes("STATISTICS") && args[0]==="payments")
      result[0].push({...result[0][0],INDEX_NAME:"legacy",NON_UNIQUE:0});
  });
  await assert.rejects(assertPaymentSchema(cx,"receipt"),{code:"RECEIPT_SCHEMA_NOT_READY"});
});
test("previous success never conceals later schema loss",async()=>{
  let missing=false;
  const cx=fixture(sql=>{if(missing)throw Error("missing");});
  await ensureReceiptEntrySchema(cx);missing=true;
  await assert.rejects(ensureReceiptEntrySchema(cx),{code:"RECEIPT_SCHEMA_NOT_READY"});
});
test("transaction-owned receipt/vendor checks rollback before business writes and never query pool",async()=>{
  const originalQuery=db.query, originalGet=db.getConnection;
  db.query=async()=>{throw Error("pool must not be used");};
  try {
    for(const kind of ["receipt","vendor"]){
      const events=[];
      const cx={async beginTransaction(){events.push("begin");},async rollback(){events.push("rollback");},
        async commit(){events.push("commit");},release(){events.push("release");},
        async query(sql){
          assert.match(sql.trim(),/^SELECT/);
          if(sql.includes("FROM financial_years"))return [[{id:1,company_id:9,status:"OPEN"}]];
          throw Error("missing schema");
        }};
      db.getConnection=async()=>cx;
      const body=kind==="receipt"?{receipt_type:"OTHER",idempotency_key:"test"}:
        {vendor_id:1,bill_id:1,amount:1,payment_date:"2026-10-26",paid_from_account_id:1,payment_method:"Cash",idempotency_key:"test"};
      await assert.rejects(kind==="receipt"?createReceipt(body,{company_id:9,user_id:19}):recordVendorPayment(body,{company_id:9,user_id:19}),
        {code:kind==="receipt"?"RECEIPT_SCHEMA_NOT_READY":"VENDOR_PAYMENT_SCHEMA_NOT_READY"});
      assert.deepEqual(events,["begin","rollback","release"]);
    }
  } finally {db.query=originalQuery;db.getConnection=originalGet;}
});
test("GET handlers report stable 503 schema errors, with SELECT-only queries",async()=>{
  const original=db.query;
  db.query=async sql=>{assert.match(sql,/^SELECT/);throw Error("private SQL");};
  try{
    const receipt=require("../controllers/receiptEntryController"),vendor=require("../controllers/vendorPaymentController");
    for(const handler of [receipt.getReceiptOptions,receipt.getCustomerInvoices,receipt.getReceiptEntryById,vendor.getVendorPayments]){
      let status,payload;
      const res={status(n){status=n;return this;},json(p){payload=p;return this;}};
      await handler({user:{company_id:9},params:{},query:{}},res);
      assert.equal(status,503);assert.match(payload.code,/SCHEMA_NOT_READY$/);
      assert.doesNotMatch(JSON.stringify(payload),/private/);
    }
  }finally{db.query=original;}
});
test("runtime helpers contain no DDL or historical bill repair",()=>{
  for(const path of ["services/receiptEntryService.js","services/vendorPaymentService.js","services/paymentRuntimeSchema.js"]){
    const source=fs.readFileSync(path,"utf8");
    assert.doesNotMatch(source,/\b(?:CREATE TABLE|ALTER TABLE|DROP INDEX|CREATE UNIQUE INDEX|UPDATE bills b)\b/i);
    assert.doesNotMatch(source,/schemaReady/);
  }
});
