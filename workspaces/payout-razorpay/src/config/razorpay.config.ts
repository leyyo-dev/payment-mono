import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PayoutOptions } from '@leyyo/payment-payout';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PayoutRazorpayConfig`, its token in `.configure(...)`. */
export const PAYOUT_RAZORPAY_CONFIG = FQN.of('PayoutRazorpayConfig');

/** The address of Razorpay's API when the options give none. */
export const PAYOUT_RAZORPAY_BASE_URL = 'https://api.razorpay.com';

/** `mode` of a payout when the options give none. */
export const PAYOUT_RAZORPAY_MODE = 'IMPS';

/** `purpose` of a payout when the options give none. */
export const PAYOUT_RAZORPAY_PURPOSE = 'payout';

/** The options of a RazorpayX connection: an API key and the account the money leaves. */
export interface PayoutRazorpayOptions extends PayoutOptions {
  /** The Key ID of the API key (`rzp_test_...`, `rzp_live_...`). */
  readonly keyId: string;
  /** The Key Secret of the API key. */
  readonly keySecret: string;
  /** The number of the RazorpayX account the payouts are paid from (never the recipient's). */
  readonly accountNumber: string;
  /** The secret of the webhook, to verify its notifications; not the Key Secret. */
  readonly webhookSecret?: string | undefined;
  /**
   * How the money is sent, upper case: `IMPS` when missing; `NEFT` or `RTGS` for a bank account,
   * `UPI` for a saved fund account of a VPA. One mode per connection.
   */
  readonly mode?: string | undefined;
  /**
   * What the payouts are for: `payout` when missing; `refund`, `cashback`, `salary`,
   * `utility bill`, `vendor bill`, or a purpose made in the Dashboard.
   */
  readonly purpose?: string | undefined;
  /**
   * Whether a payout waits (`queued`) when the balance does not cover it; RazorpayX fails it
   * otherwise.
   */
  readonly shouldQueueIfLowBalance?: boolean | undefined;
  /** The address of the API: `https://api.razorpay.com` when missing. */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a RazorpayX connection, `PAYOUT_RAZORPAY_*`, read only when a connection uses it
 * (`.configure(PAYOUT_RAZORPAY_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYOUT_RAZORPAY_CONFIG, { prefix: 'PAYOUT_RAZORPAY', onDemand: true })
export class PayoutRazorpayConfig implements PayoutRazorpayOptions {
  /** `PAYOUT_RAZORPAY_KEY_ID`: the Key ID of the API key. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  keyId!: string;
  /** `PAYOUT_RAZORPAY_KEY_SECRET`: the Key Secret of the API key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  keySecret!: string;
  /** `PAYOUT_RAZORPAY_ACCOUNT_NUMBER`: the RazorpayX account the payouts are paid from. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  accountNumber!: string;
  /** `PAYOUT_RAZORPAY_WEBHOOK_SECRET`: the secret of the webhook, to verify notifications. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `PAYOUT_RAZORPAY_MODE`: how the money is sent; `IMPS` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  mode: string | undefined;
  /** `PAYOUT_RAZORPAY_PURPOSE`: what the payouts are for; `payout` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  purpose: string | undefined;
  /** `PAYOUT_RAZORPAY_SHOULD_QUEUE_IF_LOW_BALANCE`: a payout waits for balance; off when missing. */
  @Field('boolean | undefined')
  @Sealed()
  shouldQueueIfLowBalance: boolean | undefined;
  /** `PAYOUT_RAZORPAY_BASE_URL`: the address of the API. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYOUT_RAZORPAY_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYOUT_RAZORPAY_EAGER`: the connection opens at start; off when missing (it opens on its
   * first operation). `PAYOUT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYOUT_RAZORPAY_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
