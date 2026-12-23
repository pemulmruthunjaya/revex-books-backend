"use strict";

const { billConflict } = require("./directPaymentEligibility");
const annual = require("./annualSubledgerService");

function projectBillBalance(row, historical) {
  const { direct_paid, lifetime_paid = direct_paid, opening_amount, allocated, reversed, ...bill } = row;
  const total = annual.minor(bill.total_amount);
  let paid, due;
  if (opening_amount != null) {
    // The latest opening is already net of all payments from earlier years.
    due = annual.minor(annual.remainingFromTotals(opening_amount, allocated, reversed));
    if (due > total) annual.fail("ANNUAL_BALANCE_INVALID");
    paid = total - due;
  } else {
    paid = annual.minor(direct_paid);
    // The stored total has no business date. Only use it for the latest view.
    const stored = annual.minor(bill.paid_amount ?? 0);
    if (!historical && stored > paid) paid = stored;
    due = total > paid ? total - paid : 0n;
  }
  const blocked = opening_amount != null || billConflict(bill, lifetime_paid);
  const available = total - annual.minor(lifetime_paid);
  const limit = available < due ? available : due;
  return {
    ...bill,
    direct_payment_limit: annual.money(blocked || limit <= 0n ? 0n : limit),
    carried_forward: opening_amount != null,
    paid_amount: annual.money(paid),
    due_amount: annual.money(due),
    status: due === 0n ? "Paid" : paid > 0n ? "Partial Paid" : "Unpaid",
  };
}

async function readBillBalances(db, companyId, { asOf, vendorId, billId } = {}) {
  const historical = asOf !== undefined;
  const cutoff = historical ? annual.date(asOf) : "9999-12-31";
  const detail = billId !== undefined;
  const params = [cutoff, cutoff, cutoff, cutoff, companyId];
  const filters = ["b.company_id=?"];
  if (historical) {
    filters.push("b.bill_date<=?");
    params.push(cutoff);
  }
  if (vendorId) {
    filters.push("b.vendor_id=?");
    params.push(vendorId);
  }
  if (detail) {
    filters.push("b.id=?");
    params.push(billId);
  }

  const [rows] = await db.query(`
    SELECT b.*, v.name AS vendor_name,
      ${detail ? `v.phone AS vendor_phone, v.email AS vendor_email,
        v.gst_number AS vendor_gst_number, v.address AS vendor_address,
        gr.grn_number AS source_grn_number, po.po_number AS source_po_number,` : ""}
      p.direct_paid, p.lifetime_paid, o.original_amount AS opening_amount, t.allocated, t.reversed
    FROM bills b
    LEFT JOIN vendors v ON v.id=b.vendor_id AND v.company_id=b.company_id
      ${detail ? `LEFT JOIN goods_receipts gr ON gr.id=b.source_grn_id AND gr.company_id=b.company_id
        LEFT JOIN purchase_orders po ON po.id=b.source_purchase_order_id AND po.company_id=b.company_id`
        : "AND (v.status IS NULL OR v.status <> 'Inactive')"}
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(CASE WHEN payment_date<=? THEN amount ELSE 0 END),0) AS direct_paid,
        COALESCE(SUM(amount),0) AS lifetime_paid
      FROM vendor_payments
      WHERE company_id=b.company_id AND bill_id=b.id AND status='SUCCESS'
    ) p ON TRUE
    LEFT JOIN subledger_opening_items o ON o.company_id=b.company_id AND o.id=(
      SELECT s.id FROM subledger_opening_items s
      WHERE s.company_id=b.company_id AND s.original_bill_id=b.id AND s.vendor_id=b.vendor_id
        AND s.party_type='VENDOR' AND s.origin='ANNUAL_CARRY_FORWARD' AND s.entry_kind='ORIGINAL'
        AND s.effective_date<=?
      ORDER BY s.effective_date DESC, s.id DESC LIMIT 1
    )
    LEFT JOIN LATERAL (${annual.allocationTotalsSql(true)}) t ON TRUE
    WHERE ${filters.join(" AND ")}
    ${detail ? "LIMIT 1" : "ORDER BY b.id DESC"}`, params);
  return rows.map(row => projectBillBalance(row, historical));
}


// A payment can settle several openings. Report this bill's share only, with
// a separate negative event on the business date of each reversal.
async function readBillPaymentHistory(db, companyId, { bill_id, vendor_id, as_of }) {
  const cutoff = as_of === undefined ? "9999-12-31" : annual.date(as_of);
  const [rows] = await db.query(`
    WITH target AS (
      SELECT id, company_id, vendor_id, bill_number FROM bills
      WHERE company_id=? AND id=? AND bill_date<=? ${vendor_id ? "AND vendor_id=?" : ""}
    ), allocated AS (
      SELECT a.id, a.company_id, a.vendor_payment_id, a.amount, a.settlement_date, a.journal_entry_id
      FROM target b
      JOIN subledger_opening_items o ON o.company_id=b.company_id AND o.original_bill_id=b.id
        AND o.vendor_id=b.vendor_id AND o.party_type='VENDOR'
        AND o.origin='ANNUAL_CARRY_FORWARD' AND o.entry_kind='ORIGINAL'
      JOIN annual_subledger_allocations a ON a.opening_item_id=o.id AND a.company_id=o.company_id
        AND a.vendor_id=b.vendor_id AND a.party_type='VENDOR' AND a.settlement_date>=o.effective_date
      WHERE a.settlement_date<=?
    ), events AS (
      SELECT vp.id payment_id, vp.payment_date event_date, vp.amount, vp.journal_entry_id,
        'DIRECT' kind, NULL allocation_id
      FROM target b JOIN vendor_payments vp ON vp.company_id=b.company_id AND vp.bill_id=b.id
      WHERE vp.payment_date<=?
      UNION ALL
      SELECT vendor_payment_id, settlement_date, amount, journal_entry_id, 'SETTLEMENT', id FROM allocated
      UNION ALL
      SELECT a.vendor_payment_id, r.reversal_date, -r.amount, r.reversal_journal_entry_id, 'REVERSAL', a.id
      FROM allocated a JOIN annual_subledger_allocation_reversals r
        ON r.company_id=a.company_id AND r.allocation_id=a.id WHERE r.reversal_date<=?
    )
    SELECT vp.id, b.id bill_id, b.bill_number, b.vendor_id, v.name vendor_name,
      DATE_FORMAT(e.event_date,'%Y-%m-%d') payment_date, e.amount, e.kind, e.allocation_id,
      vp.payment_method, vp.reference_number, vp.notes, acc.account_name paid_from_account_name,
      e.journal_entry_id, je.journal_no payment_entry_number
    FROM target b JOIN vendor_payments vp ON vp.company_id=b.company_id AND vp.vendor_id=b.vendor_id
    JOIN events e ON e.payment_id=vp.id AND (e.kind='DIRECT' OR vp.bill_id IS NULL)
    JOIN vendors v ON v.id=vp.vendor_id AND v.company_id=vp.company_id
    LEFT JOIN accounts acc ON acc.id=vp.paid_from_account_id AND acc.company_id=vp.company_id
    LEFT JOIN journal_entries je ON je.id=e.journal_entry_id AND je.company_id=vp.company_id
    WHERE vp.status='SUCCESS'
    ORDER BY e.event_date DESC, e.journal_entry_id DESC, vp.id DESC`,
  [companyId, bill_id, cutoff, ...(vendor_id ? [vendor_id] : []), cutoff, cutoff, cutoff]);
  return rows;
}

module.exports = { readBillBalances, projectBillBalance, readBillPaymentHistory };
