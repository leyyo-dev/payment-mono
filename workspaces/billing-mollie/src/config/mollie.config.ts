import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { BillingOptions } from '@leyyo/billing';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BillingMollieConfig`, its token in `.configure(...)`. */
export const BILLING_MOLLIE_CONFIG = FQN.of('BillingMollieConfig');

/** The address of Mollie's API when the options give none. */
export const BILLING_MOLLIE_BASE_URL = 'https://api.mollie.com';

/** The options of a Mollie subscriptions connection: an API key and the address of the webhook. */
export interface BillingMollieOptions extends BillingOptions {
  /** The API key (`test_...`, `live_...`) or an organization access token (`access_...`). */
  readonly apiKey: string;
  /** Where Mollie posts the payments of a subscription (`webhookUrl` of each); none when missing. */
  readonly webhookUrl?: string | undefined;
  /** The address of the API; `https://api.mollie.com` when missing (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Mollie billing connection, `BILLING_MOLLIE_*`, read only when a connection uses it
 * (`.configure(BILLING_MOLLIE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(BILLING_MOLLIE_CONFIG, { prefix: 'BILLING_MOLLIE', onDemand: true })
export class BillingMollieConfig implements BillingMollieOptions {
  /** `BILLING_MOLLIE_API_KEY`: the API key or an organization access token. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  apiKey!: string;
  /** `BILLING_MOLLIE_WEBHOOK_URL`: where Mollie posts the payments of a subscription. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  webhookUrl: string | undefined;
  /** `BILLING_MOLLIE_BASE_URL`: the address of the API; `https://api.mollie.com` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `BILLING_MOLLIE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `BILLING_MOLLIE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `BILLING_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `BILLING_MOLLIE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
