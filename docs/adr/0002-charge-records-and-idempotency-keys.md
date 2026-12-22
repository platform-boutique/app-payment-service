# 2. Charge records in Postgres: idempotency keys, status and void

Status: accepted 2026-12-04. Replaces the parts of [ADR 1](0001-simulated-payments-keyed-on-test-cards.md) that say there is no idempotency key and that `Refund` looks nothing up.

## Context

A `Charge` that ends in a deadline, a cut connection or a restart is ambiguous: the caller cannot tell whether money was taken, and a retry charges again. checkout-service needs to be able to recognise a repeated charge and to ask what happened. Several replicas serve the calls and are replaced during rollouts, so the memory of a process cannot hold the answer. Owner decisions: payment-service gets its own `payment` database on the environment's Postgres; no card number or CVV is stored; card brand and last four digits may stay in the logs.

## Decision

- `Charge` takes an optional `idempotency_key`. Without one nothing changes. With one, the table `charges` holds one row per key (primary key).
- **The row is the charge.** The processor is simulated, so money counts as taken exactly when the row is committed. All checks and the simulated issuer answer (including the 3 s wait) happen before anything is written; then one `INSERT ... ON CONFLICT DO NOTHING` decides. Of any number of concurrent calls on any number of replicas exactly one inserts; the others answer with its transaction, or refuse if their amount differs. There is no "pending" state, no lease or lock that could be left behind, and no decision that depends on a clock.
- A call that fails records nothing, so the key stays usable.
- The same key with a different amount is refused. The card of a repeat is not compared, because nothing about a card is stored (no number, CVV, expiry, brand, last four digits or hash).
- `GetChargeStatus` only reads. "Not recorded" cannot be final while an earlier `Charge` may still arrive, so `VoidCharge` closes a key: it inserts a `voided` row, or refunds the charge that is there. The primary key settles the race with a late `Charge`.
- States only move forward (`charged` to `refunded`; `voided` is final) and rows are never deleted.
- A recorded charge is refunded in full or not at all. A transaction without a record is refunded as before.
- Without `DATABASE_URL` the service runs as before: a keyed `Charge` is charged and answers `idempotency_recorded=false`, `GetChargeStatus` and `VoidCharge` refuse (`charge_records_disabled`). With `DATABASE_URL` but no reachable database, calls that need the records fail with `UNAVAILABLE`; they never fall back to charging without a record. A `Charge` without a key keeps working.
- The service migrates its schema at start, in one transaction under an advisory lock, and reports `NOT_SERVING` until that has succeeded.

## Alternatives

- **Keys in process memory:** a guarantee that ends at a restart or at the second replica. Rejected, also as the fallback without a database, where `idempotency_recorded=false` says openly that there is none.
- **A required key:** would break callers that send none.
- **A pending row written before the simulated processor call:** needed with a real provider (the money can move while this process dies), where the provider's own idempotency key is used as well and the status gains a "pending" answer. With a simulated processor it only adds stuck rows and timeouts to expire them.

## Consequences

- The guarantee holds only if **every** replica that receives the calls runs a release with this feature against the same database. During the first rollout, or while `DATABASE_URL` is being added, a call served by an older or unconfigured replica is not recorded. The caller must rely on the feature only after the rollout is complete.
- The database is a new dependency for keyed charges and for `Refund`: during an outage `Refund` fails with `UNAVAILABLE` even for transactions that never had a record, because that cannot be told without the database.
- The table grows with every keyed charge; no retention is defined.
- A release refuses to start on a schema newer than it knows. Rolling back across a migration needs a release that knows the schema.
- The caller rules are in the [API page](../api.md#rules-for-the-caller).
