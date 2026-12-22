/**
 * An in-memory stand-in for PostgresChargeStore, for the tests where the database is not the subject. The store
 * contract (__tests__/helpers/store-contract.ts) runs against both, so the two cannot drift apart.
 */
import type { ChargeRecord, ChargeStore, RecordedAmount } from '../../src/charge-store';
import { StoreUnavailable } from '../../src/database';

export class MemoryStore implements ChargeStore {
  readonly records = new Map<string, ChargeRecord>();
  /** true: every operation fails as if the database were away. */
  down = false;

  private check(): void {
    if (this.down) throw new StoreUnavailable('Error [ECONNREFUSED]: connect refused');
  }

  async findByKey(key: string): Promise<ChargeRecord | null> {
    this.check();
    return this.records.get(key) ?? null;
  }

  async insertCharge(key: string, amount: RecordedAmount, transactionId: string) {
    this.check();
    const existing = this.records.get(key);
    if (existing) return { record: existing, created: false };
    const record: ChargeRecord = {
      idempotencyKey: key,
      state: 'charged',
      transactionId,
      amount: { ...amount },
      refundId: null,
    };
    this.records.set(key, record);
    return { record, created: true };
  }

  async voidKey(key: string, refundIdOf: (transactionId: string) => string) {
    this.check();
    const existing = this.records.get(key);
    if (!existing) {
      const voided: ChargeRecord = {
        idempotencyKey: key,
        state: 'voided',
        transactionId: null,
        amount: null,
        refundId: null,
      };
      this.records.set(key, voided);
      return voided;
    }
    return existing.state === 'charged' ? this.refunded(existing, refundIdOf) : existing;
  }

  async findByTransaction(transactionId: string) {
    this.check();
    return [...this.records.values()].find((r) => r.transactionId === transactionId) ?? null;
  }

  async markRefunded(transactionId: string, refundIdOf: (transactionId: string) => string) {
    const record = await this.findByTransaction(transactionId);
    if (!record) throw new Error('a charge record disappeared');
    return record.state === 'charged' ? this.refunded(record, refundIdOf) : record;
  }

  private refunded(record: ChargeRecord, refundIdOf: (transactionId: string) => string) {
    const next: ChargeRecord = {
      ...record,
      state: 'refunded',
      refundId: refundIdOf(record.transactionId as string),
    };
    this.records.set(record.idempotencyKey, next);
    return next;
  }
}
