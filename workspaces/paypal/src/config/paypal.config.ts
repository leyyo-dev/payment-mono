import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentPaypalConfig`, its token in `.configure(...)`. */
export const PAYMENT_PAYPAL_CONFIG = FQN.of('PaymentPaypalConfig');

/** The address of PayPal's live API when the options give none. */
export const PAYMENT_PAYPAL_BASE_URL = 'https://api-m.paypal.com';

/** The address of PayPal's sandbox. */
export const PAYMENT_PAYPAL_SANDBOX_URL = 'https://api-m.sandbox.paypal.com';

/** The options of a PayPal connection: the REST app's client id and secret, and the webhook. */
export interface PaymentPaypalOptions extends PaymentOptions {
  /** The client id of the REST app; with the secret it takes an OAuth token. */
  readonly clientId: string;
  /** The secret of the REST app. */
  readonly clientSecret: string;
  /** The id of the webhook in the app (`verify` sends it to PayPal with every notification). */
  readonly webhookId?: string | undefined;
  /**
   * Checks the signature of a notification in the process, with PayPal's certificate
   * (`PAYPAL-CERT-URL`, kept until it expires), instead of asking PayPal's API for every
   * notification; off by default.
   */
  readonly shouldVerifyOffline?: boolean | undefined;
  /**
   * The BN code PayPal gives an approved partner, sent as `PayPal-Partner-Attribution-Id` with
   * every call; a platform that shares payments with sellers (`splits`) has one.
   */
  readonly partnerAttributionId?: string | undefined;
  /**
   * The address of the API: `https://api-m.paypal.com` when missing,
   * `https://api-m.sandbox.paypal.com` for the sandbox.
   */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a PayPal connection, `PAYMENT_PAYPAL_*`, read only when a connection uses it
 * (`.configure(PAYMENT_PAYPAL_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_PAYPAL_CONFIG, { prefix: 'PAYMENT_PAYPAL', onDemand: true })
export class PaymentPaypalConfig implements PaymentPaypalOptions {
  /** `PAYMENT_PAYPAL_CLIENT_ID`: the client id of the REST app. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  clientId!: string;
  /** `PAYMENT_PAYPAL_CLIENT_SECRET`: the secret of the REST app. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  clientSecret!: string;
  /** `PAYMENT_PAYPAL_WEBHOOK_ID`: the id of the webhook, for `verify`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  webhookId: string | undefined;
  /** `PAYMENT_PAYPAL_SHOULD_VERIFY_OFFLINE`: checks notifications with PayPal's certificate. */
  @Field('boolean | undefined')
  @Sealed()
  shouldVerifyOffline: boolean | undefined;
  /** `PAYMENT_PAYPAL_PARTNER_ATTRIBUTION_ID`: the BN code of an approved partner. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  partnerAttributionId: string | undefined;
  /** `PAYMENT_PAYPAL_BASE_URL`: the address of the API; the live one when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_PAYPAL_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_PAYPAL_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_PAYPAL_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
