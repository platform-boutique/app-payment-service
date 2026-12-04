/**
 * A real Postgres for the tests that need one (TEST-02). Opt-in:
 *
 *   npm run test:integration                 starts and removes its own postgres:17-alpine container (needs docker)
 *   TEST_DATABASE_URL=postgres://... npm test  uses a server that is already there (a user allowed to create databases)
 *
 * Every test database is new and empty. FreezableProxy sits between a client and the server to simulate a database
 * that stops answering without closing anything. All waiting is measured with the monotonic clock.
 */
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import net from 'net';
import { performance } from 'perf_hooks';
import { Client } from 'pg';

const IMAGE = 'postgres:17-alpine';

export const INTEGRATION =
  process.env.PG_INTEGRATION === '1' || Boolean(process.env.TEST_DATABASE_URL);

/** `describe` that is skipped when no Postgres was asked for. */
export const describeWithPostgres = INTEGRATION ? describe : describe.skip;

const docker = (args: string[], timeout = 300000): string =>
  execFileSync('docker', args, { encoding: 'utf8', timeout, stdio: 'pipe' }).trim();

export const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function query<R = Record<string, unknown>>(
  url: string,
  text: string,
  values?: unknown[],
): Promise<R[]> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10000 });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as R[];
  } finally {
    await client.end();
  }
}

async function waitForServer(url: string, ms = 90000): Promise<void> {
  const end = performance.now() + ms;
  for (;;) {
    try {
      await query(url, 'SELECT 1');
      return;
    } catch (err) {
      if (performance.now() > end) throw err;
      await pause(500); // waiting for a container to start
    }
  }
}

export interface TestServer {
  adminUrl: string;
  /** A new, empty database on this server. */
  createDatabase: () => Promise<string>;
  stop: () => Promise<void>;
}

export async function startPostgres(): Promise<TestServer> {
  let adminUrl = process.env.TEST_DATABASE_URL;
  let container: string | null = null;
  if (!adminUrl) {
    container = `payment-pg-test-${process.pid}-${randomBytes(3).toString('hex')}`;
    const password = randomBytes(12).toString('hex');
    docker([
      'run',
      '-d',
      '--name',
      container,
      '--memory',
      '256m',
      '-e',
      `POSTGRES_PASSWORD=${password}`,
      '-p',
      '127.0.0.1::5432',
      IMAGE,
    ]);
    const port = docker(['port', container, '5432/tcp']).split('\n')[0].split(':').pop();
    adminUrl = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
    await waitForServer(adminUrl);
  }
  const server = adminUrl;
  const created: string[] = [];
  return {
    adminUrl: server,
    createDatabase: async () => {
      const name = `t_${randomBytes(6).toString('hex')}`;
      await query(server, `CREATE DATABASE "${name}"`);
      created.push(name);
      const url = new URL(server);
      url.pathname = `/${name}`;
      return url.toString();
    },
    stop: async () => {
      if (container) {
        docker(['rm', '-f', '-v', container], 120000);
        return;
      }
      for (const name of created) await query(server, `DROP DATABASE "${name}" WITH (FORCE)`);
    },
  };
}

/** A TCP forwarder. freeze(): bytes are no longer passed on, nothing is closed (a silent network or server). */
export async function freezableProxy(url: string) {
  const target = new URL(url);
  const sockets: net.Socket[] = [];
  let frozen = false;
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    sockets.push(client, upstream);
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ]) {
      from.on('data', (d) => {
        if (!frozen) to.write(d);
      });
      from.on('error', () => to.destroy());
      from.on('close', () => to.destroy());
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const proxied = new URL(url);
  proxied.hostname = '127.0.0.1';
  proxied.port = String((server.address() as net.AddressInfo).port);
  return {
    url: proxied.toString(),
    freeze: () => {
      frozen = true;
    },
    thaw: () => {
      frozen = false;
    },
    close: () => {
      sockets.forEach((s) => s.destroy());
      server.close();
    },
  };
}
