import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentRazorpayConfig`, its token in `.configure(...)`. */
export const PAYMENT_RAZORPAY_CONFIG = FQN.of('PaymentRazorpayConfig');

/** The address of Razorpay's API when the options give none. */
export const PAYMENT_RAZORPAY_BASE_URL = 'https://api.razorpay.com';

/** The options of a Razorpay connection: the API key and the webhook's secret. */
export interface PaymentRazorpayOptions extends PaymentOptions {
  /** The Key ID (`rzp_test_...`, `rzp_live_...`), the user of Basic authentication. */
  readonly keyId: string;
  /** The Key Secret, the password of Basic authentication. */
  readonly keySecret: string;
  /** The secret of the webhook, set in the Dashboard; `verify` needs it. */
  readonly webhookSecret?: string | undefined;
  /** The address of the API; `https://api.razorpay.com` when missing (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Razorpay connection, `PAYMENT_RAZORPAY_*`, read only when a connection uses it
 * (`.configure(PAYMENT_RAZORPAY_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_RAZORPAY_CONFIG, { prefix: 'PAYMENT_RAZORPAY', onDemand: true })
export class PaymentRazorpayConfig implements PaymentRazorpayOptions {
  /** `PAYMENT_RAZORPAY_KEY_ID`: the Key ID. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  keyId!: string;
  /** `PAYMENT_RAZORPAY_KEY_SECRET`: the Key Secret. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  keySecret!: string;
  /** `PAYMENT_RAZORPAY_WEBHOOK_SECRET`: the secret of the webhook. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `PAYMENT_RAZORPAY_BASE_URL`: the address of the API; `https://api.razorpay.com` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_RAZORPAY_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_RAZORPAY_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_RAZORPAY_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
