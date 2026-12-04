import * as grpc from '@grpc/grpc-js';
import { maskCard, type ChargeDeps, type ChargeRequest, type ChargeResponse } from './charge';
import type { ChargeStore } from './charge-store';
import { isValidIdempotencyKey } from './idempotency-key';
import {
  chargeStatus,
  processCharge,
  processRefund,
  voidCharge,
  type ChargeStatusResponse,
  type KeyRequest,
} from './payments';
import type { RefundRequest, RefundResponse } from './refund';
import { PaymentError, PaymentStoreUnavailable, toGrpcError } from './errors';
import type { Logger } from './logger';
import type { PaymentOutcome } from './metrics';

/** Starts an RPC measurement; the returned function records the final status code. */
export type StartRpcMetrics = (method: string) => (code: number) => void;

export interface HandlerDeps {
  logger: Logger;
  startRpcMetrics: StartRpcMetrics;
  chargeDeps?: ChargeDeps;
  /** The charge records; null or absent without a database. */
  records?: ChargeStore | null;
  /** Counts a finished Charge call by outcome; defaults to a no-op. */
  recordPaymentOutcome?: (outcome: PaymentOutcome) => void;
}

/**
 * gRPC handlers for PaymentService. Logging rule: never log the request
 * object, the card number or the CVV; card data is logged only as brand and
 * last four digits (maskCard).
 */
export function makeHandlers({
  logger,
  startRpcMetrics,
  chargeDeps,
  records = null,
  recordPaymentOutcome = () => undefined,
}: HandlerDeps) {
  function chargeHandler(
    call: grpc.ServerUnaryCall<ChargeRequest, ChargeResponse>,
    callback: grpc.sendUnaryData<ChargeResponse>,
  ): void {
    const endMetrics = startRpcMetrics('Charge');
    const req = call.request;
    const card = maskCard(req.credit_card?.credit_card_number);
    const amount = req.amount
      ? { currency: req.amount.currency_code, units: req.amount.units, nanos: req.amount.nanos }
      : undefined;
    // A key that does not pass the check is not written to the log.
    const key = req.idempotency_key && isValidIdempotencyKey(req.idempotency_key);
    const keyField = key ? { idempotency_key: req.idempotency_key } : {};
    logger.info({ card, amount, ...keyField }, 'PaymentService#Charge invoked');

    processCharge(req, records, { logger, ...chargeDeps }).then(
      ({ response, replayed }) => {
        if (replayed) {
          logger.info(
            { ...keyField, transaction_id: response.transaction_id },
            'Charge replayed, nothing new was charged',
          );
        }
        endMetrics(grpc.status.OK);
        recordPaymentOutcome(replayed ? 'replayed' : 'success');
        callback(null, response);
      },
      (err: unknown) => {
        const { code, message } = toGrpcError(err);
        recordPaymentOutcome(err instanceof PaymentError ? err.reason : 'internal_error');
        if (err instanceof PaymentStoreUnavailable) {
          logger.error(
            { card, ...keyField, reason: err.reason, grpc_code: code, error: err.detail },
            'Charge failed',
          );
        } else if (err instanceof PaymentError) {
          logger.warn(
            { card, ...keyField, reason: err.reason, grpc_code: code, error: err.reason },
            'Charge failed',
          );
        } else {
          const errorName = err instanceof Error ? err.name : typeof err;
          logger.error(
            {
              card,
              ...keyField,
              grpc_code: code,
              error_name: errorName,
              error: errorName,
            },
            'Charge failed unexpectedly',
          );
        }
        endMetrics(code);
        callback({ code, message });
      },
    );
  }

  function refundHandler(
    call: grpc.ServerUnaryCall<RefundRequest, RefundResponse>,
    callback: grpc.sendUnaryData<RefundResponse>,
  ): void {
    const endMetrics = startRpcMetrics('Refund');
    const { transaction_id: transactionId } = call.request;
    processRefund(call.request, records).then(
      ({ response, idempotencyKey }) => {
        logger.info(
          {
            transaction_id: transactionId,
            refund_id: response.refund_id,
            ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
          },
          'Refund processed',
        );
        endMetrics(grpc.status.OK);
        callback(null, response);
      },
      (err: unknown) => {
        const { code, message } = toGrpcError(err);
        const fields = {
          transaction_id: transactionId,
          reason: err instanceof PaymentError ? err.reason : 'internal_error',
          grpc_code: code,
        };
        if (err instanceof PaymentStoreUnavailable) {
          logger.error({ ...fields, error: err.detail }, 'Refund failed');
        } else {
          logger.warn(fields, 'Refund failed');
        }
        endMetrics(code);
        callback({ code, message });
      },
    );
  }

  /** GetChargeStatus and VoidCharge: both take a key and answer what is recorded under it. */
  function keyHandler(
    method: 'GetChargeStatus' | 'VoidCharge',
    operation: (request: KeyRequest, records: ChargeStore | null) => Promise<ChargeStatusResponse>,
    done: string,
  ) {
    return (
      call: grpc.ServerUnaryCall<KeyRequest, ChargeStatusResponse>,
      callback: grpc.sendUnaryData<ChargeStatusResponse>,
    ): void => {
      const endMetrics = startRpcMetrics(method);
      const raw = call.request.idempotency_key;
      const keyField = raw && isValidIdempotencyKey(raw) ? { idempotency_key: raw } : {};
      operation(call.request, records).then(
        (response) => {
          logger.info(
            {
              ...keyField,
              state: response.state,
              transaction_id: response.transaction_id,
              refund_id: response.refund_id,
            },
            done,
          );
          endMetrics(grpc.status.OK);
          callback(null, response);
        },
        (err: unknown) => {
          const { code, message } = toGrpcError(err);
          const fields = {
            ...keyField,
            reason: err instanceof PaymentError ? err.reason : 'internal_error',
            grpc_code: code,
          };
          if (err instanceof PaymentStoreUnavailable) {
            logger.error({ ...fields, error: err.detail }, `${method} failed`);
          } else if (err instanceof PaymentError) {
            logger.warn(fields, `${method} failed`);
          } else {
            logger.error(
              { ...fields, error: err instanceof Error ? err.name : typeof err },
              `${method} failed unexpectedly`,
            );
          }
          endMetrics(code);
          callback({ code, message });
        },
      );
    };
  }

  return {
    charge: chargeHandler,
    refund: refundHandler,
    getChargeStatus: keyHandler('GetChargeStatus', chargeStatus, 'Charge status answered'),
    voidCharge: keyHandler('VoidCharge', voidCharge, 'Charge voided'),
  };
}
