import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentAdyenConfig`, its token in `.configure(...)`. */
export const PAYMENT_ADYEN_CONFIG = FQN.of('PaymentAdyenConfig');

/** The address of Adyen's test Checkout API. */
export const PAYMENT_ADYEN_TEST_URL = 'https://checkout-test.adyen.com';

/** The version of the Checkout API the driver calls. */
export const PAYMENT_ADYEN_API_VERSION = 'v72';

/**
 * The options of an Adyen connection: the API key of a web service user, the merchant account,
 * the live prefix (none in the test environment) and the HMAC key of the webhook.
 */
export interface PaymentAdyenOptions extends PaymentOptions {
  /** The API key of the web service user, sent in `X-API-Key`. */
  readonly apiKey: string;
  /** The merchant account the payments are made on. */
  readonly merchantAccount: string;
  /**
   * The live URL prefix of the company account (Customer Area, Developers, API URLs); without it
   * the connection goes to the test environment.
   */
  readonly livePrefix?: string | undefined;
  /** The HMAC key of the webhook, as hex; `verify` needs it. */
  readonly hmacKey?: string | undefined;
  /** The user of the webhook's basic authentication, when the webhook has one. */
  readonly webhookUser?: string | undefined;
  /** The password of the webhook's basic authentication. */
  readonly webhookPassword?: string | undefined;
  /**
   * `recurringProcessingModel` of a saved method and of a payment with one: `CardOnFile` (the
   * customer pays with a saved card; the default), `UnscheduledCardOnFile` or `Subscription`
   * (the merchant charges it).
   */
  readonly storedMethodModel?: string | undefined;
  /** The address of the API, over the test or live one (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of an Adyen connection, `PAYMENT_ADYEN_*`, read only when a connection uses it
 * (`.configure(PAYMENT_ADYEN_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_ADYEN_CONFIG, { prefix: 'PAYMENT_ADYEN', onDemand: true })
export class PaymentAdyenConfig implements PaymentAdyenOptions {
  /** `PAYMENT_ADYEN_API_KEY`: the API key of the web service user. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  apiKey!: string;
  /** `PAYMENT_ADYEN_MERCHANT_ACCOUNT`: the merchant account. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  merchantAccount!: string;
  /** `PAYMENT_ADYEN_LIVE_PREFIX`: the live URL prefix; the test environment without it. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  livePrefix: string | undefined;
  /** `PAYMENT_ADYEN_HMAC_KEY`: the HMAC key of the webhook, hex. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  hmacKey: string | undefined;
  /** `PAYMENT_ADYEN_WEBHOOK_USER`: the user of the webhook's basic authentication. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  webhookUser: string | undefined;
  /** `PAYMENT_ADYEN_WEBHOOK_PASSWORD`: the password of the webhook's basic authentication. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookPassword: string | undefined;
  /** `PAYMENT_ADYEN_STORED_METHOD_MODEL`: `CardOnFile` (the default), `UnscheduledCardOnFile` or `Subscription`. */
  @Field('leyyo.core.PlainText | undefined')
  storedMethodModel: string | undefined;
  /** `PAYMENT_ADYEN_BASE_URL`: the address of the API, over the test or live one. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_ADYEN_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_ADYEN_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_ADYEN_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
