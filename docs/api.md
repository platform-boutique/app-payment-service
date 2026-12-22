# API

Package `hipstershop`, service `PaymentService` ([`proto/payment.proto`](https://github.com/platform-boutique/app-payment-service/blob/main/proto/payment.proto)); health in [`proto/health.proto`](https://github.com/platform-boutique/app-payment-service/blob/main/proto/health.proto).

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

## Idempotency keys

- 1-128 characters of `A-Z a-z 0-9 . _ : -`, else `INVALID_ARGUMENT` `invalid_request`. The key is stored and logged: never a session token, personal data or card data.
- With a key and a database, `amount` must also have a `currency_code` of three upper-case letters.
- The service charges **at most once per key**, across concurrent calls, replicas and restarts. A repeat with the same amount (currency, units and nanos) answers `OK` with the original `transaction_id`; nothing new is charged and the card of the repeat is not checked.
- A failed call records nothing: the key stays usable.
- `idempotency_recorded` is `true` only when the charge is stored under the key. It is `false` for a call without a key and on a service without a database, where a repeat charges again.

## GetChargeStatus

Reads what is recorded under a key; changes nothing.

| `state` | What the caller can conclude |
|---|---|
| `CHARGE_STATE_CHARGED` | The money is taken (`transaction_id`, `amount`). It stays so until `Refund` or `VoidCharge` |
| `CHARGE_STATE_REFUNDED` | It was taken and has been refunded (`transaction_id`, `refund_id`, `amount`). Final |
| `CHARGE_STATE_VOIDED` | Nothing was taken and nothing ever will be under this key. Final |
| `CHARGE_STATE_NOT_RECORDED` | Nothing was committed under the key **at the moment of the read**. **Not** "not charged": a `Charge` sent earlier may still be on its way, being checked or being written |

## VoidCharge

Closes a key. Idempotent, and safe to call whether or not a `Charge` was ever received. When it answers `OK`, **no money is held under the key and no `Charge` with this key will ever succeed afterwards**:

| `state` in the answer | Meaning |
|---|---|
| `CHARGE_STATE_VOIDED` | Nothing had been charged; the key is now blocked |
| `CHARGE_STATE_REFUNDED` | There was a charge; it is refunded (now or earlier) |

If a `Charge` with the key is writing at that moment, `VoidCharge` waits for it and refunds it. That `Charge` may still answer `OK`: the later `VoidCharge` wins. An error from `VoidCharge` leaves the outcome unknown; call it again.

## Rules for the caller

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

## Refund

`refund_id` is a UUID v5 of the trimmed transaction id, so the same transaction id always returns the same refund id and a retry is safe. Blank (or whitespace-only) `transaction_id`, or a negative or malformed `amount`, is `INVALID_ARGUMENT`.

- A transaction **with a record** (charged with a key, on a service with a database) is refunded in full: `amount` may be absent, otherwise it must equal the charged amount, else `FAILED_PRECONDITION` `refund_amount_mismatch`. The record becomes `REFUNDED`.
- A transaction **without a record** (no key, no database, or an unknown id) is accepted unchecked, as before: nothing is looked up that was never stored.
- With `DATABASE_URL` set and the database unusable, every `Refund` fails with `UNAVAILABLE` `payment_store_unavailable`; retry it.

### Card data in logs and traces

No log line, error message or span attribute contains a full card number or the CVV; the most that is logged is the brand and the last four digits (`"card":{"brand":"visa","last4":"1111"}`). The request object is not logged. As defence in depth the pino loggers redact `credit_card`, `credit_card_number` and `credit_card_cvv` (top level and one/two levels deep) to `[REDACTED]`. The gRPC instrumentation records the status message as a span attribute (`grpc.error_message`), which is why error messages carry at most the last four digits; it records no request payload or metadata (no metadata capture is configured). Nothing about a card is stored in the database; the idempotency key is stored and logged. Unexpected exceptions are logged with their type and stack frames but not their message, and error text is scrubbed of card-like numbers. `__tests__/handlers.test.ts` captures the logger and fails if a full number, its first six digits or the CVV appears in the logs of any charge path.
