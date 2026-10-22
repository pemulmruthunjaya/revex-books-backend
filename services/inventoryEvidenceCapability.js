"use strict";
const {CAPABILITY,EMAIL,NAME,permissions}=require("./internalMemberService");
const actions=new Set(["createAcquisition","component","recordCost","submitCost"]);
const allowedRequest=req=>req.method==="POST"&&/^\/api\/(?:bills|goods-receipts)\/valuation\/(?:acquisition|component|cost|submit)$/.test(req.originalUrl||"");
const deny=()=>{throw Object.assign(new Error("IV_EVIDENCE_CAPABILITY_DENIED"),{code:"IV_EVIDENCE_CAPABILITY_DENIED",status:403});};
async function assertMember(cx,userId,companyId){
  await require("./internalMemberSchema").inspect(cx);
  const [rows]=await cx.query(`SELECT i.state,i.capability,u.id,u.company_id,u.name,u.email,u.role,u.access_role,u.permissions,u.is_active,u.activation_required,
    m.is_active membership_active,m.is_default,m.membership_role,
    o.role owner_role,o.company_id owner_company,o.is_active owner_active,o.activation_required owner_activation,
    c.status company_status,s.status subscription_status,
    (CASE WHEN s.status='active' AND s.current_period_end_at IS NULL THEN 1 ELSE (CASE WHEN s.status='trialing' THEN s.trial_end_at ELSE s.current_period_end_at END)>UTC_TIMESTAMP(6) END) subscription_current
    FROM internal_member_invitations i JOIN users u ON u.id=i.target_user_id AND u.company_id=i.company_id
    JOIN user_company_memberships m ON m.user_id=u.id AND m.company_id=i.company_id
    JOIN users o ON o.id=i.authorizer_user_id JOIN companies c ON c.id=i.company_id JOIN company_subscriptions s ON s.company_id=i.company_id
    WHERE i.target_user_id=? AND i.state IN ('PENDING','ACTIVATED')`,[userId]);
  const r=rows[0];let p;try{p=JSON.parse(r?.permissions);}catch{deny();}
  if(rows.length!==1||String(companyId)!=="9"||String(r.company_id)!=="9"||r.state!=="ACTIVATED"||r.capability!==CAPABILITY||r.name!==NAME||r.email!==EMAIL||r.role!=="staff"||r.access_role!=="auditor"||Number(r.is_active)!==1||Number(r.activation_required)!==0||JSON.stringify(p)!==JSON.stringify(permissions())||Number(r.membership_active)!==1||Number(r.is_default)!==0||r.membership_role!=="staff"||r.owner_role!=="owner"||String(r.owner_company)!=="9"||Number(r.owner_active)!==1||Number(r.owner_activation)!==0||r.company_status!=="active"||!["active","trialing"].includes(r.subscription_status)||Number(r.subscription_current)!==1)deny();
  return CAPABILITY;
}
async function guardAction(cx,userId,companyId,action){
  const [rows]=await cx.query("SELECT id FROM internal_member_invitations WHERE target_user_id=? LIMIT 1",[userId]);
  if(!rows.length)return;
  if(!actions.has(action))deny();await assertMember(cx,userId,companyId);
}
async function independentApprover(cx,creator,approver,company){
  if(String(creator)===String(approver))throw Object.assign(new Error("IV_SEPARATE_APPROVER_REQUIRED"),{code:"IV_SEPARATE_APPROVER_REQUIRED"});
  const [rows]=await cx.query("SELECT id FROM internal_member_invitations WHERE target_user_id=? LIMIT 1",[creator]);
  if(rows.length&&(String(approver)!=="19"||String(company)!=="9"))deny();
}
module.exports={CAPABILITY,actions,allowedRequest,assertMember,guardAction,independentApprover};
