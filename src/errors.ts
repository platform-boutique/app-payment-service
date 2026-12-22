import { status } from '@grpc/grpc-js';

/**
 * Machine-readable failure reasons. They are the prefix of the gRPC status
 * message (`<reason>: <human text>`), so callers can branch on them without
 * parsing prose. The values are stable: do not rename them.
 */
export type PaymentReason =
  | 'invalid_card'
  | 'card_not_accepted'
  | 'expired_card'
  | 'card_declined'
  | 'insufficient_funds'
  | 'processing_error'
  | 'invalid_request'
  | 'idempotency_key_reused'
  | 'charge_voided'
  | 'charge_refunded'
  | 'charge_records_disabled'
  | 'refund_amount_mismatch'
  | 'payment_store_unavailable'
  | 'internal_error';

/** A known payment failure with its gRPC status code and reason. */
export class PaymentError extends Error {
  readonly grpcCode: status;
  readonly reason: PaymentReason;
  constructor(grpcCode: status, reason: PaymentReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = 'PaymentError';
    this.grpcCode = grpcCode;
    this.reason = reason;
  }
}

export class InvalidCreditCard extends PaymentError {
  constructor(detail?: string) {
    super(
      status.INVALID_ARGUMENT,
      'invalid_card',
      detail ? `Credit card info is invalid: ${detail}` : 'Credit card info is invalid',
    );
  }
}

export class UnacceptedCreditCard extends PaymentError {
  constructor(cardType: string) {
    super(
      status.INVALID_ARGUMENT,
      'card_not_accepted',
      `Sorry, we cannot process ${cardType} credit cards. Only VISA or MasterCard is accepted.`,
    );
  }
}

export class ExpiredCreditCard extends PaymentError {
  constructor(lastFour: string, month: number, year: number) {
    super(
      status.INVALID_ARGUMENT,
      'expired_card',
      `Your credit card (ending ${lastFour}) expired on ${month}/${year}`,
    );
  }
}

export class CardDeclined extends PaymentError {
  constructor(lastFour: string) {
    super(
      status.FAILED_PRECONDITION,
      'card_declined',
      `Your card (ending ${lastFour}) was declined by the issuer`,
    );
  }
}

export class InsufficientFunds extends PaymentError {
  constructor(lastFour: string) {
    super(
      status.FAILED_PRECONDITION,
      'insufficient_funds',
      `Your card (ending ${lastFour}) has insufficient funds`,
    );
  }
}

/** Simulated processor outage: retriable. */
export class ProcessingError extends PaymentError {
  constructor() {
    super(
      status.UNAVAILABLE,
      'processing_error',
      'The payment processor could not complete the charge; please retry',
    );
  }
}

export class InvalidRequest extends PaymentError {
  constructor(detail: string) {
    super(status.INVALID_ARGUMENT, 'invalid_request', detail);
  }
}

export class IdempotencyKeyReused extends PaymentError {
  constructor() {
    super(
      status.ALREADY_EXISTS,
      'idempotency_key_reused',
      'this idempotency key was used for a charge of a different amount',
    );
  }
}

export class ChargeVoided extends PaymentError {
  constructor() {
    super(
      status.FAILED_PRECONDITION,
      'charge_voided',
      'this idempotency key was voided; nothing can be charged under it',
    );
  }
}

export class ChargeRefunded extends PaymentError {
  constructor() {
    super(
      status.FAILED_PRECONDITION,
      'charge_refunded',
      'the charge of this idempotency key was refunded; use a new key to charge again',
    );
  }
}

/** GetChargeStatus and VoidCharge on a service without a database: nothing can be concluded about any key. */
export class ChargeRecordsDisabled extends PaymentError {
  constructor() {
    super(
      status.FAILED_PRECONDITION,
      'charge_records_disabled',
      'this payment-service keeps no charge records (DATABASE_URL is not set)',
    );
  }
}

/** A recorded charge is refunded in full or not at all. */
export class RefundAmountMismatch extends PaymentError {
  constructor() {
    super(
      status.FAILED_PRECONDITION,
      'refund_amount_mismatch',
      'the refund amount is not the amount that was charged',
    );
  }
}

/** The records cannot be used. Whether anything was written is unknown to the caller. */
export class PaymentStoreUnavailable extends PaymentError {
  constructor(
    /** For the log only, never sent to the caller. */
    readonly detail: string,
  ) {
    super(
      status.UNAVAILABLE,
      'payment_store_unavailable',
      'The payment records are not available; the outcome of this call is unknown',
    );
  }
}

/**
 * Maps any thrown value to a gRPC error. Known PaymentErrors keep their code
 * and message; anything else becomes INTERNAL with a generic message, so an
 * unexpected exception text never reaches the caller (or the span attributes).
 */
export function toGrpcError(err: unknown): { code: status; message: string } {
  if (err instanceof PaymentError) {
    return { code: err.grpcCode, message: err.message };
  }
  return { code: status.INTERNAL, message: 'internal_error: unexpected payment failure' };
}
