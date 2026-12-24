import { paymentCurrencyTool, type PaymentAmount } from '@leyyo/payment';
import { webhookHmac } from '@leyyo/webhook-signature';

/** A value of a form of Stripe: nested objects and lists become `a[b][0]=...`. */
export type StripeValue =
  string | number | boolean | undefined | StripeFields | readonly StripeValue[];

/** The fields of a form of Stripe. */
export interface StripeFields {
  readonly [key: string]: StripeValue;
}

/** Why a notification of Stripe does not verify, the `reason` of the signature error. */
export type StripeSignatureProblem =
  'no-signature' | 'malformed-signature' | 'signature' | 'timestamp';

/**
 * How Stripe writes what every driver of it needs, for the packages of leyyo that talk to Stripe
 * (`@leyyo/payment-stripe`, `@leyyo/billing-stripe`): the forms, the amounts and the signature.
 */
export interface StripeWire {
  /**
   * The digits Stripe takes for a currency where it differs from ISO 4217; `undefined` where it
   * does not.
   */
  exponentOf(currency: string): number | undefined;
  /** A form of Stripe: `a[b][0][c]=v`, `undefined` left out. */
  encode(fields: StripeFields): string;
  /** An amount of Stripe in ISO 4217 minor units; `undefined` when it cannot be read. */
  moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined;
  /**
   * Checks `Stripe-Signature`: `t=<seconds>,v1=<hex>[,v1=...]`, the HMAC-SHA256 of
   * `<t>.<raw body>` with the webhook's signing secret; any `v1` that matches (several during a
   * secret's roll), the timestamp within `toleranceMs`. `undefined` for one that verifies.
   */
  signatureProblem(
    header: string | undefined,
    body: Uint8Array,
    secret: string,
    toleranceMs: number,
  ): StripeSignatureProblem | undefined;
}

/**
 * The digits Stripe takes for a currency where it differs from ISO 4217: ISK and UGX as two
 * decimals (always `00`), MGA as none.
 */
const EXPONENTS: Readonly<Record<string, number>> = { ISK: 2, UGX: 2, MGA: 0 };

class StripeWireImpl implements StripeWire {
  exponentOf(currency: string): number | undefined {
    return EXPONENTS[currency];
  }

  encode(fields: StripeFields): string {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      this._add(form, key, value);
    }
    return form.toString();
  }

  moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof value !== 'number' || typeof currency !== 'string') {
      return undefined;
    }
    const code = currency.toUpperCase();
    const iso = paymentCurrencyTool.findExponent(code);
    const scaled =
      iso === undefined ? value : paymentCurrencyTool.rescale(value, EXPONENTS[code] ?? iso, iso);
    return scaled === undefined ? undefined : { value: scaled, currency: code };
  }

  signatureProblem(
    header: string | undefined,
    body: Uint8Array,
    secret: string,
    toleranceMs: number,
  ): StripeSignatureProblem | undefined {
    if (header === undefined) {
      return 'no-signature';
    }
    const parts = header.split(',').map((p) => p.trim().split('='));
    const timestamp = parts.find(([k]) => k === 't')?.[1];
    const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
    if (timestamp === undefined || signatures.length === 0) {
      return 'malformed-signature';
    }
    const expected = webhookHmac.hmac(
      'sha256',
      secret,
      Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), body]),
      'hex',
    );
    if (!signatures.some((s) => webhookHmac.isEqual(expected, s))) {
      return 'signature';
    }
    return webhookHmac.isFresh(timestamp, toleranceMs) ? undefined : 'timestamp';
  }

  /** Appends a value under its key, nested ones under `key[...]`. */
  private _add(form: URLSearchParams, key: string, value: StripeValue): void {
    if (value === undefined) {
      return;
    }
    if (Array.isArray(value)) {
      (value as readonly StripeValue[]).forEach((v, index) => {
        this._add(form, `${key}[${String(index)}]`, v);
      });
    } else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as StripeFields)) {
        this._add(form, `${key}[${k}]`, v);
      }
    } else {
      form.append(key, String(value));
    }
  }
}

/** The forms, amounts and signatures of Stripe. */
export const stripeWire: StripeWire = new StripeWireImpl();
