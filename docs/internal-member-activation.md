# Internal FY-pilot member activation

Local implementation only. Neither migration nor provisioning runs at import,
startup, health/readiness checks or deployment. No email sender is imported.

The separate `internal_member_invitations` contract never updates trial invitations,
owner invitation 1, public consent, subscriptions, periods or delivery operations.
Only Company 9 / owner 19 can authorize the exact preparer identity. The member is
native staff with an all-false legacy permission map and auditor access role.
Its membership is non-default and inactive until single-use password activation.

The only capability is `INVENTORY_VALUATION_EVIDENCE_PREPARE`. POST acquisition,
component, cost and submit under bills/goods-receipts valuation are permitted;
other authenticated paths are denied. No read/report, purchase, stock posting,
opening posting, correction, approval, GL, FY, configuration or admin entitlement
is implied. Owner 19 independently reviews preparer costs; self-approval fails.
Existing purchasing users retain existing permissions. Provisioning does not
create a product or fabricate opening evidence.

## Operator contract

Use `scripts/provision-fy-preparer.js` programmatically, with an exclusively owned
idle physical mysql2 connection, exact identity object (`host`, `port`, `hostname`,
`serverPort`, `database`, `version`), expected runtime commit, canonical APP_URL,
confirmation `PROVISION_COMPANY_9_INTERNAL_PREPARER_NO_EMAIL_V1`, companyId 9,
ownerId 19, exact approved name/email, UUID-v4 idempotency key, operation PROVISION,
and an absolute outputFile within a native Linux/WSL owner-owned 0700 directory.
Never place secrets or credentials in command-line examples. Never use HTTP to
invoke provisioning or replacement. Use a separately reviewed execution request
and record its UUID; no real execution key is fabricated by this implementation.

The runner reserves a new 0600 file, uses only a token hash in SQL and writes the
canonical `/activate-account#token=...` link once. A completed identical retry
returns IDs only, including after activation or replacement. An uncertain COMMIT
requires inspection, not automatic retry. Failed output is identity-checked and
removed even after a close failure; uncertain cleanup is a hard stop.

REPLACE_EXPIRED requires a fresh operation UUID and exact replacesId. Only an
expired unused invitation may be atomically revoked and replaced. Activated
invitations are immutable. Replacements retain lineage and all old provenance.
Validity is 24 hours or subscription end, whichever is earlier. Activation checks
current company, subscription, owner, target and membership state again, then
sets the password under the existing 8-character/72-byte policy. No session is
issued. Owner activation runs unchanged; generic invalid owner tokens may be
checked in the separate internal namespace by the same bounded/rate-limited POST.

## Rollout and recovery (not executed by implementation)

Review SQL SHA pin; apply the additive guarded migration explicitly before
deploying authentication/valuation code that depends on it. The runner verifies
all prerequisites before DDL, accepts only compatible already-created objects,
and stops on warnings. MySQL DDL auto-commits: partial objects require inspection
and explicit resumption; never automatic retry or destructive rollback. Runtime
readiness is checked before the transaction and again under metadata locks, in
deterministic table order, before file reservation, token generation or writes.

The existing strict POSIX file utility and pinned-socket utility are reused.
Migration rollback must not drop provenance or weaken owner invitation schema.
Do not deploy the new authentication query before the additive table is ready.
No production execution is authorized by these instructions.
