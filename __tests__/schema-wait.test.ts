import { SchemaError } from '../src/migrations';
import { waitForSchema } from '../src/schema-wait';
import { FakeClock } from './helpers/fake-clock';

describe('waitForSchema()', () => {
  it('waits for a database that is not there yet, with a bounded backoff and few log lines', async () => {
    const clock = new FakeClock();
    const warnings: unknown[] = [];
    let attempts = 0;
    const version = await waitForSchema({
      migrate: async () => {
        if (++attempts < 8) throw new Error('connection refused');
        return 1;
      },
      logger: { warn: ((o: unknown) => warnings.push(o)) as never },
      clock,
      isStopping: () => false,
    });
    expect(version).toBe(1);
    expect(clock.sleeps).toEqual([500, 1000, 2000, 4000, 5000, 5000, 5000]);
    expect(warnings).toEqual([{ attempt: 1, error: 'connection refused' }]);
  });

  it('does not retry a schema error', async () => {
    const clock = new FakeClock();
    await expect(
      waitForSchema({
        migrate: async () => {
          throw new SchemaError(
            'database schema version 9 is newer than this release supports (1)',
          );
        },
        logger: { warn: (() => undefined) as never },
        clock,
        isStopping: () => false,
      }),
    ).rejects.toBeInstanceOf(SchemaError);
    expect(clock.sleeps).toEqual([]);
  });

  it('gives up when the process is stopping', async () => {
    const clock = new FakeClock();
    let stopping = false;
    const version = await waitForSchema({
      migrate: async () => {
        stopping = true;
        throw new Error('connection refused');
      },
      logger: { warn: (() => undefined) as never },
      clock,
      isStopping: () => stopping,
    });
    expect(version).toBeNull();
  });
});
