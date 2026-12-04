import {
  DatabaseConfigError,
  DEFAULT_DB_POOL_MAX,
  DEFAULT_DB_TIMEOUT_MS,
  resolveDatabaseConfig,
} from '../src/database-config';

const URL_OK = 'postgres://payment:s3cr%40t@db.example:5433/payment';

describe('resolveDatabaseConfig()', () => {
  it.each([[{}], [{ DATABASE_URL: '' }], [{ DATABASE_URL: '   ' }]])(
    '%j means no database',
    (env) => {
      expect(resolveDatabaseConfig(env)).toBeNull();
    },
  );

  it('defaults, and the description carries no credentials', () => {
    const c = resolveDatabaseConfig({ DATABASE_URL: URL_OK })!;
    expect(c).toMatchObject({
      poolMax: DEFAULT_DB_POOL_MAX,
      timeoutMs: DEFAULT_DB_TIMEOUT_MS,
      description: 'db.example:5433/payment',
    });
    expect(c.secrets).toContain('s3cr@t');
  });

  it.each([
    ['3', 3],
    ['0', DEFAULT_DB_POOL_MAX],
    ['-1', DEFAULT_DB_POOL_MAX],
    ['1000', DEFAULT_DB_POOL_MAX],
    ['many', DEFAULT_DB_POOL_MAX],
  ])('DB_POOL_MAX=%s -> %d', (raw, want) => {
    expect(resolveDatabaseConfig({ DATABASE_URL: URL_OK, DB_POOL_MAX: raw })!.poolMax).toBe(want);
  });

  it.each([
    ['750', 750],
    ['', DEFAULT_DB_TIMEOUT_MS],
    ['1.5', DEFAULT_DB_TIMEOUT_MS],
    ['600000', DEFAULT_DB_TIMEOUT_MS],
  ])('DB_TIMEOUT_MS=%s -> %d', (raw, want) => {
    expect(resolveDatabaseConfig({ DATABASE_URL: URL_OK, DB_TIMEOUT_MS: raw })!.timeoutMs).toBe(
      want,
    );
  });

  it.each([
    'db.example:5432/payment',
    'mysql://u:hunter2@h/db',
    'postgres://u:hunter2@h:notaport/db',
    'postgres://u:hunter2#x@h/db',
  ])('%s is refused without quoting it', (url) => {
    const attempt = () => resolveDatabaseConfig({ DATABASE_URL: url });
    expect(attempt).toThrow(DatabaseConfigError);
    expect(attempt).not.toThrow(/hunter2/);
  });

  it('sslmode=verify-full with a CA file that is not there names the file, not the password', () => {
    const attempt = () =>
      resolveDatabaseConfig({
        DATABASE_URL: `${URL_OK}?sslmode=verify-full&sslrootcert=/nonexistent/ca.pem`,
      });
    expect(attempt).toThrow(/\/nonexistent\/ca\.pem/);
    expect(attempt).not.toThrow(/s3cr/);
  });
});
