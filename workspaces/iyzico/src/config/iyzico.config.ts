import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentIyzicoConfig`, its token in `.configure(...)`. */
export const PAYMENT_IYZICO_CONFIG = FQN.of('PaymentIyzicoConfig');

/** The address of iyzico's production API, when the options give none. */
export const PAYMENT_IYZICO_BASE_URL = 'https://api.iyzipay.com';

/** The address of iyzico's sandbox. */
export const PAYMENT_IYZICO_SANDBOX_BASE_URL = 'https://sandbox-api.iyzipay.com';

/** The type of the basket items iyzico gets: `VIRTUAL` needs no shipping address. */
export type PaymentIyzicoItemType = 'PHYSICAL' | 'VIRTUAL';

/** The options of an iyzico connection: the API key and the secret key of the merchant. */
export interface PaymentIyzicoOptions extends PaymentOptions {
  /** The API key (`sandbox-...` in the sandbox), sent in the `IYZWSv2` authorization. */
  readonly apiKey: string;
  /**
   * The secret key; it signs every request, checks the signatures of the answers and of the
   * webhooks (`X-IYZ-SIGNATURE-V3`), and never travels itself.
   */
  readonly secretKey: string;
  /**
   * The address of the API; the production API when missing, `PAYMENT_IYZICO_SANDBOX_BASE_URL`
   * for the sandbox.
   */
  readonly baseUrl?: string | undefined;
  /** `category1` of every basket item, which iyzico requires; `General` when missing. */
  readonly itemCategory?: string | undefined;
  /**
   * `itemType` of every basket item: `VIRTUAL` (the default) needs no shipping address,
   * `PHYSICAL` sends the customer's address as the shipping address too.
   */
  readonly itemType?: PaymentIyzicoItemType | undefined;
}

/**
 * The config of an iyzico connection, `PAYMENT_IYZICO_*`, read only when a connection uses it
 * (`.configure(PAYMENT_IYZICO_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_IYZICO_CONFIG, { prefix: 'PAYMENT_IYZICO', onDemand: true })
export class PaymentIyzicoConfig implements PaymentIyzicoOptions {
  /** `PAYMENT_IYZICO_API_KEY`: the API key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  apiKey!: string;
  /** `PAYMENT_IYZICO_SECRET_KEY`: the secret key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  secretKey!: string;
  /** `PAYMENT_IYZICO_BASE_URL`: the address of the API; production when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_IYZICO_ITEM_CATEGORY`: `category1` of the basket items; `General` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  itemCategory: string | undefined;
  /** `PAYMENT_IYZICO_ITEM_TYPE`: `VIRTUAL` (the default) or `PHYSICAL`. */
  @Field("'PHYSICAL' | 'VIRTUAL' | undefined")
  itemType: PaymentIyzicoItemType | undefined;
  /** `PAYMENT_IYZICO_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_IYZICO_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_IYZICO_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
