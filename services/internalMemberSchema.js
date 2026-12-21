"use strict";
const fs = require("node:fs"), crypto = require("node:crypto");
const TABLE = "internal_member_invitations";
const TABLES = ["companies", "company_subscriptions", TABLE, "user_company_memberships", "users"].sort();
const SQL_SHA256 = "5c8c2869c405a0ca3ecc49c618e2f8486d63a76617ef94af15cfc50bb19d883e";
const fail = () => { throw Object.assign(new Error("INTERNAL_MEMBER_SCHEMA_INCOMPATIBLE"), { code: "INTERNAL_MEMBER_SCHEMA_INCOMPATIBLE" }); };
const read = async (cx, sql, args = []) => (await cx.query(sql, args))[0];
// Normalize formatting only outside quoted literals: identities, purposes and
// error messages inside trigger bodies must retain their exact bytes.
const triggerText = text => text.split(/('(?:''|[^'])*')/g).map((part,index)=>index%2?part:part.replace(/`/g,"").replace(/\s+/g," ")).join("").trim();
function statements() {
  const sql = fs.readFileSync(require.resolve("../db/migrations/2026-10-21-internal-member-activation.sql"), "utf8").replace(/\r\n/g, "\n");
  if (crypto.createHash("sha256").update(sql).digest("hex") !== SQL_SHA256) fail();
  return sql.split("-- @statement").map(s => s.replace(/^--[^\n]*\n/gm, "").trim().replace(/;$/, ""));
}
// Tokenize without discarding grouping, operators, case-sensitive strings or
// unrecognized introducers. MySQL's verified literal introducers only.
function tokens(text) {
  const result = [], rx = /\s+|(?:_(?:utf8mb4|ascii|latin1))?'(?:''|[^'\\])*'|`[a-zA-Z_][\w]*`|[a-zA-Z_][\w]*|\d+|<=>|<>|<=|>=|[(),=<>+\-]/gy;
  text = text.replace(/\\'/g, "'"); let at = 0;
  while (at < text.length) { rx.lastIndex = at; const m = rx.exec(text); if (!m) fail(); at = rx.lastIndex; if (/^\s+$/.test(m[0])) continue;
    const v = m[0].replace(/^_(utf8mb4|ascii|latin1)(?=')/, ""); result.push(v.startsWith("'") ? v : v.replace(/`/g, "").toLowerCase()); }
  return result;
}
function expression(text) {
  const t = tokens(text); let i = 0;
  const power = { or: 1, and: 2, "=": 3, "<>": 3, "<=": 3, ">=": 3, "<": 3, ">": 3, is: 3, in: 3, "+": 4, "-": 4 };
  function parse(min = 0) {
    let left, value = t[i++];
    if (value === "(") { left = parse(); if (t[i++] !== ")") fail(); }
    else if (value === "interval") { left = [value, t[i++], t[i++]]; }
    else if (t[i] === "(") { i++; const args = []; do { args.push(parse()); if (t[i] !== ",") break; i++; } while (true); if (t[i++] !== ")") fail(); left = value==="date_add"&&args.length===2&&Array.isArray(args[1])&&args[1][0]==="interval"?["+",args[0],args[1]]:["call", value, args]; }
    else { if (!value || [")", ","].includes(value)) fail(); left = value; }
    while (power[t[i]] >= min) { const op = t[i++];
      if (op === "is") { const not = t[i] === "not"; if (not) i++; if (t[i++] !== "null") fail(); left = [not ? "is not null" : "is null", left]; }
      else if (op === "in") { if (t[i++] !== "(") fail(); const values = []; do { values.push(parse(4)); if (t[i] !== ",") break; i++; } while (true); if (t[i++] !== ")") fail(); left = [op, left, values]; }
      else left = [op, left, parse(power[op] + 1)];
    } return left;
  }
  const result = parse(); if (i !== t.length) fail(); return JSON.stringify(result);
}
const columns = {
  id: ["bigint unsigned", "NO", "auto_increment"], company_id: ["int", "NO"], target_user_id: ["int", "NO"], authorizer_user_id: ["int", "NO"],
  capability: ["varchar(64)", "NO", "", "ascii", "ascii_bin"], purpose: ["varchar(200)", "NO", "", "utf8mb4", "utf8mb4_bin"],
  version: ["int unsigned", "NO"], replaces_id: ["bigint unsigned", "YES"], operation_key_hash: ["binary(32)", "NO"], intent_hash: ["binary(32)", "NO"], token_hash: ["binary(32)", "YES"],
  state: ["enum('PENDING','REVOKED','ACTIVATED')", "NO", "", "utf8mb4", "utf8mb4_bin"],
  issued_at: ["datetime(6)", "NO"], expires_at: ["datetime(6)", "NO"], subscription_end_at: ["datetime(6)", "NO"], activated_at: ["datetime(6)", "YES"], revoked_at: ["datetime(6)", "YES"],
  current_user_id: ["int", "YES", "STORED GENERATED"],
};
const indexes = { PRIMARY: [0,"id"], uq_im_scope:[0,"id,company_id,target_user_id"], uq_im_version:[0,"company_id,target_user_id,version"], uq_im_operation:[0,"company_id,operation_key_hash"], uq_im_token:[0,"token_hash"], uq_im_current:[0,"company_id,current_user_id"], uq_im_replacement:[0,"replaces_id"], fk_im_target:[1,"target_user_id,company_id"], fk_im_authorizer:[1,"authorizer_user_id,company_id"], fk_im_prior:[1,"replaces_id,company_id,target_user_id"] };
const prerequisites = {
  companies: { id:"int", name:"varchar", status:"enum" },
  users: { id:"int", company_id:"int", name:"varchar", email:"varchar", password:"varchar", role:"enum", access_role:"varchar(30)", permissions:"longtext", is_active:"tinyint(1)", activation_required:"tinyint(1)", activated_at:"datetime(6)", must_change_password:"tinyint(1)", password_changed_at:"datetime", password_reset_token_hash:"char(64)", password_reset_expires_at:"datetime" },
  user_company_memberships: { id:"int", user_id:"int", company_id:"int", membership_role:"enum('owner','staff')", is_default:"tinyint(1)", is_active:"tinyint(1)" },
  company_subscriptions: { company_id:"int", status:"varchar(30)", trial_end_at:"datetime", current_period_end_at:"datetime" },
};
const inventoryGuards = require("./inventoryValuationSchema").ownedTriggers.filter(t =>
  t.name === "iv_users_protect_identity" || t.name === "iv_users_protect_delete");

function checkUserTriggers(triggers, inventoryPresent) {
  if (triggers.some(t => t.EVENT_OBJECT_TABLE === "user_company_memberships")) fail();
  const guards = triggers.filter(t => t.EVENT_OBJECT_TABLE === "users" ||
    inventoryGuards.some(g => g.name === t.TRIGGER_NAME));
  // Clean installs can precede inventory. Upgrades must retain both protections.
  if (!inventoryPresent && !guards.length) return;
  if (!inventoryPresent || inventoryGuards.length !== 2 || guards.length !== 2) fail();
  for (const expected of inventoryGuards) {
    const actual = guards.find(t => t.TRIGGER_NAME === expected.name);
    if (!actual || actual.EVENT_OBJECT_TABLE !== "users" || actual.ACTION_TIMING !== "BEFORE" ||
        actual.EVENT_MANIPULATION !== expected.event || actual.ACTION_ORIENTATION !== "ROW" ||
        actual.ACTION_STATEMENT !== expected.body) fail();
  }
}

async function inspect(cx, { partial = false, locks = false } = {}) {
  const sql = statements();
  const tables = await read(cx, "SELECT TABLE_NAME,ENGINE,TABLE_TYPE,TABLE_COLLATION,CREATE_OPTIONS FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?,?,?,?,?,'iv_records','iv_operations') ORDER BY TABLE_NAME", TABLES);
  for (const name of TABLES) { const rows = tables.filter(t=>t.TABLE_NAME===name); if (!rows.length && name===TABLE && partial) continue;
    if (rows.length!==1 || rows[0].ENGINE!=="InnoDB" || rows[0].TABLE_TYPE!=="BASE TABLE" || rows[0].CREATE_OPTIONS) fail();
    if (locks) await cx.query(`SELECT 1 FROM \`${name}\` LIMIT 0`);
  }
  const cols = await read(cx, "SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA,GENERATION_EXPRESSION,CHARACTER_SET_NAME,COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?,?,?,?,?) ORDER BY TABLE_NAME,ORDINAL_POSITION", TABLES);
  for (const [table, defs] of Object.entries(prerequisites)) for (const [name, type] of Object.entries(defs)) {
    const c=cols.find(c=>c.TABLE_NAME===table&&c.COLUMN_NAME===name); if(!c || c.GENERATION_EXPRESSION || /(?:VIRTUAL|STORED) GENERATED/i.test(c.EXTRA) || !(c.COLUMN_TYPE===type || (["varchar","enum","datetime"].includes(type)&&c.COLUMN_TYPE.startsWith(type+"(")))) fail();
  }
  const allIndexes = await read(cx, "SELECT TABLE_NAME,INDEX_NAME,NON_UNIQUE,SEQ_IN_INDEX,COLUMN_NAME,SUB_PART,EXPRESSION FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?,?,?,?,?) ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX", TABLES);
  const groups = table => Object.groupBy(allIndexes.filter(r=>r.TABLE_NAME===table),r=>r.INDEX_NAME);
  for (const [table, keys] of [["users",["id,company_id","email"]],["user_company_memberships",["user_id,company_id"]],["company_subscriptions",["company_id"]]]) {
    for (const key of keys) if (!Object.values(groups(table)).some(rs=>rs.every(r=>Number(r.NON_UNIQUE)===0&&!r.SUB_PART&&!r.EXPRESSION)&&rs.map(r=>r.COLUMN_NAME).join(",")===key)) fail();
  }
  const fks = await read(cx, "SELECT k.TABLE_NAME,k.CONSTRAINT_NAME,k.ORDINAL_POSITION,k.COLUMN_NAME,k.REFERENCED_TABLE_SCHEMA,k.REFERENCED_TABLE_NAME,k.REFERENCED_COLUMN_NAME,DATABASE() EXPECTED_SCHEMA,r.UPDATE_RULE,r.DELETE_RULE FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME WHERE k.CONSTRAINT_SCHEMA=DATABASE() AND k.TABLE_NAME IN (?,?,?,?,?) ORDER BY k.TABLE_NAME,k.CONSTRAINT_NAME,k.ORDINAL_POSITION", TABLES);
  if(fks.some(r=>r.REFERENCED_TABLE_SCHEMA!==r.EXPECTED_SCHEMA)) fail();
  const checks=await read(cx,"SELECT t.TABLE_NAME,t.CONSTRAINT_NAME,t.ENFORCED,c.CHECK_CLAUSE FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA=t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME=t.CONSTRAINT_NAME WHERE t.CONSTRAINT_SCHEMA=DATABASE() AND t.TABLE_NAME IN (?,?,?,?,?) ORDER BY t.TABLE_NAME,t.CONSTRAINT_NAME",TABLES);
  if(checks.some(r=>r.ENFORCED!=="YES")) fail();
  const triggers=await read(cx,"SELECT EVENT_OBJECT_TABLE,TRIGGER_NAME,ACTION_TIMING,EVENT_MANIPULATION,ACTION_ORIENTATION,ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND (EVENT_OBJECT_TABLE IN (?,?,?,?,?) OR TRIGGER_NAME IN (?,?)) ORDER BY TRIGGER_NAME",[...TABLES,...inventoryGuards.map(g=>g.name)]);
  const inventory = tables.filter(t => ["iv_records", "iv_operations"].includes(t.TABLE_NAME));
  if (inventory.length === 1) fail();
  checkUserTriggers(triggers, inventory.length === 2);
  const present=tables.some(t=>t.TABLE_NAME===TABLE), missing=[];
  if (!present) { if(triggers.some(r=>r.EVENT_OBJECT_TABLE===TABLE)) fail(); return {missing:sql,classification:"FRESH"}; }
  const own=cols.filter(c=>c.TABLE_NAME===TABLE); if(own.length!==Object.keys(columns).length || tables.find(t=>t.TABLE_NAME===TABLE).TABLE_COLLATION!=="utf8mb4_bin") fail();
  for(const [name,def]of Object.entries(columns)){const c=own.find(c=>c.COLUMN_NAME===name);if(!c||c.COLUMN_TYPE!==def[0]||c.IS_NULLABLE!==def[1]||c.COLUMN_DEFAULT!==null||c.EXTRA!==(def[2]||"")||c.CHARACTER_SET_NAME!==(def[3]||null)||c.COLLATION_NAME!==(def[4]||null))fail();if(name!=="current_user_id"&&c.GENERATION_EXPRESSION)fail();}
  const generated=own.find(c=>c.COLUMN_NAME==="current_user_id").GENERATION_EXPRESSION;
  const expected="case when state in ('PENDING','ACTIVATED') then target_user_id else null end";
  const genNorm=s=>tokens(s).filter(t=>t!=="("&&t!==")").join(" ");
  // CASE has no compound logical/arithmetic operands: verify exact token sequence
  // plus native corroboration; no expression/operator may be added or removed.
  if(genNorm(generated)!==genNorm(expected))fail();
  const ddl=(await read(cx,`SHOW CREATE TABLE \`${TABLE}\``))[0]?.["Create Table"];
  const native=ddl?.match(/`current_user_id` int GENERATED ALWAYS AS \(([\s\S]*?)\) STORED/);if(!native||genNorm(native[1])!==genNorm(expected))fail();
  const idx=groups(TABLE);if(Object.keys(idx).length!==Object.keys(indexes).length)fail();for(const [name,[unique,names]]of Object.entries(indexes)){const rs=idx[name];if(!rs||rs.some(r=>Number(r.NON_UNIQUE)!==unique||r.SUB_PART||r.EXPRESSION)||rs.map(r=>r.COLUMN_NAME).join(",")!==names)fail();}
  const wanted={fk_im_target:["target_user_id,company_id","users","id,company_id"],fk_im_authorizer:["authorizer_user_id,company_id","users","id,company_id"],fk_im_prior:["replaces_id,company_id,target_user_id",TABLE,"id,company_id,target_user_id"]};
  const ownFK=Object.groupBy(fks.filter(r=>r.TABLE_NAME===TABLE),r=>r.CONSTRAINT_NAME);if(Object.keys(ownFK).length!==3)fail();for(const [name,[from,to,ref]]of Object.entries(wanted)){const rs=ownFK[name];if(!rs||rs.map(r=>r.COLUMN_NAME).join(",")!==from||rs.map(r=>r.REFERENCED_COLUMN_NAME).join(",")!==ref||rs.some(r=>r.REFERENCED_TABLE_NAME!==to||!["RESTRICT","NO ACTION"].includes(r.DELETE_RULE)||!["RESTRICT","NO ACTION"].includes(r.UPDATE_RULE)))fail();}
  const defs=[...sql[0].matchAll(/CONSTRAINT (chk_im_\w+) CHECK \((.*)\)/g)];const ownChecks=checks.filter(c=>c.TABLE_NAME===TABLE);if(defs.length!==4||ownChecks.length!==4)fail();for(const [,name,clause]of defs){const c=ownChecks.find(c=>c.CONSTRAINT_NAME===name);if(!c||expression(c.CHECK_CLAUSE)!==expression(clause))fail();}
  const ownTriggers=triggers.filter(r=>r.EVENT_OBJECT_TABLE===TABLE);for(const statement of sql.slice(1)){const [,name,event,body]=/^CREATE TRIGGER (\w+) BEFORE (INSERT|UPDATE|DELETE) ON internal_member_invitations FOR EACH ROW\s+([\s\S]*)$/.exec(statement);const r=ownTriggers.find(r=>r.TRIGGER_NAME===name);if(!r){missing.push(statement);continue;}if(r.ACTION_TIMING!=="BEFORE"||r.EVENT_MANIPULATION!==event||triggerText(r.ACTION_STATEMENT)!==triggerText(body))fail();}
  if(ownTriggers.length+missing.length!==3||(!partial&&missing.length))fail();
  return {missing,classification:missing.length?"COMPATIBLE_PARTIAL":"ALREADY_APPLIED"};
}
module.exports={TABLE,TABLES,SQL_SHA256,statements,inspect,expression,columns,indexes,prerequisites};
