# Develop & test

## Checks and commands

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
| Whole shop | `local/up.sh` + `local/smoke.sh` on the default stack (with a `payment-db`) | run: `SMOKE PASSED` (89 PASS); payment-service logged 12 info and 2 warning lines, all JSON, no error; keyed `Charge`, repeat, `GetChargeStatus`, `VoidCharge` and the refused repeat behaved as in [API](api.md). checkout sends no key yet. `verify-signals.py` (observability stack) was not run |
| Secret scan | `gitleaks git --redact` (gitleaks of the pre-commit cache, full history) | run: no leaks found |
| Docs | `mkdocs build --strict` and the link check `python3 -I tools/check-md-links.py .` from `platform-demo-workflows` (relative links in `README.md` and `docs/`) | run, both passed |

Not run: anything against a cluster or RDS, OTLP export to a real collector backend, the new pipeline job itself (first run on the release pull request).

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
