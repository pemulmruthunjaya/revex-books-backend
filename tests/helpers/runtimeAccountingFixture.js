"use strict";
const assert = require("node:assert/strict");
const { installBaseline, installWorkflowSchema } = require("./workflowSchema");
const valuation = require("../../services/inventoryValuationService");
const gl = require("../../services/inventoryGlService");
const components = require("../../services/inventoryValuationComponentService");

async function cost(cx, opening) {
  const actor = { company_id: "301", product_id: "701", actor_id: "402" };
  const document = opening ? "OPENING" : "SUPPLIER";
  const date = opening ? "2024-04-01" : "2026-08-14";
  const quantity = opening ? "100" : "3";
  const purchase = opening ? "800000" : "24000";
  const source = await valuation.createAcquisition(cx, {
    ...actor, date, document_type: document, document_id: opening ? "opening" : "SYN-BILL-1",
    source_line: "1", reference: document, idempotency_key: document + "-source",
  });
  const taxes = [];
  if (!opening) {
    const tax = await components.create(cx, {
      ...actor, kind: "TAX", document_id: "SYN-BILL-1", component_line: "GST", date,
      reference: "Synthetic GST", total_minor: "4320", basis: "QUANTITY", recoverability: "RECOVERABLE",
      recipients: [{ acquisition_id: source.id, weight: quantity }], idempotency_key: "supplier-tax",
    });
    taxes.push({ component_id: tax.id, reference: tax.payload.reference, amount_minor: "4320", recoverability: "RECOVERABLE" });
  }
  const revision = await valuation.recordCost(cx, {
    ...actor, source_id: source.id, idempotency_key: document + "-cost",
    evidence: { currency: "INR", state: "FINAL", basis: opening ? "OPENING" : "SUPPLIER_DOCUMENT",
      reference: document, reason: "Synthetic cost", quantity, purchase_minor: purchase, total_minor: purchase, taxes, allocations: [] },
  });
  const input = { ...actor, revision_id: revision.id, reason: "Synthetic cost review" };
  await valuation.submitCost(cx, { ...input, idempotency_key: document + "-submit" });
  await valuation.approveCost(cx, { ...input, actor_id: "401", idempotency_key: document + "-approve" });
  if (opening) await valuation.postAcquisition(cx, { ...actor, source_id: source.id, revision_id: revision.id, idempotency_key: "opening-post" });
  return { acquisition_id: source.id, revision_id: revision.id };
}

module.exports = async function runtimeAccountingFixture(harness) {
  const cx = await harness.connect();
  try {
    const [[server]] = await cx.query("SELECT DATABASE() db, VERSION() version, @@port port");
    assert.equal(server.db, harness.database);
    assert.match(server.db, /^revex_fy_test_[0-9_]+$/);
    assert.equal(Number(server.port), 3306);
    assert.ok(["9.7.2", "9.7.4"].includes(server.version));
    await installBaseline(cx);
    await installWorkflowSchema(cx, { port: 3306, database: harness.database }, server.version, (_, run) => run());
    await harness.apply(`
      INSERT INTO companies(id,name) VALUES(301,'Synthetic Primary'),(302,'Synthetic Secondary');
      INSERT INTO users(id,company_id,name,password,role,access_role) VALUES
        (401,301,'Owner','UNUSABLE','owner','accountant'),(402,301,'Preparer','UNUSABLE','staff','purchase');
      INSERT INTO user_company_memberships(user_id,company_id,membership_role,is_active,is_default)
        VALUES(401,301,'owner',1,1),(402,301,'staff',1,0);
      INSERT INTO financial_years(id,company_id,code,start_date,end_date,status,is_default,created_by) VALUES
        (1,301,'FY2024-25','2024-04-01','2025-03-31','OPEN',0,401),
        (2,301,'FY2026-27','2026-04-01','2027-03-31','OPEN',1,401),
        (3,302,'FY2026-27','2026-04-01','2027-03-31','OPEN',1,NULL);
      INSERT INTO customers(id,company_id,name) VALUES(501,301,'Synthetic Customer');
      INSERT INTO vendors(id,company_id,name) VALUES(601,301,'Synthetic Vendor');
      INSERT INTO products(id,company_id,name,stock,sellingPrice,purchase_price,gst,unit,status)
        VALUES(701,301,'Synthetic Product',100,150,80,18,'PCS','Active');
      INSERT INTO accounts(id,account_code,account_name,account_type,company_id) VALUES
        (801,'1010','Cash','ASSET',301),(802,'1000','Bank','ASSET',301),(803,'1300','Accounts Receivable','ASSET',301),
        (804,'2000','Accounts Payable','LIABILITY',301),(805,'1100','Inventory','ASSET',301),(806,'1200','Recoverable Input Tax','ASSET',301),
        (807,'2100','GRNI','LIABILITY',301),(808,'5100','COGS','EXPENSE',301),(809,'3200','Opening Balance Equity','EQUITY',301),
        (810,'4000','Sales Revenue','INCOME',301),(811,'2200','GST Payable','LIABILITY',301);
      INSERT INTO system_account_role_assignments(company_id,role,account_id,effective_from_financial_year_id,created_by)
        VALUES(301,'ACCOUNTS_RECEIVABLE',803,1,401),(301,'ACCOUNTS_PAYABLE',804,1,401),
          (301,'BANK',802,1,401),(301,'CASH',801,1,401),(301,'OPENING_BALANCE_EQUITY',809,1,401);
      INSERT INTO journal_entries(company_id,financial_year_id,journal_no,journal_date,narration,total_debit,total_credit,created_by)
        VALUES(301,1,'OPEN-TEST','2024-04-01','Inventory opening',8000,8000,401);
      SET @opening_id = LAST_INSERT_ID();
      INSERT INTO journal_entry_details(journal_entry_id,account_id,debit,credit) VALUES(@opening_id,805,8000,0),(@opening_id,809,0,8000);
    `);
    await cx.beginTransaction();
    await cost(cx, true);
    const owner = { company_id: "301", actor_id: "401" };
    for (const [role, id] of Object.entries({ INVENTORY: 805, COGS: 808, GRNI: 807, INPUT_TAX: 806, ACCOUNTS_PAYABLE: 804 })) {
      await gl.assignRole(cx, { ...owner, role, account_id: String(id), effective_date: "2024-04-01", idempotency_key: "role-" + role });
    }
    await gl.approveCutover(cx, { ...owner, date: "2024-04-01", reason: "Synthetic opening", idempotency_key: "cutover" });
    const approved = await cost(cx, false);
    await cx.commit();
    return approved;
  } finally {
    await cx.end();
  }
};
