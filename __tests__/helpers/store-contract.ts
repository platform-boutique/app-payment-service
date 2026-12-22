/** What every ChargeStore must do; run against the in-memory stand-in and against Postgres. */
import { randomUUID } from 'crypto';
import type { ChargeStore, RecordedAmount } from '../../src/charge-store';

export const AMOUNT: RecordedAmount = { currency_code: 'USD', units: '25', nanos: 500000000 };

export function storeContract(store: () => ChargeStore): void {
  const newKey = () => `order-${randomUUID()}`;

  it('an unknown key has no record', async () => {
    expect(await store().findByKey(newKey())).toBeNull();
  });

  it('records a charge once; the second insert gets the first record', async () => {
    const key = newKey();
    const first = randomUUID();
    const a = await store().insertCharge(key, AMOUNT, first);
    const b = await store().insertCharge(key, { ...AMOUNT, units: '99' }, randomUUID());
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.record).toEqual(a.record);
    expect(await store().findByKey(key)).toEqual({
      idempotencyKey: key,
      state: 'charged',
      transactionId: first,
      amount: AMOUNT,
      refundId: null,
    });
  });

  it('of many concurrent inserts of one key exactly one creates', async () => {
    const key = newKey();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store().insertCharge(key, AMOUNT, randomUUID())),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.record.transactionId)).size).toBe(1);
  });

  const refundIdOf = (tx: string) => `refund-of-${tx}`;

  it('voiding an unknown key blocks it for good', async () => {
    const key = newKey();
    const voided = await store().voidKey(key, refundIdOf);
    expect(voided).toEqual({
      idempotencyKey: key,
      state: 'voided',
      transactionId: null,
      amount: null,
      refundId: null,
    });
    const late = await store().insertCharge(key, AMOUNT, randomUUID());
    expect(late.created).toBe(false);
    expect(late.record.state).toBe('voided');
    expect(await store().voidKey(key, refundIdOf)).toEqual(voided);
  });

  it('voiding a charged key refunds the charge, once', async () => {
    const key = newKey();
    const tx = randomUUID();
    await store().insertCharge(key, AMOUNT, tx);
    const results = await Promise.all([1, 2, 3].map(() => store().voidKey(key, refundIdOf)));
    for (const record of results) {
      expect(record).toMatchObject({
        state: 'refunded',
        transactionId: tx,
        refundId: refundIdOf(tx),
        amount: AMOUNT,
      });
    }
    expect(await store().findByKey(key)).toEqual(results[0]);
  });

  it('finds a charge by its transaction and marks it refunded once', async () => {
    const key = newKey();
    const tx = randomUUID();
    expect(await store().findByTransaction(tx)).toBeNull();
    await store().insertCharge(key, AMOUNT, tx);
    expect((await store().findByTransaction(tx))?.idempotencyKey).toBe(key);
    const first = await store().markRefunded(tx, refundIdOf);
    const second = await store().markRefunded(tx, () => 'another id');
    expect(first).toMatchObject({ state: 'refunded', refundId: refundIdOf(tx), amount: AMOUNT });
    expect(second).toEqual(first);
  });

  it('keeps an int64 amount exactly', async () => {
    const key = newKey();
    const amount = { currency_code: 'JPY', units: '9223372036854775807', nanos: 999999999 };
    await store().insertCharge(key, amount, randomUUID());
    expect((await store().findByKey(key))?.amount).toEqual(amount);
  });
}
