"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {withWrongPaymentForeignKey}=require("./helpers/paymentProofForeignKey");
function fixture(fault,action="RESTRICT"){
 const db="payment_proof_"+"a".repeat(32),calls=[];
 const original={columns:["financial_year_id","company_id"].map((COLUMN_NAME,i)=>({COLUMN_NAME,REFERENCED_TABLE_SCHEMA:db,REFERENCED_TABLE_NAME:"financial_years",REFERENCED_COLUMN_NAME:["id","company_id"][i],ORDINAL_POSITION:i+1})),rules:[{UNIQUE_CONSTRAINT_SCHEMA:db,REFERENCED_TABLE_NAME:"financial_years",DELETE_RULE:action,UPDATE_RULE:action}]};
 let state=structuredClone(original),drops=0,adds=0;
 return {calls,original,get state(){return state},async query(sql){
  calls.push(sql);assert.ok(!(sql.startsWith("ALTER")&&sql.includes("DROP")&&sql.includes("ADD")));
  if(sql==="SELECT DATABASE() AS db")return [[{db}]];
  if(sql.includes("KEY_COLUMN_USAGE"))return [structuredClone(state.columns)];
  if(sql.includes("REFERENTIAL_CONSTRAINTS"))return [structuredClone(state.rules)];
  if(sql.includes("DROP FOREIGN KEY")){drops++;if(fault==="drop retained"&&drops===1)return [];state={columns:[],rules:[]};return [];}
  if(sql.includes("ADD CONSTRAINT")){
   adds++;assert.deepEqual(state,{columns:[],rules:[]});
   assert.match(sql,new RegExp("REFERENCES `"+db+"`\\.`financial_years`\\(id,company_id\\)"));
   if(fault==="restore failure"&&adds===2)throw Error("sensitive driver failure");
   if(fault==="first add failure"&&adds===1)throw Error("injected add");
   state=structuredClone(original);state.rules[0].DELETE_RULE=sql.includes("ON DELETE CASCADE")?"CASCADE":action;
   return [];
  }
  throw Error("unexpected SQL");
 }};
}
for(const action of ["RESTRICT","NO ACTION"])test("separate verified FK operations restore exact "+action,async()=>{
 const cx=fixture(null,action);let called=0;
 await withWrongPaymentForeignKey(cx,async()=>{called++;assert.equal(cx.state.rules[0].DELETE_RULE,"CASCADE")});
 assert.equal(called,1);assert.deepEqual(cx.state,cx.original);
 for(let i=0;i<cx.calls.length;i++)if(cx.calls[i].includes("ADD CONSTRAINT")){
  assert.match(cx.calls[i-2],/KEY_COLUMN_USAGE/);assert.match(cx.calls[i-1],/REFERENTIAL_CONSTRAINTS/);
 }
 assert.equal(cx.calls.filter(s=>s.startsWith("ALTER")).length,4);
});
test("body failure still restores original FK",async()=>{
 const cx=fixture();await assert.rejects(withWrongPaymentForeignKey(cx,async()=>{throw Error("injected body")}),/injected body/);
 assert.deepEqual(cx.state,cx.original);
});
test("unconfirmed drop never adds or invokes dependent case",async()=>{
 const cx=fixture("drop retained");await assert.rejects(withWrongPaymentForeignKey(cx,async()=>assert.fail()),/FK_DROP_NOT_CONFIRMED/);
 assert.equal(cx.calls.some(s=>s.includes("ADD CONSTRAINT")),false);assert.deepEqual(cx.state,cx.original);
});
test("failed ADD restores original definition",async()=>{
 const cx=fixture("first add failure");await assert.rejects(withWrongPaymentForeignKey(cx,async()=>assert.fail()),/injected add/);assert.deepEqual(cx.state,cx.original);
});
test("cleanup failure is conclusive sanitized uncertainty",async()=>{
 const cx=fixture("restore failure");await assert.rejects(withWrongPaymentForeignKey(cx,async()=>{}),{message:"PAYMENT_PROOF_FK_RESTORATION_UNCERTAIN"});
});
