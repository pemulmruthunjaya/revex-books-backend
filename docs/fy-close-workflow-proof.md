# Isolated final FY lifecycle proof

This extends `tests/fyPilotWorkflow.mysql.test.js` from commit 7358c83. The same
service-posted purchase, partial-bill, sale, payment and receipt scenario now
uses October 2025 in source FY 2025-04-01 through 2026-03-31. Destination FY
2026-04-01 through 2027-03-31 is seeded OPEN. Master-only additions are the
destination FY, opening-equity account and effective annual retained/opening
equity roles. No synthetic accounting result is inserted.

The frozen baseline is unchanged. The chain additionally includes the committed
2026-09-11 report-read schema foundation before the close foundation, providing
empty payroll and petty-cash report tables. All close-preview table prerequisites
are checked before lifecycle cases; failed preview assertions report sanitized
blocker codes only. Other prerequisites include
cash/credit invoice, receipt/vendor settlement, annual carry-forward, inventory
GL protection and manual-journal idempotency. No production migration runs.

The appended helper calls real reconciliation, preview, begin, finalize and lock
services. It checks stale previews, same-key conflicts, concurrent finalization,
identical retries and complete row-fingerprint rollback at five write boundaries.
Destination openings must be assets 5,520, liabilities 2,720 and equity 2,800,
including retained earnings 800 exactly once, no Sales/COGS opening and no
opening-equity plug. Inventory remains 12 units valued at 1,800.

Real receipt/vendor-payment service branches settle the carried AR 1,180 and
three AP items totaling 2,360 with explicit annual allocations. Bank must finish
at 820, AR/AP at zero, source LOCKED and destination OPEN. Locked-source rows,
journals, invoice/bill history and valuation evidence must remain unchanged.
The test stops dependent cases on first failure and is never retried automatically.
