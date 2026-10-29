"use strict";
const db=require("../db/connection");
function handler(kind,parameters=()=>({})){
 return async(req,res)=>{
  try{
   if(!req.user?.company_id)return res.status(401).json({success:false,code:"AUTHENTICATION_REQUIRED"});
   const result=await require("../services/authoritativeAccountingReportService").report(db,req.user.company_id,{...req.query,...parameters(req)},kind);
   return res.status(200).json(result);
  }catch(error){
   const code=/^(REPORT_|IV_|AR_ROLE_|ANNUAL_)/.test(error.code||"")?error.code:"REPORT_NOT_READY";
   return res.status(error.status===400?400:409).json({success:false,code,message:"Authoritative report evidence is incomplete or incompatible",request_id:req.requestId||null});
  }
 };
}
module.exports={handler};
