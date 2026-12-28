import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentCraftgateConfig`, its token in `.configure(...)`. */
export const PAYMENT_CRAFTGATE_CONFIG = FQN.of('PaymentCraftgateConfig');

/** The address of Craftgate's production API, when the options give none. */
export const PAYMENT_CRAFTGATE_BASE_URL = 'https://api.craftgate.io';

/** The address of Craftgate's sandbox. */
export const PAYMENT_CRAFTGATE_SANDBOX_BASE_URL = 'https://sandbox-api.craftgate.io';

/** The options of a Craftgate connection: the API key and secret key, and the webhook key. */
export interface PaymentCraftgateOptions extends PaymentOptions {
  /** The API key, sent in `x-api-key`. */
  readonly apiKey: string;
  /** The secret key; it signs every request (`x-signature`) and never travels itself. */
  readonly secretKey: string;
  /** The merchant's webhook key (the hook key of the panel); `verify` needs it. */
  readonly webhookKey?: string | undefined;
  /**
   * The address of the API; the production API when missing, `PAYMENT_CRAFTGATE_SANDBOX_BASE_URL`
   * for the sandbox.
   */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Craftgate connection, `PAYMENT_CRAFTGATE_*`, read only when a connection uses
 * it (`.configure(PAYMENT_CRAFTGATE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_CRAFTGATE_CONFIG, { prefix: 'PAYMENT_CRAFTGATE', onDemand: true })
export class PaymentCraftgateConfig implements PaymentCraftgateOptions {
  /** `PAYMENT_CRAFTGATE_API_KEY`: the API key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  apiKey!: string;
  /** `PAYMENT_CRAFTGATE_SECRET_KEY`: the secret key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  secretKey!: string;
  /** `PAYMENT_CRAFTGATE_WEBHOOK_KEY`: the merchant's webhook key. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookKey: string | undefined;
  /** `PAYMENT_CRAFTGATE_BASE_URL`: the address of the API; production when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_CRAFTGATE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_CRAFTGATE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_CRAFTGATE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
