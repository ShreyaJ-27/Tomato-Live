import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors.js';

export const TOLERANCE_SECONDS = 300;

const rejected = (code: string, message: string) => new AppError(401, code, message);

export const sign = (rawBody: string, timestamp: number, secret: string): string =>
  createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');

/**
 * Checks `X-Signature: t=<unix seconds>,v1=<hex HMAC of "<t>.<raw body>">`.
 * The time is part of the signed text, so an attacker cannot refresh an old event.
 */
export function verifySignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): void {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i.exec(header?.replace(/\s/g, '') ?? '');
  if (!match) throw rejected('INVALID_SIGNATURE', 'X-Signature is missing or malformed');

  const timestamp = Number(match[1]);
  const received = Buffer.from(match[2]!, 'hex');
  const expected = Buffer.from(sign(rawBody, timestamp, secret), 'hex');
  // timingSafeEqual takes the same time for any wrong value, so it leaks no hints.
  if (!timingSafeEqual(received, expected)) {
    throw rejected('INVALID_SIGNATURE', 'The signature does not match the body');
  }
  if (Math.abs(nowSeconds - timestamp) > TOLERANCE_SECONDS) {
    throw rejected('STALE_SIGNATURE', 'The event is too old or too far in the future');
  }
}
