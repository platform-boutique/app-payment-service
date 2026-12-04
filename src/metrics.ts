import type { Meter } from '@opentelemetry/api';
import type { PoolStats } from './database';
import type { PaymentReason } from './errors';

/** What the build_info gauge reports (CODE-06): all three come from the environment, see telemetry-config.ts. */
export interface BuildInfo {
  serviceName: string;
  serviceVersion: string;
  serviceCommit: string;
}

/** build_info{service,version,commit} = 1, so a dashboard can show which build runs where. */
export function registerBuildInfo(meter: Meter, info: BuildInfo): void {
  const attributes = {
    service: info.serviceName,
    version: info.serviceVersion,
    commit: info.serviceCommit,
  };
  meter
    .createObservableGauge('build_info', {
      description: 'Build information of the running service, always 1',
    })
    .addCallback((obs) => obs.observe(1, attributes));
}

/** db_pool_connections{state} and friends (OBS-20, DB pool stats); same names as the Go services. */
export function registerPoolMetrics(meter: Meter, stats: () => PoolStats): void {
  meter
    .createObservableGauge('db_pool_connections', {
      description: 'Connections of the database pool by state (acquired = in use, idle)',
    })
    .addCallback((obs) => {
      const s = stats();
      obs.observe(s.inUse, { state: 'acquired' });
      obs.observe(s.idle, { state: 'idle' });
    });
  meter
    .createObservableGauge('db_pool_connections_max', {
      description: 'Configured maximum number of connections of the database pool',
    })
    .addCallback((obs) => obs.observe(stats().max));
  meter
    .createObservableGauge('db_pool_pending_acquires', {
      description: 'Requests waiting for a connection of the database pool',
    })
    .addCallback((obs) => obs.observe(stats().waiting));
}

/** Outcome label of the payments counter: "success", "replayed" or the PaymentReason of the failure (bounded set). */
export type PaymentOutcome = 'success' | 'replayed' | PaymentReason;

/**
 * payment_charges_total{outcome}: one increment per finished Charge call. The label is "success" (money taken),
 * "replayed" (the key was charged before) or one of the PaymentReason values, never card data, ids or free text
 * (OBS-20).
 */
export function createPaymentOutcomeCounter(meter: Meter): (outcome: PaymentOutcome) => void {
  const counter = meter.createCounter('payment_charges_total', {
    description: 'Charge calls by outcome (success, replayed or the failure reason)',
  });
  return (outcome) => counter.add(1, { outcome });
}
