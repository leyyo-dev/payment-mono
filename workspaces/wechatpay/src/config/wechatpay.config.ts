import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentWechatpayConfig`, its token in `.configure(...)`. */
export const PAYMENT_WECHATPAY_CONFIG = FQN.of('PaymentWechatpayConfig');

/** The address of WeChat Pay's API v3 (mainland merchants), when the options give none. */
export const PAYMENT_WECHATPAY_BASE_URL = 'https://api.mch.weixin.qq.com';

/**
 * The page `checkout` opens: `native` answers the `code_url` of a QR code (`weixin://...`) the
 * customer scans in WeChat, `h5` the `h5_url` of a mobile browser outside WeChat.
 */
export type PaymentWechatpayMode = 'native' | 'h5';

/**
 * The options of a WeChat Pay connection: the merchant, its API key pair, the APIv3 key, and
 * WeChat Pay's public key (or platform certificate) that signs the answers and notifications.
 */
export interface PaymentWechatpayOptions extends PaymentOptions {
  /** The merchant id (`mchid`). */
  readonly mchid: string;
  /** The AppID bound to the merchant (an official account, a mini program, an app). */
  readonly appid: string;
  /** The private key of the merchant's API certificate (`apiclient_key.pem`); it signs every request. */
  readonly privateKey: string;
  /** The serial number of the merchant's API certificate (`openssl x509 -noout -serial`). */
  readonly serialNo: string;
  /** The APIv3 key (32 characters); it decrypts the resources of the notifications. */
  readonly apiV3Key: string;
  /**
   * WeChat Pay's public key (PEM) or a platform certificate (PEM); it checks the signature of
   * every answer and notification.
   */
  readonly platformPublicKey: string;
  /**
   * The id of WeChat Pay's public key (`PUB_KEY_ID_...`), which answers carry in
   * `Wechatpay-Serial`; taken from the certificate when `platformPublicKey` is one.
   */
  readonly platformPublicKeyId?: string | undefined;
  /** Where WeChat Pay sends the notifications of payments and refunds (`notify_url`, `https`). */
  readonly notifyUrl: string;
  /** The page of `checkout`: `native` (the default) or `h5`. */
  readonly mode?: PaymentWechatpayMode | undefined;
  /** The address of the API; `https://api.mch.weixin.qq.com` when missing. */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a WeChat Pay connection, `PAYMENT_WECHATPAY_*`, read only when a connection uses
 * it (`.configure(PAYMENT_WECHATPAY_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_WECHATPAY_CONFIG, { prefix: 'PAYMENT_WECHATPAY', onDemand: true })
export class PaymentWechatpayConfig implements PaymentWechatpayOptions {
  /** `PAYMENT_WECHATPAY_MCHID`: the merchant id. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  mchid!: string;
  /** `PAYMENT_WECHATPAY_APPID`: the AppID bound to the merchant. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  appid!: string;
  /** `PAYMENT_WECHATPAY_PRIVATE_KEY`: the private key of the API certificate, PEM. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  privateKey!: string;
  /** `PAYMENT_WECHATPAY_SERIAL_NO`: the serial number of the API certificate. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  serialNo!: string;
  /** `PAYMENT_WECHATPAY_API_V3_KEY`: the APIv3 key. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  apiV3Key!: string;
  /** `PAYMENT_WECHATPAY_PLATFORM_PUBLIC_KEY`: WeChat Pay's public key or a platform certificate, PEM. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  platformPublicKey!: string;
  /** `PAYMENT_WECHATPAY_PLATFORM_PUBLIC_KEY_ID`: the id of WeChat Pay's public key. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  platformPublicKeyId: string | undefined;
  /** `PAYMENT_WECHATPAY_NOTIFY_URL`: where the notifications go. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  notifyUrl!: string;
  /** `PAYMENT_WECHATPAY_MODE`: `native` (the default) or `h5`. */
  @Field("'native' | 'h5' | undefined")
  mode: PaymentWechatpayMode | undefined;
  /** `PAYMENT_WECHATPAY_BASE_URL`: the address of the API. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_WECHATPAY_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_WECHATPAY_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_WECHATPAY_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
