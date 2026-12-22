/** GetChargeStatus and VoidCharge against the in-memory store (Postgres: __tests__/integration). */
import { PaymentError } from '../src/errors';
import { createLogger } from '../src/logger';
import { chargeStatus, processCharge, voidCharge } from '../src/payments';
import { refund } from '../src/refund';
import { FakeClock } from './helpers/fake-clock';
import { gatedStore } from './helpers/gated-store';
import { MemoryStore } from './helpers/memory-store';

const deps = { clock: new FakeClock(), logger: createLogger('test', { write: () => undefined }) };
const request = {
  idempotency_key: 'order-1',
  amount: { currency_code: 'USD', units: '25', nanos: 0 },
  credit_card: {
    credit_card_number: '4111111111111111',
    credit_card_cvv: 123,
    credit_card_expiration_year: 2028,
    credit_card_expiration_month: 12,
  },
};
const key = { idempotency_key: 'order-1' };

const reasonOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof PaymentError ? e.reason : String(e)),
  );

let store: MemoryStore;
beforeEach(() => {
  store = new MemoryStore();
});

describe('GetChargeStatus', () => {
  it('NOT_RECORDED, then CHARGED with transaction and amount', async () => {
    expect(await chargeStatus(key, store)).toEqual({ state: 'CHARGE_STATE_NOT_RECORDED' });
    const { response } = await processCharge(request, store, deps);
    expect(await chargeStatus(key, store)).toEqual({
      state: 'CHARGE_STATE_CHARGED',
      transaction_id: response.transaction_id,
      amount: request.amount,
    });
  });

  it('is read only', async () => {
    await chargeStatus(key, store);
    expect(store.records.size).toBe(0);
  });
});

describe('VoidCharge', () => {
  it('on an unused key: VOIDED, and a later Charge is refused', async () => {
    expect(await voidCharge(key, store)).toEqual({ state: 'CHARGE_STATE_VOIDED' });
    expect(await reasonOf(processCharge(request, store, deps))).toBe('charge_voided');
    expect(await chargeStatus(key, store)).toEqual({ state: 'CHARGE_STATE_VOIDED' });
  });

  it('on a charged key: REFUNDED with the same refund id Refund gives; repeatable', async () => {
    const { response } = await processCharge(request, store, deps);
    const a = await voidCharge(key, store);
    expect(a).toEqual({
      state: 'CHARGE_STATE_REFUNDED',
      transaction_id: response.transaction_id,
      refund_id: refund({ transaction_id: response.transaction_id, amount: null }).refund_id,
      amount: request.amount,
    });
    expect(await voidCharge(key, store)).toEqual(a);
    expect(await reasonOf(processCharge(request, store, deps))).toBe('charge_refunded');
  });

  it('closes the key for a Charge that is still in flight', async () => {
    const gated = gatedStore(store);
    const inFlight = reasonOf(processCharge(request, gated.store, deps));
    await gated.waiting;
    // the answer to a status call at this moment says nothing about the call in flight
    expect((await chargeStatus(key, store)).state).toBe('CHARGE_STATE_NOT_RECORDED');
    expect((await voidCharge(key, store)).state).toBe('CHARGE_STATE_VOIDED');
    gated.open();
    expect(await inFlight).toBe('charge_voided');
    expect(store.records.get('order-1')).toMatchObject({ state: 'voided', transactionId: null });
  });
});

describe.each([
  ['GetChargeStatus', chargeStatus],
  ['VoidCharge', voidCharge],
])('%s refusals', (_, operation) => {
  it.each([[''], [undefined], ['a b']])('key %j is invalid_request', async (bad) => {
    expect(await reasonOf(operation({ idempotency_key: bad }, store))).toBe('invalid_request');
  });

  it('without a database nothing can be concluded', async () => {
    expect(await reasonOf(operation(key, null))).toBe('charge_records_disabled');
  });

  it('records away: payment_store_unavailable', async () => {
    store.down = true;
    expect(await reasonOf(operation(key, store))).toBe('payment_store_unavailable');
  });
});
