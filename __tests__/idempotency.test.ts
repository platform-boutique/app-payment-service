/** Charge with an idempotency key, against the in-memory store (Postgres: __tests__/integration). */
import { TEST_CARDS, type ChargeRequest } from '../src/charge';
import { PaymentError } from '../src/errors';
import { createLogger } from '../src/logger';
import { processCharge } from '../src/payments';
import { FakeClock } from './helpers/fake-clock';
import { MemoryStore } from './helpers/memory-store';
import { storeContract } from './helpers/store-contract';

const logger = createLogger('test', { write: () => undefined });
const VISA = '4111111111111111';

function request(key: string | undefined, over: Partial<ChargeRequest> = {}, card = VISA) {
  return {
    idempotency_key: key,
    amount: { currency_code: 'USD', units: '25', nanos: 500000000 },
    credit_card: {
      credit_card_number: card,
      credit_card_cvv: 123,
      credit_card_expiration_year: 2026,
      credit_card_expiration_month: 11,
    },
    ...over,
  } as ChargeRequest;
}

const reasonOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof PaymentError ? e.reason : String(e)),
  );

let store: MemoryStore;
let clock: FakeClock; // fixed 2026-11-14
const deps = () => ({ clock, logger });

beforeEach(() => {
  store = new MemoryStore();
  clock = new FakeClock();
});

describe('in-memory store contract', () => {
  const shared = new MemoryStore();
  storeContract(() => shared);
});

describe('Charge with an idempotency key', () => {
  it('charges once: a repeat answers the same transaction', async () => {
    const a = await processCharge(request('order-1'), store, deps());
    const b = await processCharge(request('order-1'), store, deps());
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(true);
    expect(b.response).toEqual(a.response);
    expect(a.response.idempotency_recorded).toBe(true);
    expect(store.records.size).toBe(1);
  });

  it('concurrent duplicates charge once', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => processCharge(request('order-1'), store, deps())),
    );
    expect(new Set(results.map((r) => r.response.transaction_id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
  });

  it.each([
    ['units', { currency_code: 'USD', units: '26', nanos: 500000000 }],
    ['nanos', { currency_code: 'USD', units: '25', nanos: 0 }],
    ['currency', { currency_code: 'EUR', units: '25', nanos: 500000000 }],
  ])('the same key with different %s is refused and changes nothing', async (_, amount) => {
    await processCharge(request('order-1'), store, deps());
    const before = { ...store.records.get('order-1')! };
    expect(await reasonOf(processCharge(request('order-1', { amount }), store, deps()))).toBe(
      'idempotency_key_reused',
    );
    expect(store.records.get('order-1')).toEqual(before);
  });

  it('a repeat answers the recorded charge even if the card expired meanwhile', async () => {
    const a = await processCharge(request('order-1'), store, deps());
    clock.set(new Date(2027, 0, 1));
    const b = await processCharge(request('order-1'), store, deps());
    expect(b.response.transaction_id).toBe(a.response.transaction_id);
  });

  it.each([
    [TEST_CARDS.DECLINED, 'card_declined'],
    [TEST_CARDS.INSUFFICIENT_FUNDS, 'insufficient_funds'],
    [TEST_CARDS.PROCESSING_ERROR, 'processing_error'],
    ['1234', 'invalid_card'],
  ])(
    'a failed call (card %s) records nothing; the key can still be charged',
    async (card, reason) => {
      expect(await reasonOf(processCharge(request('order-1', {}, card), store, deps()))).toBe(
        reason,
      );
      expect(store.records.size).toBe(0);
      expect((await processCharge(request('order-1'), store, deps())).replayed).toBe(false);
    },
  );

  it.each([
    ['a blank', ' '],
    ['a key with a space', 'a b'],
    ['a key with an @', 'someone@example.com'],
    ['129 characters', 'k'.repeat(129)],
  ])('%s is invalid_request, not "no key"', async (_, key) => {
    expect(await reasonOf(processCharge(request(key), store, deps()))).toBe('invalid_request');
    expect(store.records.size).toBe(0);
  });

  it.each([
    [null],
    [{ currency_code: '', units: '1', nanos: 0 }],
    [{ currency_code: 'usd', units: '1', nanos: 0 }],
    [{ currency_code: 'USD', units: '9223372036854775808', nanos: 0 }],
    [{ currency_code: 'USD', units: '-1', nanos: 0 }],
  ])('amount %j cannot be recorded', async (amount) => {
    expect(await reasonOf(processCharge(request('order-1', { amount }), store, deps()))).toBe(
      'invalid_request',
    );
  });

  it('records no card data', async () => {
    await processCharge(request('order-1'), store, deps());
    const stored = JSON.stringify([...store.records.values()]);
    expect(stored).not.toContain(VISA);
    expect(stored).not.toContain('1111');
    expect(stored).not.toContain('123');
  });

  it('records away: payment_store_unavailable, nothing charged; a call without a key still works', async () => {
    store.down = true;
    expect(await reasonOf(processCharge(request('order-1'), store, deps()))).toBe(
      'payment_store_unavailable',
    );
    const keyless = await processCharge(request(undefined), store, deps());
    expect(keyless.response.idempotency_recorded).toBe(false);
  });
});

describe('without a key, and without a database', () => {
  it.each([[undefined], ['']])('key %j: every call charges, nothing is stored', async (key) => {
    const a = await processCharge(request(key), store, deps());
    const b = await processCharge(request(key), store, deps());
    expect(a.response.transaction_id).not.toBe(b.response.transaction_id);
    expect(a.response.idempotency_recorded).toBe(false);
    expect(store.records.size).toBe(0);
  });

  it('without a database a key is accepted, not recorded, and the answer says so', async () => {
    const a = await processCharge(request('order-1'), null, deps());
    const b = await processCharge(request('order-1'), null, deps());
    expect(a.response.idempotency_recorded).toBe(false);
    expect(b.response.transaction_id).not.toBe(a.response.transaction_id);
  });

  it('without a database a malformed key is still refused', async () => {
    expect(await reasonOf(processCharge(request('a b'), null, deps()))).toBe('invalid_request');
  });
});
