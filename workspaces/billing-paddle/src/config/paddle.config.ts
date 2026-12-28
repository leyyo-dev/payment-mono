import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { BillingOptions } from '@leyyo/billing';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BillingPaddleConfig`, its token in `.configure(...)`. */
export const BILLING_PADDLE_CONFIG = FQN.of('BillingPaddleConfig');

/** The address of Paddle's live API. */
export const BILLING_PADDLE_BASE_URL = 'https://api.paddle.com';

/** The address of Paddle's sandbox API. */
export const BILLING_PADDLE_SANDBOX_URL = 'https://sandbox-api.paddle.com';

/** `Paddle-Version` when the options give none: the version the driver was written against. */
export const BILLING_PADDLE_API_VERSION = '1';

/** The options of a Paddle Billing connection: the API key and the notification destination's secret. */
export interface BillingPaddleOptions extends BillingOptions {
  /** The API key (`pdl_live_apikey_...` or `pdl_sdbx_apikey_...`). */
  readonly apiKey: string;
  /** The secret key of the notification destination; `verify` needs it. */
  readonly webhookSecret?: string | undefined;
  /** A page of an approved domain that loads Paddle.js; the account's default payment link when missing. */
  readonly checkoutUrl?: string | undefined;
  /** `Paddle-Version` of every request; `BILLING_PADDLE_API_VERSION` when missing. */
  readonly apiVersion?: string | undefined;
  /** The address of the API; by the key when missing (`pdl_sdbx_` the sandbox, else live). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Paddle billing connection, `BILLING_PADDLE_*`, read only when a connection uses it
 * (`.configure(BILLING_PADDLE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(BILLING_PADDLE_CONFIG, { prefix: 'BILLING_PADDLE', onDemand: true })
export class BillingPaddleConfig implements BillingPaddleOptions {
  /** `BILLING_PADDLE_API_KEY`: the API key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  apiKey!: string;
  /** `BILLING_PADDLE_WEBHOOK_SECRET`: the secret key of the notification destination. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `BILLING_PADDLE_CHECKOUT_URL`: the page that loads Paddle.js; the default payment link when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  checkoutUrl: string | undefined;
  /** `BILLING_PADDLE_API_VERSION`: `Paddle-Version`; `1` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  apiVersion: string | undefined;
  /** `BILLING_PADDLE_BASE_URL`: the address of the API; by the key's environment when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `BILLING_PADDLE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /** `BILLING_PADDLE_WEBHOOK_TOLERANCE_MS`: how old a signed notification may be; 5 seconds when missing. */
  @Field('leyyo.core.Integer | undefined')
  webhookToleranceMs: number | undefined;
  /**
   * `BILLING_PADDLE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `BILLING_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `BILLING_PADDLE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
