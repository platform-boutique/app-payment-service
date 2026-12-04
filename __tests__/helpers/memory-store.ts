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
}
