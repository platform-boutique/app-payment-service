# Operations

## Health

`grpc.health.v1.Health/Check` on the gRPC port (`50051`) answers `SERVING` until shutdown starts and `NOT_SERVING` during the drain; `Watch` is not implemented. With `DATABASE_URL` set it also answers `NOT_SERVING` after start until the schema is ready. A database outage after that does not change it: `Charge` without a key keeps working. The image `HEALTHCHECK` is a `grpc-js` client against the local port.

```bash
grpcurl -plaintext localhost:50051 grpc.health.v1.Health/Check
```

## Shutdown

On SIGTERM or SIGINT (`src/lifecycle.ts`): health goes `NOT_SERVING`, the server stops accepting calls and waits for in-flight RPCs for at most `SHUTDOWN_DRAIN_TIMEOUT_MS` (default 6000; the slowest call with the default settings, a keyed `Charge` with the processing-error card, is at most 2 s of database and 3 s of issuer wait), then the rest is cancelled (`forceShutdown`), the database pool is closed, telemetry is flushed and the process exits 0. A call that is cut leaves its caller with an unknown outcome, which [`GetChargeStatus` or `VoidCharge`](api.md#rules-for-the-caller) settle.

## Scaling and replicas

No local state: scale freely. Idempotency keys are settled by the database, so concurrent repeats on different replicas charge once. A refund id is derived from the transaction id, so every replica returns the same id for the same transaction. Each replica opens up to `DB_POOL_MAX` connections.

## Database

- Schema: table `charges` (one row per idempotency key) and `schema_migrations`. The service migrates at start under an advisory lock; migrations only add, and a release refuses to start on a newer schema (`startup failed`, exit 1).
- Nothing about a card is stored. Rows are never deleted; there is no retention yet.
- Losing or restoring the database loses keys: a repeat of a charge made after the restore point would be charged again.

## Failure behaviour

| Failure | Behaviour |
|---|---|
| Invalid card, brand not accepted, bad amount | `INVALID_ARGUMENT` with `<reason>: <text>` |
| Decline test cards | `FAILED_PRECONDITION` (`card_declined`, `insufficient_funds`) |
| Processing-error test card | `UNAVAILABLE` (`processing_error`) after about 3 s |
| Callers with a deadline below 3 s on that card | see `DEADLINE_EXCEEDED` instead of `UNAVAILABLE` |
| Database unreachable at start | `NOT_SERVING`, retried with backoff (`Database not ready, retrying`) |
| Database lost later | keyed `Charge`, `GetChargeStatus`, `VoidCharge` and every `Refund` answer `UNAVAILABLE` (`payment_store_unavailable`) within about `DB_TIMEOUT_MS` per operation; `Charge` without a key works; recovery needs no restart |
| `DATABASE_URL` unset | charges are not recorded; warning at start |
| Uncaught exception or rejection | logged as one JSON line, exit 1 |
| Collector unreachable | the service keeps serving; export errors are logged |

## Runbook

| Symptom | Check |
|---|---|
| Checkout says "card rejected" / "card declined" | the message carries payment's reason prefix; see the test cards in [API](api.md) |
| A charge takes 3 s and fails | the processing-error test card `4000000000000119`, by design |
| Refund succeeds for an unknown id | by design: only charges made with an idempotency key are recorded |
| `payment_store_unavailable` | the database: reachability, TLS (`sslrootcert`), credentials, connection limit; the error log line carries the database's message |
| Pod stays `NOT_SERVING` after start | `Database not ready, retrying` in the log |
| Same refund id returned twice | by design: UUID v5 of the transaction id, safe to retry |

There is no dashboard or alert rule for this service in the repository yet (the dashboards are an open task).
