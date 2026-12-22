/** Holds a Charge between its lookup and its write: the window in which an earlier call is "still in flight". */
import type { ChargeStore, RecordedAmount } from '../../src/charge-store';

export function gatedStore(inner: ChargeStore) {
  let open: () => void = () => undefined;
  let arrived: () => void = () => undefined;
  const gate = new Promise<void>((r) => (open = r));
  const waiting = new Promise<void>((r) => (arrived = r));
  const store: ChargeStore = {
    findByKey: (key) => inner.findByKey(key),
    voidKey: (key, refundIdOf) => inner.voidKey(key, refundIdOf),
    findByTransaction: (tx) => inner.findByTransaction(tx),
    markRefunded: (tx, refundIdOf) => inner.markRefunded(tx, refundIdOf),
    insertCharge: async (key: string, amount: RecordedAmount, transactionId: string) => {
      arrived();
      await gate;
      return inner.insertCharge(key, amount, transactionId);
    },
  };
  return { store, waiting, open: () => open() };
}
