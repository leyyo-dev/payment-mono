import { paymentCurrencyTool, type PaymentAmount } from '@leyyo/payment';
import { webhookHmac } from '@leyyo/webhook-signature';

/** Why a notification of Paddle does not verify, the `reason` of the signature error. */
export type PaddleSignatureProblem =
  'no-signature' | 'malformed-signature' | 'signature' | 'timestamp';

/**
 * How Paddle writes what every driver of it needs, for the packages of leyyo that talk to Paddle
 * (`@leyyo/payment-paddle`, `@leyyo/billing-paddle`): the amounts and the signature.
 */
export interface PaddleWire {
  /** An amount of Paddle (a string of the lowest denomination); `undefined` when unreadable. */
  moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined;
  /**
   * Checks `Paddle-Signature`: `ts=<seconds>;h1=<hex>[;h1=...]`, the HMAC-SHA256 of
   * `<ts>:<raw body>` with the destination's secret key; any `h1` that matches (several while a
   * secret is rotated), the timestamp within `toleranceMs`. `undefined` for one that verifies.
   */
  signatureProblem(
    header: string | undefined,
    body: Uint8Array,
    secret: string,
    toleranceMs: number,
  ): PaddleSignatureProblem | undefined;
}

/** Digits only: Paddle's amounts are strings of the lowest denomination. */
const DIGITS = /^\d+$/;

class PaddleWireImpl implements PaddleWire {
  moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof value !== 'string' || !DIGITS.test(value) || typeof currency !== 'string') {
      return undefined;
    }
    const minor = Number(value);
    return Number.isSafeInteger(minor) && paymentCurrencyTool.isKnown(currency)
      ? { value: minor, currency }
      : undefined;
  }

  signatureProblem(
    header: string | undefined,
    body: Uint8Array,
    secret: string,
    toleranceMs: number,
  ): PaddleSignatureProblem | undefined {
    if (header === undefined) {
      return 'no-signature';
    }
    const parts = header.split(';').map((p) => p.trim().split('='));
    const ts = parts.find(([k]) => k === 'ts')?.[1];
    const signatures = parts.filter(([k]) => k === 'h1').map(([, v]) => v);
    if (ts === undefined || signatures.length === 0) {
      return 'malformed-signature';
    }
    const expected = webhookHmac.hmac(
      'sha256',
      secret,
      Buffer.concat([Buffer.from(`${ts}:`, 'utf8'), body]),
      'hex',
    );
    if (!signatures.some((s) => webhookHmac.isEqual(expected, s))) {
      return 'signature';
    }
    return webhookHmac.isFresh(ts, toleranceMs) ? undefined : 'timestamp';
  }
}

/** The amounts and signatures of Paddle. */
export const paddleWire: PaddleWire = new PaddleWireImpl();
