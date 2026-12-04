/**
 * The Postgres connection pool. Every operation is bounded, so that a slow, dead or silent database cannot hold a
 * request for ever: waiting for a connection and running the statements share one budget (DB_TIMEOUT_MS). The server
 * enforces it too (statement_timeout); a server or network that stops answering enforces nothing, so the client
 * destroys the connection when the budget is used up. The timers are monotonic (setTimeout, performance.now).
 */
import { performance } from 'perf_hooks';
import { Client, Pool, type PoolClient } from 'pg';
import type { DatabaseConfig } from './database-config';
import {
  migrate,
  MIGRATION_TIMEOUT_MS,
  MIGRATIONS,
  SchemaError,
  type Migration,
  type Queryable,
} from './migrations';

export const APPLICATION_NAME = 'payment-service';
const IDLE_TIMEOUT_MS = 30000;
const MIGRATION_CONNECT_TIMEOUT_MS = 5000;
/** The client gives up this long after the server should have. */
const CLIENT_MARGIN_MS = 500;
/** Default bound for closing the pool on shutdown. */
export const DB_CLOSE_TIMEOUT_MS = 500;

/**
 * The database cannot be used right now (unreachable, timed out, ...). Whether a write that failed this way was
 * applied is UNKNOWN. The message is safe to log: no password, no row values.
 */
export class StoreUnavailable extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'StoreUnavailable';
  }
}

/** One line about a database error: name, SQLSTATE and message, never the DETAIL (it can quote row values). */
export function describeDbError(err: unknown, secrets: readonly string[] = []): string {
  const e = err as { name?: string; code?: string; message?: string };
  let text = String(e?.message ?? err)
    .replace(/\s+/g, ' ')
    .slice(0, 300);
  for (const secret of secrets) text = text.split(secret).join('xxxxx');
  return `${e?.name ?? 'Error'}${e?.code ? ` [${e.code}]` : ''}: ${text}`;
}

export interface PoolStats {
  max: number;
  inUse: number;
  idle: number;
  /** Requests waiting for a connection. */
  waiting: number;
}

/** What the charge store needs from the database. */
export interface OperationRunner {
  run<T>(work: (db: Queryable) => Promise<T>): Promise<T>;
}

export class Database implements OperationRunner {
  private readonly pool: Pool;
  private closing: Promise<void> | null = null;

  constructor(
    private readonly config: DatabaseConfig,
    onIdleError: (detail: string) => void = () => undefined,
  ) {
    this.pool = new Pool({
      connectionString: config.url,
      application_name: APPLICATION_NAME,
      max: config.poolMax,
      connectionTimeoutMillis: config.timeoutMs,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      statement_timeout: config.timeoutMs,
      keepAlive: true,
    });
    // Without these listeners a connection that drops (restart, failover) would end the process.
    this.pool.on('connect', (client) => client.on('error', () => undefined));
    this.pool.on('error', (err) => onIdleError(describeDbError(err, config.secrets)));
  }

  /** Runs `work` on one pooled connection within DB_TIMEOUT_MS. Every failure is a StoreUnavailable. */
  async run<T>(work: (db: Queryable) => Promise<T>): Promise<T> {
    const started = performance.now();
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (err) {
      throw new StoreUnavailable(describeDbError(err, this.config.secrets));
    }
    const left = Math.max(1, this.config.timeoutMs - (performance.now() - started));
    let timer: NodeJS.Timeout | undefined;
    let broken = false;
    try {
      return await Promise.race([
        work(client as unknown as Queryable),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no answer within ${this.config.timeoutMs} ms`)),
            left,
          );
        }),
      ]);
    } catch (err) {
      broken = true;
      throw new StoreUnavailable(describeDbError(err, this.config.secrets));
    } finally {
      clearTimeout(timer);
      client.release(broken); // a broken connection is destroyed, not reused
    }
  }

  /** Runs the pending migrations on a connection of their own. Throws SchemaError or StoreUnavailable. */
  async migrate(
    migrations: readonly Migration[] = MIGRATIONS,
    timeoutMs: number = MIGRATION_TIMEOUT_MS,
  ): Promise<number> {
    const client = new Client({
      connectionString: this.config.url,
      application_name: APPLICATION_NAME,
      connectionTimeoutMillis: MIGRATION_CONNECT_TIMEOUT_MS,
    });
    client.on('error', () => undefined); // the failing query reports it
    let timer: NodeJS.Timeout | undefined;
    try {
      await client.connect();
      return await Promise.race([
        migrate(client as unknown as Queryable, migrations, timeoutMs),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`migration got no answer within ${timeoutMs} ms`)),
            timeoutMs + CLIENT_MARGIN_MS,
          );
        }),
      ]);
    } catch (err) {
      if (err instanceof SchemaError) throw err;
      throw new StoreUnavailable(describeDbError(err, this.config.secrets));
    } finally {
      clearTimeout(timer);
      await bounded(client.end(), CLIENT_MARGIN_MS);
    }
  }

  stats(): PoolStats {
    return {
      max: this.config.poolMax,
      inUse: this.pool.totalCount - this.pool.idleCount,
      idle: this.pool.idleCount,
      waiting: this.pool.waitingCount,
    };
  }

  /** Closes the pool, waiting at most `timeoutMs` for connections that are still in use. Idempotent. */
  close(timeoutMs: number = DB_CLOSE_TIMEOUT_MS): Promise<void> {
    this.closing ??= bounded(this.pool.end(), timeoutMs);
    return this.closing;
  }
}

/** Waits for `work` at most `ms`; never rejects. */
async function bounded(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    work.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}
