/**
 * Charges with an idempotency key (see docs/api.md, "Idempotency"). A charge without a key never touches the records
 * and behaves as it always has.
 */
import { v4 as uuidv4 } from 'uuid';
import type { ChargeRecord, ChargeStore, RecordedAmount } from './charge-store';
import {
  authorize,
  charge,
  logProcessed,
  type ChargeDeps,
  type ChargeRequest,
  type ChargeResponse,
} from './charge';
import { StoreUnavailable } from './database';
import {
  ChargeRecordsDisabled,
  ChargeRefunded,
  ChargeVoided,
  IdempotencyKeyReused,
  InvalidRequest,
  PaymentStoreUnavailable,
} from './errors';
import { assertValidIdempotencyKey } from './idempotency-key';
import { assertValidMoney, type Money } from './money';
import { refundIdOf } from './refund';

export interface ChargeResult {
  response: ChargeResponse;
  /** true: the key had been charged before, nothing new happened. */
  replayed: boolean;
}

const INT64_MAX = 9223372036854775807n;
const CURRENCY = /^[A-Z]{3}$/;

/** The amount of a keyed charge, in the one form in which it is stored and compared. */
export function recordableAmount(amount: Money | null | undefined, what: string): RecordedAmount {
  if (!amount) throw new InvalidRequest(`${what} is required`);
  assertValidMoney(amount, what);
  if (!CURRENCY.test(amount.currency_code ?? '')) {
    throw new InvalidRequest(`${what}.currency_code must be three upper-case letters`);
  }
  const units = BigInt(amount.units ?? 0);
  if (units > INT64_MAX) throw new InvalidRequest(`${what}.units must be an integer`);
  return { currency_code: amount.currency_code, units: units.toString(), nanos: amount.nanos ?? 0 };
}

export const sameAmount = (a: RecordedAmount, b: RecordedAmount): boolean =>
  a.currency_code === b.currency_code && a.units === b.units && a.nanos === b.nanos;

/** Runs a store operation; its failure becomes the retriable payment_store_unavailable. */
export async function fromStore<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (err) {
    if (err instanceof StoreUnavailable) throw new PaymentStoreUnavailable(err.message);
    throw err;
  }
}

/** What a Charge for a key that already has a record answers: the original transaction, or a refusal. */
function replay(record: ChargeRecord, amount: RecordedAmount): ChargeResult {
  if (record.state === 'voided') throw new ChargeVoided();
  if (!record.amount || !sameAmount(record.amount, amount)) throw new IdempotencyKeyReused();
  if (record.state === 'refunded') throw new ChargeRefunded();
  return {
    response: { transaction_id: record.transactionId as string, idempotency_recorded: true },
    replayed: true,
  };
}

/**
 * Charge. With an idempotency key and records: at most one charge per key, whatever the number of calls, replicas
 * and restarts. The card is checked (and the simulated issuer answers) before anything is written; the single write
 * is the charge. Nothing is recorded for a call that fails.
 */
export async function processCharge(
  request: ChargeRequest,
  records: ChargeStore | null,
  deps: ChargeDeps = {},
): Promise<ChargeResult> {
  const key = request.idempotency_key ?? '';
  if (key !== '') assertValidIdempotencyKey(key);
  if (key === '' || !records) {
    // No key, or no database (DATABASE_URL unset): charged as before, and the answer says it is not recorded.
    const response = await charge(request, deps);
    return { response: { ...response, idempotency_recorded: false }, replayed: false };
  }

  const amount = recordableAmount(request.amount, 'amount');
  const known = await fromStore(records.findByKey(key));
  if (known) return replay(known, amount);

  const authorization = await authorize(request, deps);
  const transactionId = uuidv4();
  const { record, created } = await fromStore(records.insertCharge(key, amount, transactionId));
  if (!created) return replay(record, amount);
  logProcessed(authorization, transactionId, deps, key);
  return {
    response: { transaction_id: transactionId, idempotency_recorded: true },
    replayed: false,
  };
}

export type ChargeState =
  | 'CHARGE_STATE_NOT_RECORDED'
  | 'CHARGE_STATE_CHARGED'
  | 'CHARGE_STATE_REFUNDED'
  | 'CHARGE_STATE_VOIDED';

export interface KeyRequest {
  idempotency_key?: string;
}

export interface ChargeStatusResponse {
  state: ChargeState;
  transaction_id?: string;
  refund_id?: string;
  amount?: RecordedAmount;
}

const STATES: Record<ChargeRecord['state'], ChargeState> = {
  charged: 'CHARGE_STATE_CHARGED',
  refunded: 'CHARGE_STATE_REFUNDED',
  voided: 'CHARGE_STATE_VOIDED',
};

function statusOf(record: ChargeRecord | null): ChargeStatusResponse {
  if (!record) return { state: 'CHARGE_STATE_NOT_RECORDED' };
  return {
    state: STATES[record.state],
    ...(record.transactionId ? { transaction_id: record.transactionId } : {}),
    ...(record.refundId ? { refund_id: record.refundId } : {}),
    ...(record.amount ? { amount: record.amount } : {}),
  };
}

/** The key of a status or void call (required there) and the records to look in. */
function keyAndRecords(request: KeyRequest, records: ChargeStore | null): [string, ChargeStore] {
  const key = request.idempotency_key ?? '';
  assertValidIdempotencyKey(key);
  if (!records) throw new ChargeRecordsDisabled();
  return [key, records];
}

/** GetChargeStatus: what is recorded under the key right now. */
export async function chargeStatus(
  request: KeyRequest,
  records: ChargeStore | null,
): Promise<ChargeStatusResponse> {
  const [key, store] = keyAndRecords(request, records);
  return statusOf(await fromStore(store.findByKey(key)));
}

/** VoidCharge: closes the key; afterwards no money is held under it and none can be taken. */
export async function voidCharge(
  request: KeyRequest,
  records: ChargeStore | null,
): Promise<ChargeStatusResponse> {
  const [key, store] = keyAndRecords(request, records);
  return statusOf(await fromStore(store.voidKey(key, refundIdOf)));
}
