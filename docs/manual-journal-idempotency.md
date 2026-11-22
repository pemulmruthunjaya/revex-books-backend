# Manual journal creation prerequisite

POST `/api/journal-entries` requires a caller-created UUID in `Idempotency-Key`
or `body.idempotency_key`. If both are supplied they must agree. Clients create
one key for each intentional submission and retain it for transport retries.
They must not generate a new key after a timeout. A changed submission needs a
new key. No frontend change is included in this prerequisite.

The supported body is `journal_date`, `narration`, optional `reference`, and
ordered `entries` containing `account_id`, `debit`, `credit`, `description`.
Amounts are nonnegative plain decimals with at most two fractional digits.
Descriptions/reference normalize CRLF to LF, Unicode to NFC and trim outer
whitespace. The reference is retained in immutable canonical provenance. FY is
resolved server-side from company/date; client FY overrides are rejected.

Creation returns HTTP 201. Exact replay returns HTTP 200 with the same
`journal_id` and `journal_no` and `duplicate: true`. The additional field is
backward compatible. Changed company/actor/FY/date/text/ordered account amounts
under an existing company/key yields `MANUAL_JOURNAL_IDEMPOTENCY_CONFLICT` (409).
The key has no authority and is not a credential.
Journal numbers use `MJ-<company>-<UUID without hyphens>` instead of a
last-row-derived sequence, avoiding cross-company/global-number collisions.

The leased physical connection owns its transaction. Ordered metadata locks,
locked schema revalidation and a company-row write lock precede posting.
The company lock is the operation reservation: no persistent pending row is
needed. Journal, details and completed provenance commit together. Exact retries
revalidate authorization and original result; they remain read-only if the FY
has subsequently closed. New postings require OPEN FY and active tenant-owned
accounts. Request retries produce no new ledger or audit rows. The usual HTTP
audit records only the first successful creation; immutable operation provenance
is the transactionally committed accounting audit.

Completed provenance and linked journal/header/details are protected by database
triggers and restrictive foreign keys. Editing/deletion is unavailable. No
reversal contract, historical retrofit, data repair or ledger duplication is
introduced. Existing legacy manual journals are not retroactively deduplicated.

## Explicit additive migration

`2026-11-21-manual-journal-idempotency.sql` is SHA-pinned by
`services/manualJournalSchema.js`. The import-inert runner exports `migrate` and
requires `confirmation: APPLY_MANUAL_JOURNAL_IDEMPOTENCY_V1`,
`transactionOwnership: EXCLUSIVE_IDLE_CONNECTION`, and the exact identity object
required by `utils/pinnedMysqlConnection.js`. It never opens a database connection
or runs on startup. Runtime performs only SELECT metadata validation.

Install only after the existing company/user/membership, internal-member,
financial-year and journal schema contracts. All existing partial objects must
match before any DDL; a compatible interrupted installation adds only missing
objects. An error stops without automatic retry. Inspect before explicit resume.
No historical migration or existing row is rewritten.
