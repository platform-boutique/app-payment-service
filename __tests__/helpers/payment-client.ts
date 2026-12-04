/** A promise-based gRPC client of PaymentService for the tests. */
import path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

export interface ChargeReply {
  transaction_id: string;
  idempotency_recorded: boolean;
}

export interface StatusReply {
  state: string;
  transaction_id: string;
  refund_id: string;
  amount: { currency_code: string; units: string; nanos: number } | null;
}

export interface PaymentClient {
  charge: (request: unknown, deadlineMs?: number) => Promise<ChargeReply>;
  getChargeStatus: (request: unknown, deadlineMs?: number) => Promise<StatusReply>;
  voidCharge: (request: unknown, deadlineMs?: number) => Promise<StatusReply>;
  refund: (request: unknown, deadlineMs?: number) => Promise<{ refund_id: string }>;
  close: () => void;
}

export function paymentClient(address: string): PaymentClient {
  const def = protoLoader.loadSync(path.join(__dirname, '../../proto/payment.proto'), {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const proto = (grpc.loadPackageDefinition(def) as any).hipstershop;
  const raw = new proto.PaymentService(address, grpc.credentials.createInsecure());
  const unary =
    <T>(method: string) =>
    (request: unknown, deadlineMs = 15000): Promise<T> =>
      new Promise((resolve, reject) =>
        raw[method](
          request,
          new grpc.Metadata(),
          { deadline: Date.now() + deadlineMs },
          (err: grpc.ServiceError | null, res: T) => (err ? reject(err) : resolve(res)),
        ),
      );
  return {
    charge: unary<ChargeReply>('charge'),
    getChargeStatus: unary<StatusReply>('getChargeStatus'),
    voidCharge: unary<StatusReply>('voidCharge'),
    refund: unary<{ refund_id: string }>('refund'),
    close: () => raw.close(),
  };
}
