import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { BillingOptions } from '@leyyo/billing';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BillingStripeConfig`, its token in `.configure(...)`. */
export const BILLING_STRIPE_CONFIG = FQN.of('BillingStripeConfig');

/** The address of Stripe's API when the options give none. */
export const BILLING_STRIPE_BASE_URL = 'https://api.stripe.com';

/**
 * `Stripe-Version` when the options give none: the version the driver was written against. The
 * fields of a subscription and an invoice moved between versions, so the account's default never
 * decides; make the webhook endpoint with the same version.
 */
export const BILLING_STRIPE_API_VERSION = '2026-12-16.endive';

/** The options of a Stripe Billing connection: a secret or restricted key, and the webhook's secret. */
export interface BillingStripeOptions extends BillingOptions {
  /** The secret key (`sk_live_...`, `sk_test_...`) or a restricted key (`rk_...`). */
  readonly secretKey: string;
  /** The signing secret of the webhook endpoint (`whsec_...`); `verify` needs it. */
  readonly webhookSecret?: string | undefined;
  /** `Stripe-Version` of every request; `BILLING_STRIPE_API_VERSION` when missing. */
  readonly apiVersion?: string | undefined;
  /** The address of the API; `https://api.stripe.com` when missing (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Stripe billing connection, `BILLING_STRIPE_*`, read only when a connection uses it
 * (`.configure(BILLING_STRIPE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(BILLING_STRIPE_CONFIG, { prefix: 'BILLING_STRIPE', onDemand: true })
export class BillingStripeConfig implements BillingStripeOptions {
  /** `BILLING_STRIPE_SECRET_KEY`: the secret or restricted key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  secretKey!: string;
  /** `BILLING_STRIPE_WEBHOOK_SECRET`: the signing secret of the webhook endpoint. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `BILLING_STRIPE_API_VERSION`: `Stripe-Version`; the driver's when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  apiVersion: string | undefined;
  /** `BILLING_STRIPE_BASE_URL`: the address of the API; `https://api.stripe.com` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `BILLING_STRIPE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /** `BILLING_STRIPE_WEBHOOK_TOLERANCE_MS`: how old a signed notification may be; 5 minutes when missing. */
  @Field('leyyo.core.Integer | undefined')
  webhookToleranceMs: number | undefined;
  /**
   * `BILLING_STRIPE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `BILLING_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `BILLING_STRIPE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
