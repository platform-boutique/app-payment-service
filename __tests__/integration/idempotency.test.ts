/**
 * Idempotent charges on a real Postgres: three replicas (own pool, own server) on one database, concurrent duplicates,
 * restarts, and a database that goes away (npm run test:integration).
 */
import path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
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
