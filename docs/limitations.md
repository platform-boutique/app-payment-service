# Known limitations

- Simulation only: no provider integration. With a real provider the records would need a pending state ([ADR 2](adr/0002-charge-records-and-idempotency-keys.md)).
- Only charges with an idempotency key are recorded. A `Charge` without one yields a new transaction ID every time, and `Refund` of an unrecorded transaction id is accepted unchecked.
- The idempotency guarantee needs every replica to run this release against the same database; a replica without `DATABASE_URL` records nothing and only warns at start.
- No partial refunds of recorded charges; records are never deleted (no retention).
- With `DATABASE_URL` set, a database outage also makes `Refund` fail for transactions without a record.
- The database integration tests (`npm run test:integration`) are not run by the pipeline yet.
- Outcomes are keyed only on the documented test card numbers; there are no amount-based or random declines.
- The processing-error card blocks its call for ~3 s (a timer, not CPU); callers with a deadline below 3 s see `DEADLINE_EXCEEDED` instead of `UNAVAILABLE`.
- `checkout-service` calls `Refund` once, with the transaction id of the charge, when shipping fails after a successful `Charge` (no retry; if it fails the order says the refund is pending), and passes payment's gRPC codes through (see its README, error codes). Checked in its `origin/main` code on 2026-11-21; not run against this service for this table.
- On `SIGTERM` in-flight RPCs are drained for at most `SHUTDOWN_DRAIN_TIMEOUT_MS` (default 6 s); a call that outlasts it is cancelled. The `Check` health handler answers `NOT_SERVING` during the drain, but `Watch` is not implemented.
- Dependencies, 2026-11-22: `uuid` was raised from 9.0.1 to 11.1.1 to clear the moderate advisory GHSA-w5hq-g745-h8pq (v3/v5/v6 with a caller-supplied buffer; the service only calls `v4()` and `v5(name, namespace)`). 11.1.1 is the backport on the 11.x line that still works with `require`; the refund id of a given transaction id is unchanged.
- Accepted exception, 2026-11-22: `npm audit` (all dependencies) reports one moderate `minimatch` advisory (GHSA-g3hv-75wg-m249, ReDoS) through the dev-only `@typescript-eslint` 7 packages; the fix is a major bump of the lint toolchain (`@typescript-eslint` 8). It is not in the image (`npm prune --omit=dev`) and CI audits with `--omit=dev`, which finds 0. Revisit only if the lint toolchain is updated for another reason.
- Open finding, 2026-12-04: `npm audit` (all dependencies) also reports `cross-spawn` 7.0.6 (critical and high, command injection **on Windows**: GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f) through the dev-only `eslint` and `jest`. It is not in the image and `npm audit --omit=dev` finds 0. The fixed releases (7.1.x) were less than 7 days old, the cooldown of `.github/dependabot.yml`; update the lock file afterwards.
