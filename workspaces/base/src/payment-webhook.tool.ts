import { createHmac, timingSafeEqual } from 'node:crypto';

/** The digest algorithms of the providers' signatures. */
export type PaymentHmacAlgorithm = 'sha1' | 'sha256' | 'sha512';

/**
 * What the drivers share to verify a notification: an HMAC of the body, a comparison in constant
 * time and a check of the timestamp. Never compare a signature with `===`: its time tells an
 * attacker how many characters were right.
 * @see RFC 2104
 */
export interface PaymentWebhookTool {
  /** The HMAC of `data` with `key`, as hex or base64 text. */
  hmac(
    algorithm: PaymentHmacAlgorithm,
    key: string | Uint8Array,
    data: string | Uint8Array,
    encoding: 'hex' | 'base64',
  ): string;
  /**
   * Whether two signatures are equal, compared in constant time; `false` for different lengths
   * (which an attacker learns anyway) and for `undefined`.
   */
  isEqual(expected: string, given: string | undefined): boolean;
  /**
   * Whether a timestamp of a notification (seconds since the epoch) is within `toleranceMs` of now,
   * either way; `false` for one that is no number.
   */
  isFresh(timestampS: number | string | undefined, toleranceMs: number, nowMs?: number): boolean;
}

class PaymentWebhookToolImpl implements PaymentWebhookTool {
  hmac(
    algorithm: PaymentHmacAlgorithm,
    key: string | Uint8Array,
    data: string | Uint8Array,
    encoding: 'hex' | 'base64',
  ): string {
    return createHmac(algorithm, key).update(data).digest(encoding);
  }

  isEqual(expected: string, given: string | undefined): boolean {
    if (given === undefined) {
      return false;
    }
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(given, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  isFresh(
    timestampS: number | string | undefined,
    toleranceMs: number,
    nowMs = Date.now(),
  ): boolean {
    const seconds = typeof timestampS === 'string' ? Number(timestampS) : timestampS;
    if (
      seconds === undefined ||
      !Number.isFinite(seconds) ||
      (typeof timestampS === 'string' && !/^\d+$/.test(timestampS))
    ) {
      return false;
    }
    return Math.abs(nowMs - seconds * 1000) <= toleranceMs;
  }
}

/** The checks of the drivers' notifications. */
export const paymentWebhookTool: PaymentWebhookTool = new PaymentWebhookToolImpl();
