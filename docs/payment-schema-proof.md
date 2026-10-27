# TEST_ONLY_NON_AUTHORITATIVE payment schema proof

The frozen `tests/fixtures/payment-legacy-baseline.sql` is an empty isolated-test
baseline, **not a production migration or production migration provenance**.
Runtime modules and production runners must never import or execute it.

Normalized LF SHA-256:
`4aeaa5ebbdd168ed3635fc858f36b102958a44e7d423074f543e68656cf624c0`.
The guarded MySQL test checks this before executing any baseline statement.

## Repository evidence and transformations

Source: the CREATE TABLE statements in the tracked
`railway-backup-before-po-grn.sql` at commit
`0206fce8fd1202a639c6e0498c4ac4157b30a881`.
Only schema statements were extracted; no INSERT/data, credentials, lock commands,
database selection, dump settings, or table AUTO_INCREMENT counters were copied.
Column AUTO_INCREMENT, keys, types, defaults and collations are preserved.

Tables: plans, companies, organizations, users, accounts, branches, customers,
vendors, products, invoices, payments, bills, vendor_payments, journal_entries,
journal_entry_details, ledger_entries, expenses, user_company_memberships,
bill_items, purchase_orders and purchase_order_items.

The first group supplies the payment workflow and its FK parents. Products,
branches, expenses, bill_items and purchasing tables are prerequisites of the
committed FY, Q2 and valuation runners used by the existing AR/GL dependencies.
They are not additional runtime payment requirements.

The payments receipt_entry_id column and its singleton index are deliberately
omitted from the snapshot baseline so the original receipt migration can install
them, followed by the committed multi-allocation migration. No other column
definition is changed in the fixture.

## Installation order inside the isolated test only

1. Frozen legacy schema baseline, after verifying an empty disposable database.
2. 2026-07-29 receipt entries.
3. 2026-08-01 vendor-payment workflow.
4. 2026-08-10 purchase-order/GRN prerequisites.
5. 2026-08-26 payment settlement, then 2026-08-28 multi-allocation.
6. 2026-09-05 FY foundation and core accounting links; 2026-09-09 OPEN event.
7. 2026-09-12 FY-close foundation.
8. Guarded Q2 prerequisite runner, then immutable valuation runner.
9. Guarded annual carry-forward runner, then GL-protection runner.

Historical SQL artifacts execute unchanged using a test-only delimiter-aware
loader. Existing guarded runners retain their own confirmations, SHA pins and
compatibility checks. Legacy migration repair statements run on empty tables
before any synthetic data exists; they are never part of runtime query capture.
The ordering of Q2 before valuation is the committed dependency order.

Synthetic rows are inserted only after the complete schema prerequisite passes.
They are disposable test inputs, never baseline contents or production evidence.
Every failed prerequisite aborts dependent subtests. One invocation consumes the
authorized attempt; no automatic rerun is permitted.

## Runtime contract

Exact relevant column types, nullability/defaults/generated state, required
ordered indexes, FY/legacy FKs and actions, same-database references, enforced
invoice payment-status CHECK and journal-protection triggers are checked.
Annual FK checks also require same-database identity, exact target uniqueness,
compatible actions and foreign_key_checks enabled.

Only positively identified missing columns/tables or explicit incompatibility
map to payment schema HTTP 503. Driver/network/permission/deadlock/programming
errors propagate without being relabeled. No raw driver error is attached to
schema errors. Existing accounting/authorization errors retain their contracts.

Transaction readiness retains the connection/query/socket identity, verifies
server connection/database identity and active transaction status, takes
deterministically ordered zero-row metadata-locking reads, and revalidates on
that connection. DO 0 reads MySQL's transaction-status response without changing
schema or data. Embedded invoice receipts do this before invoice numbering or
business writes, and use read-only invoice column prerequisites instead of the
legacy runtime installer. Annual settlements lock and revalidate their metadata.

No public route, startup hook, health probe or runtime retry imports this fixture
or executes its migration chain. The separate legacy invoice workflow without
embedded settlement is outside this payment containment scope.
