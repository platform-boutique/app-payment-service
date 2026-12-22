# payment-service

A gRPC service that "processes" payments for the platform-demo e-commerce platform. It validates a credit card (number checksum, brand, expiry), simulates declines and processor errors for documented test cards, returns a random transaction ID, and simulates refunds. **No real payment provider is involved** — it is a simulation. A charge made with an idempotency key is recorded in the service's own Postgres database (never anything about the card), so that a repeat charges once and its status can be asked for. It is called only by `checkout-service`.

Part of the [platform-demo](https://github.com/platform-boutique) platform — microservices, observability (LGTM stack), GitOps (Argo CD), policy enforcement (Kyverno), infrastructure provisioning (Terraform) and an internal developer portal (Backstage). See the master `README.md` in the platform-demo root for the whole-system view.

## At a glance

| | |
|---|---|
| **Language / runtime** | TypeScript on Node.js 22 (`@grpc/grpc-js`) |
| **Image** | `mladenovskistefan/payment-service` |
| **Protocol / port** | gRPC (HTTP/2, plaintext) on `50051` |
| **Metrics** | Pushed over OTLP/gRPC to Alloy → Mimir every 15 s (no scrape endpoint). Dashboard names: `rpc_server_duration_seconds_{bucket,count,sum}`, `rpc_server_requests_total`, `rpc_server_active_requests`, `build_info`, `payment_charges_total` |
| **Health** | `grpc.health.v1.Health/Check` on `50051` — `SERVING`; `NOT_SERVING` until the database schema is ready and during the shutdown drain |
| **State** | Charge records in the `payment` Postgres database (table `charges`) |
| **Depends on** | Postgres when `DATABASE_URL` is set (optional: OTLP collector, Pyroscope) |
| **Called by** | `checkout-service` (`Charge`; `Refund` when shipping fails after the charge) |
| **gRPC reflection** | Enabled (v1 and v1alpha, `@grpc/reflection`): `grpcurl -plaintext localhost:50051 list` works without the proto files |

## API

Package `hipstershop`, service `PaymentService` ([`proto/payment.proto`](proto/payment.proto)); health in [`proto/health.proto`](proto/health.proto).

| Method | Request | Response |
|---|---|---|
| `Charge` | `ChargeRequest{ Money amount, CreditCardInfo credit_card, string idempotency_key }` | `ChargeResponse{ transaction_id, bool idempotency_recorded }` |
| `GetChargeStatus` | `GetChargeStatusRequest{ idempotency_key }` | `ChargeStatusResponse{ state, transaction_id, refund_id, Money amount }` |
| `VoidCharge` | `VoidChargeRequest{ idempotency_key }` | `ChargeStatusResponse` |
| `Refund` | `RefundRequest{ string transaction_id, Money amount }` | `RefundResponse{ refund_id }` |

`CreditCardInfo` = `{ credit_card_number, credit_card_cvv, credit_card_expiration_year, credit_card_expiration_month }`. `idempotency_key`, `idempotency_recorded`, `GetChargeStatus` and `VoidCharge` are additive: no existing field or field number changed, and a request without a key is handled as before.

### Charge

A request with an `idempotency_key` is first checked as described under [Idempotency keys](#idempotency-keys). Card and amount checks, in this order (the first failure wins):

1. A card must be present and the number must pass `simple-card-validator` (Luhn + known brand; spaces and dashes are allowed).
2. Brand must be **Visa or MasterCard**.
3. CVV must be an integer 0-9999 (`credit_card_cvv` is an `int32`, so leading zeros are already lost: `012` arrives as 12, and a missing CVV arrives as 0; the check therefore rejects only values that cannot be a 3-4 digit CVV). The CVV is never logged or echoed in an error. Otherwise it is not verified.
4. Expiry month/year must not be in the past (a card expiring this month passes). "Now" comes from an injected clock (`src/clock.ts`, default: the system clock, read in the server's local time zone; the container runs in UTC), so the month boundary is testable without waiting.
5. `amount` must be present, `units` an integer that is not negative, `nanos` an integer 0-999999999.
6. The documented test cards below then produce their simulated outcome; every other valid card succeeds.

### Test cards

Use any future expiry and any CVV.

| Card number | Brand | Outcome | gRPC status | Message prefix |
|---|---|---|---|---|
| `4111111111111111` | Visa | success | `OK` | — |
| `5555555555554444` | MasterCard | success | `OK` | — |
| `4000000000000002` | Visa | generic decline | `FAILED_PRECONDITION` | `card_declined: ` |
| `4000000000009995` | Visa | insufficient funds | `FAILED_PRECONDITION` | `insufficient_funds: ` |
| `4000000000000119` | Visa | processing error after a **~3 s delay**; retriable | `UNAVAILABLE` | `processing_error: ` |
| `378282246310005` / `371449635398431` | Amex | brand not accepted | `INVALID_ARGUMENT` | `card_not_accepted: ` |

### Error mapping

Every error message is `<reason>: <human text>`; the reason is stable and machine-readable, the text is for people and may change.

| Failure | gRPC status | Reason prefix | Example message |
|---|---|---|---|
| Missing card, Luhn/length failure, unknown brand, expiration month outside 1-12, CVV outside 0-9999 | `INVALID_ARGUMENT` | `invalid_card` | `invalid_card: Credit card info is invalid` (CVV: `invalid_card: Credit card info is invalid: CVV must be 3 or 4 digits`) |
| Brand other than Visa/MasterCard | `INVALID_ARGUMENT` | `card_not_accepted` | `card_not_accepted: Sorry, we cannot process amex credit cards. Only VISA or MasterCard is accepted.` |
| Expired card | `INVALID_ARGUMENT` | `expired_card` | `expired_card: Your credit card (ending 1111) expired on 1/2025` |
| Declined | `FAILED_PRECONDITION` | `card_declined` | `card_declined: Your card (ending 0002) was declined by the issuer` |
| Insufficient funds | `FAILED_PRECONDITION` | `insufficient_funds` | `insufficient_funds: Your card (ending 9995) has insufficient funds` |
| Processor error (retry later) | `UNAVAILABLE` | `processing_error` | `processing_error: The payment processor could not complete the charge; please retry` |
| Charge with a missing, negative or malformed amount (non-integer units, nanos outside 0-999999999) | `INVALID_ARGUMENT` | `invalid_request` | `invalid_request: amount is required` / `amount must not be negative` / `amount.nanos must be an integer between 0 and 999999999` |
| Refund without `transaction_id`, negative or malformed refund amount | `INVALID_ARGUMENT` | `invalid_request` | `invalid_request: transaction_id is required` |
| Same key, different amount | `ALREADY_EXISTS` | `idempotency_key_reused` | `idempotency_key_reused: this idempotency key was used for a charge of a different amount` |
| `Charge` with a key that was voided | `FAILED_PRECONDITION` | `charge_voided` | `charge_voided: this idempotency key was voided; nothing can be charged under it` |
| `Charge` with a key whose charge was refunded | `FAILED_PRECONDITION` | `charge_refunded` | `charge_refunded: the charge of this idempotency key was refunded; use a new key to charge again` |
| `GetChargeStatus` / `VoidCharge` without a database | `FAILED_PRECONDITION` | `charge_records_disabled` | `charge_records_disabled: this payment-service keeps no charge records (DATABASE_URL is not set)` |
| Refund of a recorded charge with another amount | `FAILED_PRECONDITION` | `refund_amount_mismatch` | `refund_amount_mismatch: the refund amount is not the amount that was charged` |
| The records cannot be used (database down or too slow) | `UNAVAILABLE` | `payment_store_unavailable` | `payment_store_unavailable: The payment records are not available; the outcome of this call is unknown` |
| Anything unexpected | `INTERNAL` | `internal_error` | `internal_error: unexpected payment failure` (the real exception text is never returned) |

`checkout-service` on `main` (read 2026-12-04) sends no idempotency key yet and calls neither `GetChargeStatus` nor `VoidCharge`.

### Idempotency keys

- 1-128 characters of `A-Z a-z 0-9 . _ : -`, else `INVALID_ARGUMENT` `invalid_request`. The key is stored and logged: never a session token, personal data or card data.
- With a key and a database, `amount` must also have a `currency_code` of three upper-case letters.
- The service charges **at most once per key**, across concurrent calls, replicas and restarts. A repeat with the same amount (currency, units and nanos) answers `OK` with the original `transaction_id`; nothing new is charged and the card of the repeat is not checked.
- A failed call records nothing: the key stays usable.
- `idempotency_recorded` is `true` only when the charge is stored under the key. It is `false` for a call without a key and on a service without a database, where a repeat charges again.

### GetChargeStatus

Reads what is recorded under a key; changes nothing.

| `state` | What the caller can conclude |
|---|---|
| `CHARGE_STATE_CHARGED` | The money is taken (`transaction_id`, `amount`). It stays so until `Refund` or `VoidCharge` |
| `CHARGE_STATE_REFUNDED` | It was taken and has been refunded (`transaction_id`, `refund_id`, `amount`). Final |
| `CHARGE_STATE_VOIDED` | Nothing was taken and nothing ever will be under this key. Final |
| `CHARGE_STATE_NOT_RECORDED` | Nothing was committed under the key **at the moment of the read**. **Not** "not charged": a `Charge` sent earlier may still be on its way, being checked or being written |

### VoidCharge

Closes a key. Idempotent, and safe to call whether or not a `Charge` was ever received. When it answers `OK`, **no money is held under the key and no `Charge` with this key will ever succeed afterwards**:

| `state` in the answer | Meaning |
|---|---|
| `CHARGE_STATE_VOIDED` | Nothing had been charged; the key is now blocked |
| `CHARGE_STATE_REFUNDED` | There was a charge; it is refunded (now or earlier) |

If a `Charge` with the key is writing at that moment, `VoidCharge` waits for it and refunds it. That `Charge` may still answer `OK`: the later `VoidCharge` wins. An error from `VoidCharge` leaves the outcome unknown; call it again.

### Rules for the caller

Use one key per order (for example the order id) and send the same key and amount on every attempt. Give `GetChargeStatus` and `VoidCharge` a deadline of their own, detached from the request that failed (the service answers within `DB_TIMEOUT_MS`, 2 s by default; a `Charge` takes at most about 5 s).

| Answer of `Charge` | Conclusion | What to do |
|---|---|---|
| `OK`, `idempotency_recorded=true` | Paid; `transaction_id` | Continue |
| `OK`, `idempotency_recorded=false` | Paid, but not recorded | Continue; this service gives no protection against a repeat |
| `INVALID_ARGUMENT` (any reason); `FAILED_PRECONDITION` `card_declined` or `insufficient_funds`; `UNAVAILABLE` `processing_error` | **This call** took nothing | May be retried (only `processing_error` can succeed unchanged). If an earlier attempt with the key ended unclear, call `VoidCharge` before treating the order as unpaid |
| `FAILED_PRECONDITION` `charge_voided` or `charge_refunded` | No money is held; the key is used up | Fail the order; never reuse the key |
| `ALREADY_EXISTS` `idempotency_key_reused` | The key holds another amount: a bug in the caller. The record is unchanged | Do not retry; alert |
| Anything else: `DEADLINE_EXCEEDED`, `CANCELLED`, `UNAVAILABLE` with another or no reason (including `payment_store_unavailable`), `INTERNAL`, `UNKNOWN`, `RESOURCE_EXHAUSTED`, ... | **Unknown** | Call `GetChargeStatus` (below) |

After an unknown outcome:

| `GetChargeStatus` | What to do |
|---|---|
| `CHARGED` | The order is paid: continue with `transaction_id`, or `VoidCharge` to give the money back and fail the order |
| `REFUNDED`, `VOIDED` | No money is held: fail the order |
| `NOT_RECORDED` | Not conclusive. Either retry `Charge` with the same key and amount (safe), or call `VoidCharge` and, once it answered `OK`, fail the order. **Never fail the order on `NOT_RECORDED` alone** |
| an error, or a state the caller does not know | Still unknown: try again later |

- To fail or cancel an order whose charge is unknown, call `VoidCharge` until it answers `OK`. Until then the order is neither paid nor unpaid; keep it for follow-up.
- `UNIMPLEMENTED` (an older payment-service) or `charge_records_disabled`: nothing can be concluded about the key. Do not retry the `Charge`; handle the order as without this feature. Retry a `Charge` only after `GetChargeStatus` has answered `OK`.
- These rules hold only when **all** payment-service replicas run a release with this feature against the same database. Rely on them after that rollout is complete.

### Refund

`refund_id` is a UUID v5 of the trimmed transaction id, so the same transaction id always returns the same refund id and a retry is safe. Blank (or whitespace-only) `transaction_id`, or a negative or malformed `amount`, is `INVALID_ARGUMENT`.

- A transaction **with a record** (charged with a key, on a service with a database) is refunded in full: `amount` may be absent, otherwise it must equal the charged amount, else `FAILED_PRECONDITION` `refund_amount_mismatch`. The record becomes `REFUNDED`.
- A transaction **without a record** (no key, no database, or an unknown id) is accepted unchecked, as before: nothing is looked up that was never stored.
- With `DATABASE_URL` set and the database unusable, every `Refund` fails with `UNAVAILABLE` `payment_store_unavailable`; retry it.

### Card data in logs and traces

No log line, error message or span attribute contains a full card number or the CVV; the most that is logged is the brand and the last four digits (`"card":{"brand":"visa","last4":"1111"}`). The request object is not logged. As defence in depth the pino loggers redact `credit_card`, `credit_card_number` and `credit_card_cvv` (top level and one/two levels deep) to `[REDACTED]`. The gRPC instrumentation records the status message as a span attribute (`grpc.error_message`), which is why error messages carry at most the last four digits; it records no request payload or metadata (no metadata capture is configured). Nothing about a card is stored in the database; the idempotency key is stored and logged. Unexpected exceptions are logged with their type and stack frames but not their message, and error text is scrubbed of card-like numbers. `__tests__/handlers.test.ts` captures the logger and fails if a full number, its first six digits or the CVV appears in the logs of any charge path.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `50051` | gRPC listen port (the Docker `HEALTHCHECK` falls back to 50051 too) |
| `DATABASE_URL` | unset (no charge records) | Postgres connection URL of the `payment` database, `postgres://user:password@host:5432/payment?sslmode=...`; **a secret**. In the cluster `sslmode=verify-full&sslrootcert=/path/to/ca.pem`. Special characters of the password must be percent-encoded. A value that cannot be used (not a `postgres://` URL, unparsable, unreadable certificate file) ends the process with exit code 1 |
| `DB_POOL_MAX` | `5` | Connections per replica (1-50; anything else uses the default). One more is opened briefly at start for the migrations |
| `DB_TIMEOUT_MS` | `2000` | Budget of one database operation, waiting for a connection included (1-30000). A larger value lengthens the slowest call; raise the shutdown drain with it |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | `6000` | On `SIGTERM`/`SIGINT`: how long to wait for in-flight calls before cancelling them (positive integer; anything else uses the default) |
| `NODE_ENV` | `production` (set in image) | |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset (telemetry off) | OTLP/**gRPC** endpoint for **traces, metrics and logs**, an absolute `http(s)://host:port` URL, e.g. `http://alloy.monitoring.svc.cluster.local:4317`. Telemetry is on **only if** it is set to a valid URL; empty or malformed (`alloy:4317`, `http://`) means off, never a crash. The legacy `COLLECTOR_SERVICE_ADDR` and `ENABLE_TRACING` are no longer read |
| `OTEL_LOGS_EXPORTER` | unset (logs pushed when telemetry is on) | `none` (any case) stops the OTLP **log** push; logs stay on stdout, traces, metrics and profiles are unchanged. Set it where a node agent collects stdout, so that no line is sent twice |
| `OTEL_SDK_DISABLED` | unset | `true` (trimmed, any case) forces traces, metrics, logs **and profiling** off even if the endpoints are set |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `grpc` (fixed) | Not read: the service always exports OTLP/gRPC |
| `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` | SDK default | Read by the OpenTelemetry Node SDK itself (not run here) |
| `OTEL_RESOURCE_ATTRIBUTES` | unset | Extra resource attributes, merged by the OpenTelemetry Node SDK (not run here); the five attributes below always come from the service |
| `OTEL_METRIC_EXPORT_INTERVAL` | `15000` | Milliseconds between metric pushes |
| `OTEL_SERVICE_NAME` | `payment-service` | `service.name`; becomes the Prometheus `job` and the Loki `service_name`; keep the default, dashboards depend on it |
| `SERVICE_VERSION` | `dev` | `service.version` resource attribute and the `version` field of every log line and Pyroscope tag |
| `SERVICE_COMMIT` | `unknown` | Commit id, logged once in the `starting` line (the image build does not set it yet) |
| `DEPLOYMENT_ENVIRONMENT` | `local` | `deployment.environment` resource attribute, Pyroscope tag `environment` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warning` (or `warn`) or `error`, any case; anything else means `info` |
| `PYROSCOPE_ADDR` | unset (profiling off) | Absolute `http(s)` URL. Profiles use the Pyroscope SDK push protocol (**not** OTLP). Point it at Alloy (`http://alloy.monitoring.svc.cluster.local:4040`), which forwards to Pyroscope, or directly at Pyroscope. There is no default address: profiling is on **only if** it is set to a valid URL |
| `ENABLE_PROFILING` | unset | `0` or `false` forces profiling off even if `PYROSCOPE_ADDR` is set; `1` alone starts nothing |

Notes:

- The only secret is `DATABASE_URL`. There are no payment provider credentials: the service never talks to a real processor. The URL and the password are never logged; the `starting` line names host, port and database only.
- Without `DATABASE_URL` the service stays fully usable as before: `Charge` and `Refund` work, a keyed `Charge` is **not** recorded (`idempotency_recorded=false`), `GetChargeStatus` and `VoidCharge` answer `FAILED_PRECONDITION` `charge_records_disabled`, and a warning is logged at start. With it set, the service creates or upgrades its schema at start and reports `NOT_SERVING` until that has worked (retrying while the database is not there).
- Telemetry is **pushed**, not scraped: traces, metrics and logs share one OTLP/gRPC endpoint (Alloy); profiles go to Pyroscope (via Alloy). `service.instance.id` is the pod hostname, so replicas stay distinct in Mimir.
- The former Prometheus endpoint (`METRICS_PORT`) no longer exists. Logs keep going to stdout and are additionally exported over OTLP with trace ids, unless `OTEL_LOGS_EXPORTER=none`.
- With nothing set the service starts with telemetry and profiling **off**, makes no outbound connections and logs no connection errors; the `starting` line says what is on (`"telemetry":"off: no OTEL_EXPORTER_OTLP_ENDPOINT","profiling":"off: no PYROSCOPE_ADDR"`). With telemetry off, logs still go to stdout (without trace ids). If an endpoint is set but unreachable the service keeps serving and, on `SIGTERM`, flushes for at most 3 s after the drain, so it exits well within 10 s (tested against a collector port that accepts connections and never answers).
- Resource attributes on every signal: `service.name`, `service.version`, `service.namespace=everly`, `deployment.environment`, `service.instance.id` (the hostname). Pyroscope tags: `service_name`, `version`, `environment`.
- Logs: one JSON object per line on stdout, fields `timestamp` (RFC3339 UTC, milliseconds), `severity` (`debug`, `info`, `warning`, `error`), `message`, `service`, `version`, `trace_id` and `span_id` (only while a span is active, i.e. while a gRPC call is handled), `error` (a string) and, for unexpected errors, `stack` (the stack trace as a string in the same object). Uncaught exceptions and unhandled rejections are one JSON line too, then exit code 1; warnings of the Node process are JSON lines as well. Output that Node itself writes when it runs out of memory is plain text and is not covered.

## Container image

Multi-stage [`Dockerfile`](Dockerfile):

| Stage | Base | What happens |
|---|---|---|
| builder | `node:22.22.2-alpine3.23` | `npm ci --ignore-scripts`, `npm run build` (tsc → `dist/`), `npm prune --omit=dev` |
| runtime | `node:22.22.2-alpine3.23` | copies `node_modules`, `dist/`, `proto/`; runs as non-root |

- **Entrypoint:** `node dist/server.js` (working dir `/app`).
- **User:** numeric `USER 10001:10001` (`appuser`/`appgroup`, created with these fixed ids; `id` in the container prints `uid=10001(appuser) gid=10001(appgroup)`). Build args `SERVICE_VERSION` (default `dev`) and `SERVICE_COMMIT` (default `unknown`) set the OCI labels `version`/`revision` (plus `source`, `licenses=Apache-2.0`) and the ENV of the same names.
- **EXPOSE:** `50051` only.
- **Docker `HEALTHCHECK`:** `grpc-js` client to `localhost:$PORT`. It uses `process.env.PORT || 50051`, the same default as the server (`healthy` on the image built on 2026-12-04). Kubernetes ignores it.
- **Image size:** content size 73.1 MB (331 MB unpacked on disk), measured 2026-12-04.

## Kubernetes deployment notes

**Workload:** `Deployment` without local state; the charge records are in Postgres, so replicas are interchangeable.

**Ports to declare**

| Name | Port | Protocol | Expose via Service? |
|---|---|---|---|
| `grpc` | `50051` | TCP (HTTP/2) | Yes — `checkout-service` dials `payment-service:50051` |

**Service DNS name expected by callers:** `payment-service` (`checkout-service`: `PAYMENT_SERVICE_ADDR=payment-service:50051`). Note the same port number (`50051`) is also used by `shipping-service` — they are different Services, so no clash.

**Probes**

```yaml
readinessProbe:
  grpc: { port: 50051 }
  initialDelaySeconds: 3
  periodSeconds: 5
livenessProbe:
  grpc: { port: 50051 }
  periodSeconds: 10
  failureThreshold: 3
```

(The Node health handler implements `Check` only; `grpc:` probes only call `Check`.) With `DATABASE_URL` set, `Check` answers `NOT_SERVING` until the schema is ready. A liveness probe on the same check would restart a pod that waits longer than its failure threshold for the database; a `startupProbe` (for example `grpc` on 50051, `periodSeconds: 5`, `failureThreshold: 60`) avoids that.

**Graceful shutdown:** on `SIGTERM` (or `SIGINT`) the health service switches to `NOT_SERVING`, the server stops accepting calls and waits for in-flight RPCs (a `Charge` in progress is answered, not cut off) for at most `SHUTDOWN_DRAIN_TIMEOUT_MS` (default 6000; calls still running after that are cancelled), then the database pool is closed (at most 0.5 s), OpenTelemetry/Pyroscope are flushed (at most 3 s) and the process exits with code 0. Worst case 9.5 s with the defaults, after the `preStop` sleep: set `terminationGracePeriodSeconds` to at least 17 with `preStopSleepSeconds: 5` (20 recommended). The old value 5 cuts a slow charge. A second signal is not intercepted and kills the process at once.

**Security context**

```yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  runAsGroup: 10001
  allowPrivilegeEscalation: false
  capabilities: { drop: ["ALL"] }
  readOnlyRootFilesystem: true   # verified (no /tmp needed)
```

**Resources** — requests sized from measured idle usage in the test stack (see the chart's `values.yaml` for limits):

```yaml
resources:
  requests: { cpu: 100m, memory: 64Mi }
  limits:   { cpu: "500m", memory: 192Mi }
```

**Config / secrets:** `DATABASE_URL` from a secret, with `sslmode=verify-full` and the CA file of the database mounted read-only at the path the URL names (`sslrootcert=`). The `payment` database and its user are created outside the service; the user needs to own the schema it migrates. Connections: `DB_POOL_MAX` (5) per replica plus one while a replica starts. `OTEL_LOGS_EXPORTER=none` where a node agent collects stdout.

**Network policy:** only `checkout-service` should be allowed to reach port `50051`; this service handles card data. Egress to Postgres (`5432`) is needed besides DNS and monitoring.

**Telemetry:** pushed, not scraped — OTLP/gRPC to Alloy (`global.monitoring.otlpEndpoint`), profiles to Alloy `:4040`. Metrics carry `job="payment-service"` and `instance=<pod>`; no scrape annotations or `ServiceMonitor` are needed.

**Helm chart:** [`platform-demo-helm/payment-service`](https://github.com/platform-boutique/platform-demo-helm/tree/main/payment-service) (built on the shared `platform-common` library chart). It ships with HA defaults — 2 replicas,
HPA, PodDisruptionBudget, topology spread, NetworkPolicy, restricted pod security context, probes and the full env contract (see Configuration) —
and was verified in the earlier local phase on a 3-node kind cluster (since deleted) under the `restricted` Pod Security Standard; it has not been verified on EKS yet.

**Deployment and admission policies:** Argo CD deploys the chart from `platform-demo-helm` (`envs/<env>/values/payment-service.yaml` pins the image digest; promotion is a pull request). In the cluster Kyverno enforces, for this service: pods named `app.kubernetes.io/name: payment-service` that run under the ServiceAccount of the same name (Cilium derives the network identity from that label), an image from this repository pinned by digest and signed by our release pipeline, a read-only root filesystem, resource requests and a memory limit, readiness and liveness probes and no API token. The Helm CI evaluates the rendered chart against these policies before merge; see [`platform-demo-helm/policies`](https://github.com/platform-boutique/platform-demo-helm/tree/main/policies).

## Observability

| Signal | Implementation | Destination |
|---|---|---|
| **Traces** | OpenTelemetry `NodeSDK` + `GrpcInstrumentation`, OTLP/gRPC exporter (`BatchSpanProcessor`) | Alloy `:4317` → Tempo |
| **Metrics** | Hand-rolled RPC instruments (`GrpcInstrumentation` emits traces only) + Node runtime gauges, `PeriodicExportingMetricReader` over OTLP/gRPC every 15 s (replaces the Prometheus exporter) | Alloy → Mimir |
| **Logs** | `pino` JSON to stdout in the shared shape (`timestamp`, `severity`, `message`, `service`, `version`, `trace_id`, `span_id`, `error`; `trace_id`/`span_id` come from the active span via a pino `mixin`) **and** `@opentelemetry/instrumentation-pino` forwarding records over OTLP/gRPC (log correlation of that instrumentation is off, so there is no duplicate field; `OTEL_LOGS_EXPORTER=none` turns this push off) | stdout → Alloy → Loki; OTLP → Alloy → Loki |
| **Profiles** | `@pyroscope/nodejs`, only with `PYROSCOPE_ADDR`; tags `service_name`, `version`, `environment` | Alloy `:4040` → Pyroscope |

Metric names: `rpc_server_duration_seconds_{bucket,count,sum}` (buckets 1 ms … 10 s; the unit `s` yields the `_seconds` suffix), `rpc_server_requests_total`, `rpc_server_active_requests` (labels `rpc_system`, `rpc_service`, `rpc_method`, `rpc_grpc_status_code`), plus `nodejs_*` runtime gauges (heap, RSS, CPU, event-loop lag, active handles), `build_info{service,version,commit}` (always 1) and `payment_charges_total{outcome}` (one increment per finished Charge: `success`, `replayed` (a repeat of a recorded key; nothing new charged) or the failure reason, i.e. `invalid_card`, `card_not_accepted`, `expired_card`, `card_declined`, `insufficient_funds`, `processing_error`, `invalid_request`, `idempotency_key_reused`, `charge_voided`, `charge_refunded`, `payment_store_unavailable`, `internal_error`; no card data in labels). With a database there are also `db_pool_connections{state="acquired"|"idle"}`, `db_pool_connections_max` and `db_pool_pending_acquires`. The event-loop lag is sampled with Node's `monitorEventLoopDelay` histogram — the earlier self-rescheduling `setTimeout(0)` probe kept an idle pod at ~25 % CPU, which would have kept an HPA scaling out.

Every series carries `job="payment-service"` (from `service.name`) and `instance=<pod name>` (`service.instance.id`), which is what the Grafana dashboards select on. Logs land in Loki with `service_name="payment-service"` and trace/span ids, so a log line links to its trace.

Metrics are pushed over OTLP (RED series above); this service has no Prometheus `/metrics` endpoint and none is planned (OBS-20 allows OTLP push for non-Go services). `service.version` comes from `SERVICE_VERSION` (default `dev`) and is logged once, with the commit, in the `starting` line.

## Running locally

Requirements: Node.js 22 (`.nvmrc`), Docker, [`grpcurl`](https://github.com/fullstorydev/grpcurl).

```bash
npm ci
npm run build && npm start
npm run dev                         # ts-node, no build step
npm test                            # jest unit tests
npm run test:integration            # against a real Postgres (starts its own container; or set TEST_DATABASE_URL)
npm run lint && npm run typecheck

docker build -t payment-service .
docker run --rm -p 50051:50051 -e PORT=50051 payment-service

# with charge records (idempotency keys, status, void)
docker run -d --name payment-db -p 127.0.0.1:5432:5432 -e POSTGRES_USER=payment -e POSTGRES_PASSWORD=payment -e POSTGRES_DB=payment postgres:17-alpine
DATABASE_URL='postgres://payment:payment@localhost:5432/payment?sslmode=disable' npm start
```

### Manual gRPC testing (reflection is on; `-proto` also works)

```bash
grpcurl -plaintext -proto proto/payment.proto -d '{
  "amount": {"currency_code": "USD", "units": 50, "nanos": 0},
  "credit_card": {"credit_card_number": "4111111111111111", "credit_card_cvv": 123,
                  "credit_card_expiration_year": 2030, "credit_card_expiration_month": 12}
}' localhost:50051 hipstershop.PaymentService/Charge

# a declined card: FAILED_PRECONDITION "card_declined: ..."
grpcurl -plaintext -proto proto/payment.proto -d '{
  "amount": {"currency_code": "USD", "units": 50},
  "credit_card": {"credit_card_number": "4000000000000002", "credit_card_cvv": 123,
                  "credit_card_expiration_year": 2030, "credit_card_expiration_month": 12}
}' localhost:50051 hipstershop.PaymentService/Charge

# with a key: repeating the call answers the same transaction_id and charges nothing new
grpcurl -plaintext -d '{
  "amount": {"currency_code": "USD", "units": 50}, "idempotency_key": "order-1",
  "credit_card": {"credit_card_number": "4111111111111111", "credit_card_cvv": 123,
                  "credit_card_expiration_year": 2030, "credit_card_expiration_month": 12}
}' localhost:50051 hipstershop.PaymentService/Charge
grpcurl -plaintext -d '{"idempotency_key": "order-1"}' localhost:50051 hipstershop.PaymentService/GetChargeStatus
grpcurl -plaintext -d '{"idempotency_key": "order-1"}' localhost:50051 hipstershop.PaymentService/VoidCharge

# same transaction id -> same refund id
grpcurl -plaintext -proto proto/payment.proto -d '{"transaction_id": "abc"}' \
  localhost:50051 hipstershop.PaymentService/Refund

grpcurl -plaintext -proto proto/health.proto localhost:50051 grpc.health.v1.Health/Check
```

## Develop

Requirements: Node.js 22 (`.nvmrc`; the table below was produced on 2026-12-04 on the host's Node 24.14.0 after `npm ci --ignore-scripts` and again in the CI image `node:22.22.2-alpine3.23`), Docker for the image, Python 3.12 for the docs check. The commands below are the ones the shared pipeline (`platform-demo-workflows`, `service-ci-node`) runs, so a failure can be reproduced without pushing. `Running locally` above has the run commands.

| Step | Command | Result on 2026-12-04 |
|---|---|---|
| Format | `npm run format:check` | run on Node 24.14.0 (host) and on Node 22.22.2 (`node:22.22.2-alpine3.23` container, full `npm ci`): all matched files use Prettier code style |
| Typecheck | `npm run typecheck` | run on both, passed |
| Lint | `npm run lint` | run on both, 0 errors, 4 warnings (`no-explicit-any`) |
| Build | `npm run build` | run on both, passed |
| Unit tests | `npm run test:ci` | run on both: 284 passed, 25 skipped (the Postgres tests), 15 of 17 suites |
| Integration tests (real Postgres) | `npm run test:integration` (needs Docker: starts its own `postgres:17-alpine`, or set `TEST_DATABASE_URL`) | run on the host: 25 passed in 2 suites (migrations with concurrent replicas, concurrent duplicates, void against charge, restart, silent database). With the unit tests (`PG_INTEGRATION=1 npx jest --runInBand --coverage`): 309 passed, coverage 95.6 % statements, 87.1 % branches. Run by the pipeline since the caller sets `integration-command` (P1-16, first run on the release pull request) |
| Dependency audit | `npm audit --audit-level=high --omit=dev` (CI) | run on both: found 0 vulnerabilities. The full `npm audit` (with dev dependencies) lists the accepted dev-only findings in `limitations.md` |
| SAST | `semgrep scan --config p/typescript --config p/nodejs --config p/secrets --error --metrics=off` (semgrep 1.180.0, as CI) | run, 111 rules on 81 files: 0 findings |
| Proto contract | `buf breaking` against `main` (buf 1.75.0, `FILE` rules, as CI) | passed (additive only). `buf lint` reports the same two `PACKAGE_DIRECTORY` findings as on `main` (two packages in `proto/`; report only in CI) |
| Image | `docker build --platform linux/amd64 -t platform-demo/payment-service:local .` | run, passed; both `FROM` lines carry `@sha256:`; content size 73.1 MB (331 MB unpacked disk usage), user `10001:10001` |
| Image scan | `trivy image --severity CRITICAL,HIGH --exit-code 1 platform-demo/payment-service:local` (Trivy 0.76.1) | run, exit 0: 0 findings |
| Replicas and restarts | the real image: 3 containers (read-only root filesystem) and one Postgres | run: started before the database (`NOT_SERVING`, then `SERVING`, one migration); 900 concurrent calls on 60 keys gave one transaction and one row per key; 30 keys with two amounts: one amount won; 150 `VoidCharge`/`Charge` races left no money held; a client deadline during a held-up write answered `NOT_RECORDED` and later `CHARGED`; restart of all replicas and of the database kept the records; `SIGKILL` during a write ended in exactly one charge; `docker stop` with a held-up keyed `Charge`, and with the slowest charge (4.6 s), answered the call and exited 0; every log line JSON; `OTEL_LOGS_EXPORTER=none` against a recording collector: traces and metrics only |
| TLS to Postgres | the image against a TLS-only Postgres (secure overlay of the local stack, `local/secure/verify.sh`) | run: `SECURE VERIFY PASSED` (61 checks, all data services); payment-service migrates with `sslmode=verify-full`, non-TLS is refused, and with another CA it does not get ready (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`) |
| Whole shop | `local/up.sh` + `local/smoke.sh` on the default stack (with a `payment-db`) | run: `SMOKE PASSED` (89 PASS); payment-service logged 12 info and 2 warning lines, all JSON, no error; keyed `Charge`, repeat, `GetChargeStatus`, `VoidCharge` and the refused repeat behaved as in [API](docs/api.md). checkout sends no key yet. `verify-signals.py` (observability stack) was not run |
| Secret scan | `gitleaks git --redact` (gitleaks of the pre-commit cache, full history) | run: no leaks found |
| Docs | `mkdocs build --strict` and the link check `python3 -I tools/check-md-links.py .` from `platform-demo-workflows` (relative links in `README.md` and `docs/`) | run, both passed |

Not run: anything against a cluster or RDS, OTLP export to a real collector backend, the new pipeline job itself (first run on the release pull request).

## Project structure

```
├── src/
│   ├── server.ts        # gRPC bootstrap, wires handlers.ts and the shutdown
│   ├── lifecycle.ts     # health state, graceful shutdown (drain, NOT_SERVING, flush, exit)
│   ├── handlers.ts      # gRPC handlers, safe logging, status mapping
│   ├── payments.ts      # idempotency keys, charge status, void, refund against the records
│   ├── idempotency-key.ts / charge-store.ts # key format; the records and their SQL
│   ├── database.ts / database-config.ts     # bounded pg pool, DATABASE_URL
│   ├── migrations.ts / schema-wait.ts       # versioned migrations, waiting for the database at start
│   ├── redaction.ts     # scrubbing of error text and stacks
│   ├── charge.ts        # card validation, test-card outcomes, fake charge, card masking
│   ├── clock.ts         # Clock (now, sleep) and the system clock; injected into charge() (CODE-07)
│   ├── refund.ts        # simulated, idempotent refund
│   ├── errors.ts        # PaymentError classes, reason prefixes, toGrpcError
│   ├── logger.ts        # pino factory: shared log shape, trace ids, card-field redaction
│   ├── fatal.ts         # uncaught exceptions / rejections as one JSON line, exit 1
│   ├── telemetry.ts     # OTel SDK, RPC metrics, runtime gauges, Pyroscope, telemetry flush
│   ├── telemetry-config.ts # on/off contract from the environment (pure, tested)
│   ├── metrics.ts       # build_info gauge, payment_charges_total{outcome}
│   ├── reflection.ts    # gRPC server reflection (v1, v1alpha)
│   └── types/simple-card-validator.d.ts
├── __tests__/           # jest: charge, refund, idempotency, status and void, handlers (in-process gRPC server, log capture), telemetry, log shape, real server process; __tests__/integration = real Postgres
├── proto/               # payment.proto, health.proto (loaded at runtime by @grpc/proto-loader; no codegen)
├── package.json / package-lock.json / tsconfig.json
├── Dockerfile
├── .dockerignore / .nvmrc / .eslintrc.cjs / .prettierrc / .trivyignore
└── docs/                # TechDocs pages (mkdocs.yml in the root), docs/adr/ = decisions
```

## Known limitations

- Simulation only: no provider integration. With a real provider the records would need a pending state ([ADR 2](docs/adr/0002-charge-records-and-idempotency-keys.md)).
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
