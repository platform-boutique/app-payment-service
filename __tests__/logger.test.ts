import { context, INVALID_SPAN_CONTEXT, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { createLogger, levelFromEnv, severityOf } from '../src/logger';
import { fatalLine, warningLine } from '../src/fatal';
import { framesOf, MAX_STACK_CHARS, scrub } from '../src/redaction';

class DeprecationWarning extends Error {
  name = 'DeprecationWarning';
}

function capture(opts: Parameters<typeof createLogger>[2] = {}) {
  const lines: string[] = [];
  const logger = createLogger(
    'payment-service',
    { write: (l: string) => void lines.push(l) },
    {
      version: '1.2.3',
      now: () => new Date('2026-11-13T10:00:00.123Z'),
      ...opts,
    },
  );
  return { logger, parsed: () => lines.map((l) => JSON.parse(l)) };
}

describe('log shape', () => {
  it('golden line outside a span: no trace ids', () => {
    const { logger, parsed } = capture();
    logger.warn({ card: 'visa-1111' }, 'Charge failed');
    expect(parsed()).toEqual([
      {
        severity: 'warning',
        timestamp: '2026-11-13T10:00:00.123Z',
        service: 'payment-service',
        version: '1.2.3',
        card: 'visa-1111',
        message: 'Charge failed',
      },
    ]);
  });

  it.each([
    ['debug', 'debug'],
    ['info', 'info'],
    ['warn', 'warning'],
    ['error', 'error'],
    ['fatal', 'error'],
    ['trace', 'debug'],
  ])('pino %s -> severity %s', (label, want) => {
    expect(severityOf(label)).toBe(want);
  });

  it('an Error becomes one string, its stack a string inside the same object', () => {
    const { logger, parsed } = capture();
    logger.error({ error: new TypeError('boom') }, 'failed');
    logger.error(new RangeError('bare'), 'failed too');
    const [a, b] = parsed();
    expect(a.error).toBe('TypeError: boom');
    expect(a.stack).toMatch(/^TypeError: boom\n\s+at /);
    expect(b.error).toBe('RangeError: bare');
    expect(b.stack).toMatch(/^RangeError: bare\n\s+at /);
  });

  it('an expected failure (a string) has no stack', () => {
    const { logger, parsed } = capture();
    logger.warn({ error: 'card_declined' }, 'Charge failed');
    expect(parsed()[0]).not.toHaveProperty('stack');
  });

  it('card numbers and database passwords are removed from errors and stacks', () => {
    const { logger, parsed } = capture();
    const error = new Error(
      'card 4111111111111111 / 4000-0000-0000-0002, postgres://payment:hunter2@db:5432/payment',
    );
    logger.error({ error }, 'failed');
    const line = JSON.stringify(parsed()[0]);
    expect(line).not.toMatch(/4111111111111111|0000-0000|hunter2/);
    expect(parsed()[0].error).toBe(
      'Error: card [REDACTED] / [REDACTED], postgres://payment:xxxxx@db:5432/payment',
    );
  });

  it('leaves transaction ids, trace ids and short numbers alone', () => {
    const text =
      'tx 6f1d3c0e-5b7a-4c1e-9a52-123456789012 trace 0af7651916cd43dd8448eb211c80319c port 5432 line 1:23';
    expect(scrub(text)).toBe(text);
  });

  it('a stack is bounded, and frames alone carry no message', () => {
    const error = new Error('secret detail');
    error.stack = `Error: secret detail\n${'    at f (file.ts:1:1)\n'.repeat(2000)}`;
    const { logger, parsed } = capture();
    logger.error({ error }, 'failed');
    expect(parsed()[0].stack.length).toBe(MAX_STACK_CHARS);
    expect(framesOf(error)).not.toContain('secret detail');
  });

  it('uncaught errors and process warnings are one JSON line', () => {
    const fatal = fatalLine(new Error('boom\nsecond line'), 'uncaught exception', {});
    expect(fatal.trimEnd()).not.toContain('\n');
    expect(JSON.parse(fatal)).toMatchObject({
      severity: 'error',
      error: 'Error: boom\nsecond line',
      stack: expect.stringContaining('    at '),
    });
    const warning = warningLine(new DeprecationWarning('old thing'), {});
    expect(warning.trimEnd()).not.toContain('\n');
    expect(JSON.parse(warning)).toMatchObject({
      severity: 'warning',
      message: 'process warning',
      error: 'DeprecationWarning: old thing',
    });
  });

  it('card data stays redacted', () => {
    const { logger, parsed } = capture();
    logger.info({ credit_card: { credit_card_number: '4242424242424242' } }, 'x');
    expect(JSON.stringify(parsed())).not.toContain('4242424242424242');
  });

  it.each([
    [undefined, 'info'],
    ['', 'info'],
    ['debug', 'debug'],
    [' WARNING ', 'warn'],
    ['warn', 'warn'],
    ['error', 'error'],
    ['verbose', 'info'],
  ])('LOG_LEVEL %j -> %s', (raw, want) => {
    expect(levelFromEnv(raw === undefined ? {} : { LOG_LEVEL: raw })).toBe(want);
  });

  it('LOG_LEVEL filters', () => {
    const { logger, parsed } = capture({ level: 'warn' });
    logger.info('hidden');
    logger.warn('shown');
    expect(parsed().map((l) => l.message)).toEqual(['shown']);
  });
});

describe('trace correlation', () => {
  const cm = new AsyncLocalStorageContextManager().enable();
  beforeAll(() => context.setGlobalContextManager(cm));
  afterAll(() => context.disable());

  it('trace_id and span_id inside a span (also after an await), absent outside', async () => {
    const tracer = new BasicTracerProvider().getTracer('t');
    const { logger, parsed } = capture();
    logger.info('before');
    await tracer.startActiveSpan('work', async (span) => {
      logger.info('inside');
      await new Promise((r) => setTimeout(r, 1));
      logger.info('after await');
      const ctx = span.spanContext();
      expect(parsed()[1]).toMatchObject({ trace_id: ctx.traceId, span_id: ctx.spanId });
      expect(parsed()[2]).toMatchObject({ trace_id: ctx.traceId, span_id: ctx.spanId });
      expect(ctx.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(ctx.spanId).toMatch(/^[0-9a-f]{16}$/);
      span.end();
    });
    logger.info('outside');
    const lines = parsed();
    expect(lines[0]).not.toHaveProperty('trace_id');
    expect(lines[3]).not.toHaveProperty('trace_id');
    expect(lines[3]).not.toHaveProperty('span_id');
  });

  it('a non-recording invalid span writes no ids', () => {
    const { logger, parsed } = capture();
    context.with(trace.setSpan(context.active(), trace.wrapSpanContext(INVALID_SPAN_CONTEXT)), () =>
      logger.info('x'),
    );
    expect(parsed()[0]).not.toHaveProperty('trace_id');
  });
});

describe('fatal line', () => {
  it('is one JSON object in the shared shape', () => {
    const line = fatalLine(
      new Error('bad port'),
      'uncaught exception',
      {},
      new Date('2026-11-13T10:00:00.000Z'),
    );
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({
      timestamp: '2026-11-13T10:00:00.000Z',
      severity: 'error',
      message: 'uncaught exception',
      service: 'payment-service',
      version: 'dev',
      error: 'Error: bad port',
      stack: expect.stringMatching(/^Error: bad port\n\s+at /),
    });
  });
});
