# Authoritative FY accounting reports

## Route inventory and call graph

The authenticated company comes exclusively from the existing auth middleware.
The existing access/subscription middleware and route registrations are unchanged.

| Active GET route | Controller → shared report kind |
| --- | --- |
| `/api/trial-balance/` | trialBalanceController → trial-balance |
| `/api/profit-loss/` | profitLossController → profit-loss |
| `/api/balance-sheet/` | balanceSheetController → balance-sheet |
| `/api/ledger/account/:account_id` | ledgerController → ledger |
| `/api/ledger/vendor/:vendor_id` | ledgerController → vendor-statement |
| `/api/customer-statement/` | customerStatementController → customer-statement |
| `/api/reports/profit` | reportController → profit-summary |
| `/api/reports/stock`, `/api/reports/inventory` | reportController → inventory |
| `/api/reports/stock-movement` | reportController → stock-movement |

All above call authoritativeReportController → authoritativeAccountingReportService.
The service leases one connection, starts a repeatable-read read-only consistent
snapshot, and always rolls back/releases it. It resolves FY masters, verifies
cutover, calls inventoryGlService.inspect and validates journals/opening events.
inventoryGlService invokes inventoryGlSchema, inventoryValuationReadinessService,
inventoryValuationSchema, immutable operation/record/component replay,
inventoryGlPlan, controlLedger and annualJournalService verification. These paths
inspect metadata/evidence only; `DO 0` checks transaction status without mutation.
Customer attribution uses authoritativeCustomerStatement and the shared annual
AR-role resolver with locking disabled for the read-only snapshot. Vendor
attribution uses authoritativeVendorStatement and verified immutable GL targets.
Inventory and movement presentation use immutable replay, never product prices.

Previously TB/P&L/BS could fall back through accountingSummary to document totals;
ledger opening used detail creation timestamps; customer statements used names
and paid-status estimates; stock value used mutable price times stock. None of
those calculations is reachable from the above routes now. inventoryGlReportService
delegates to the same service. Its legacy pure render/range exports remain solely
for compatibility with existing unit consumers, not active HTTP reporting.

Other reportRoutes endpoints retain their operational/tax meaning and do not
claim authoritative GL balances: sales, purchase, low-stock, delivery-challans,
returns, gst-sales-register, gst-purchase-register, gstr-1-summary,
gstr-3b-summary, itc, output-gst, hsn, gst-readiness and payroll. They call their
same-named reportController handlers and reportSchemaService read-only checks;
tax handlers additionally use returnService tax summaries. The six
`/api/reports/purchases/{register,purchase-orders,pending-purchase-orders,
grn-register,grn-bill-reconciliation,unbilled-grns}` routes use
purchaseReportController and purchaseReportService operational document queries.
They are not alternate Trial Balance, P&L, Balance Sheet or inventory valuation.
Low-stock is a current operational threshold list, not historical valuation.
The separately registered `/api/cash-book/` and `/api/bank-book/` routes still
call cashBookController/bankBookController directly. Their account discovery
and document/journal queries are legacy and do not pass through this bridge.
They are outside the six approved report corrections; do not represent those
endpoints as validated FY-authoritative reports based on this change.

## Request and response contract

Supply `financial_year_id` and optional `from_date`/`to_date`, or both dates
contained in exactly one company FY. Omitted dates with an explicit FY use its
boundaries. Missing/overlapping FYs, outside-FY dates and mixed pre-cutover ranges
fail closed; dates are never clamped. An explicit cutoff is recommended for an
in-progress FY. Journal dates determine chronology, never detail timestamps.

Amounts are exact decimal **strings**, disclosed by `money_format`. Existing
primary balance/summary/data keys are retained where compatible, with explicit
basis, FY, cutoff and reconciliation metadata. Vendor ledger now has a metadata
envelope with `data`, opening and closing balances. Stock values are replay value
and moving average; selling/MRP estimates are deliberately absent.
`/reports/profit.total_purchase` is explicitly labeled journal expense including
COGS, not purchase-document value. Clients must use these basis disclosures.

Every journal must balance and be posted. Annual opening journals enter GL once;
subledger opening evidence attributes them without adding to GL again. Annual
closing transfers are excluded from operating P&L, included in TB/BS; remaining
INCOME/EXPENSE balances supply current profit exactly once. Subledger unknown
sources, unmatched controls, unsupported movements, unjournaled expenses,
unresolved provisional GRNI or missing immutable cost evidence block reports.
Manual account and customer/vendor opening fields are not added to balances: their event/journal
lineage must reconcile. Party attribution never guesses from account/customer
names or document payment-status strings.

## Isolated test baseline provenance

The existing frozen payment-legacy-baseline.sql is unchanged. The schema-only
report-legacy-supplement.sql contains the exact CREATE TABLE blocks for
invoice_items, delivery_challans, delivery_challan_items, product_returns and
return_items and invoice_settings from the tracked railway-backup-before-po-grn.sql.
It also adds the exact `(id,company_id)` user prerequisite unique key required by
the committed internalMemberSchema contract, under a fixture-only index name.
It includes no
rows and is TEST_ONLY_NON_AUTHORITATIVE. It is not migration provenance and must
never be imported by runtime or production runners. The guarded proof verifies
both SHA pins before installation, then applies committed migrations in order.
The chain installs receipt/vendor, opening-balance events, PO-GRN and GRN bill-line linkage, subscription/platform identity,
invoice fields/settlement/multi-allocation, FY/core links/open-event/close and
public activation prerequisites. Internal-member additive objects are installed
before valuation's master-protection triggers, followed by Q2, immutable
valuation, annual carry-forward and GL protection. No internal member or real
activation is created. All migration effects occur only in the empty isolated
database, before synthetic accounting data is added.
