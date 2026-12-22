/**
 * Forward-only schema migrations (CODE-08), run by the service at start. All pending ones run in ONE transaction under
 * an advisory lock, so replicas that start together apply them once and a failed migration leaves nothing behind. The
 * applied versions are rows of schema_migrations. Never edit a released migration: add the next number. During a
 * rollout old and new replicas share the database, so a migration must keep the previous release working.
 */
export interface Queryable {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export interface Migration {
  version: number;
  statements: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: [
      // One row per idempotency key, never deleted. No card data of any kind is stored.
      `CREATE TABLE charges (
  idempotency_key text PRIMARY KEY,
  state           text NOT NULL CHECK (state IN ('charged', 'refunded', 'voided')),
  transaction_id  text UNIQUE,
  currency_code   text,
  amount_units    bigint,
  amount_nanos    integer,
  refund_id       text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT charges_only_voided_without_transaction CHECK ((state = 'voided') = (transaction_id IS NULL)),
  CONSTRAINT charges_amount_with_transaction CHECK (
    num_nonnulls(transaction_id, currency_code, amount_units, amount_nanos) IN (0, 4)),
  CONSTRAINT charges_refund_id_when_refunded CHECK ((state = 'refunded') = (refund_id IS NOT NULL))
)`,
    ],
  },
];

/** One key for pg_advisory_xact_lock: replicas that start together migrate one after the other. */
export const MIGRATION_LOCK_KEY = 0x7061796d; // "paym"

/** Including the wait for another replica that is migrating. */
export const MIGRATION_TIMEOUT_MS = 30000;

/** The schema cannot be brought to the version this release needs; trying again cannot help. */
export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaError';
  }
}

/**
 * Brings the database of `db` (ONE connection) to the newest version in `migrations` and returns it. A database newer
 * than this release throws SchemaError; a failing migration is rolled back and rethrown.
 */
export async function migrate(
  db: Queryable,
  migrations: readonly Migration[] = MIGRATIONS,
  timeoutMs: number = MIGRATION_TIMEOUT_MS,
): Promise<number> {
  const latest = migrations.length > 0 ? migrations[migrations.length - 1].version : 0;
  await db.query('BEGIN');
  try {
    await db.query(
      `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)`,
      [String(timeoutMs)],
    );
    await db.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await db.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations
 (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const { rows } = await db.query<{ version: number }>(
      'SELECT COALESCE(MAX(version), 0)::integer AS version FROM schema_migrations',
    );
    let current = rows[0].version;
    if (current > latest) {
      throw new SchemaError(
        `database schema version ${current} is newer than this release supports (${latest})`,
      );
    }
    for (const migration of migrations) {
      if (migration.version <= current) continue;
      for (const statement of migration.statements) await db.query(statement);
      await db.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration.version]);
      current = migration.version;
    }
    await db.query('COMMIT');
    return current;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined); // the connection may be gone; the server rolls back then
    throw err;
  }
}
