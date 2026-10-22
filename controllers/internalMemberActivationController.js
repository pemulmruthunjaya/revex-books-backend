"use strict";
// Preserve the existing owner activation contract. Only a generic invalid-token
// result can dispatch to the separate member namespace; no token/URL is logged.
module.exports=async(req,res)=>{
  const owner=require("../services/trialInvitationService");
  try{return res.json(await owner.activateAccount(req.body||{}));}
  catch(e){if(!(e instanceof owner.InvitationError)||e.code!=="ACTIVATION_INVALID")return res.status(e instanceof owner.InvitationError?e.status:503).json({code:e instanceof owner.InvitationError?e.code:"TRIAL_OPERATION_UNAVAILABLE"});}
  let cx;
  try{
    cx=await require("mysql2/promise").createConnection({host:process.env.DB_HOST,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME,port:Number(process.env.DB_PORT||3306),timezone:"Z",multipleStatements:false});
    return res.json(await require("../services/internalMemberService").activate(cx,req.body||{}));
  }catch{return res.status(400).json({code:"ACTIVATION_INVALID"});}
  finally{if(cx)await cx.end();}
};
