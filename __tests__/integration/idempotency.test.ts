/**
 * Idempotent charges on a real Postgres: three replicas (own pool, own server) on one database, concurrent duplicates,
 * restarts, and a database that goes away (npm run test:integration).
 */
import path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { performance } from 'perf_hooks';
import { Client } from 'pg';
import { PostgresChargeStore } from '../../src/charge-store';
import { Database } from '../../src/database';
import { resolveDatabaseConfig } from '../../src/database-config';
import { makeHandlers } from '../../src/handlers';
import { createLogger } from '../../src/logger';
import { FakeClock } from '../helpers/fake-clock';
import { paymentClient, type PaymentClient } from '../helpers/payment-client';
import {
  describeWithPostgres,
  freezableProxy,
  pause,
  query,
  startPostgres,
  type TestServer,
} from '../helpers/postgres';
import { storeContract } from '../helpers/store-contract';

const logger = createLogger('test', { write: () => undefined });

const chargeRequest = (key: string, units = 25) => ({
  idempotency_key: key,
  amount: { currency_code: 'USD', units, nanos: 0 },
  credit_card: {
    credit_card_number: '4111111111111111',
    credit_card_cvv: 123,
    credit_card_expiration_year: 2028,
    credit_card_expiration_month: 12,
  },
});

/** One replica: its own pool and its own gRPC server. */
async function replica(url: string, env: Record<string, string> = {}) {
  const database = new Database(resolveDatabaseConfig({ DATABASE_URL: url, ...env })!);
  await database.migrate();
  const def = protoLoader.loadSync(path.join(__dirname, '../../proto/payment.proto'), {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const proto = (grpc.loadPackageDefinition(def) as any).hipstershop;
  const server = new grpc.Server();
  server.addService(
    proto.PaymentService.service,
    makeHandlers({
      logger,
      startRpcMetrics: () => () => undefined,
      chargeDeps: { clock: new FakeClock() },
      records: new PostgresChargeStore(database),
    }),
  );
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, p) =>
      err ? reject(err) : resolve(p),
    ),
  );
  const client: PaymentClient = paymentClient(`127.0.0.1:${port}`);
  return {
    client,
    stop: async () => {
      client.close();
      server.forceShutdown();
      await database.close();
    },
  };
}

const count = async (url: string, key: string) =>
  (
    await query<{ n: number }>(
      url,
      'SELECT count(*)::integer AS n FROM charges WHERE idempotency_key = $1',
      [key],
    )
  )[0].n;

/** Resolves once some session of the database waits for a lock (monotonic bound). */
async function blockedOnLock(url: string): Promise<void> {
  const end = performance.now() + 15000;
  for (;;) {
    const [{ n }] = await query<{ n: number }>(
      url,
      `SELECT count(*)::integer AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (n > 0) return;
    if (performance.now() > end) throw new Error('nothing waits for a lock');
    await pause(50);
  }
}

describeWithPostgres('idempotent charges (real Postgres)', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startPostgres();
  }, 400000);

  afterAll(async () => {
    await server?.stop();
  }, 150000);

  describe('store contract', () => {
    let database: Database;
    let store: PostgresChargeStore;
    beforeAll(async () => {
      database = new Database(
        resolveDatabaseConfig({ DATABASE_URL: await server.createDatabase() })!,
      );
      await database.migrate();
      store = new PostgresChargeStore(database);
    }, 60000);
    afterAll(() => database.close());
    storeContract(() => store);
  });

  it('60 concurrent duplicates over 3 replicas charge exactly once', async () => {
    const url = await server.createDatabase();
    const replicas = await Promise.all([replica(url), replica(url), replica(url)]);
    try {
      for (const key of ['order-a', 'order-b', 'order-c']) {
        const answers = await Promise.all(
          Array.from({ length: 60 }, (_, i) => replicas[i % 3].client.charge(chargeRequest(key))),
        );
        expect(new Set(answers.map((a) => a.transaction_id)).size).toBe(1);
        expect(await count(url, key)).toBe(1);
      }
    } finally {
      await Promise.all(replicas.map((r) => r.stop()));
    }
  }, 60000);

  it('concurrent calls with different amounts: one amount wins, every other call is refused', async () => {
    const url = await server.createDatabase();
    const replicas = await Promise.all([replica(url), replica(url), replica(url)]);
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 30 }, (_, i) =>
          replicas[i % 3].client.charge(chargeRequest('order-x', 10 + (i % 2))),
        ),
      );
      const ok = results.flatMap((r, i) => (r.status === 'fulfilled' ? [i % 2] : []));
      expect(ok.length).toBe(15);
      expect(new Set(ok).size).toBe(1);
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason.code).toBe(grpc.status.ALREADY_EXISTS);
      }
      expect(await count(url, 'order-x')).toBe(1);
    } finally {
      await Promise.all(replicas.map((r) => r.stop()));
    }
  }, 60000);

  it('VoidCharge racing with Charge over 3 replicas: never money held afterwards', async () => {
    const url = await server.createDatabase();
    const replicas = await Promise.all([replica(url), replica(url), replica(url)]);
    try {
      const seen = { voided: 0, refunded: 0 };
      await Promise.all(
        Array.from({ length: 90 }, async (_, i) => {
          const key = `race-${i}`;
          const charging = () =>
            replicas[i % 3].client.charge(chargeRequest(key)).then(
              (a) => ({ tx: a.transaction_id, refused: '' }),
              (e: grpc.ServiceError) => ({ tx: '', refused: e.details }),
            );
          const voiding = () => replicas[(i + 1) % 3].client.voidCharge({ idempotency_key: key });
          // every second key sends the void first
          let c: Awaited<ReturnType<typeof charging>>;
          let v: Awaited<ReturnType<typeof voiding>>;
          if (i % 2 === 0) [c, v] = await Promise.all([charging(), voiding()]);
          else [v, c] = await Promise.all([voiding(), charging()]);
          const after = await replicas[(i + 2) % 3].client.getChargeStatus({
            idempotency_key: key,
          });
          expect(after.state).toBe(v.state);
          if (after.state === 'CHARGE_STATE_VOIDED') {
            seen.voided++;
            expect(c.refused).toMatch(/^charge_voided: /);
          } else {
            seen.refunded++;
            expect(after.state).toBe('CHARGE_STATE_REFUNDED');
            if (c.tx) expect(c.tx).toBe(after.transaction_id);
            else expect(c.refused).toMatch(/^charge_refunded: /);
          }
          await expect(replicas[0].client.charge(chargeRequest(key))).rejects.toMatchObject({
            code: grpc.status.FAILED_PRECONDITION,
          });
        }),
      );
      expect(seen.voided + seen.refunded).toBe(90);
    } finally {
      await Promise.all(replicas.map((r) => r.stop()));
    }
  }, 60000);

  it.each([
    ['commits', 'COMMIT', 'CHARGE_STATE_REFUNDED'],
    ['is rolled back', 'ROLLBACK', 'CHARGE_STATE_VOIDED'],
  ])(
    'VoidCharge waits for a write of the key that is still uncommitted and then %s',
    async (_, end, state) => {
      const url = await server.createDatabase();
      const r = await replica(url, { DB_TIMEOUT_MS: '20000' });
      const writer = new Client({ connectionString: url });
      await writer.connect();
      try {
        await writer.query('BEGIN');
        await writer.query(
          `INSERT INTO charges (idempotency_key, state, transaction_id, currency_code, amount_units, amount_nanos)
           VALUES ('order-1', 'charged', 'tx-in-flight', 'USD', 25, 0)`,
        );
        const key = { idempotency_key: 'order-1' };
        expect((await r.client.getChargeStatus(key)).state).toBe('CHARGE_STATE_NOT_RECORDED');
        let answered = false;
        const voiding = r.client.voidCharge(key, 30000).finally(() => (answered = true));
        await blockedOnLock(url);
        expect(answered).toBe(false);
        await writer.query(end);
        expect((await voiding).state).toBe(state);
      } finally {
        await writer.end();
        await r.stop();
      }
    },
    60000,
  );

  it('concurrent refunds of one recorded charge over 3 replicas give one refund', async () => {
    const url = await server.createDatabase();
    const replicas = await Promise.all([replica(url), replica(url), replica(url)]);
    try {
      const request = chargeRequest('order-1');
      const { transaction_id } = await replicas[0].client.charge(request);
      const answers = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          replicas[i % 3].client.refund({ transaction_id, amount: request.amount }),
        ),
      );
      expect(new Set(answers.map((a) => a.refund_id)).size).toBe(1);
      expect(
        await replicas[1].client.getChargeStatus({ idempotency_key: 'order-1' }),
      ).toMatchObject({ state: 'CHARGE_STATE_REFUNDED', refund_id: answers[0].refund_id });
    } finally {
      await Promise.all(replicas.map((r) => r.stop()));
    }
  }, 60000);

  it('the record outlives the process', async () => {
    const url = await server.createDatabase();
    const first = await replica(url);
    const a = await first.client.charge(chargeRequest('order-1'));
    await first.stop();
    const second = await replica(url);
    try {
      expect(await second.client.charge(chargeRequest('order-1'))).toEqual(a);
      await expect(second.client.charge(chargeRequest('order-1', 26))).rejects.toMatchObject({
        code: grpc.status.ALREADY_EXISTS,
      });
    } finally {
      await second.stop();
    }
  }, 60000);

  it('a silent database: UNAVAILABLE within the budget; afterwards the same key charges once', async () => {
    const url = await server.createDatabase();
    const proxy = await freezableProxy(url);
    const r = await replica(proxy.url, { DB_TIMEOUT_MS: '700' });
    try {
      proxy.freeze();
      await expect(r.client.charge(chargeRequest('order-1'))).rejects.toMatchObject({
        code: grpc.status.UNAVAILABLE,
        details: expect.stringMatching(/^payment_store_unavailable: /),
      });
      proxy.thaw();
      const a = await r.client.charge(chargeRequest('order-1'));
      expect(await r.client.charge(chargeRequest('order-1'))).toEqual(a);
      expect(await count(url, 'order-1')).toBe(1);
    } finally {
      await r.stop();
      proxy.close();
    }
  }, 60000);
});
