"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const root=path.resolve(__dirname,"..");
test("frozen test-only baseline contains only repository-derived CREATE definitions",()=>{
  const fixture=fs.readFileSync(path.join(__dirname,"fixtures/payment-legacy-baseline.sql"),"utf8").replace(/\r\n/g,"\n");
  assert.match(fixture,/TEST_ONLY_NON_AUTHORITATIVE/);
  assert.equal(crypto.createHash("sha256").update(fixture).digest("hex"),"4aeaa5ebbdd168ed3635fc858f36b102958a44e7d423074f543e68656cf624c0");
  const source=fs.readFileSync(path.join(root,"railway-backup-before-po-grn.sql"),"utf8").replace(/\r\n/g,"\n");
  const blocks=[...fixture.matchAll(/^CREATE TABLE `(\w+)` \([\s\S]*?^\) ENGINE=.*?;/gm)];
  assert.equal(blocks.length,21);
  let remainder=fixture.replace(/^--.*$/gm,"");
  for(const [ddl,name]of blocks){
    const original=source.match(new RegExp("^CREATE TABLE `"+name+"` \\([\\s\\S]*?^\\) ENGINE=.*?;","m"))[0];
    let expected=original.replace(/ AUTO_INCREMENT=\d+/g,"");
    if(name==="payments")expected=expected.replace(/^.*`receipt_entry_id`.*\n/gm,"");
    assert.equal(ddl,expected);remainder=remainder.replace(ddl,"");
  }
  assert.equal(remainder.trim(),"");assert.doesNotMatch(fixture,/^\s*(INSERT|UPDATE|DELETE|REPLACE|LOAD|SOURCE|USE|SET|CALL)\b/im);
});
test("runtime and production runners cannot reference the test fixture",()=>{
  const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)]);
  for(const dir of ["services","controllers","routes","middleware","utils","scripts","db/migrations"]){
    for(const file of walk(path.join(root,dir)).filter(f=>/\.js$/.test(f))){
      assert.doesNotMatch(fs.readFileSync(file,"utf8"),/payment-legacy-baseline|paymentRuntimeSchema\.mysql|paymentBaselineContract/);
    }
  }
  const proof=fs.readFileSync(path.join(__dirname,"paymentRuntimeSchema.mysql.test.js"),"utf8");
  assert.match(proof,/PAYMENT_MYSQL_PROOF/);assert.match(proof,/BASELINE_SHA256/);
  assert.match(proof,/PAYMENT_PROOF_PREREQUISITE_FAILED_STOP/);
});
