import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PayoutOptions } from '@leyyo/payment-payout';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PayoutPaypalConfig`, its token in `.configure(...)`. */
export const PAYOUT_PAYPAL_CONFIG = FQN.of('PayoutPaypalConfig');

/** The address of PayPal's live API when the options give none. */
export const PAYOUT_PAYPAL_BASE_URL = 'https://api-m.paypal.com';

/** The address of PayPal's sandbox API. */
export const PAYOUT_PAYPAL_SANDBOX_URL = 'https://api-m.sandbox.paypal.com';

/** The options of a PayPal Payouts connection: a REST app with the Payouts feature. */
export interface PayoutPaypalOptions extends PayoutOptions {
  /** The client id of the REST app. */
  readonly clientId: string;
  /** The secret of the REST app. */
  readonly clientSecret: string;
  /** The id of the webhook of the app, to verify its notifications. */
  readonly webhookId?: string | undefined;
  /** The subject of the e-mail PayPal sends the recipient; PayPal's own when missing. */
  readonly emailSubject?: string | undefined;
  /**
   * The address of the API: `https://api-m.paypal.com` when missing,
   * `https://api-m.sandbox.paypal.com` for the sandbox.
   */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a PayPal Payouts connection, `PAYOUT_PAYPAL_*`, read only when a connection uses
 * it (`.configure(PAYOUT_PAYPAL_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYOUT_PAYPAL_CONFIG, { prefix: 'PAYOUT_PAYPAL', onDemand: true })
export class PayoutPaypalConfig implements PayoutPaypalOptions {
  /** `PAYOUT_PAYPAL_CLIENT_ID`: the client id of the REST app. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  clientId!: string;
  /** `PAYOUT_PAYPAL_CLIENT_SECRET`: the secret of the REST app. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  clientSecret!: string;
  /** `PAYOUT_PAYPAL_WEBHOOK_ID`: the id of the webhook, to verify notifications. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  webhookId: string | undefined;
  /** `PAYOUT_PAYPAL_EMAIL_SUBJECT`: the subject of the e-mail to the recipient. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  emailSubject: string | undefined;
  /** `PAYOUT_PAYPAL_BASE_URL`: the address of the API; live when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYOUT_PAYPAL_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYOUT_PAYPAL_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYOUT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYOUT_PAYPAL_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
