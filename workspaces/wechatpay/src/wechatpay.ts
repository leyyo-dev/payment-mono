import {
  createHash,
  createPrivateKey,
  createPublicKey,
  X509Certificate,
  type KeyObject,
} from 'node:crypto';
import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentConflictError,
  PaymentDeclinedError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentSetup,
  PaymentTimeoutError,
  PaymentUnavailableError,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentRefund,
  type PaymentRefundStatus,
  type PaymentSettings,
  type PaymentStatus,
  type WireCancel,
  type WireCheckout,
  type WireNotification,
  type WireRefund,
  type PaymentOperation,
  type PaymentTransport,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
  type HttpMethod,
} from '@leyyo/http';
import {
  PAYMENT_WECHATPAY_BASE_URL,
  PaymentWechatpayConfig,
  type PaymentWechatpayOptions,
} from './config/wechatpay.config.ts';
import { paymentWechatpaySigner } from './wechatpay-signer.ts';

/** The setup of `PaymentWechatpay`: `.configure(...)`, `.attach()`. */
export class PaymentWechatpaySetup extends PaymentSetup<
  PaymentWechatpay,
  PaymentWechatpayOptions
> {}

/** The client of a connection and the key that checks WeChat Pay's signatures. */
export interface PaymentWechatpayNative {
  /** The client of the API; it signs every request. */
  readonly client: HttpClient;
  /** WeChat Pay's public key. */
  readonly platformKey: KeyObject;
  /** Its id (`PUB_KEY_ID_...`) or the certificate's serial, as `Wechatpay-Serial` names it. */
  readonly platformKeyId: string;
}

/** An order of WeChat Pay, with what the driver reads. */
interface WechatOrder {
  readonly out_trade_no?: string;
  readonly transaction_id?: string;
  readonly trade_state?: string;
  readonly attach?: string;
  readonly amount?: { readonly total?: number; readonly currency?: string };
}

/** A refund of WeChat Pay. */
interface WechatRefund {
  readonly refund_id?: string;
  readonly out_refund_no?: string;
  readonly out_trade_no?: string;
  readonly status?: string;
  readonly refund_status?: string;
  readonly amount?: { readonly refund?: number; readonly currency?: string };
}

/** A notification of WeChat Pay, its resource encrypted. */
interface WechatNotification {
  readonly id?: string;
  readonly create_time?: string;
  readonly event_type?: string;
  readonly resource?: {
    readonly algorithm?: string;
    readonly ciphertext?: string;
    readonly nonce?: string;
    readonly associated_data?: string;
  };
}

/** The body of WeChat Pay's errors. */
interface WechatErrorBody {
  readonly code?: string;
}

/** The currency of a mainland merchant. */
const CURRENCY = 'CNY';

/** `out_trade_no`: 6 to 32 letters, digits, `_`, `-`, `|`, `*`. */
const TRADE_NO = /^[0-9A-Za-z_\-|*]{6,32}$/;

/** `out_refund_no`: 1 to 64 letters, digits, `_`, `-`, `|`, `*`, `@`. */
const REFUND_NO = /^[0-9A-Za-z_\-|*@]{1,64}$/;

/** The most bytes of an answer the driver reads. */
const MAX_ANSWER_BYTES = 1024 * 1024;

/** How far the time of a signed answer may be from now (as WeChat Pay's SDKs check it). */
const ANSWER_TOLERANCE_MS = 5 * 60 * 1000;

/** The states of an order. */
const STATES: Readonly<Record<string, PaymentStatus>> = {
  SUCCESS: 'succeeded',
  REFUND: 'refunded',
  NOTPAY: 'pending',
  USERPAYING: 'pending',
  ACCEPT: 'pending',
  CLOSED: 'canceled',
  REVOKED: 'canceled',
  PAYERROR: 'failed',
};

/** The statuses of a refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  SUCCESS: 'succeeded',
  PROCESSING: 'pending',
  CLOSED: 'canceled',
  ABNORMAL: 'failed',
};

/** WeChat Pay's error codes and their classes, before the HTTP status. */
const ERROR_CLASSES: Readonly<Record<string, PaymentErrorClass>> = {
  SIGN_ERROR: PaymentAuthenticationError,
  NO_AUTH: PaymentAuthenticationError,
  NOAUTH: PaymentAuthenticationError,
  MCH_NOT_EXISTS: PaymentAuthenticationError,
  APPID_MCHID_NOT_MATCH: PaymentAuthenticationError,
  ORDER_NOT_EXIST: PaymentNotFoundError,
  ORDERNOTEXIST: PaymentNotFoundError,
  RESOURCE_NOT_EXISTS: PaymentNotFoundError,
  FREQUENCY_LIMITED: PaymentQuotaError,
  RATELIMIT_EXCEEDED: PaymentQuotaError,
  OUT_TRADE_NO_USED: PaymentConflictError,
  ORDERPAID: PaymentRejectedError,
  ORDER_CLOSED: PaymentRejectedError,
  NOT_ENOUGH: PaymentRejectedError,
  USER_ACCOUNT_ABNORMAL: PaymentDeclinedError,
  SYSTEM_ERROR: PaymentProviderError,
  SYSTEMERROR: PaymentProviderError,
  BANK_ERROR: PaymentUnavailableError,
};

/**
 * WeChat Pay API v3 through `HttpClient` of `@leyyo/http`, without an SDK: every request signed in
 * `Authorization: WECHATPAY2-SHA256-RSA2048 ...` by the client's request signer with the
 * merchant's private key, every answer's signature (`Wechatpay-Signature`) checked with WeChat
 * Pay's public key. `checkout` places a Native order (a QR code) or an H5 order, `get` queries it,
 * `cancel` closes it, `refund` refunds it; `verify` checks a notification and decrypts its
 * resource with the APIv3 key. The payment's id is the order's `out_trade_no`, the `reference`.
 * Opening makes no call.
 */
export class PaymentWechatpay extends PaymentBase<PaymentWechatpayNative, PaymentWechatpayOptions> {
  readonly features: readonly PaymentFeature[] = [
    'checkout',
    'get',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
  ];
  /** WeChat Pay has no key header; a refund's `out_refund_no` is the key when no reference is given, so a refund repeated with it is made once. */
  override readonly idempotentOperations: readonly PaymentOperation[] = ['refund'];

  /** The setup of a WeChat Pay connection; `main` without a name. */
  static create(name?: string): PaymentWechatpaySetup {
    return new PaymentWechatpaySetup(
      name,
      (settings, n, _library, hooks) => new PaymentWechatpay(n, settings, hooks),
      PaymentWechatpayConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentWechatpayOptions, PaymentWechatpayOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('wechatpay', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentWechatpayOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client and its signer, and reads the keys; makes no call.
   * @throws {DeveloperError} `leyyo.payment.wechatpay.missing-credentials`,
   * `leyyo.payment.wechatpay.wrong-key`, `leyyo.payment.wechatpay.wrong-api-v3-key`,
   * `leyyo.payment.wechatpay.missing-public-key-id`.
   */
  protected open(): Promise<PaymentWechatpayNative> {
    const { mchid, appid, privateKey, serialNo, apiV3Key, platformPublicKey, baseUrl } =
      this.resolved();
    if ([mchid, appid, privateKey, serialNo, apiV3Key, platformPublicKey].includes('')) {
      throw new DeveloperError(
        'leyyo.payment.wechatpay.missing-credentials',
        "A WeChat Pay connection needs the merchant id, the AppID, the API key pair, the APIv3 key and WeChat Pay's public key",
        {
          connection: this.name,
          driver: this.tech,
          hint: "Every request is signed with the private key of the API certificate; every answer is checked with WeChat Pay's public key.",
          fix: 'Give PAYMENT_WECHATPAY_MCHID, _APPID, _PRIVATE_KEY, _SERIAL_NO, _API_V3_KEY and _PLATFORM_PUBLIC_KEY from the merchant platform (Account Center, API security).',
        },
      );
    }
    if (Buffer.byteLength(apiV3Key, 'utf8') !== 32) {
      throw new DeveloperError(
        'leyyo.payment.wechatpay.wrong-api-v3-key',
        'The APIv3 key of a WeChat Pay connection has 32 characters',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The APIv3 key is the AES-256-GCM key of the notifications: 32 bytes.',
          fix: 'Give PAYMENT_WECHATPAY_API_V3_KEY as set in API security of the merchant platform.',
        },
      );
    }
    const key = this._privateKeyOf(privateKey);
    const [platformKey, platformKeyId] = this._platformKeyOf(platformPublicKey);
    const { callTimeoutMs } = this.resolved();
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve({
      platformKey,
      platformKeyId,
      client: new HttpClient({
        ...this.insecureOption(),
        name: 'wechatpay',
        baseUrl: (baseUrl ?? PAYMENT_WECHATPAY_BASE_URL).replace(/\/+$/, ''),
        // A third party: no correlation id, no baggage; only its own signature.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        headers: { 'User-Agent': 'leyyo-payment-wechatpay' },
        signer: paymentWechatpaySigner.signer(() => ({ mchid, serialNo, privateKey: key })),
        // 0 leaves the time to the client's provider.
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    });
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /**
   * A Native order (`code_url`, the text of a QR code) or an H5 order (`h5_url`, with the return
   * address as `redirect_url`); the order's `out_trade_no` is the reference.
   */
  protected override async createCheckout(
    native: PaymentWechatpayNative,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    const { appid, mchid, notifyUrl, mode } = this.resolved();
    const isH5 = mode === 'h5';
    if (wire.amount.currency !== CURRENCY) {
      this.refuse('checkout', 'currency');
    }
    if (!TRADE_NO.test(wire.reference)) {
      this.refuse('checkout', 'reference');
    }
    if (wire.cancelUrl !== undefined) {
      this.refuse('checkout', 'cancel-url');
    }
    const attach = wire.metadata === undefined ? undefined : JSON.stringify(wire.metadata);
    if (attach !== undefined && Buffer.byteLength(attach, 'utf8') > 128) {
      this.refuse('checkout', 'metadata');
    }
    const ip = wire.customer?.ip;
    if (isH5 && ip === undefined) {
      this.refuse('checkout', 'customer');
    }
    const body = {
      appid,
      mchid,
      description: this._cut(wire.description ?? wire.reference, 127),
      out_trade_no: wire.reference,
      ...(wire.expiresAt === undefined ? {} : { time_expire: this._timeOf(wire.expiresAt) }),
      ...(attach === undefined ? {} : { attach }),
      notify_url: notifyUrl,
      amount: { total: wire.amount.value, currency: CURRENCY },
      ...(ip === undefined
        ? {}
        : {
            scene_info: {
              payer_client_ip: ip,
              ...(isH5 ? { h5_info: { type: 'Wap' } } : {}),
            },
          }),
    };
    const answer = await this._call<{ readonly code_url?: string; readonly h5_url?: string }>(
      native,
      'POST',
      `/v3/pay/transactions/${isH5 ? 'h5' : 'native'}`,
      signal,
      body,
    );
    const page = isH5 ? answer.h5_url : answer.code_url;
    if (typeof page !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    const url = isH5
      ? `${page}${page.includes('?') ? '&' : '?'}redirect_url=${encodeURIComponent(wire.returnUrl)}`
      : page;
    return {
      id: wire.reference,
      url,
      paymentId: wire.reference,
      ...(wire.expiresAt === undefined ? {} : { expiresAt: wire.expiresAt }),
    };
  }

  /** An order by its `out_trade_no`. */
  protected override async readPayment(
    native: PaymentWechatpayNative,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._order(native, this._tradeNoOf(paymentId, 'get'), signal));
  }

  /** Closes an order not paid (`close`, answered 204), then reads it. */
  protected override async cancelPayment(
    native: PaymentWechatpayNative,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const id = this._tradeNoOf(wire.paymentId, 'cancel');
    const { mchid } = this.resolved();
    await this._call<undefined>(
      native,
      'POST',
      `/v3/pay/transactions/out-trade-no/${id}/close`,
      signal,
      { mchid },
    );
    return this.readBack('cancel', async () =>
      this._paymentOf(await this._order(native, id, signal)),
    );
  }

  /**
   * A refund (`refund/domestic/refunds`), all of the order or a part; WeChat Pay needs the order's
   * total, read first. `out_refund_no` is the refund's reference, else the idempotency key (its
   * SHA-256 when it has characters WeChat Pay does not take), so a repeated call refunds once.
   */
  protected override async refundPayment(
    native: PaymentWechatpayNative,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const id = this._tradeNoOf(wire.paymentId, 'refund');
    const order = await this.readFirst('refund', () => this._order(native, id, signal));
    const total = order.amount?.total;
    if (typeof total !== 'number') {
      throw this.notSent(
        new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' }),
        'refund',
      );
    }
    if (wire.amount !== undefined && wire.amount.currency !== CURRENCY) {
      this.refuse('refund', 'currency');
    }
    const { notifyUrl } = this.resolved();
    const refundNo = wire.reference ?? wire.idempotencyKey;
    const body = {
      out_trade_no: id,
      out_refund_no: REFUND_NO.test(refundNo)
        ? refundNo
        : createHash('sha256').update(refundNo).digest('hex').slice(0, 32),
      ...(wire.reason === undefined ? {} : { reason: this._cut(wire.reason, 80) }),
      notify_url: notifyUrl,
      amount: { refund: wire.amount?.value ?? total, total, currency: CURRENCY },
    };
    const refund = await this._call<WechatRefund>(
      native,
      'POST',
      '/v3/refund/domestic/refunds',
      signal,
      body,
    );
    const amount = this._moneyOf(refund.amount?.refund, refund.amount?.currency ?? CURRENCY);
    if (refund.refund_id === undefined || refund.status === undefined || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: refund.refund_id,
      paymentId: id,
      status: REFUND_STATUSES[refund.status] ?? 'pending',
      providerStatus: refund.status,
      amount,
    };
  }

  /**
   * Verifies a notification: WeChat Pay's signature (`Wechatpay-Signature` over
   * `Wechatpay-Timestamp`, `Wechatpay-Nonce` and the body) with its public key, the key named in
   * `Wechatpay-Serial`, the timestamp within `webhookToleranceMs`; then decrypts the resource
   * (AEAD_AES_256_GCM with the APIv3 key) and maps its order or refund.
   */
  protected override verifyNotification(
    native: PaymentWechatpayNative,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const signature = wire.headers['wechatpay-signature'];
    const timestamp = wire.headers['wechatpay-timestamp'];
    const nonce = wire.headers['wechatpay-nonce'];
    const serial = wire.headers['wechatpay-serial'];
    if (signature === undefined || timestamp === undefined || nonce === undefined) {
      this.unverified('no-signature');
    }
    if (serial?.toUpperCase() !== native.platformKeyId.toUpperCase()) {
      this.unverified('serial');
    }
    if (!webhookHmac.isFresh(timestamp, this.webhookToleranceMs)) {
      this.unverified('timestamp');
    }
    if (
      !paymentWechatpaySigner.isValid(native.platformKey, {
        timestamp,
        nonce,
        signature,
        body: wire.bytes,
      })
    ) {
      this.unverified('signature');
    }
    let notification: WechatNotification;
    let plain: WechatOrder & WechatRefund;
    try {
      notification = JSON.parse(wire.text) as WechatNotification;
      const { resource } = notification;
      if (
        resource?.algorithm !== 'AEAD_AES_256_GCM' ||
        typeof resource.ciphertext !== 'string' ||
        typeof resource.nonce !== 'string'
      ) {
        this.unverified('resource');
      }
      const text = paymentWechatpaySigner.decrypt(this.resolved().apiV3Key, {
        ciphertext: resource.ciphertext,
        nonce: resource.nonce,
        associatedData: resource.associated_data,
      });
      plain = JSON.parse(text) as WechatOrder & WechatRefund;
    } catch (e) {
      if (e instanceof BaseError) {
        throw e;
      }
      this.unverified('resource');
    }
    return Promise.resolve([this._eventOf(notification, plain)]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { code } = (e.sensitive['body'] ?? {}) as WechatErrorBody;
    return code;
  }

  /** Every payment of WeChat Pay API v3 here is in CNY: the base checks a refund's without a read. */
  protected override paymentCurrencyOf(): Promise<string | undefined> {
    return Promise.resolve(CURRENCY);
  }

  protected errorClassOf(e: unknown): PaymentErrorClass | undefined {
    // The signal of the call ran out, or the client's own limit.
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return PaymentTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return this.classOfNetwork(e);
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { code } = (e.sensitive['body'] ?? {}) as WechatErrorBody;
    const known = code === undefined ? undefined : ERROR_CLASSES[code];
    if (known !== undefined) {
      return known;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * A signed request whose answer is read whole and checked: WeChat Pay's signature of its
   * timestamp, nonce and body, with the key `Wechatpay-Serial` names, the time within 5 minutes.
   * @throws {PaymentProviderError} `signature` for an answer whose signature does not verify;
   * `answer` for one that is no JSON.
   */
  private async _call<T>(
    native: PaymentWechatpayNative,
    method: HttpMethod,
    path: string,
    signal: AbortSignal,
    body?: object,
    query?: Readonly<Record<string, string>>,
  ): Promise<T> {
    const answer = await native.client.stream(method, path, {
      ...(body === undefined ? {} : { body }),
      ...(query === undefined ? {} : { query }),
      signal,
      retry: false,
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of answer.body) {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) {
        throw new PaymentProviderError({
          connection: this.name,
          driver: this.tech,
          op: path,
          reason: 'too-large',
        });
      }
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const { headers } = answer;
    const timestamp = headers['wechatpay-timestamp'];
    const nonce = headers['wechatpay-nonce'];
    const signature = headers['wechatpay-signature'];
    if (
      timestamp === undefined ||
      nonce === undefined ||
      signature === undefined ||
      headers['wechatpay-serial']?.toUpperCase() !== native.platformKeyId.toUpperCase() ||
      !webhookHmac.isFresh(timestamp, ANSWER_TOLERANCE_MS) ||
      !paymentWechatpaySigner.isValid(native.platformKey, {
        timestamp,
        nonce,
        signature,
        body: bytes,
      })
    ) {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: path,
        reason: 'signature',
      });
    }
    if (bytes.length === 0) {
      return undefined as T;
    }
    try {
      return JSON.parse(bytes.toString('utf8')) as T;
    } catch {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: path,
        reason: 'answer',
      });
    }
  }

  /** An order by its `out_trade_no`. */
  private async _order(
    native: PaymentWechatpayNative,
    id: string,
    signal: AbortSignal,
  ): Promise<WechatOrder> {
    const { mchid } = this.resolved();
    const order = await this._call<WechatOrder | undefined>(
      native,
      'GET',
      `/v3/pay/transactions/out-trade-no/${id}`,
      signal,
      undefined,
      { mchid },
    );
    if (typeof order !== 'object') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'get' });
    }
    return order;
  }

  /**
   * An `out_trade_no`.
   * @throws {PaymentInvalidError} `payment-id` for one WeChat Pay does not take.
   */
  private _tradeNoOf(id: string, op: 'get' | 'cancel' | 'refund'): string {
    if (!TRADE_NO.test(id)) {
      this.refuse(op, 'payment-id');
    }
    return id;
  }

  /** An amount of CNY in fen; `undefined` when it cannot be read. */
  private _moneyOf(total: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || typeof currency !== 'string') {
      return undefined;
    }
    return { value: total, currency };
  }

  /**
   * An order, mapped by `trade_state`.
   * @throws {PaymentProviderError} for an answer without an id, a state or an amount.
   */
  private _paymentOf(order: WechatOrder): Payment {
    const amount = this._moneyOf(order.amount?.total, order.amount?.currency ?? CURRENCY);
    const state = order.trade_state;
    if (order.out_trade_no === undefined || state === undefined || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'get' });
    }
    const status = STATES[state] ?? 'pending';
    return {
      id: order.out_trade_no,
      status,
      providerStatus: state,
      amount,
      reference: order.out_trade_no,
      ...(status === 'succeeded' || status === 'refunded' ? { capturedAmount: amount } : {}),
      ...(status === 'failed' ? { failure: state } : {}),
    };
  }

  /** The event of a notification: its order or its refund. */
  private _eventOf(
    notification: WechatNotification,
    plain: WechatOrder & WechatRefund,
  ): PaymentEvent {
    const type = notification.event_type ?? 'UNKNOWN';
    const at =
      notification.create_time === undefined ? undefined : new Date(notification.create_time);
    const occurredAt = at === undefined || Number.isNaN(at.getTime()) ? undefined : at;
    const common = {
      ...(notification.id === undefined ? {} : { id: notification.id }),
      type,
      ...(plain.out_trade_no === undefined
        ? {}
        : { paymentId: plain.out_trade_no, reference: plain.out_trade_no }),
      ...(occurredAt === undefined ? {} : { occurredAt }),
    };
    if (type.startsWith('REFUND.')) {
      const amount = this._moneyOf(plain.amount?.refund, CURRENCY);
      return {
        ...common,
        ...(plain.refund_id === undefined ? {} : { refundId: plain.refund_id }),
        ...(amount === undefined ? {} : { amount }),
      };
    }
    const state = plain.trade_state;
    const amount = this._moneyOf(plain.amount?.total, plain.amount?.currency ?? CURRENCY);
    return {
      ...common,
      ...(state === undefined || STATES[state] === undefined ? {} : { status: STATES[state] }),
      ...(amount === undefined ? {} : { amount }),
    };
  }

  /** A time as WeChat Pay writes it: RFC 3339 with an offset (`2026-11-21T10:00:00+00:00`). */
  private _timeOf(date: Date): string {
    return `${date.toISOString().slice(0, 19)}+00:00`;
  }

  /** At most `bytes` bytes of UTF-8, never cutting a character. */
  private _cut(text: string, bytes: number): string {
    let result = '';
    let size = 0;
    for (const char of text) {
      size += Buffer.byteLength(char, 'utf8');
      if (size > bytes) {
        break;
      }
      result += char;
    }
    return result;
  }

  /**
   * The merchant's private key, parsed.
   * @throws {DeveloperError} `leyyo.payment.wechatpay.wrong-key` for one that is no RSA key.
   */
  private _privateKeyOf(pem: string): KeyObject {
    try {
      const key = createPrivateKey(pem);
      if (key.asymmetricKeyType === 'rsa') {
        return key;
      }
    } catch {
      // Answered below.
    }
    throw new DeveloperError(
      'leyyo.payment.wechatpay.wrong-key',
      'The private key of a WeChat Pay connection is no RSA private key in PEM',
      {
        connection: this.name,
        driver: this.tech,
        hint: 'WeChat Pay API v3 signs with SHA256withRSA (RSA 2048).',
        fix: 'Give PAYMENT_WECHATPAY_PRIVATE_KEY as the apiclient_key.pem of the API certificate.',
      },
    );
  }

  /**
   * WeChat Pay's public key and its id: a certificate's own serial, or `platformPublicKeyId`.
   * @throws {DeveloperError} `leyyo.payment.wechatpay.wrong-key` for a PEM that is neither;
   * `leyyo.payment.wechatpay.missing-public-key-id` for a public key without its id.
   */
  private _platformKeyOf(pem: string): [KeyObject, string] {
    const { platformPublicKeyId } = this.resolved();
    let key: KeyObject;
    let id = platformPublicKeyId;
    try {
      if (pem.includes('CERTIFICATE')) {
        const certificate = new X509Certificate(pem);
        key = certificate.publicKey;
        id ??= certificate.serialNumber;
      } else {
        key = createPublicKey(pem);
      }
    } catch {
      throw new DeveloperError(
        'leyyo.payment.wechatpay.wrong-key',
        'The public key of WeChat Pay is no public key or certificate in PEM',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'WeChat Pay signs its answers and notifications; its public key (or a platform certificate) checks them.',
          fix: 'Give PAYMENT_WECHATPAY_PLATFORM_PUBLIC_KEY as the pub_key.pem of the merchant platform (API security, WeChat Pay public key).',
        },
      );
    }
    if (id === undefined || id === '') {
      throw new DeveloperError(
        'leyyo.payment.wechatpay.missing-public-key-id',
        "The id of WeChat Pay's public key is missing",
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Answers name the key that signed them in Wechatpay-Serial (PUB_KEY_ID_...).',
          fix: 'Give PAYMENT_WECHATPAY_PLATFORM_PUBLIC_KEY_ID from the merchant platform.',
        },
      );
    }
    return [key, id];
  }
}
