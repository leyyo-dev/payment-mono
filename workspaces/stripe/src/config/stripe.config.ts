import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentStripeConfig`, its token in `.configure(...)`. */
export const PAYMENT_STRIPE_CONFIG = FQN.of('PaymentStripeConfig');

/** The address of Stripe's API when the options give none. */
export const PAYMENT_STRIPE_BASE_URL = 'https://api.stripe.com';

/** The options of a Stripe connection: a secret or restricted key, and the webhook's secret. */
export interface PaymentStripeOptions extends PaymentOptions {
  /** The secret key (`sk_live_...`, `sk_test_...`) or a restricted key (`rk_...`). */
  readonly secretKey: string;
  /** The signing secret of the webhook endpoint (`whsec_...`); `verify` needs it. */
  readonly webhookSecret?: string | undefined;
  /** `Stripe-Version` of every request; the account's default version when missing. */
  readonly apiVersion?: string | undefined;
  /** The address of the API; `https://api.stripe.com` when missing (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Stripe connection, `PAYMENT_STRIPE_*`, read only when a connection uses it
 * (`.configure(PAYMENT_STRIPE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_STRIPE_CONFIG, { prefix: 'PAYMENT_STRIPE', onDemand: true })
export class PaymentStripeConfig implements PaymentStripeOptions {
  /** `PAYMENT_STRIPE_SECRET_KEY`: the secret or restricted key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  secretKey!: string;
  /** `PAYMENT_STRIPE_WEBHOOK_SECRET`: the signing secret of the webhook endpoint. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `PAYMENT_STRIPE_API_VERSION`: `Stripe-Version`; the account's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  apiVersion: string | undefined;
  /** `PAYMENT_STRIPE_BASE_URL`: the address of the API; `https://api.stripe.com` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_STRIPE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /** `PAYMENT_STRIPE_WEBHOOK_TOLERANCE_MS`: how old a signed notification may be; 5 minutes when missing. */
  @Field('leyyo.core.Integer | undefined')
  webhookToleranceMs: number | undefined;
  /**
   * `PAYMENT_STRIPE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_STRIPE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
