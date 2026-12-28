import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentPaytrConfig`, its token in `.configure(...)`. */
export const PAYMENT_PAYTR_CONFIG = FQN.of('PaymentPaytrConfig');

/** The address of PayTR's API when the options give none. */
export const PAYMENT_PAYTR_BASE_URL = 'https://www.paytr.com';

/**
 * The options of a PayTR connection: the store's number, key and salt (Mağaza Paneli >
 * Bilgi), and how the iFrame offers installments.
 */
export interface PaymentPaytrOptions extends PaymentOptions {
  /** `merchant_id`: the number of the store. */
  readonly merchantId: string;
  /** `merchant_key`: the key of the HMAC of every token and of the notifications. */
  readonly merchantKey: string;
  /** `merchant_salt`: the salt added to every hashed text. */
  readonly merchantSalt: string;
  /** `test_mode=1`: test payments while the store is live. */
  readonly testMode?: boolean | undefined;
  /** `no_installment=1`: the iFrame offers no installments. */
  readonly noInstallment?: boolean | undefined;
  /** `max_installment`: the most installments offered, 2 to 12; `0` (the default) PayTR's most. */
  readonly maxInstallment?: number | undefined;
  /** The address of the API and the iFrame; `https://www.paytr.com` when missing (a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a PayTR connection, `PAYMENT_PAYTR_*`, read only when a connection uses it
 * (`.configure(PAYMENT_PAYTR_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_PAYTR_CONFIG, { prefix: 'PAYMENT_PAYTR', onDemand: true })
export class PaymentPaytrConfig implements PaymentPaytrOptions {
  /** `PAYMENT_PAYTR_MERCHANT_ID`: the number of the store. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  merchantId!: string;
  /** `PAYMENT_PAYTR_MERCHANT_KEY`: the key of the store. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  merchantKey!: string;
  /** `PAYMENT_PAYTR_MERCHANT_SALT`: the salt of the store. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  merchantSalt!: string;
  /** `PAYMENT_PAYTR_TEST_MODE`: test payments while the store is live. */
  @Field('boolean | undefined')
  @Sealed()
  testMode: boolean | undefined;
  /** `PAYMENT_PAYTR_NO_INSTALLMENT`: the iFrame offers no installments. */
  @Field('boolean | undefined')
  noInstallment: boolean | undefined;
  /** `PAYMENT_PAYTR_MAX_INSTALLMENT`: the most installments offered; `0` for PayTR's most. */
  @Field('leyyo.core.Integer | undefined')
  maxInstallment: number | undefined;
  /** `PAYMENT_PAYTR_BASE_URL`: the address of the API; `https://www.paytr.com` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_PAYTR_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_PAYTR_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_PAYTR_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
