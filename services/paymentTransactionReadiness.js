"use strict";
const { assertPaymentSchema } = require("./paymentRuntimeSchema");
const fail = () => { throw Object.assign(new Error("PAYMENT_TRANSACTION_CONNECTION_CHANGED"), {code:"PAYMENT_TRANSACTION_CONNECTION_CHANGED"}); };
// The owning transaction supplies its leased connection, never a pool.
// Keep the query method, socket (when supplied by mysql2), and server identity
// stable throughout locking/revalidation. No writes are performed here.
async function assertPaymentTransaction(connection, kind) {
  const {PromiseConnection}=require("mysql2/promise");
  const {Connection,PoolConnection}=require("mysql2");
  if (!(connection instanceof PromiseConnection) || typeof connection.query!=="function" || typeof connection.getConnection==="function") fail();
  const query=connection.query, core=connection.connection, stream=core?.stream, thread=core?.threadId;
  if (!(core instanceof Connection || core instanceof PoolConnection) || !stream || !Number.isSafeInteger(thread) || thread<=0) fail();
  const changed=()=>{ if(typeof stream.destroy==="function")stream.destroy(); fail(); };
  const unchanged=()=>{
    if(connection.query!==query || connection.connection!==core ||
      core.stream!==stream || core.threadId!==thread || stream.destroyed) changed();
  };
  let identity;
  async function verify(){
    unchanged();
    const [rows]=await query.call(connection,"SELECT CAST(CONNECTION_ID() AS CHAR) AS payment_connection,DATABASE() AS payment_database");
    const [state]=await query.call(connection,"DO 0");
    unchanged();
    if(rows.length!==1 || !/^[1-9][0-9]*$/.test(String(rows[0].payment_connection)) ||
      !rows[0].payment_database || !Number.isInteger(state.serverStatus) || !(state.serverStatus & 1)) changed();
    const value=JSON.stringify([String(rows[0].payment_connection),rows[0].payment_database]);
    if(identity && identity!==value)changed();
    if(String(thread)!==String(rows[0].payment_connection))changed();
    identity=value;
  }
  await verify();
  await assertPaymentSchema({async query(sql,args){
    await verify();
    const result=await query.call(connection,sql,args);
    await verify();
    return result;
  }},kind);
  await verify();
}
module.exports={assertPaymentTransaction};
