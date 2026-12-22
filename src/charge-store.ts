/**
 * The charge records: one row per idempotency key (table `charges`, see migrations.ts). The row IS the charge: this
 * service talks to no real processor, so money counts as taken exactly when a row with state `charged` is committed.
 * Rows are never deleted and states only move forward (charged -> refunded; voided is final), which is what lets
 * every operation here be a few single statements without explicit transactions.
 */
import type { OperationRunner } from './database';
import type { Queryable } from './migrations';

export type RecordState = 'charged' | 'refunded' | 'voided';

export interface RecordedAmount {
  currency_code: string;
  /** A decimal string (int64). */
  units: string;
  nanos: number;
}

export interface ChargeRecord {
  idempotencyKey: string;
  state: RecordState;
  /** null only when voided (the key never took money). */
  transactionId: string | null;
  amount: RecordedAmount | null;
  refundId: string | null;
}

/** Every method rejects with StoreUnavailable when the records cannot be used; a write may then have happened. */
export interface ChargeStore {
  findByKey(key: string): Promise<ChargeRecord | null>;
  /**
   * Records a charge under the key, unless the key already has a record: exactly one of any number of concurrent
   * calls gets `created: true`; the others get the record that won.
   */
  insertCharge(
    key: string,
    amount: RecordedAmount,
    transactionId: string,
  ): Promise<{ record: ChargeRecord; created: boolean }>;
  /**
   * Closes the key and returns its record, which is then `voided` (there was nothing under the key; no charge can
   * be inserted any more) or `refunded` (there was a charge). Waits for an uncommitted insert of the same key.
   */
  voidKey(key: string, refundIdOf: (transactionId: string) => string): Promise<ChargeRecord>;
  /** The record of a transaction; null for a charge made without a key (or never made). */
  findByTransaction(transactionId: string): Promise<ChargeRecord | null>;
  /** Marks the recorded charge of a transaction refunded (no change if it already is) and returns the record. */
  markRefunded(
    transactionId: string,
    refundIdOf: (transactionId: string) => string,
  ): Promise<ChargeRecord>;
}

interface Row {
  idempotency_key: string;
  state: RecordState;
  transaction_id: string | null;
  currency_code: string | null;
  amount_units: string | null;
  amount_nanos: number | null;
  refund_id: string | null;
}

const COLUMNS =
  'idempotency_key, state, transaction_id, currency_code, amount_units, amount_nanos, refund_id';

function toRecord(row: Row): ChargeRecord {
  return {
    idempotencyKey: row.idempotency_key,
    state: row.state,
    transactionId: row.transaction_id,
    amount:
      row.currency_code === null
        ? null
        : {
            currency_code: row.currency_code,
            units: String(row.amount_units),
            nanos: Number(row.amount_nanos),
          },
    refundId: row.refund_id,
  };
}

async function selectOne(
  db: Queryable,
  column: 'idempotency_key' | 'transaction_id',
  value: string,
): Promise<ChargeRecord | null> {
  const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM charges WHERE ${column} = $1`, [
    value,
  ]);
  return rows.length > 0 ? toRecord(rows[0]) : null;
}

export class PostgresChargeStore implements ChargeStore {
  constructor(private readonly database: OperationRunner) {}

  findByKey(key: string): Promise<ChargeRecord | null> {
    return this.database.run((db) => selectOne(db, 'idempotency_key', key));
  }

  insertCharge(
    key: string,
    amount: RecordedAmount,
    transactionId: string,
  ): Promise<{ record: ChargeRecord; created: boolean }> {
    return this.database.run(async (db) => {
      // ON CONFLICT waits for a concurrent, uncommitted insert of the same key, so the SELECT below sees the winner.
      const { rows } = await db.query<Row>(
        `INSERT INTO charges (idempotency_key, state, transaction_id, currency_code, amount_units, amount_nanos)
         VALUES ($1, 'charged', $2, $3, $4, $5)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING ${COLUMNS}`,
        [key, transactionId, amount.currency_code, amount.units, amount.nanos],
      );
      if (rows.length > 0) return { record: toRecord(rows[0]), created: true };
      const existing = await selectOne(db, 'idempotency_key', key);
      if (!existing) throw new Error('a conflicting charge record disappeared');
      return { record: existing, created: false };
    });
  }

  voidKey(key: string, refundIdOf: (transactionId: string) => string): Promise<ChargeRecord> {
    return this.database.run(async (db) => {
      const { rows } = await db.query<Row>(
        `INSERT INTO charges (idempotency_key, state) VALUES ($1, 'voided')
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING ${COLUMNS}`,
        [key],
      );
      if (rows.length > 0) return toRecord(rows[0]);
      const existing = await selectOne(db, 'idempotency_key', key);
      if (!existing) throw new Error('a conflicting charge record disappeared');
      if (existing.state !== 'charged') return existing;
      return markRefunded(db, existing.transactionId as string, refundIdOf);
    });
  }

  findByTransaction(transactionId: string): Promise<ChargeRecord | null> {
    return this.database.run((db) => selectOne(db, 'transaction_id', transactionId));
  }

  markRefunded(
    transactionId: string,
    refundIdOf: (transactionId: string) => string,
  ): Promise<ChargeRecord> {
    return this.database.run((db) => markRefunded(db, transactionId, refundIdOf));
  }
}

/** charged -> refunded; a record that was refunded meanwhile is returned as it is. */
async function markRefunded(
  db: Queryable,
  transactionId: string,
  refundIdOf: (transactionId: string) => string,
): Promise<ChargeRecord> {
  await db.query(
    `UPDATE charges SET state = 'refunded', refund_id = $2, updated_at = now()
     WHERE transaction_id = $1 AND state = 'charged'`,
    [transactionId, refundIdOf(transactionId)],
  );
  const record = await selectOne(db, 'transaction_id', transactionId);
  if (!record) throw new Error('a charge record disappeared');
  return record;
}
