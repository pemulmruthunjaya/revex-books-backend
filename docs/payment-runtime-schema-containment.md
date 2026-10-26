# Receipt and vendor-payment runtime schema containment

Receipt and vendor-payment schema helpers are uncached read-only prerequisites.
They never install schema, replace indexes or reconcile historical balances.
Missing columns, nontransactional engines, missing/incompatible required indexes,
and the old unique receipt-allocation index fail with HTTP 503 and
`RECEIPT_SCHEMA_NOT_READY` or `VENDOR_PAYMENT_SCHEMA_NOT_READY`.
Driver errors are not attached to these sanitized errors.

The requirements come from the existing receipt-entry, multi-invoice allocation,
vendor-payment and Financial Year migrations. No new migration or backfill is
introduced. Do not run historical migrations automatically to resolve a readiness
failure: inspect the missing prerequisite and review its data effects separately.

Normal receipt creation checks on its owned transaction connection. Normal vendor
payments check after the date-derived FY guard, on that same transaction connection.
Zero-row reads hold metadata locks through commit/rollback; metadata is inspected
after the table reads, not cached between requests. Receipt headers retain their
existing FY linkage through journals/payments, rather than requiring an invented
receipt FY column. Existing annual-opening settlements retain their independent
annual schema/transaction contract. Embedded invoice settlement retains its existing
receipt preflight caller, which now performs reads only.

Posting, tenant predicates, authoritative AR resolution, allocation validation and
idempotency behavior are unchanged. In particular, GET requests no longer recalculate
bill balances. No attempt is made to infer or repair old payment data.

Validation is mocked/local non-live. It does not certify any production database's
schema or data readiness. No migration, database repair or production connection is
needed to run the non-live regressions.
