"use strict";
const {Fixture:Physical,installPhysicalMock,identity}=require("./internalPilotFixture");
const schema=require("../../services/internalMemberSchema");
const generated="(case when (`state` in (_utf8mb4'PENDING',_utf8mb4'ACTIVATED')) then `target_user_id` else NULL end)";
class Fixture extends Physical {
  constructor(){super();this.applied=true;this.triggerNames=["trg_im_insert","trg_im_update","trg_im_delete"];this.writes=[];this.users=[];this.memberships=[];this.invitations=[];this.owner={id:19,company_id:9,role:"owner",is_active:1,activation_required:0};this.now=new Date("2026-10-21T00:00:00Z");}
  metadata(sql){
    const own=schema.TABLE,defs=schema.prerequisites;
    if(sql.includes("information_schema.TABLES"))return schema.TABLES.filter(t=>this.applied||t!==own).map(TABLE_NAME=>({TABLE_NAME,ENGINE:"InnoDB",TABLE_TYPE:"BASE TABLE",TABLE_COLLATION:TABLE_NAME===own?"utf8mb4_bin":"utf8mb4_unicode_ci",CREATE_OPTIONS:""}));
    if(sql.includes("information_schema.COLUMNS"))return [...Object.entries(defs).flatMap(([TABLE_NAME,cols])=>Object.entries(cols).map(([COLUMN_NAME,type])=>({TABLE_NAME,COLUMN_NAME,COLUMN_TYPE:type==="varchar"?"varchar(255)":type==="enum"?"enum('owner','staff')":type,EXTRA:"",GENERATION_EXPRESSION:""}))),...(this.applied?Object.entries(schema.columns).map(([COLUMN_NAME,d])=>({TABLE_NAME:own,COLUMN_NAME,COLUMN_TYPE:d[0],IS_NULLABLE:d[1],COLUMN_DEFAULT:null,EXTRA:d[2]||"",CHARACTER_SET_NAME:d[3]||null,COLLATION_NAME:d[4]||null,GENERATION_EXPRESSION:COLUMN_NAME==="current_user_id"?generated:""})):[])];
    if(sql.includes("information_schema.STATISTICS"))return [...[["users","tenant",0,"id,company_id"],["users","email",0,"email"],["user_company_memberships","member",0,"user_id,company_id"],["company_subscriptions","company",0,"company_id"]],...(this.applied?Object.entries(schema.indexes).map(([name,[unique,cols]])=>[own,name,unique,cols]):[])].flatMap(([TABLE_NAME,INDEX_NAME,NON_UNIQUE,cols])=>cols.split(",").map((COLUMN_NAME,i)=>({TABLE_NAME,INDEX_NAME,NON_UNIQUE,COLUMN_NAME,SEQ_IN_INDEX:i+1,SUB_PART:null,EXPRESSION:null})));
    if(sql.includes("information_schema.KEY_COLUMN_USAGE"))return this.applied?[["fk_im_target","target_user_id,company_id","users","id,company_id"],["fk_im_authorizer","authorizer_user_id,company_id","users","id,company_id"],["fk_im_prior","replaces_id,company_id,target_user_id",own,"id,company_id,target_user_id"]].flatMap(([CONSTRAINT_NAME,cols,REFERENCED_TABLE_NAME,refs])=>cols.split(",").map((COLUMN_NAME,i)=>({TABLE_NAME:own,CONSTRAINT_NAME,COLUMN_NAME,REFERENCED_TABLE_SCHEMA:"revex_tr1b_test_pilot",EXPECTED_SCHEMA:"revex_tr1b_test_pilot",REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME:refs.split(",")[i],ORDINAL_POSITION:i+1,DELETE_RULE:"RESTRICT",UPDATE_RULE:"RESTRICT"}))):[];
    if(sql.includes("information_schema.TABLE_CONSTRAINTS"))return this.applied?[...schema.statements()[0].matchAll(/CONSTRAINT (chk_im_\w+) CHECK \((.*)\)/g)].map(([,CONSTRAINT_NAME,CHECK_CLAUSE])=>({TABLE_NAME:own,CONSTRAINT_NAME,CHECK_CLAUSE,ENFORCED:"YES"})):[];
    if(sql.includes("information_schema.TRIGGERS"))return schema.statements().slice(1).map(s=>{const [,TRIGGER_NAME,EVENT_MANIPULATION,ACTION_STATEMENT]=/^CREATE TRIGGER (\w+) BEFORE (INSERT|UPDATE|DELETE) ON internal_member_invitations FOR EACH ROW\s+([\s\S]*)$/.exec(s);return{TRIGGER_NAME,EVENT_MANIPULATION,ACTION_STATEMENT,ACTION_TIMING:"BEFORE",EVENT_OBJECT_TABLE:own};}).filter(r=>this.triggerNames.includes(r.TRIGGER_NAME));
    if(sql.startsWith("SHOW CREATE"))return [{"Create Table":`CREATE TABLE internal_member_invitations (\`current_user_id\` int GENERATED ALWAYS AS (${generated}) STORED)`}];
  }
  snapshot(){return JSON.stringify([this.users,this.memberships,this.invitations]);}
  async dispatch(sql,p=[]){
    this.calls.push({sql,args:p});if(this.onQuery)await this.onQuery(sql,p,this);
    if(sql.includes("information_schema")||sql.startsWith("SHOW CREATE")){const r=this.metadata(sql);if(this.mutateMetadata)this.mutateMetadata(sql,r,this);return [r];}
    if(sql.startsWith("SELECT CAST(CONNECTION_ID()"))return [[{connection_id:"7",db:identity.database}]];
    if(sql.startsWith("SELECT DATABASE()"))return [[{db:identity.database,hostname:identity.hostname,version:"9.7.2",port:3306}]];
    if(sql==="DO 0")return [{serverStatus:this.inTransaction?3:2}];
    if(sql.startsWith("SELECT 1 FROM"))return [[]];
    if(sql.includes("GET_LOCK"))return [[{acquired:1}]];if(sql.includes("RELEASE_LOCK"))return [[{released:1}]];
    if(sql.startsWith("SET TRANSACTION"))return [{}];
    if(sql==="START TRANSACTION"){this.saved=this.snapshot();this.inTransaction=true;return [{}];}
    if(sql==="ROLLBACK"){[this.users,this.memberships,this.invitations]=JSON.parse(this.saved);this.inTransaction=false;return [{}];}
    if(sql==="COMMIT"){this.inTransaction=false;return [{}];}
    if(sql.includes("FROM companies"))return [[{id:9,name:"RevEx FY Pilot",status:"active"}]];
    if(sql.includes("FROM users WHERE id=19"))return [[this.owner]];
    if(sql.includes("FROM user_company_memberships WHERE user_id=19"))return [[{user_id:19,company_id:9,membership_role:"owner",is_active:1}]];
    if(sql.includes("FROM company_subscriptions"))return [[{status:"trialing",trial_end_at:new Date("2026-10-30T00:00:00Z"),now_at:this.now}]];
    if(sql.includes("FROM users WHERE email="))return [this.users.filter(u=>u.email===p[0]||u.name===p[1])];
    if(sql.includes("FROM users WHERE id=?"))return [this.users.filter(u=>String(u.id)===String(p[0]))];
    if(sql.includes("FROM user_company_memberships WHERE user_id=?"))return [this.memberships.filter(u=>String(u.user_id)===String(p[0]))];
    if(sql.includes("FROM internal_member_invitations")){
      let r=this.invitations;
      if(sql.includes("operation_key_hash="))r=r.filter(i=>i.key===p[0]);
      else if(sql.includes("token_hash=UNHEX")&&!sql.includes("WHERE id=?"))r=r.filter(i=>i.token===p[0]);
      else if(sql.includes("WHERE id=?"))r=r.filter(i=>String(i.id)===String(p[0]));
      else if(sql.includes("target_user_id=?"))r=r.filter(i=>String(i.target_user_id)===String(p[0]));
      if(sql.includes("state IN"))r=r.filter(i=>["PENDING","ACTIVATED"].includes(i.state));
      return [r.map(i=>({...i,unexpired:Number(new Date(i.expires_at)>this.now),expired:Number(new Date(i.expires_at)<=this.now)}))];
    }
    if(sql.startsWith("SELECT DATE_FORMAT(UTC_TIMESTAMP"))return [[{issued_at:this.now.toISOString().replace('T',' ').replace('Z','000'),expires_at:new Date(this.now.getTime()+86400000).toISOString().replace('T',' ').replace('Z','000')}]];
    if(/^(INSERT|UPDATE|CREATE)/.test(sql)){
      this.writes.push(sql);if(this.failWrite===this.writes.length)throw Error("synthetic sensitive failure");
      if(sql.startsWith("CREATE TABLE")){this.applied=true;return [{warningStatus:0}];}if(sql.startsWith("CREATE TRIGGER")){this.triggerNames.push(/^CREATE TRIGGER (\w+)/.exec(sql)[1]);return [{warningStatus:0}];}
      if(sql.startsWith("INSERT INTO users"))this.users.push({id:20,name:p[0],email:p[1],company_id:9,role:"staff",access_role:"auditor",permissions:p[3],is_active:1,activation_required:1});
      else if(sql.startsWith("INSERT INTO user_company"))this.memberships.push({id:20,user_id:p[0],company_id:9,membership_role:"staff",is_default:0,is_active:0});
      else if(sql.startsWith("INSERT INTO internal_member"))this.invitations.push({id:100+this.invitations.length,company_id:9,target_user_id:p[0],version:p[3],replaces_id:p[4],key:p[5],intent:p[6],token:p[7],state:"PENDING",expires_at:p[9]});
      else if(sql.startsWith("UPDATE users"))Object.assign(this.users[0],{activation_required:0});
      else if(sql.startsWith("UPDATE user_company"))this.memberships[0].is_active=1;
      else if(sql.startsWith("UPDATE internal_member")){const i=this.invitations.find(i=>String(i.id)===String(p[0]));i.state=sql.includes("state='REVOKED'")?"REVOKED":"ACTIVATED";i.token=null;}
      return [{affectedRows:1,insertId:sql.startsWith("INSERT INTO internal_member")?this.invitations.at(-1).id:20,warningStatus:0}];
    }
    throw Error("UNHANDLED_MEMBER_FIXTURE_QUERY");
  }
}
module.exports={Fixture,installPhysicalMock,identity,generated};
