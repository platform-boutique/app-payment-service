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

  it('keeps an int64 amount exactly', async () => {
    const key = newKey();
    const amount = { currency_code: 'JPY', units: '9223372036854775807', nanos: 999999999 };
    await store().insertCharge(key, amount, randomUUID());
    expect((await store().findByKey(key))?.amount).toEqual(amount);
  });
}
