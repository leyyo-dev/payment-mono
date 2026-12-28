import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentSquareConfig`, its token in `.configure(...)`. */
export const PAYMENT_SQUARE_CONFIG = FQN.of('PaymentSquareConfig');

/** The address of Square's production API. */
export const PAYMENT_SQUARE_BASE_URL = 'https://connect.squareup.com';

/** The address of Square's sandbox. */
export const PAYMENT_SQUARE_SANDBOX_URL = 'https://connect.squareupsandbox.com';

/** `Square-Version` when the options give none: the version the driver was written against. */
export const PAYMENT_SQUARE_API_VERSION = '2026-11-18';

/** The options of a Square connection: an access token, a location and the webhook's key. */
export interface PaymentSquareOptions extends PaymentOptions {
  /** The access token of the application (or an OAuth token of a seller), sent as a bearer token. */
  readonly accessToken: string;
  /** The location of the payments and the payment links (`L...`). */
  readonly locationId: string;
  /** Whether the token is one of the sandbox: the sandbox's address is used. */
  readonly isSandbox?: boolean | undefined;
  /** The signature key of the webhook subscription; `verify` needs it. */
  readonly webhookSecret?: string | undefined;
  /** The notification URL of the webhook subscription, exactly as registered; `verify` signs it. */
  readonly webhookUrl?: string | undefined;
  /** `Square-Version` of every request; `PAYMENT_SQUARE_API_VERSION` when missing. */
  readonly apiVersion?: string | undefined;
  /** The address of the API, over the one of `isSandbox` (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Square connection, `PAYMENT_SQUARE_*`, read only when a connection uses it
 * (`.configure(PAYMENT_SQUARE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_SQUARE_CONFIG, { prefix: 'PAYMENT_SQUARE', onDemand: true })
export class PaymentSquareConfig implements PaymentSquareOptions {
  /** `PAYMENT_SQUARE_ACCESS_TOKEN`: the access token. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  accessToken!: string;
  /** `PAYMENT_SQUARE_LOCATION_ID`: the location of the payments. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  locationId!: string;
  /** `PAYMENT_SQUARE_IS_SANDBOX`: whether the token is one of the sandbox. */
  @Field('boolean | undefined')
  @Sealed()
  isSandbox: boolean | undefined;
  /** `PAYMENT_SQUARE_WEBHOOK_SECRET`: the signature key of the webhook subscription. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `PAYMENT_SQUARE_WEBHOOK_URL`: the notification URL of the webhook subscription. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  webhookUrl: string | undefined;
  /** `PAYMENT_SQUARE_API_VERSION`: `Square-Version`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  apiVersion: string | undefined;
  /** `PAYMENT_SQUARE_BASE_URL`: the address of the API, over the one of `isSandbox`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_SQUARE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_SQUARE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_SQUARE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
