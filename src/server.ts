import './fatal'; // first: uncaught errors, also while loading, are one JSON line
import {
  flushTelemetry,
  observeDatabasePool,
  recordPaymentOutcome,
  startRpcMetrics,
  telemetryConfig,
} from './telemetry'; // must be first — instruments before anything else loads
import path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { createLogger } from './logger';
import { makeHandlers } from './handlers';
import { addReflection } from './reflection';
import { createHealth, createShutdown, drainTimeoutFromEnv } from './lifecycle';
import { systemClock } from './clock';
import { PostgresChargeStore } from './charge-store';
import { Database } from './database';
import { resolveDatabaseConfig, type DatabaseConfig } from './database-config';
import { waitForSchema } from './schema-wait';

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const logger = createLogger(telemetryConfig.serviceName, undefined, {
  version: telemetryConfig.serviceVersion,
});

// ---------------------------------------------------------------------------
// Proto loading
// ---------------------------------------------------------------------------

const PAYMENT_PROTO_PATH = path.join(__dirname, '../proto/payment.proto');
const HEALTH_PROTO_PATH = path.join(__dirname, '../proto/health.proto');

function loadDefinition(protoPath: string) {
  return protoLoader.loadSync(protoPath, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
}

const paymentDefinition = loadDefinition(PAYMENT_PROTO_PATH);
const healthDefinition = loadDefinition(HEALTH_PROTO_PATH);
const paymentProto = (grpc.loadPackageDefinition(paymentDefinition) as any).hipstershop;
const healthProto = (grpc.loadPackageDefinition(healthDefinition) as any).grpc.health.v1;

// ---------------------------------------------------------------------------
// Database (charge records) and gRPC handlers (src/handlers.ts). Without DATABASE_URL there are no records.
// ---------------------------------------------------------------------------

function databaseConfig(): DatabaseConfig | null {
  try {
    return resolveDatabaseConfig(process.env);
  } catch (err) {
    logger.error({ error: err }, 'startup failed');
    process.exit(1);
  }
}

const dbConfig = databaseConfig();
const database = dbConfig
  ? new Database(dbConfig, (error) => logger.warn({ error }, 'Database connection lost'))
  : null;
if (database) observeDatabasePool(() => database.stats());
const records = database ? new PostgresChargeStore(database) : null;
const handlers = makeHandlers({ logger, startRpcMetrics, recordPaymentOutcome, records });

// With a database the service is NOT_SERVING until the schema is ready, so that a rollout does not replace working
// pods by pods that cannot reach it. A later database outage does not change it (calls without records still work).
const health = createHealth(database === null);
let stopping = false;

async function prepareDatabase(db: Database): Promise<void> {
  try {
    const version = await waitForSchema({
      migrate: () => db.migrate(),
      logger,
      clock: systemClock,
      isStopping: () => stopping,
    });
    if (version === null || stopping) return;
    health.setServing(true);
    logger.info({ schema_version: version }, 'Database ready');
  } catch (err) {
    logger.error({ error: err }, 'startup failed');
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

function main(): void {
  const port = process.env.PORT ?? '50051';

  const server = new grpc.Server();
  server.addService(paymentProto.PaymentService.service, handlers);
  server.addService(healthProto.Health.service, { check: health.check });
  addReflection(server, paymentDefinition, healthDefinition);

  server.bindAsync(`[::]:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
    if (err) {
      logger.error({ error: err }, 'Failed to bind gRPC server');
      process.exit(1);
    }
    logger.info(
      {
        commit: telemetryConfig.serviceCommit,
        port: boundPort,
        telemetry: telemetryConfig.telemetryReason,
        profiling: telemetryConfig.profilingReason,
        database: dbConfig ? dbConfig.description : 'off: no DATABASE_URL',
      },
      'starting',
    );
    if (database) {
      void prepareDatabase(database);
    } else {
      logger.warn('DATABASE_URL is not set: idempotency keys are accepted but not recorded');
    }
  });

  // SIGTERM/SIGINT: health -> NOT_SERVING, wait for in-flight calls (tryShutdown, bounded),
  // flush telemetry, exit 0. A second signal is not intercepted and kills the process.
  const shutdown = createShutdown({
    server,
    health,
    closeDatabase: database ? () => database.close() : undefined,
    flushTelemetry,
    exit: process.exit,
    logger,
    drainTimeoutMs: drainTimeoutFromEnv(),
  });
  const stop = () => {
    stopping = true;
    void shutdown();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main();
