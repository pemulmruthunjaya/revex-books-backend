"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {Fixture,installPhysicalMock,identity}=require("./helpers/internalMemberFixture");installPhysicalMock();
require.cache[require.resolve("../db/connection")]={exports:{query(){throw Error("NO_APPLICATION_DATABASE");}}};
const schema=require("../services/internalMemberSchema");
let file,failFile;
require.cache[require.resolve("../utils/internalMemberActivationFile")]={exports:{async reserve(){if(failFile==="reserve")throw Error();file={removed:false,token:null,async write(url){this.token=url.split("token=")[1];if(failFile==="close")throw Error();},async cleanup(){this.removed=true;this.token=null;if(failFile==="cleanup")throw Error();}};return file;}}};
require.cache[require.resolve("../services/emailService")]={exports:new Proxy({}, {get(){throw Error("EMAIL_MUST_NOT_BE_IMPORTED");}})};
const service=require("../services/internalMemberService");
process.env.APP_URL=service.APP;process.env.RAILWAY_GIT_COMMIT_SHA="a".repeat(40);
const input=()=>({confirmation:service.CONFIRMATION,transactionOwnership:"EXCLUSIVE_IDLE_CONNECTION",companyId:9,ownerId:19,name:service.NAME,email:service.EMAIL,idempotencyKey:crypto.randomUUID(),operation:"PROVISION",expectedCommit:"a".repeat(40),outputFile:"/synthetic/private/activation.txt",identity});

test("issuance and expiry preserve SQL microseconds rather than mixing Date and LEAST string results",async()=>{
  const cx=new Fixture(),dispatch=cx.dispatch.bind(cx);
  const issued="2026-10-21 12:34:56.123987",expires="2026-10-22 12:34:56.123987";
  cx.dispatch=async(sql,args)=>{
    if(sql.startsWith("SELECT DATE_FORMAT(UTC_TIMESTAMP")){
      assert.match(sql,/DATE_FORMAT\(LEAST/);return [[{issued_at:issued,expires_at:expires}]];
    }
    if(sql.startsWith("INSERT INTO internal_member")){assert.equal(args[8],issued);assert.equal(args[9],expires);}
    return dispatch(sql,args);
  };
  await service.provision(cx,input());assert.equal(cx.invitations.length,1);
});

test("activation rejects a caller-owned transaction without rollback or writes",async()=>{
  const cx=new Fixture();await service.provision(cx,input());const before=cx.snapshot();cx.inTransaction=true;cx.calls=[];cx.writes=[];
  await assert.rejects(service.activate(cx,{token:file.token,password:"Synthetic-Password-Only"}),{code:"ACTIVATION_INVALID"});
  assert.equal(cx.snapshot(),before);assert.equal(cx.inTransaction,true);assert.equal(cx.writes.length,0);assert.ok(!cx.calls.some(c=>/^(START TRANSACTION|ROLLBACK|COMMIT)$/.test(c.sql)));
});
test("fresh no-email provision, identical retry and single-use activation",async()=>{const cx=new Fixture(),x=input();const r=await service.provision(cx,x);assert.equal(r.userId,20);assert.equal(cx.memberships[0].is_active,0);assert.equal(cx.memberships[0].is_default,0);assert.equal(cx.users[0].role,"staff");assert.ok(!JSON.stringify(r).includes(file.token));assert.equal(cx.invitations[0].token,service.hash(file.token));const token=file.token;const before=cx.snapshot();const retry=await service.provision(cx,x);assert.equal(retry.activationFileCreated,false);assert.equal(cx.snapshot(),before);assert.ok(cx.writes.every(s=>/^(INSERT INTO|UPDATE) (users|user_company_memberships|internal_member_invitations)\b/.test(s)));await service.activate(cx,{token,password:"Synthetic-Password-Only"});assert.equal(cx.memberships[0].is_active,1);assert.equal(cx.users[0].activation_required,0);assert.equal(cx.invitations[0].token,null);await assert.rejects(service.activate(cx,{token,password:"Synthetic-Password-Only"}),{code:"ACTIVATION_INVALID"});});
test("expired replacement revokes exact prior, retries without another token and refuses activated history",async()=>{const cx=new Fixture();await service.provision(cx,input());const old=file.token;cx.now=new Date("2026-10-23T00:00:00Z");await assert.rejects(service.activate(cx,{token:old,password:"Synthetic-Password-Only"}),{code:"ACTIVATION_INVALID"});const x={...input(),operation:"REPLACE_EXPIRED",replacesId:100};await service.provision(cx,x);assert.equal(cx.invitations.length,2);assert.equal(cx.invitations[0].state,"REVOKED");const token=file.token;await service.provision(cx,x);assert.equal(cx.invitations.length,2);await assert.rejects(service.activate(cx,{token:old,password:"Synthetic-Password-Only"}));await service.activate(cx,{token,password:"Synthetic-Password-Only"});await assert.rejects(service.provision(cx,{...input(),operation:"REPLACE_EXPIRED",replacesId:101}));});
for(const n of [1,2,3])test(`provision rollback at write ${n} across every participating table`,async()=>{const cx=new Fixture(),before=cx.snapshot();cx.failWrite=n;await assert.rejects(service.provision(cx,input()));assert.equal(cx.snapshot(),before);assert.equal(file.removed,true);});
for(const n of [1,2,3])test(`activation rollback at write ${n}`,async()=>{const cx=new Fixture();await service.provision(cx,input());const before=cx.snapshot();cx.writes=[];cx.failWrite=n;await assert.rejects(service.activate(cx,{token:file.token,password:"Synthetic-Password-Only"}));assert.equal(cx.snapshot(),before);});
for(const failure of ["reserve","close","cleanup"])test(`private output ${failure} failure fails closed`,async()=>{const cx=new Fixture(),before=cx.snapshot();failFile=failure;if(failure==="cleanup")cx.failWrite=1;try{await assert.rejects(service.provision(cx,input()));assert.equal(cx.snapshot(),before);}finally{failFile=null;}});
for(const change of [u=>u.role="staff",u=>u.is_active=0,u=>u.company_id=8,u=>u.activation_required=1])test("incorrect authorizing owner causes zero writes",async()=>{const cx=new Fixture();change(cx.owner);await assert.rejects(service.provision(cx,input()));assert.equal(cx.writes.length,0);});
test("existing identity, wrong name and conflicting retry fail closed",async()=>{const cx=new Fixture(),x=input();await service.provision(cx,x);const before=cx.snapshot();await assert.rejects(service.provision(cx,{...input()}));await assert.rejects(service.provision(cx,{...x,name:"different"}));cx.invitations[0].intent="f".repeat(64);await assert.rejects(service.provision(cx,x),{code:"INTERNAL_MEMBER_IDEMPOTENCY_CONFLICT"});assert.equal(cx.users.length,1);assert.ok(before);});
for(const [label,change]of Object.entries({engine:(sql,r)=>{if(sql.includes("information_schema.TABLES"))r[0].ENGINE="MyISAM";},check:(sql,r)=>{if(sql.includes("TABLE_CONSTRAINTS"))r[0].ENFORCED="NO";},fk:(sql,r)=>{if(sql.includes("KEY_COLUMN_USAGE"))r[0].REFERENCED_TABLE_SCHEMA="other";},trigger:(sql,r)=>{if(sql.includes("TRIGGERS"))r.pop();},unique:(sql,r)=>{if(sql.includes("STATISTICS"))r.push({...r.at(-1),INDEX_NAME:"extra_global",NON_UNIQUE:0,COLUMN_NAME:"capability"});},column:(sql,r)=>{if(sql.includes("COLUMNS"))r.find(c=>c.COLUMN_NAME==="token_hash").COLUMN_TYPE="varchar(500)";}})){
  test(`${label} incompatibility and post-preflight race: zero writes and no file reservation`,async()=>{for(const race of [false,true]){const cx=new Fixture();file=null;cx.mutateMetadata=(sql,r)=>{if(!race||cx.inTransaction)change(sql,r);};await assert.rejects(service.provision(cx,input()));assert.equal(cx.writes.length,0);assert.equal(file,null);}});
}
test("schema fresh, compatible partial, applied and exact MySQL rendering",async()=>{const cx=new Fixture();assert.equal((await schema.inspect(cx)).classification,"ALREADY_APPLIED");cx.triggerNames.pop();assert.equal((await schema.inspect(cx,{partial:true})).classification,"COMPATIBLE_PARTIAL");await assert.rejects(schema.inspect(cx));cx.applied=false;cx.triggerNames=[];assert.equal((await schema.inspect(cx,{partial:true})).classification,"FRESH");assert.equal(schema.expression("(`state` = _utf8mb4'PENDING') and (`token_hash` is not null)"),schema.expression("state='PENDING' AND token_hash IS NOT NULL"));assert.notEqual(schema.expression("a=1 AND (b=2 OR c=3)"),schema.expression("(a=1 AND b=2) OR c=3"));});
test("explicit confirmation, actor, tenant, UUID and target are not overrideable",()=>{for(const patch of [{companyId:8},{ownerId:20},{name:"owner"},{email:"other@example.invalid"},{idempotencyKey:"guess"},{operation:"AUTO"},{confirmation:""},{permissions:{}}])assert.throws(()=>service.validate({...input(),...patch}));});

test("pinned migrations accept only the two reviewed versions and require exact server identity", async () => {
  const verify = require("../utils/pinnedMysqlConnection").identity;
  const target = {...identity, version:"9.7.4"};
  const connection = (row, status=2) => ({
    host:target.host, port:target.port,
    query:async sql => sql==="DO 0" ? [{serverStatus:status}] : [[row]],
  });
  const server = {db:target.database, hostname:target.hostname, version:target.version, port:3306};
  for (const version of ["9.7.2","9.7.4"]) {
    await verify(connection({...server,version}), {...target,version});
  }
  for (const version of ["9.7.3","9.7.5","9.7.4-debug"]) {
    await assert.rejects(verify(connection({...server,version}), {...target,version}), {code:"PILOT_IDENTITY_MISMATCH"});
  }
  for (const patch of [{version:"9.7.2"},{db:"other"},{hostname:"other"},{port:3307}]) {
    await assert.rejects(verify(connection({...server,...patch}),target), {code:"PILOT_IDENTITY_MISMATCH"});
  }
  for (const patch of [{host:"other"},{port:3408},{serverPort:3307},{extra:true}]) {
    await assert.rejects(verify(connection(server),{...target,...patch}), {code:"PILOT_IDENTITY_MISMATCH"});
  }
  await assert.rejects(verify(connection(server,3),target), {code:"PILOT_IDLE_CONNECTION_REQUIRED"});
});

test("inventory-first upgrades require the complete unaltered user trigger pair", async () => {
  const guards = require("../services/inventoryValuationSchema").ownedTriggers
    .filter(t=>t.table==="users").map(t=>({
      EVENT_OBJECT_TABLE:t.table, TRIGGER_NAME:t.name, EVENT_MANIPULATION:t.event,
      ACTION_TIMING:"BEFORE", ACTION_ORIENTATION:"ROW", ACTION_STATEMENT:t.body,
    }));
  const inspect = pair => {
    const cx = new Fixture();
    cx.mutateMetadata = (sql,rows) => {
      if (sql.includes("information_schema.TABLES")) rows.push({TABLE_NAME:"iv_records"},{TABLE_NAME:"iv_operations"});
      if (sql.includes("information_schema.TRIGGERS")) rows.push(...pair);
    };
    return schema.inspect(cx);
  };
  assert.equal((await inspect(guards)).classification,"ALREADY_APPLIED");
  for (const pair of [[], guards.slice(1), [guards[0],guards[0]], [...guards,{...guards[0],TRIGGER_NAME:"unexpected"}],
      [...guards,{...guards[0],EVENT_OBJECT_TABLE:"user_company_memberships",TRIGGER_NAME:"unexpected"}]]) {
    await assert.rejects(inspect(pair),{code:"INTERNAL_MEMBER_SCHEMA_INCOMPATIBLE"});
  }
  for (const guard of guards) {
    for (const change of [{TRIGGER_NAME:"unknown"},{EVENT_OBJECT_TABLE:"companies"},{ACTION_TIMING:"AFTER"},
        {ACTION_ORIENTATION:"STATEMENT"},{EVENT_MANIPULATION:"INSERT"},
        {ACTION_STATEMENT:guard.ACTION_STATEMENT.replace("IV_MASTER_REFERENCED","IV_MASTER_REFERENCED ")},
        {ACTION_STATEMENT:guard.ACTION_STATEMENT.replace(" OR EXISTS"," AND EXISTS")}]) {
      await assert.rejects(inspect(guards.map(t=>t===guard?{...t,...change}:t)),{code:"INTERNAL_MEMBER_SCHEMA_INCOMPATIBLE"});
    }
  }
});

test("trigger formatting normalization never hides changed identity literal whitespace",async()=>{
 const cx=new Fixture();cx.mutateMetadata=(sql,rows)=>{if(sql.includes("information_schema.TRIGGERS"))rows[0].ACTION_STATEMENT=rows[0].ACTION_STATEMENT.replace("RevEx FY Pilot Preparer","RevEx  FY Pilot Preparer");};
 await assert.rejects(service.provision(cx,input()),{code:"INTERNAL_MEMBER_SCHEMA_INCOMPATIBLE"});assert.equal(cx.writes.length,0);
});

test("public owner activation succeeds without opening a member connection",async()=>{
 const ownerPath=require.resolve("../services/trialInvitationService"),saved=require.cache[ownerPath];let called=0;
 require.cache[ownerPath]={exports:{async activateAccount(body){called++;assert.deepEqual(body,{token:"synthetic-owner-token",password:"Synthetic-Password-Only"});return{code:"ACCOUNT_ACTIVATED"};}}};
 try{let result;await require("../controllers/internalMemberActivationController")({body:{token:"synthetic-owner-token",password:"Synthetic-Password-Only"}},{json(value){result=value;}});assert.equal(called,1);assert.deepEqual(result,{code:"ACCOUNT_ACTIVATED"});}finally{if(saved)require.cache[ownerPath]=saved;else delete require.cache[ownerPath];}
});
