import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentMercadopagoConfig`, its token in `.configure(...)`. */
export const PAYMENT_MERCADOPAGO_CONFIG = FQN.of('PaymentMercadopagoConfig');

/** The address of Mercado Pago's API when the options give none. */
export const PAYMENT_MERCADOPAGO_BASE_URL = 'https://api.mercadopago.com';

/** The options of a Mercado Pago connection: the access token and the webhook's secret. */
export interface PaymentMercadopagoOptions extends PaymentOptions {
  /** The access token of the application (`APP_USR-...`, or `TEST-...` of test credentials). */
  readonly accessToken: string;
  /** The secret signature of the webhooks (Your integrations > Webhooks); `verify` needs it. */
  readonly webhookSecret?: string | undefined;
  /** `notification_url` of every preference and payment: where Mercado Pago posts its notifications. */
  readonly notificationUrl?: string | undefined;
  /**
   * The identification type of the account's country that `customer.nationalId` is (`CPF` in
   * Brazil, `DNI` in Argentina, `RUT` in Chile; `GET /v1/identification_types` lists the ones of
   * the account). Without it a national id is not sent.
   */
  readonly identificationType?: string | undefined;
  /** The address of the API; `https://api.mercadopago.com` when missing (a proxy, a test server). */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Mercado Pago connection, `PAYMENT_MERCADOPAGO_*`, read only when a connection
 * uses it (`.configure(PAYMENT_MERCADOPAGO_CONFIG)`). The driver uses no SDK, so there are no
 * aliases.
 */
@Config(PAYMENT_MERCADOPAGO_CONFIG, { prefix: 'PAYMENT_MERCADOPAGO', onDemand: true })
export class PaymentMercadopagoConfig implements PaymentMercadopagoOptions {
  /** `PAYMENT_MERCADOPAGO_ACCESS_TOKEN`: the access token. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  accessToken!: string;
  /** `PAYMENT_MERCADOPAGO_WEBHOOK_SECRET`: the secret signature of the webhooks. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  webhookSecret: string | undefined;
  /** `PAYMENT_MERCADOPAGO_NOTIFICATION_URL`: where Mercado Pago posts its notifications. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  notificationUrl: string | undefined;
  /** `PAYMENT_MERCADOPAGO_IDENTIFICATION_TYPE`: the identification type a national id is sent as (`CPF`). */
  @Field('leyyo.core.PlainText | undefined')
  identificationType: string | undefined;
  /** `PAYMENT_MERCADOPAGO_BASE_URL`: the address of the API; `https://api.mercadopago.com` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_MERCADOPAGO_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_MERCADOPAGO_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_MERCADOPAGO_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
