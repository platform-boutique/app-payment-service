import { InvalidRequest } from './errors';

export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export const isValidIdempotencyKey = (key: string): boolean => KEY.test(key);

/**
 * The key is chosen by the caller (checkout: the order id). It is stored and logged, so it must never be a session
 * token or carry personal or card data. Throws InvalidRequest without echoing the value.
 */
export function assertValidIdempotencyKey(key: string): void {
  if (!isValidIdempotencyKey(key)) {
    throw new InvalidRequest(
      `idempotency_key must be 1-${MAX_IDEMPOTENCY_KEY_LENGTH} characters of A-Z a-z 0-9 . _ : -`,
    );
  }
}
