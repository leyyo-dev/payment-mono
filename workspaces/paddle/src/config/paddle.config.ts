import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentPaddleConfig`, its token in `.configure(...)`. */
export const PAYMENT_PADDLE_CONFIG = FQN.of('PaymentPaddleConfig');

/** The address of Paddle's live API. */
export const PAYMENT_PADDLE_BASE_URL = 'https://api.paddle.com';

/** The address of Paddle's sandbox API. */
export const PAYMENT_PADDLE_SANDBOX_URL = 'https://sandbox-api.paddle.com';

/**
 * `Paddle-Version` when the options give none: the version of Paddle's API the driver was written
 * against, so a new default version of the account never changes its answers.
 */
export const PAYMENT_PADDLE_API_VERSION = '1';

/**
 * The options of a Paddle connection: the API key, the notification destination's secret and how
 * the non-catalog prices of a checkout are taxed.
 */
export interface PaymentPaddleOptions extends PaymentOptions {
  /** The API key (`pdl_live_apikey_...` or `pdl_sdbx_apikey_...`). */
  readonly apiKey: string;
  /** The secret key of the notification destination; `verify` needs it. */
  readonly webhookSecret?: string | undefined;
  /**
   * `checkout.url` of every transaction: a page of an approved domain that loads Paddle.js; the
   * default payment link of the account when missing.
   */
  readonly checkoutUrl?: string | undefined;
  /**
   * `tax_category` of the product of every line: `standard` (software) when missing; it must be
   * one the account is approved for.
   */
  readonly taxCategory?: string | undefined;
  /**
   * `tax_mode` of every price: `internal` when missing, so the amount asked for is the amount
   * charged, tax included; `external`, `account_setting` or `location` let Paddle add tax.
   */
  readonly taxMode?: string | undefined;
  /** `Paddle-Version` of every request; `PAYMENT_PADDLE_API_VERSION` when missing. */
  readonly apiVersion?: string | undefined;
  /**
   * The address of the API; by the key's environment when missing (`pdl_sdbx_` the sandbox, else
   * live).
   */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Paddle connection, `PAYMENT_PADDLE_*`, read only when a connection uses it
 * (`.configure(PAYMENT_PADDLE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_PADDLE_CONFIG, { prefix: 'PAYMENT_PADDLE', onDemand: true })
export class PaymentPaddleConfig implements PaymentPaddleOptions {
  /** `PAYMENT_PADDLE_API_KEY`: the API key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  apiKey!: string;
  /** `PAYMENT_PADDLE_WEBHOOK_SECRET`: the secret key of the notification destination. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `PAYMENT_PADDLE_CHECKOUT_URL`: the page that loads Paddle.js; the default payment link when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  checkoutUrl: string | undefined;
  /** `PAYMENT_PADDLE_TAX_CATEGORY`: the tax category of the lines; `standard` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  taxCategory: string | undefined;
  /** `PAYMENT_PADDLE_TAX_MODE`: the tax mode of the prices; `internal` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  taxMode: string | undefined;
  /** `PAYMENT_PADDLE_API_VERSION`: `Paddle-Version`; `1` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  apiVersion: string | undefined;
  /** `PAYMENT_PADDLE_BASE_URL`: the address of the API; by the key's environment when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_PADDLE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /** `PAYMENT_PADDLE_WEBHOOK_TOLERANCE_MS`: how old a signed notification may be; 5 minutes when missing. */
  @Field('leyyo.core.Integer | undefined')
  webhookToleranceMs: number | undefined;
  /**
   * `PAYMENT_PADDLE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_PADDLE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
