/**
 * DATABASE_URL and the limits of the connection pool (reads only the env object it is given, plus the certificate
 * files the URL names). Nothing here ever puts the URL or the password into a message.
 */
import { Client } from 'pg';

export const DEFAULT_DB_POOL_MAX = 5;
/** Budget of one database operation: waiting for a connection and running its statements. */
export const DEFAULT_DB_TIMEOUT_MS = 2000;

export interface DatabaseConfig {
  url: string;
  poolMax: number;
  timeoutMs: number;
  /** Strings that must never appear in a log line (the password). */
  secrets: string[];
  /** host:port/database, for the startup log. */
  description: string;
}

export class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConfigError';
  }
}

type Env = Record<string, string | undefined>;

/** A positive integer in 1..max; anything else uses the default. */
function boundedInt(raw: string | undefined, fallback: number, max: number): number {
  const parsed = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

/** null when DATABASE_URL is unset or blank (no charge records); DatabaseConfigError when it cannot be used. */
export function resolveDatabaseConfig(env: Env): DatabaseConfig | null {
  const url = (env.DATABASE_URL ?? '').trim();
  if (url === '') return null;
  if (!/^postgres(ql)?:\/\//i.test(url)) {
    throw new DatabaseConfigError('DATABASE_URL must be a postgres:// or postgresql:// URL');
  }
  let client: Client;
  try {
    client = new Client({ connectionString: url }); // parses the URL and reads sslrootcert; does not connect
  } catch (err) {
    // Only the error code and file path are passed on: a parser message could quote the URL.
    const { code, path } = err as NodeJS.ErrnoException;
    throw new DatabaseConfigError(
      path
        ? `DATABASE_URL names a file that cannot be read (${code}): ${path}`
        : 'DATABASE_URL is not a valid Postgres connection URL (percent-encode special characters of the password)',
    );
  }
  const password = typeof client.password === 'string' ? client.password : '';
  return {
    url,
    poolMax: boundedInt(env.DB_POOL_MAX, DEFAULT_DB_POOL_MAX, 50),
    timeoutMs: boundedInt(env.DB_TIMEOUT_MS, DEFAULT_DB_TIMEOUT_MS, 30000),
    secrets: password ? [password, encodeURIComponent(password)] : [],
    description: `${client.host}:${client.port}/${client.database}`,
  };
}
