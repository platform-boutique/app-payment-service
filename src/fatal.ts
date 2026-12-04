/**
 * Uncaught exceptions and unhandled rejections (also while the modules are still loading) become ONE JSON
 * line on stdout, then exit code 1: the stack trace is a string inside it, same field set as the logger.
 * Warnings of the Node process are JSON lines too, instead of plain text on stderr.
 * Imported FIRST by server.ts. Self-contained on purpose (no pino): it must work when other modules fail.
 */
import { scrub, stackOf } from './redaction';
import { resolveTelemetryConfig } from './telemetry-config';

function jsonLine(
  severity: 'warning' | 'error',
  message: string,
  error: unknown,
  env: NodeJS.ProcessEnv,
  now: Date,
): string {
  const c = resolveTelemetryConfig(env);
  const stack = severity === 'error' ? stackOf(error) : undefined;
  return (
    JSON.stringify({
      timestamp: now.toISOString(),
      severity,
      message,
      service: c.serviceName,
      version: c.serviceVersion,
      error: scrub(error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
      ...(stack ? { stack } : {}),
    }) + '\n'
  );
}

export function fatalLine(
  error: unknown,
  message: string,
  env = process.env,
  now = new Date(),
): string {
  return jsonLine('error', message, error, env, now);
}

export function warningLine(warning: Error, env = process.env, now = new Date()): string {
  return jsonLine('warning', 'process warning', warning, env, now);
}

function die(error: unknown, message: string): void {
  try {
    process.stdout.write(fatalLine(error, message));
  } finally {
    process.exit(1);
  }
}

process.on('uncaughtException', (err) => die(err, 'uncaught exception'));
process.on('unhandledRejection', (reason) => die(reason, 'unhandled rejection'));
// Replaces Node's own listener, which prints plain text.
process.removeAllListeners('warning');
process.on('warning', (warning) => void process.stdout.write(warningLine(warning)));
