import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentAmazonpayConfig`, its token in `.configure(...)`. */
export const PAYMENT_AMAZONPAY_CONFIG = FQN.of('PaymentAmazonpayConfig');

/** The region of an Amazon Pay merchant account: North America, Europe and the UK, Japan. */
export type PaymentAmazonpayRegion = 'na' | 'eu' | 'jp';

/** The host of the API of each region. */
export const PAYMENT_AMAZONPAY_HOSTS: Readonly<Record<PaymentAmazonpayRegion, string>> = {
  na: 'pay-api.amazon.com',
  eu: 'pay-api.amazon.eu',
  jp: 'pay-api.amazon.jp',
};

/**
 * The options of an Amazon Pay connection: the public key id and the private key of a key pair
 * of Integration Central, and the account's region.
 */
export interface PaymentAmazonpayOptions extends PaymentOptions {
  /**
   * The public key id; one with an environment prefix (`SANDBOX-...`, `LIVE-...`) chooses the
   * environment itself, one without needs `isSandbox`.
   */
  readonly publicKeyId: string;
  /** The private key of the pair, PEM (PKCS #8 or PKCS #1); it signs every request. */
  readonly privateKey: string;
  /** The region of the merchant account: `na`, `eu` or `jp`. */
  readonly region: PaymentAmazonpayRegion;
  /**
   * The sandbox, for a public key id without an environment prefix; the live environment when
   * missing. A prefixed key id decides itself, and a contradicting value stops the connect.
   */
  readonly isSandbox?: boolean | undefined;
  /** The address of the API, over the one of the region (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
  /**
   * The SNS topics whose notifications `verify` takes, as their ARNs separated by commas; any
   * topic when missing. Every SNS message is signed by AWS, whoever owns its topic, so this keeps
   * the notifications of other topics out.
   */
  readonly snsTopicArns?: string | undefined;
  /**
   * The address the certificates and the subscription URLs of SNS are fetched from instead of
   * their own SNS host (a proxy, a test server); their host is still checked.
   */
  readonly snsBaseUrl?: string | undefined;
}

/**
 * The config of an Amazon Pay connection, `PAYMENT_AMAZONPAY_*`, read only when a connection uses
 * it (`.configure(PAYMENT_AMAZONPAY_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_AMAZONPAY_CONFIG, { prefix: 'PAYMENT_AMAZONPAY', onDemand: true })
export class PaymentAmazonpayConfig implements PaymentAmazonpayOptions {
  /** `PAYMENT_AMAZONPAY_PUBLIC_KEY_ID`: the public key id. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  publicKeyId!: string;
  /** `PAYMENT_AMAZONPAY_PRIVATE_KEY`: the private key, PEM. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  privateKey!: string;
  /** `PAYMENT_AMAZONPAY_REGION`: `na`, `eu` or `jp`. */
  @Field("'na' | 'eu' | 'jp'")
  @Sealed()
  region!: PaymentAmazonpayRegion;
  /** `PAYMENT_AMAZONPAY_IS_SANDBOX`: the sandbox, for a key id without a prefix. */
  @Field('boolean | undefined')
  @Sealed()
  isSandbox: boolean | undefined;
  /** `PAYMENT_AMAZONPAY_BASE_URL`: the address of the API, over the region's. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_AMAZONPAY_SNS_TOPIC_ARNS`: the SNS topics of the notifications, separated by commas. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  snsTopicArns: string | undefined;
  /** `PAYMENT_AMAZONPAY_SNS_BASE_URL`: where SNS certificates and subscription URLs are fetched from. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  snsBaseUrl: string | undefined;
  /** `PAYMENT_AMAZONPAY_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_AMAZONPAY_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_AMAZONPAY_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
