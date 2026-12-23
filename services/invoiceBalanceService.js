"use strict";

const { invoiceConflict } = require("./directPaymentEligibility");
const annual = require("./annualSubledgerService");

function projectBalance(row, historical) {
  const { direct_paid, payment_count, opening_amount, allocated, reversed, ...invoice } = row;
  const total = annual.minor(invoice.total_amount);
  const status = String(invoice.payment_status || invoice.status || "pending").toLowerCase();
  const legacyPaid = invoice.payment_status == null && status === "paid" && !Number(payment_count);
  let paid = legacyPaid ? total : annual.minor(direct_paid);
  let due = total > paid ? total - paid : 0n;
  if (opening_amount != null) {
    // The opening already reflects every earlier payment and predecessor settlement.
    due = annual.minor(annual.remainingFromTotals(opening_amount, allocated, reversed));
    if (due > total) annual.fail("ANNUAL_BALANCE_INVALID");
    paid = total - due;
  }
  if (!historical) invoice.receipt_blocked = opening_amount != null || invoiceConflict(row, direct_paid);
  invoice.paid_amount = annual.money(paid);
  invoice.due_amount = annual.money(due);
  invoice.status = status;
  if ((historical || opening_amount != null) && !["draft", "cancelled"].includes(String(row.status).toLowerCase())) {
    invoice.status = due === 0n ? "paid" : paid > 0n ? "partial" : "pending";
    invoice.payment_status = invoice.status === "pending" ? "UNPAID" : invoice.status.toUpperCase();
  }
  return invoice;
}

async function readInvoiceBalances(db, companyId, asOf, invoiceId) {
  const cutoff = asOf === undefined ? "9999-12-31" : annual.date(asOf);
  const detail = invoiceId !== undefined;
  const [rows] = await db.query(`
    SELECT i.*,
      ${detail ? `COALESCE(i.customer_phone, c.phone) AS customer_phone,
        c.email AS customer_email,
        COALESCE(i.shipping_address, c.shipping_address, c.billing_address, c.address) AS customer_address,` : ""}
      p.direct_paid, p.payment_count, o.original_amount AS opening_amount, t.allocated, t.reversed
    FROM invoices i
    ${detail ? "LEFT JOIN customers c ON c.id=i.customer_id AND c.company_id=i.company_id" : ""}
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS payment_count,
        COALESCE(SUM(CASE WHEN payment_date <= ? THEN amount ELSE 0 END),0) AS direct_paid
      FROM payments WHERE company_id=i.company_id AND invoice_id=i.id
    ) p ON TRUE
    LEFT JOIN subledger_opening_items o ON o.company_id=i.company_id AND o.id=(
      SELECT s.id FROM subledger_opening_items s
      WHERE s.company_id=i.company_id AND s.original_invoice_id=i.id AND s.customer_id=i.customer_id
        AND s.party_type='CUSTOMER' AND s.origin='ANNUAL_CARRY_FORWARD' AND s.entry_kind='ORIGINAL'
        AND s.effective_date<=?
      ORDER BY s.effective_date DESC, s.id DESC LIMIT 1
    )
    LEFT JOIN LATERAL (${annual.allocationTotalsSql(true)}) t ON TRUE
    WHERE i.company_id=? ${asOf === undefined ? "" : "AND i.invoice_date<=?"}
      ${detail ? "AND i.id=?" : "ORDER BY i.id DESC"}`,
  [cutoff, cutoff, cutoff, cutoff, companyId, ...(asOf === undefined ? [] : [cutoff]), ...(detail ? [invoiceId] : [])]);
  return rows.map(row => projectBalance(row, asOf !== undefined));
}

module.exports = { readInvoiceBalances, projectBalance };
