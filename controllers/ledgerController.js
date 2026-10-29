"use strict";
const {handler}=require("./authoritativeReportController");
exports.getAccountLedger=handler("ledger",req=>({account_id:req.params.account_id}));
exports.getVendorLedger=handler("vendor-statement",req=>({vendor_id:req.params.vendor_id}));
