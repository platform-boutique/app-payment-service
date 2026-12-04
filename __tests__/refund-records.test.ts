/** Refund against the charge records (in-memory store; Postgres: __tests__/integration). */
import { PaymentError } from '../src/errors';
import { createLogger } from '../src/logger';
import { chargeStatus, processCharge, processRefund, voidCharge } from '../src/payments';
import { refund } from '../src/refund';
import { FakeClock } from './helpers/fake-clock';
import { MemoryStore } from './helpers/memory-store';

const deps = { clock: new FakeClock(), logger: createLogger('test', { write: () => undefined }) };
const AMOUNT = { currency_code: 'USD', units: '25', nanos: 500000000 };
const request = (idempotency_key?: string) => ({
  idempotency_key,
  amount: AMOUNT,
  credit_card: {
    credit_card_number: '4111111111111111',
    credit_card_cvv: 123,
    credit_card_expiration_year: 2028,
    credit_card_expiration_month: 12,
  },
});

const reasonOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof PaymentError ? e.reason : String(e)),
  );

let store: MemoryStore;
let tx: string;
beforeEach(async () => {
  store = new MemoryStore();
  tx = (await processCharge(request('order-1'), store, deps)).response.transaction_id;
});

describe('Refund of a recorded charge', () => {
  it.each([[AMOUNT], [null]])('amount %j: refunded, shown in the status', async (amount) => {
    const { response, idempotencyKey } = await processRefund({ transaction_id: tx, amount }, store);
    expect(idempotencyKey).toBe('order-1');
    expect(await chargeStatus({ idempotency_key: 'order-1' }, store)).toMatchObject({
      state: 'CHARGE_STATE_REFUNDED',
      transaction_id: tx,
      refund_id: response.refund_id,
    });
  });

  it('gives the same refund id as without records, again and again, also after VoidCharge', async () => {
    const without = refund({ transaction_id: tx, amount: AMOUNT });
    const a = await processRefund({ transaction_id: ` ${tx} `, amount: AMOUNT }, store);
    const b = await processRefund({ transaction_id: tx, amount: AMOUNT }, store);
    const voided = await voidCharge({ idempotency_key: 'order-1' }, store);
    expect([a.response.refund_id, b.response.refund_id, voided.refund_id]).toEqual([
      without.refund_id,
      without.refund_id,
      without.refund_id,
    ]);
  });

  it.each([
    [{ ...AMOUNT, units: '24' }],
    [{ ...AMOUNT, units: '26' }],
    [{ ...AMOUNT, nanos: 0 }],
    [{ ...AMOUNT, currency_code: 'EUR' }],
    [{ currency_code: '', units: '0', nanos: 0 }],
  ])('amount %j is not what was charged: refused, the charge stays', async (amount) => {
    expect(await reasonOf(processRefund({ transaction_id: tx, amount }, store))).toBe(
      'refund_amount_mismatch',
    );
    expect(store.records.get('order-1')?.state).toBe('charged');
  });

  it('a Charge with the same key afterwards is refused', async () => {
    await processRefund({ transaction_id: tx, amount: AMOUNT }, store);
    expect(await reasonOf(processCharge(request('order-1'), store, deps))).toBe('charge_refunded');
  });
});

describe('Refund of a transaction without a record', () => {
  it('is accepted as before, whatever the amount, and records nothing', async () => {
    const keyless = (await processCharge(request(), store, deps)).response.transaction_id;
    for (const transaction_id of [keyless, 'tx-from-before']) {
      const { response, idempotencyKey } = await processRefund(
        { transaction_id, amount: { currency_code: 'USD', units: 1, nanos: 0 } },
        store,
      );
      expect(response).toEqual(refund({ transaction_id, amount: null }));
      expect(idempotencyKey).toBeUndefined();
    }
    expect(store.records.size).toBe(1);
  });

  it('records away: UNAVAILABLE, because it cannot be told whether the charge is recorded', async () => {
    store.down = true;
    expect(await reasonOf(processRefund({ transaction_id: tx, amount: AMOUNT }, store))).toBe(
      'payment_store_unavailable',
    );
  });

  it('without a database every refund is accepted as before', async () => {
    store.down = true;
    expect(await reasonOf(processRefund({ transaction_id: tx, amount: null }, null))).toBe('ok');
  });

  it('a bad request is refused before the records are asked', async () => {
    store.down = true;
    expect(await reasonOf(processRefund({ transaction_id: ' ', amount: null }, store))).toBe(
      'invalid_request',
    );
  });
});
