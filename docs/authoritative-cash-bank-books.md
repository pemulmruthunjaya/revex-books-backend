# Authoritative Cash Book and Bank Book

The existing `/api/cash-book` and `/api/bank-book` routes retain authentication,
`success`, `summary`, `data`, journal IDs/numbers/dates, narration, account name,
and receipt/payment keys. Controllers delegate to the shared authoritative FY
snapshot. No report schema mutation, repair, document balance estimate, name/code
matching, or account opening-field addition occurs.

Select one company-owned FY using `financial_year_id`, optionally with dates, or
supply both dates wholly within one FY. Mixed FYs, ambiguous periods, pre-cutover
ranges and incomplete source/GL evidence fail closed. Closed FYs are readable.
Receipt FY authority comes from its tenant-owned journal, because receipt_entries
has no independent financial_year_id column in the committed schema.

CASH/BANK assignments must cover the entire selected FY. Each account must be
active, tenant-owned and ASSET. A selected account has exactly one effective
CASH-or-BANK assignment; duplicate/overlapping assignments or simultaneous roles
fail. Multiple different accounts remain separate in `accounts`, including zero
activity accounts. Expired/future assignments do not confer authority.

Opening is journal activity from FY start strictly before the requested start.
Annual opening journals count once. Period activity includes the start and end
and sorts by journal effective date, journal ID and detail ID. Amounts use integer
minor units internally and exact decimal strings in responses. This corrects the
old numeric response and closing-balance calculation that omitted opening.
`summary.opening_balance`, per-account running `balance`, `detail_id`, FY metadata,
and per-account `accounts` summaries are additive fields. Combined summary receipts
and payments include both legs of transfers; combined closing value is unchanged.

The snapshot reconciles valuation, annual journals, invoice/customer/AP sources
and opening events. Books additionally reconcile receipt/payment bank/cash legs
and annual reversal provenance. Manual balanced journals (including legacy null
manual source type) remain journal authority. Unknown source types fail closed;
no inference turns them into a manual journal. Manual corrections are separate
journals; annual settlement reversals must link to original allocation/payment.

Isolated MySQL proof extends the committed schema-only reporting fixture and its
migration chain: 2000 bank capital, 1180 payment, 1180 receipt, 300 bank-to-cash
transfer; bank closes 1700, cash 300. Subranges prove opening inclusion. Annual
carry-forward and reversed annual receipt are checked against the same books.
All report reads use one consistent read-only snapshot and leave table
fingerprints unchanged. No production migration or configuration is needed.
