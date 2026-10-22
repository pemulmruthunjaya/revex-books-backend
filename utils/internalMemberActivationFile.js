"use strict";
async function reserve(filename) {
  const fs=require("node:fs/promises"),path=require("node:path");
  if(process.platform!=="linux"||typeof process.getuid!=="function")throw Object.assign(new Error("INTERNAL_MEMBER_PRIVATE_POSIX_REQUIRED"),{code:"INTERNAL_MEMBER_PRIVATE_POSIX_REQUIRED"});
  const directory=await fs.lstat(path.dirname(filename));
  if(!directory.isDirectory()||directory.uid!==process.getuid()||(directory.mode&0o777)!==0o700)throw Object.assign(new Error("INTERNAL_MEMBER_PRIVATE_DIRECTORY_REQUIRED"),{code:"INTERNAL_MEMBER_PRIVATE_DIRECTORY_REQUIRED"});
  return require("./internalPilotActivationFile").reserve(filename);
}
module.exports={reserve};
