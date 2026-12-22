import type { Clock } from './clock';
import type { Logger } from './logger';
import { SchemaError } from './migrations';

const FIRST_DELAY_MS = 500;
const MAX_DELAY_MS = 5000;
/** After the first failure only every n-th one is logged. */
const LOG_EVERY = 12;

export interface SchemaWaitOptions {
  migrate: () => Promise<number>;
  logger: Pick<Logger, 'warn'>;
  clock: Pick<Clock, 'sleep'>;
  isStopping: () => boolean;
}

/**
 * Runs the migrations, waiting for a database that is not there yet (retry with backoff). Returns the schema version,
 * or null when the process started to stop first. A SchemaError is not retried.
 */
export async function waitForSchema({
  migrate,
  logger,
  clock,
  isStopping,
}: SchemaWaitOptions): Promise<number | null> {
  let delay = FIRST_DELAY_MS;
  for (let attempt = 0; !isStopping(); attempt++) {
    try {
      return await migrate();
    } catch (err) {
      if (err instanceof SchemaError) throw err;
      if (attempt % LOG_EVERY === 0) {
        logger.warn(
          { attempt: attempt + 1, error: err instanceof Error ? err.message : String(err) },
          'Database not ready, retrying',
        );
      }
    }
    await clock.sleep(delay);
    delay = Math.min(delay * 2, MAX_DELAY_MS);
  }
  return null;
}
