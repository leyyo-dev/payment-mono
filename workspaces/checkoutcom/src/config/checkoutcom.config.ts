import { Config, Field, Sealed, Secret } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';

/** The FQN of `PaymentCheckoutcomConfig`, its token in `.configure(...)`. */
export const PAYMENT_CHECKOUTCOM_CONFIG = 'leyyo.payment.checkoutcom.PaymentCheckoutcomConfig';

/**
 * The options of a Checkout.com connection: a secret key of the account (`sk_sbox_...` in the
 * sandbox, `sk_...` in production), its processing channel and the webhook's signature key.
 */
export interface PaymentCheckoutcomOptions extends PaymentOptions {
  /** The secret API key, sent as a bearer token; `sk_sbox_` keys go to the sandbox. */
  readonly secretKey: string;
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
  @Field('leyyo.core.PlainText') @Secret() @Sealed() secretKey!: string;
  /** `PAYMENT_CHECKOUTCOM_PROCESSING_CHANNEL_ID`: the processing channel (`pc_...`). */
  @Field('leyyo.core.PlainText | undefined') @Sealed() processingChannelId: string | undefined;
  /** `PAYMENT_CHECKOUTCOM_PREFIX`: the account's prefix of the API's host. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() prefix: string | undefined;
  /** `PAYMENT_CHECKOUTCOM_WEBHOOK_SECRET`: the signature key of the webhook. */
  @Field('leyyo.core.PlainText | undefined') @Secret() @Sealed() webhookSecret: string | undefined;
  /** `PAYMENT_CHECKOUTCOM_BASE_URL`: the address of the API, over the prefix and the key. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() baseUrl: string | undefined;
  /** `PAYMENT_CHECKOUTCOM_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined') callTimeoutMs: number | undefined;
}
