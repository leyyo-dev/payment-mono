import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentCheckoutcomConfig`, its token in `.configure(...)`. */
export const PAYMENT_CHECKOUTCOM_CONFIG = FQN.of('PaymentCheckoutcomConfig');

/**
 * The platform of a Checkout.com account: `nas` (the current one, its keys sent as
 * `Authorization: Bearer <key>`) or `previous` (the platform before it, also called ABC, whose
 * secret keys `sk_test_<uuid>` and `sk_<uuid>` are sent without `Bearer`).
 */
export type PaymentCheckoutcomPlatform = 'nas' | 'previous';

/**
 * The options of a Checkout.com connection: a secret key of the account (`sk_sbox_...` in the
 * sandbox, `sk_...` in production), its processing channel and the webhook's signature key.
 */
export interface PaymentCheckoutcomOptions extends PaymentOptions {
  /**
   * The secret API key: sent as a bearer token on the current platform, as it is on the previous
   * one; `sk_sbox_` and `sk_test_` keys go to the sandbox.
   */
  readonly secretKey: string;
  /**
   * The platform of the account; from the shape of the key when missing: `previous` for a key
   * `sk_test_<uuid>` or `sk_<uuid>`, `nas` for any other.
   */
  readonly platform?: PaymentCheckoutcomPlatform | undefined;
  /** The processing channel of the payments and pages (`pc_...`). */
  readonly processingChannelId?: string | undefined;
  /**
   * The account's own prefix of the API's host (`{prefix}.api.checkout.com`), from the Dashboard;
   * the shared host `api.checkout.com` when missing.
   */
  readonly prefix?: string | undefined;
  /** The signature key of the webhook (`Cko-Signature`); `verify` needs it. */
  readonly webhookSecret?: string | undefined;
  /** The address of the API, over the one of `prefix` and the key (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Checkout.com connection, `PAYMENT_CHECKOUTCOM_*`, read only when a connection
 * uses it (`.configure(PAYMENT_CHECKOUTCOM_CONFIG)`). The driver uses no SDK, so there are no
 * aliases.
 */
@Config(PAYMENT_CHECKOUTCOM_CONFIG, { prefix: 'PAYMENT_CHECKOUTCOM', onDemand: true })
export class PaymentCheckoutcomConfig implements PaymentCheckoutcomOptions {
  /** `PAYMENT_CHECKOUTCOM_SECRET_KEY`: the secret API key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  secretKey!: string;
  /** `PAYMENT_CHECKOUTCOM_PLATFORM`: `nas` or `previous`; from the key's shape when missing. */
  @Field("'nas' | 'previous' | undefined")
  @Sealed()
  platform: PaymentCheckoutcomPlatform | undefined;
  /** `PAYMENT_CHECKOUTCOM_PROCESSING_CHANNEL_ID`: the processing channel (`pc_...`). */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  processingChannelId: string | undefined;
  /** `PAYMENT_CHECKOUTCOM_PREFIX`: the account's prefix of the API's host. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  prefix: string | undefined;
  /** `PAYMENT_CHECKOUTCOM_WEBHOOK_SECRET`: the signature key of the webhook. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `PAYMENT_CHECKOUTCOM_BASE_URL`: the address of the API, over the prefix and the key. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_CHECKOUTCOM_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_CHECKOUTCOM_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_CHECKOUTCOM_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
