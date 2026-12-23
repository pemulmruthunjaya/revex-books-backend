"use strict";

const { minor } = require("./annualSubledgerService");

// Compare the stored state to ALL direct payments, never to a dated snapshot.
// A legacy flag is a reason to stop collection, not proof of a payment date.
function statusConflict(row, paid) {
  return [row.status, row.payment_status].some(value => {
    const status = String(value ?? "").trim().toLowerCase();
    if (status === "paid") return paid < minor(row.total_amount);
    return (status === "partial" || status === "partial paid") && paid <= 0n;
  });
}

function billConflict(bill, successful) {
  const paid = minor(successful);
  return (bill.paid_amount != null && minor(bill.paid_amount) !== paid) ||
    statusConflict(bill, paid);
}

function invoiceConflict(invoice, paid) {
  return statusConflict(invoice, minor(paid));
}

module.exports = { billConflict, invoiceConflict };
