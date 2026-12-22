"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {matchAccounts, setupNewCompany, CONFIRMATION} = require("../scripts/setup-new-company-fy");
const bank = {id:7,account_name:"Bank",account_code:"1000",account_type:"ASSET",status:1,parent_account_id:null,opening_balance:"0.00"};
test("reuse only exact active standalone zero ledgers", () => {
  assert.deepEqual(matchAccounts([bank]), {BANK:"7"});
  for (const changes of [{account_name:"Other"},{account_type:"EXPENSE"},{account_code:"9999"},{status:0},
    {parent_account_id:4},{opening_balance:"0.01"},{opening_balance:null}]) {
    assert.throws(() => matchAccounts([{...bank,...changes}]), {code:"FY_SETUP_ACCOUNT_CONFLICT"});
  }
  assert.throws(() => matchAccounts([bank,bank]), {code:"FY_SETUP_ACCOUNT_CONFLICT"});
});

// Opt-in on a freshly onboarded disposable tenant. Force a late failure, never commit.
test("owner and date checks, rollback after cutover and successful report reads", {
  skip:process.env.FY_SETUP_TEST !== "ROLLBACK_LOCAL_ONLY"
}, async t => {
  const e = process.env;
  assert.equal(e.DB_HOST,"127.0.0.1");
  assert.equal(e.DB_PORT,"3407");
  assert.match(e.DB_NAME,/^payment_proof_[a-f0-9]{32}$/);
  assert.match(e.DB_USER,/^payment_test_[a-f0-9]{16}$/);
  const cx = await require("mysql2/promise").createConnection({host:e.DB_HOST,port:3407,user:e.DB_USER,
    password:e.DB_PASSWORD,database:e.DB_NAME,dateStrings:true,supportBigNumbers:true,bigNumberStrings:true});
  t.after(() => cx.end());
  const x = {companyId:e.TEST_COMPANY,companyName:e.TEST_NAME,ownerId:e.TEST_OWNER,yearId:e.TEST_YEAR,startDate:e.TEST_START,
    identity:{host:e.DB_HOST,port:3407,serverPort:3306,hostname:e.LOCAL_HOSTNAME,database:e.DB_NAME,version:"9.7.4"}};
  const before = await setupNewCompany(cx,x);
  assert.equal(before.status,"READY");
  await assert.rejects(setupNewCompany(cx,{...x,ownerId:"99999999999999"}),{code:"IV_OWNER_APPROVAL_REQUIRED"});
  await assert.rejects(setupNewCompany(cx,{...x,startDate:"invalid"}),{code:"FY_SETUP_YEAR_MISMATCH"});
  const books = require("../services/authoritativeCashBankBook");
  const readBook = books.book;
  t.mock.method(books,"book",async (...args) => {
    const book = await readBook(...args);
    assert.equal(book.success,true);
    assert.equal(book.data.length,0);
    if (args[2] === "BANK") throw new Error("forced rollback");
    return book;
  });
  await assert.rejects(setupNewCompany(cx,{...x,confirmation:CONFIRMATION}),/forced rollback/);
  assert.deepEqual(await setupNewCompany(cx,x),before);
});
