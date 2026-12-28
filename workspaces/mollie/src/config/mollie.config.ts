import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentMollieConfig`, its token in `.configure(...)`. */
export const PAYMENT_MOLLIE_CONFIG = FQN.of('PaymentMollieConfig');

/** The address of Mollie's API when the options give none. */
export const PAYMENT_MOLLIE_BASE_URL = 'https://api.mollie.com';

/** The options of a Mollie connection: an API key, and the secret of next-gen webhooks. */
export interface PaymentMollieOptions extends PaymentOptions {
  /** The API key (`test_...`, `live_...`) or an organization access token (`access_...`). */
  readonly apiKey: string;
  /**
   * The address Mollie posts the payment's status changes to (`webhookUrl` of every payment);
   * none when missing.
   */
  readonly webhookUrl?: string | undefined;
  /** The signing secret of next-gen webhooks (`X-Mollie-Signature`); classic ones need none. */
  readonly webhookSecret?: string | undefined;
  /** The address of the API; `https://api.mollie.com` when missing (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Mollie connection, `PAYMENT_MOLLIE_*`, read only when a connection uses it
 * (`.configure(PAYMENT_MOLLIE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_MOLLIE_CONFIG, { prefix: 'PAYMENT_MOLLIE', onDemand: true })
export class PaymentMollieConfig implements PaymentMollieOptions {
  /** `PAYMENT_MOLLIE_API_KEY`: the API key or an organization access token. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  apiKey!: string;
  /** `PAYMENT_MOLLIE_WEBHOOK_URL`: where Mollie posts the status changes of payments. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  webhookUrl: string | undefined;
  /** `PAYMENT_MOLLIE_WEBHOOK_SECRET`: the signing secret of next-gen webhooks. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `PAYMENT_MOLLIE_BASE_URL`: the address of the API; `https://api.mollie.com` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_MOLLIE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_MOLLIE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_MOLLIE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
