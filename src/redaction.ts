/**
 * Last line of defence for text the code did not write itself (error messages, stack traces): no card number and no
 * password of a connection URL reaches a log line. No imports: fatal.ts must work when other modules fail to load.
 */

/** One line has to stay below the 16 KiB at which container runtimes split it. */
export const MAX_STACK_CHARS = 8000;

// 13-19 digits, optionally grouped by single blanks or dashes, not part of a longer word or number.
const CARD_NUMBER = /(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/g;
const URL_PASSWORD = /(postgres(?:ql)?:\/\/[^\s:/@]*:)[^\s/]+@/gi;

export function scrub(text: string): string {
  return text.replace(URL_PASSWORD, '$1xxxxx@').replace(CARD_NUMBER, '[REDACTED]');
}

/** The stack trace of an error as one scrubbed string (the beginning is kept), or undefined. */
export function stackOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.stack) return undefined;
  return scrub(error.stack).slice(0, MAX_STACK_CHARS);
}

/** Only the "at ..." lines of the stack: for errors whose message must not be logged at all. */
export function framesOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.stack) return undefined;
  const frames = error.stack.split('\n').filter((line) => /^\s+at /.test(line));
  return frames.length > 0 ? scrub(frames.join('\n')).slice(0, MAX_STACK_CHARS) : undefined;
}
