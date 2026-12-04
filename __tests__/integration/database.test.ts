/** Real Postgres: migrations with several replicas, bounded pool and operations (npm run test:integration). */
import { performance } from 'perf_hooks';
import { Database, StoreUnavailable } from '../../src/database';
import { resolveDatabaseConfig } from '../../src/database-config';
import { MIGRATIONS, SchemaError, type Migration } from '../../src/migrations';
import {
  describeWithPostgres,
  freezableProxy,
  query,
  startPostgres,
  type TestServer,
} from '../helpers/postgres';

const LATEST = MIGRATIONS[MIGRATIONS.length - 1].version;

function open(url: string, env: Record<string, string> = {}): Database {
  return new Database(resolveDatabaseConfig({ DATABASE_URL: url, ...env })!);
}

describeWithPostgres('database (real Postgres)', () => {
  let server: TestServer;
  const opened: Database[] = [];
  const database = (url: string, env?: Record<string, string>) => {
    const db = open(url, env);
    opened.push(db);
    return db;
  };

  beforeAll(async () => {
    server = await startPostgres();
  }, 400000);

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((db) => db.close()));
  });

  afterAll(async () => {
    await server?.stop();
  }, 150000);

  it('migrates an empty database; running again changes nothing', async () => {
    const url = await server.createDatabase();
    const db = database(url);
    expect(await db.migrate()).toBe(LATEST);
    expect(await db.migrate()).toBe(LATEST);
    const versions = await query(url, 'SELECT version FROM schema_migrations ORDER BY version');
    expect(versions).toEqual(MIGRATIONS.map((m) => ({ version: m.version })));
  }, 60000);

  it('replicas that start at the same moment apply every migration exactly once', async () => {
    const url = await server.createDatabase();
    const replicas = [1, 2, 3, 4, 5, 6].map(() => database(url));
    expect(await Promise.all(replicas.map((db) => db.migrate()))).toEqual(
      replicas.map(() => LATEST),
    );
    const rows = await query(url, 'SELECT count(*)::integer AS n FROM schema_migrations');
    expect(rows).toEqual([{ n: MIGRATIONS.length }]);
  }, 60000);

  it('the table cannot hold card data and enforces consistent states', async () => {
    const url = await server.createDatabase();
    await database(url).migrate();
    const columns = await query<{ column_name: string }>(
      url,
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'charges' ORDER BY ordinal_position`,
    );
    expect(columns.map((c) => c.column_name)).toEqual([
      'idempotency_key',
      'state',
      'transaction_id',
      'currency_code',
      'amount_units',
      'amount_nanos',
      'refund_id',
      'created_at',
      'updated_at',
    ]);
    await expect(
      query(url, `INSERT INTO charges (idempotency_key, state) VALUES ('k', 'charged')`),
    ).rejects.toThrow(/check constraint/);
  }, 60000);

  it('a database newer than the release is refused', async () => {
    const url = await server.createDatabase();
    const db = database(url);
    await db.migrate();
    await query(url, 'INSERT INTO schema_migrations (version) VALUES ($1)', [LATEST + 1]);
    await expect(db.migrate()).rejects.toBeInstanceOf(SchemaError);
  }, 60000);

  it('a failing migration leaves nothing behind', async () => {
    const url = await server.createDatabase();
    const broken: Migration[] = [
      ...MIGRATIONS,
      { version: LATEST + 1, statements: ['CREATE TABLE half (id int)', 'SELECT nonsense'] },
    ];
    await expect(database(url).migrate(broken)).rejects.toBeInstanceOf(StoreUnavailable);
    const tables = await query(
      url,
      `SELECT count(*)::integer AS n FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    expect(tables).toEqual([{ n: 0 }]);
  }, 60000);

  it('a slow statement is cut at the budget and the pool keeps working', async () => {
    const db = database(await server.createDatabase(), { DB_TIMEOUT_MS: '500', DB_POOL_MAX: '1' });
    const started = performance.now();
    await expect(db.run((q) => q.query('SELECT pg_sleep(30)'))).rejects.toBeInstanceOf(
      StoreUnavailable,
    );
    expect(performance.now() - started).toBeLessThan(5000);
    const { rows } = await db.run((q) => q.query<{ one: number }>('SELECT 1 AS one'));
    expect(rows).toEqual([{ one: 1 }]);
  }, 60000);

  it('the pool is bounded: a request that gets no connection in time fails', async () => {
    const url = await server.createDatabase();
    const db = database(url, { DB_TIMEOUT_MS: '700', DB_POOL_MAX: '2' });
    const busy = [1, 2].map(() => db.run((q) => q.query('SELECT pg_sleep(30)')).catch(() => 'cut'));
    await expect(db.run((q) => q.query('SELECT 1'))).rejects.toBeInstanceOf(StoreUnavailable);
    expect(db.stats().max).toBe(2);
    expect(await Promise.all(busy)).toEqual(['cut', 'cut']);
  }, 60000);

  it('a database that stops answering without closing anything does not hold the caller', async () => {
    const url = await server.createDatabase();
    const proxy = await freezableProxy(url);
    try {
      const db = database(proxy.url, { DB_TIMEOUT_MS: '700' });
      await db.run((q) => q.query('SELECT 1'));
      proxy.freeze();
      const started = performance.now();
      await expect(db.run((q) => q.query('SELECT 1'))).rejects.toBeInstanceOf(StoreUnavailable);
      await expect(db.run((q) => q.query('SELECT 1'))).rejects.toBeInstanceOf(StoreUnavailable);
      expect(performance.now() - started).toBeLessThan(6000);
      proxy.thaw();
      await db.run((q) => q.query('SELECT 1'));
    } finally {
      proxy.close();
    }
  }, 60000);

  it('server-side termination of pooled connections is survived', async () => {
    const url = await server.createDatabase();
    const lost: string[] = [];
    const db = new Database(resolveDatabaseConfig({ DATABASE_URL: url })!, (d) => lost.push(d));
    opened.push(db);
    await db.run((q) => q.query('SELECT 1'));
    await query(
      url,
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND application_name = 'payment-service'`,
    );
    // the first call may still pick up the dead connection; the one after it must work
    await db.run((q) => q.query('SELECT 1')).catch(() => undefined);
    await db.run((q) => q.query('SELECT 1'));
  }, 60000);

  it('errors never contain the password', async () => {
    const url = new URL(await server.createDatabase());
    url.password = 'not-the-password-8472';
    const err = await database(url.toString())
      .run((q) => q.query('SELECT 1'))
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(StoreUnavailable);
    expect((err as Error).message).toMatch(/password authentication failed/);
    expect((err as Error).message).not.toContain('8472');
  }, 60000);
});
