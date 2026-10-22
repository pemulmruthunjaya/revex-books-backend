"use strict";
const schema=require("../../services/internalMemberSchema"),{pin,identity}=require("../../utils/pinnedMysqlConnection");
const CONFIRMATION="APPLY_INTERNAL_MEMBER_ACTIVATION_V1";
const fail=code=>{throw Object.assign(new Error(code),{code});};
async function migrate(connection,options={}) {
  if(options.confirmation!==CONFIRMATION||options.transactionOwnership!=="EXCLUSIVE_IDLE_CONNECTION")fail("INTERNAL_MEMBER_MIGRATION_AUTHORIZATION_REQUIRED");
  const cx=pin(connection);await identity(cx,options.identity);let locked=false,stage="PREFLIGHT";
  try{
    const [[lock]]=await cx.query("SELECT GET_LOCK('revex_internal_member_schema_v1',0) acquired");if(Number(lock.acquired)!==1)fail("INTERNAL_MEMBER_MIGRATION_BUSY");locked=true;
    // Additive objects only. MySQL DDL auto-commits; each exact object is checked
    // before advancing, and an interrupted sequence is resumed explicitly.
    const plan=await schema.inspect(cx,{partial:true});
    for(const sql of plan.missing){stage=/^CREATE TABLE/.test(sql)?"CREATE_TABLE":/^CREATE TRIGGER (\w+)/.exec(sql)[1];
      await schema.inspect(cx,{partial:true});
      const [result,codes]=await cx.queryWithWarnings(sql);if(result.warningStatus!==0)throw Object.assign(new Error(),{code:"INTERNAL_MEMBER_DDL_WARNING",errno:codes[0]});
    }
    await schema.inspect(cx);return {classification:"ALREADY_APPLIED",applied:plan.missing.length,sha256:schema.SQL_SHA256};
  }catch(e){throw Object.assign(new Error("INTERNAL_MEMBER_MIGRATION_STOPPED"),{code:"INTERNAL_MEMBER_MIGRATION_STOPPED",stage,mysqlCode:Number.isInteger(e.errno)?e.errno:null});}
  finally{if(locked){try{const [[r]]=await cx.query("SELECT RELEASE_LOCK('revex_internal_member_schema_v1') released");if(Number(r.released)!==1)throw Error();}catch{cx.destroy();fail("INTERNAL_MEMBER_MIGRATION_CLEANUP_FAILED");}}}
}
module.exports={CONFIRMATION,migrate,inspect:schema.inspect,SQL_SHA256:schema.SQL_SHA256};
