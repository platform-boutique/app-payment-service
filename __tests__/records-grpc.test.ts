/** The idempotency key over a real in-process gRPC server: proto wiring, status codes, outcomes and logs. */
import path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { makeHandlers } from '../src/handlers';
import { createLogger } from '../src/logger';
import { FakeClock } from './helpers/fake-clock';
import { MemoryStore } from './helpers/memory-store';
import { paymentClient, type PaymentClient } from './helpers/payment-client';

const CARD = '4111111111111111';
const lines: string[] = [];
const logger = createLogger('test', { write: (s: string) => void lines.push(s) });
const outcomes: string[] = [];
const store = new MemoryStore();

let server: grpc.Server;
let client: PaymentClient;

beforeAll(async () => {
  const def = protoLoader.loadSync(path.join(__dirname, '../proto/payment.proto'), {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const proto = (grpc.loadPackageDefinition(def) as any).hipstershop;
  server = new grpc.Server();
  server.addService(
    proto.PaymentService.service,
    makeHandlers({
      logger,
      startRpcMetrics: () => () => undefined,
      chargeDeps: { clock: new FakeClock() },
      recordPaymentOutcome: (o) => outcomes.push(o),
      records: store,
    }),
  );
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, p) =>
      err ? reject(err) : resolve(p),
    ),
  );
  client = paymentClient(`127.0.0.1:${port}`);
});

afterAll(() => {
  client?.close();
  server?.forceShutdown();
});

beforeEach(() => {
  lines.length = 0;
  outcomes.length = 0;
  store.records.clear();
  store.down = false;
});

const chargeRequest = (key?: string, units = 25) => ({
  ...(key === undefined ? {} : { idempotency_key: key }),
  amount: { currency_code: 'USD', units, nanos: 0 },
  credit_card: {
    credit_card_number: CARD,
    credit_card_cvv: 987,
    credit_card_expiration_year: 2028,
    credit_card_expiration_month: 12,
  },
});

describe('Charge with idempotency_key over gRPC', () => {
  it('charges once, says so, and counts the repeat as replayed', async () => {
    const a = await client.charge(chargeRequest('order-1'));
    const b = await client.charge(chargeRequest('order-1'));
    expect(a.idempotency_recorded).toBe(true);
    expect(b).toEqual(a);
    expect(outcomes).toEqual(['success', 'replayed']);
    const logged = lines.map((l) => JSON.parse(l));
    expect(logged.filter((l) => l.message === 'Transaction processed')).toHaveLength(1);
    expect(
      logged.find((l) => l.message === 'Charge replayed, nothing new was charged'),
    ).toMatchObject({ idempotency_key: 'order-1', transaction_id: a.transaction_id });
    expect(lines.join('')).not.toContain(CARD);
    expect(lines.join('')).not.toContain('987,');
  });

  it('another amount: ALREADY_EXISTS idempotency_key_reused', async () => {
    await client.charge(chargeRequest('order-1'));
    await expect(client.charge(chargeRequest('order-1', 26))).rejects.toMatchObject({
      code: grpc.status.ALREADY_EXISTS,
      details: expect.stringMatching(/^idempotency_key_reused: /),
    });
  });

  it('a request without a key behaves as before', async () => {
    const a = await client.charge(chargeRequest());
    const b = await client.charge(chargeRequest());
    expect(a.transaction_id).not.toBe(b.transaction_id);
    expect(a.idempotency_recorded).toBe(false);
    expect(store.records.size).toBe(0);
  });

  it('records away: UNAVAILABLE, the database error only in the log', async () => {
    store.down = true;
    await expect(client.charge(chargeRequest('order-1'))).rejects.toMatchObject({
      code: grpc.status.UNAVAILABLE,
      details:
        'payment_store_unavailable: The payment records are not available; the outcome of this call is unknown',
    });
    expect(outcomes).toEqual(['payment_store_unavailable']);
    const failed = lines.map((l) => JSON.parse(l)).find((l) => l.message === 'Charge failed');
    expect(failed).toMatchObject({
      severity: 'error',
      error: expect.stringContaining('ECONNREFUSED'),
    });
  });

  it('a malformed key is not written to the log', async () => {
    await expect(client.charge(chargeRequest('secret value'))).rejects.toMatchObject({
      code: grpc.status.INVALID_ARGUMENT,
    });
    expect(lines.join('')).not.toContain('secret value');
  });
});

describe('GetChargeStatus and VoidCharge over gRPC', () => {
  const key = { idempotency_key: 'order-1' };

  it('sends the states as proto enum values, with transaction, refund id and amount', async () => {
    expect(await client.getChargeStatus(key)).toEqual({
      state: 'CHARGE_STATE_NOT_RECORDED',
      transaction_id: '',
      refund_id: '',
      amount: null,
    });
    const charged = await client.charge(chargeRequest('order-1'));
    expect(await client.getChargeStatus(key)).toMatchObject({
      state: 'CHARGE_STATE_CHARGED',
      transaction_id: charged.transaction_id,
      amount: { currency_code: 'USD', units: '25', nanos: 0 },
    });
    const voided = await client.voidCharge(key);
    expect(voided.state).toBe('CHARGE_STATE_REFUNDED');
    expect(voided.refund_id).toBeTruthy();
    await expect(client.charge(chargeRequest('order-1'))).rejects.toMatchObject({
      code: grpc.status.FAILED_PRECONDITION,
      details: expect.stringMatching(/^charge_refunded: /),
    });
  });

  it('VoidCharge first: the Charge that arrives later is refused', async () => {
    expect((await client.voidCharge(key)).state).toBe('CHARGE_STATE_VOIDED');
    await expect(client.charge(chargeRequest('order-1'))).rejects.toMatchObject({
      code: grpc.status.FAILED_PRECONDITION,
      details: expect.stringMatching(/^charge_voided: /),
    });
  });

  it('records away: UNAVAILABLE', async () => {
    store.down = true;
    await expect(client.voidCharge(key)).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    await expect(client.getChargeStatus(key)).rejects.toMatchObject({
      code: grpc.status.UNAVAILABLE,
    });
  });
});

describe('Refund of a recorded charge over gRPC', () => {
  it('without an amount refunds in full; a wrong amount is FAILED_PRECONDITION', async () => {
    const { transaction_id } = await client.charge(chargeRequest('order-1'));
    await expect(
      client.refund({ transaction_id, amount: { currency_code: 'USD', units: 1, nanos: 0 } }),
    ).rejects.toMatchObject({
      code: grpc.status.FAILED_PRECONDITION,
      details: expect.stringMatching(/^refund_amount_mismatch: /),
    });
    const { refund_id } = await client.refund({ transaction_id });
    expect(await client.getChargeStatus({ idempotency_key: 'order-1' })).toMatchObject({
      state: 'CHARGE_STATE_REFUNDED',
      refund_id,
    });
  });
});
