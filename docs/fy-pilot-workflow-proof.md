# Isolated FY pilot workflow proof

`tests/fyPilotWorkflow.mysql.test.js` exercises the committed services in a fresh
disposable MySQL 9.7.2 database. IDs 9/19/20 are synthetic; no production company,
user, credential, activation or email is involved.

The existing SHA-verified schema-only payment/report baseline is followed by the
committed prerequisite chain used by the reporting proof, then the explicit
manual-journal-idempotency runner. The fixture does not replace production
migration provenance. Native Linux Node, loopback host port 3407, internal port
3306, a disposable database-name guard and database-only privileges are required.

Only masters, memberships, FY and annual role mappings are seeded. Opening cost
evidence is prepared, submitted, independently approved and posted through the
valuation service. Inventory role assignment/cutover also use their services.
All subsequent accounting uses the actual journal, GRN, bill, invoice, vendor
payment and customer receipt implementations; no final journal/balance/stock or
payment state is inserted as a shortcut.

| Date | Operation |
|---|---|
| 2025-10-17 | Approved zero opening/cutover; Bank/Owner Capital journal 2,000 |
| 2025-10-18 | PO/GRN A: 10 × 100 |
| 2025-10-19 | PO/GRN B: 10 × 200 |
| 2025-10-20 | A billed as 5 + 5; B billed as 10; recoverable GST 18% |
| 2025-10-21 | Vendor payment 1,180 against B's 2,360 bill |
| 2025-10-22 | Credit invoice: 8 × 250 plus GST 360; COGS 1,200 |
| 2025-10-23 | Customer receipt 1,180 |

A's two bills retain one acquisition UUID and have distinct supplier-document
tax components, each consumed once. No freight or discount is invented. B is
received with its original date, even though A's billing was recorded first;
all affected periods remain OPEN. Provisional/unresolved GRNI deliberately
blocks authoritative reports until the corresponding final bills are posted.
Report checks during these stages must fail closed without repairing anything.

Expected final values: Bank 2,000; Cash 0; inventory 12 units/1,800; AR 1,180;
input tax 540; AP 2,360; GRNI 0; output tax 360; capital 2,000; sales 2,000;
COGS 1,200; profit 800. TB totals are 6,720 each. Balance Sheet assets are 5,520,
liabilities 2,720 and equity including profit 2,800. Customer/vendor outstanding
is 1,180/2,360. Each ledger and the authoritative books use the same evidence.

The proof includes concurrent and sequential retries, injected rollback at
posting boundaries, cross-tenant IDs, changed evidence, wrong/CLOSED FY,
whole-table fingerprints for failures and read-only report execution. An early
failed prerequisite stops dependent cases. The suite is never automatically
retried.

Driver-result assertions canonicalize integer IDs/counts with validated BigInt
parsing, and raw DECIMAL values with the existing fixed-point money/quantity
parsers. Unsafe numbers, malformed strings and overflow are rejected. UUID
lineage remains exact text. Report API amounts retain their stricter documented
canonical-string assertions. The connection uses `dateStrings: true`; restored
timestamps are validated and padded to microsecond precision without timezone
conversion. Whole-row fingerprints use the same driver configuration before
and after, preserving every raw field rather than coercing it.

Two runtime corrections accompany this proof: purchase-order creation checks
schema readiness without DDL and repeats it under transaction metadata locks;
new GRN-backed bills initialize their unpaid due amount from the exact total.
Neither correction rewrites historical data. Unrelated invoice drafts are
preserved and excluded from the isolated commit candidate.

The final lifecycle extension uses source FY 2025-26 and adjacent FY 2026-27; see [fy-close-workflow-proof.md](fy-close-workflow-proof.md).
