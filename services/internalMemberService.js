"use strict";
const crypto=require("node:crypto"),bcrypt=require("bcryptjs");
const schema=require("./internalMemberSchema"),{pin,identity}=require("../utils/pinnedMysqlConnection");
const CAPABILITY="INVENTORY_VALUATION_EVIDENCE_PREPARE", PURPOSE="Company 9 independent inventory evidence preparation";
const EMAIL="fy.preparer@revexbooks.com", NAME="RevEx FY Pilot Preparer", APP="https://revex-books-frontend.vercel.app";
const CONFIRMATION="PROVISION_COMPANY_9_INTERNAL_PREPARER_NO_EMAIL_V1";
const fail=code=>{throw Object.assign(new Error(code),{code,status:409});};
const hash=s=>crypto.createHash("sha256").update(s).digest("hex");
const rows=async(cx,sql,args)=>(await cx.query(sql,args))[0];
const uuid=s=>typeof s==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const permissions=()=>Object.fromEntries(require("./userAccessService").PERMISSION_MODULES.map(m=>[m.key,Object.fromEntries(["view","create","edit","delete"].map(a=>[a,false]))]));
function validate(input){
  if(!input||input.confirmation!==CONFIRMATION||input.transactionOwnership!=="EXCLUSIVE_IDLE_CONNECTION"||input.companyId!==9||input.ownerId!==19||input.name!==NAME||input.email!==EMAIL||!uuid(input.idempotencyKey)||!["PROVISION","REPLACE_EXPIRED"].includes(input.operation)||!/^[a-f0-9]{40}$/.test(input.expectedCommit||"")||typeof input.outputFile!=="string")fail("INTERNAL_MEMBER_AUTHORIZATION_INVALID");
  const allowed=["confirmation","transactionOwnership","companyId","ownerId","name","email","idempotencyKey","operation","expectedCommit","outputFile","identity","replacesId"];
  if(Object.keys(input).some(k=>!allowed.includes(k))||(input.operation==="REPLACE_EXPIRED"?!/^[1-9]\d*$/.test(String(input.replacesId)):input.replacesId!==undefined))fail("INTERNAL_MEMBER_AUTHORIZATION_INVALID");
  return {key:hash(input.idempotencyKey),intent:hash(JSON.stringify([9,19,NAME,EMAIL,input.operation,input.replacesId||null,CAPABILITY]))};
}
async function eligibility(cx){
  const companies=await rows(cx,"SELECT id,name,status FROM companies WHERE id=9 FOR UPDATE");
  const owner=await rows(cx,"SELECT id,company_id,role,is_active,activation_required FROM users WHERE id=19 FOR UPDATE");
  const membership=await rows(cx,"SELECT user_id,company_id,membership_role,is_active FROM user_company_memberships WHERE user_id=19 AND company_id=9 FOR UPDATE");
  if(companies.length!==1||companies[0].name!=="RevEx FY Pilot"||companies[0].status!=="active"||owner.length!==1||Number(owner[0].company_id)!==9||owner[0].role!=="owner"||Number(owner[0].is_active)!==1||Number(owner[0].activation_required)!==0||membership.length!==1||membership[0].membership_role!=="owner"||Number(membership[0].is_active)!==1)fail("INTERNAL_MEMBER_OWNER_REQUIRED");
  const subscriptions=await rows(cx,"SELECT status,trial_end_at,current_period_end_at,UTC_TIMESTAMP(6) now_at FROM company_subscriptions WHERE company_id=9 FOR UPDATE");
  if(subscriptions.length!==1||!["active","trialing"].includes(subscriptions[0].status))fail("INTERNAL_MEMBER_SUBSCRIPTION_REQUIRED");
  const s=subscriptions[0];let end=s.status==="trialing"?s.trial_end_at:s.current_period_end_at;
  if(s.status==="active"&&end===null){const [[clock]]=await cx.query("SELECT DATE_ADD(UTC_TIMESTAMP(6),INTERVAL 24 HOUR) ends_at");end=clock.ends_at;}
  if(!end||new Date(end)<=new Date(s.now_at))fail("INTERNAL_MEMBER_SUBSCRIPTION_REQUIRED");return end;
}
async function member(cx,id,activation){
  const users=await rows(cx,"SELECT id,name,email,company_id,role,access_role,permissions,is_active,activation_required FROM users WHERE id=? FOR UPDATE",[id]);
  const u=users[0];let p;try{p=JSON.parse(u?.permissions);}catch{fail("INTERNAL_MEMBER_IDENTITY_CONFLICT");}
  if(users.length!==1||Number(u.id)===19||Number(u.company_id)!==9||u.name!==NAME||u.email!==EMAIL||u.role!=="staff"||u.access_role!=="auditor"||Number(u.is_active)!==1||Number(u.activation_required)!==activation||JSON.stringify(p)!==JSON.stringify(permissions()))fail("INTERNAL_MEMBER_IDENTITY_CONFLICT");
  const memberships=await rows(cx,"SELECT id,user_id,company_id,membership_role,is_default,is_active FROM user_company_memberships WHERE user_id=? ORDER BY id FOR UPDATE",[id]);
  if(memberships.length!==1||Number(memberships[0].company_id)!==9||memberships[0].membership_role!=="staff"||Number(memberships[0].is_default)!==0||Number(memberships[0].is_active)!==(activation?0:1))fail("INTERNAL_MEMBER_MEMBERSHIP_CONFLICT");return u;
}
async function lockedReady(cx){
  await cx.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");await cx.query("START TRANSACTION");
  for(const table of schema.TABLES)await cx.query(`SELECT 1 FROM \`${table}\` LIMIT 0`);
  await schema.inspect(cx);
}
async function provision(connection,input){
  const intent=validate(input);if(process.env.APP_URL!==APP)fail("INTERNAL_MEMBER_APP_URL_INVALID");
  const commit=process.env.RAILWAY_GIT_COMMIT_SHA||require("node:child_process").execFileSync("git",["rev-parse","HEAD"],{cwd:require("node:path").join(__dirname,".."),encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim();
  if(commit!==input.expectedCommit)fail("INTERNAL_MEMBER_RUNTIME_MISMATCH");
  const cx=pin(connection);await identity(cx,input.identity);await schema.inspect(cx);let tx=false,output,committing=false;
  try{
    tx=true;await lockedReady(cx);const end=await eligibility(cx);
    const prior=await rows(cx,"SELECT *,HEX(intent_hash) intent FROM internal_member_invitations WHERE company_id=9 AND operation_key_hash=UNHEX(?) FOR UPDATE",[intent.key]);
    if(prior.length){if(prior.length!==1||prior[0].intent.toLowerCase()!==intent.intent)fail("INTERNAL_MEMBER_IDEMPOTENCY_CONFLICT");const live=await rows(cx,"SELECT * FROM internal_member_invitations WHERE company_id=9 AND target_user_id=? AND state IN ('PENDING','ACTIVATED') FOR UPDATE",[prior[0].target_user_id]);if(live.length!==1)fail("INTERNAL_MEMBER_PARTIAL_STATE");await member(cx,prior[0].target_user_id,live[0].state==="ACTIVATED"?0:1);await cx.query("ROLLBACK");tx=false;return {code:"INTERNAL_MEMBER_ALREADY_PROVISIONED",userId:prior[0].target_user_id,invitationId:prior[0].id,activationFileCreated:false};}
    const existing=await rows(cx,"SELECT id FROM users WHERE email=? OR (company_id=9 AND name=?) ORDER BY id FOR UPDATE",[EMAIL,NAME]);
    let userId,version=1,replaces=null;
    if(input.operation==="PROVISION"){if(existing.length)fail("INTERNAL_MEMBER_IDENTITY_CONFLICT");const orphan=await rows(cx,"SELECT id FROM internal_member_invitations WHERE company_id=9 FOR UPDATE");if(orphan.length)fail("INTERNAL_MEMBER_PARTIAL_STATE");}
    else{
      if(existing.length!==1)fail("INTERNAL_MEMBER_IDENTITY_CONFLICT");userId=existing[0].id;await member(cx,userId,1);
      const old=await rows(cx,"SELECT *,expires_at<=UTC_TIMESTAMP(6) expired FROM internal_member_invitations WHERE id=? AND company_id=9 AND target_user_id=? FOR UPDATE",[input.replacesId,userId]);
      if(old.length!==1||old[0].state!=="PENDING"||Number(old[0].expired)!==1)fail("INTERNAL_MEMBER_REPLACEMENT_DENIED");version=Number(old[0].version)+1;replaces=old[0].id;
    }
    output=await require("../utils/internalMemberActivationFile").reserve(input.outputFile);
    if(!userId){const password=await bcrypt.hash(crypto.randomBytes(48).toString("base64url"),10);const result=(await cx.query("INSERT INTO users (name,email,password,company_id,role,access_role,permissions,is_active,activation_required,must_change_password) VALUES (?,?,?,9,'staff','auditor',?,1,1,0)",[NAME,EMAIL,password,JSON.stringify(permissions())]))[0];if(result.affectedRows!==1)fail("INTERNAL_MEMBER_WRITE_FAILED");userId=result.insertId;await cx.query("INSERT INTO user_company_memberships (user_id,company_id,membership_role,is_default,is_active) VALUES (?,9,'staff',0,0)",[userId]);}
    if(replaces){const [r]=await cx.query("UPDATE internal_member_invitations SET state='REVOKED',token_hash=NULL,revoked_at=UTC_TIMESTAMP(6) WHERE id=? AND state='PENDING' AND expires_at<=UTC_TIMESTAMP(6)",[replaces]);if(r.affectedRows!==1)fail("INTERNAL_MEMBER_REPLACEMENT_DENIED");}
    // Keep both clock values as exact six-digit SQL strings. mysql2 decodes
    // DATETIME as millisecond Date objects, but LEAST can return a string;
    // mixing those representations can make a 24-hour expiry exceed its cap.
    const [[clock]]=await cx.query("SELECT DATE_FORMAT(UTC_TIMESTAMP(6),'%Y-%m-%d %H:%i:%s.%f') issued_at,DATE_FORMAT(LEAST(DATE_ADD(UTC_TIMESTAMP(6),INTERVAL 24 HOUR),?), '%Y-%m-%d %H:%i:%s.%f') expires_at",[end]);
    let token=crypto.randomBytes(32).toString("base64url");let invitation;
    try{[invitation]=await cx.query("INSERT INTO internal_member_invitations (company_id,target_user_id,authorizer_user_id,capability,purpose,version,replaces_id,operation_key_hash,intent_hash,token_hash,state,issued_at,expires_at,subscription_end_at) VALUES (9,?,19,?,?,?,?,UNHEX(?),UNHEX(?),UNHEX(?),'PENDING',?,?,?)",[userId,CAPABILITY,PURPOSE,version,replaces,intent.key,intent.intent,hash(token),clock.issued_at,clock.expires_at,end]);
      if(invitation.affectedRows!==1)fail("INTERNAL_MEMBER_WRITE_FAILED");await member(cx,userId,1);
      const post=await rows(cx,"SELECT id FROM internal_member_invitations WHERE id=? AND company_id=9 AND target_user_id=? AND state='PENDING' AND version=? AND token_hash=UNHEX(?)",[invitation.insertId,userId,version,hash(token)]);if(post.length!==1)fail("INTERNAL_MEMBER_POSTFLIGHT_FAILED");
      await output.write(`${APP}/activate-account#token=${token}`);
    }finally{token=null;}
    committing=true;await cx.query("COMMIT");tx=false;return {code:"INTERNAL_MEMBER_PROVISIONED",companyId:9,userId,invitationId:invitation.insertId,activationFileCreated:true,outputFile:input.outputFile,delivery:"NOT_ATTEMPTED"};
  }catch(e){let cleanup=false;if(tx)try{await cx.cleanup("ROLLBACK");}catch{cleanup=true;}if(output)try{await output.cleanup();}catch{cleanup=true;}if(cleanup)fail("INTERNAL_MEMBER_CLEANUP_FAILED");if(committing)fail("INTERNAL_MEMBER_COMMIT_UNCERTAIN");fail(/^INTERNAL_MEMBER_/.test(e.code||"")?e.code:"INTERNAL_MEMBER_PROVISIONING_FAILED");}
}
async function activate(connection,input){
  if(!input||Object.keys(input).sort().join(",")!=="password,token"||typeof input.token!=="string"||! /^[A-Za-z0-9_-]{43}$/.test(input.token)||typeof input.password!=="string"||Array.from(input.password).length<8||Buffer.byteLength(input.password)>72)fail("ACTIVATION_INVALID");
  const cx=pin(connection);let tx=false;
  try{const [idle]=await cx.query("DO 0");if(!Number.isInteger(idle.serverStatus)||(idle.serverStatus&1)||!(idle.serverStatus&2))fail("ACTIVATION_INVALID");await schema.inspect(cx);tx=true;await lockedReady(cx);await eligibility(cx);
    const invitations=await rows(cx,"SELECT *,expires_at>UTC_TIMESTAMP(6) unexpired FROM internal_member_invitations WHERE company_id=9 AND token_hash=UNHEX(?) FOR UPDATE",[hash(input.token)]);
    if(invitations.length!==1||invitations[0].state!=="PENDING"||Number(invitations[0].unexpired)!==1)fail("ACTIVATION_INVALID");const i=invitations[0];await member(cx,i.target_user_id,1);
    const password=await bcrypt.hash(input.password,10);
    const [u]=await cx.query("UPDATE users SET password=?,activation_required=0,activated_at=UTC_TIMESTAMP(6),password_changed_at=UTC_TIMESTAMP(),must_change_password=0,password_reset_token_hash=NULL,password_reset_expires_at=NULL WHERE id=? AND company_id=9 AND role='staff' AND activation_required=1",[password,i.target_user_id]);if(u.affectedRows!==1)fail("ACTIVATION_INVALID");
    const [m]=await cx.query("UPDATE user_company_memberships SET is_active=1 WHERE user_id=? AND company_id=9 AND membership_role='staff' AND is_default=0 AND is_active=0",[i.target_user_id]);if(m.affectedRows!==1)fail("ACTIVATION_INVALID");
    const [r]=await cx.query("UPDATE internal_member_invitations SET state='ACTIVATED',token_hash=NULL,activated_at=UTC_TIMESTAMP(6) WHERE id=? AND state='PENDING' AND token_hash=UNHEX(?)",[i.id,hash(input.token)]);if(r.affectedRows!==1)fail("ACTIVATION_INVALID");await member(cx,i.target_user_id,0);
    await cx.query("COMMIT");tx=false;return {code:"ACCOUNT_ACTIVATED"};
  }catch{if(tx)await cx.cleanup("ROLLBACK");fail("ACTIVATION_INVALID");}
}
module.exports={CONFIRMATION,CAPABILITY,PURPOSE,EMAIL,NAME,APP,validate,provision,activate,eligibility,member,permissions,hash};
