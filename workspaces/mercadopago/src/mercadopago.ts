import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentSetup,
  PaymentTimeoutError,
  paymentCurrencyTool,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentOperation,
  type PaymentRefund,
  type PaymentRefundStatus,
  type PaymentSettings,
  type PaymentStatus,
  type WireAmount,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireNotification,
  type WireRefund,
  type PaymentTransport,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  PAYMENT_MERCADOPAGO_BASE_URL,
  PaymentMercadopagoConfig,
  type PaymentMercadopagoOptions,
} from './config/mercadopago.config.ts';

/** The setup of `PaymentMercadopago`: `.configure(...)`, `.attach()`. */
export class PaymentMercadopagoSetup extends PaymentSetup<
  PaymentMercadopago,
  PaymentMercadopagoOptions
> {}

/** A Payment of Mercado Pago, with what the driver reads. */
interface MercadopagoPayment {
  readonly id?: number | string;
  readonly status?: string;
  readonly status_detail?: string;
  readonly transaction_amount?: number;
  readonly transaction_amount_refunded?: number;
  readonly currency_id?: string;
  readonly captured?: boolean;
  readonly external_reference?: string | null;
  readonly three_ds_info?: { readonly external_resource_url?: string } | null;
}

/** A preference of Checkout Pro, with what the driver reads. */
interface MercadopagoPreference {
  readonly id?: string;
  readonly init_point?: string;
}

/** A Refund, with what the driver reads. */
interface MercadopagoRefund {
  readonly id?: number | string;
  readonly payment_id?: number | string;
  readonly amount?: number;
  readonly status?: string;
}

/** A notification of a webhook. */
interface MercadopagoNotification {
  readonly id?: number | string;
  readonly type?: string;
  readonly action?: string;
  readonly date_created?: string;
  readonly data?: { readonly id?: number | string };
}

/** The body of Mercado Pago's errors. */
interface MercadopagoError {
  readonly error?: string;
}

/** The statuses of a Payment. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  pending: 'pending',
  in_process: 'pending',
  authorized: 'authorized',
  approved: 'succeeded',
  in_mediation: 'succeeded',
  rejected: 'failed',
  cancelled: 'canceled',
  refunded: 'refunded',
  charged_back: 'refunded',
};

/** The statuses of a Refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  approved: 'succeeded',
  in_process: 'pending',
  authorized: 'pending',
  rejected: 'failed',
  cancelled: 'canceled',
};

/** `external_reference`: at most 64 letters, digits, `-` and `_`. */
const REFERENCE = /^[A-Za-z0-9_-]{1,64}$/;
/** `paymentMethod` of `create` without `paymentMethodType`: `<payment_method_id>:<card token>`. */
const METHOD = /^([a-z][a-z0-9_]*):([A-Za-z0-9]+)$/;
/** `paymentMethodType` of `create`: a `payment_method_id` of Mercado Pago. */
const METHOD_TYPE = /^[a-z][a-z0-9_]*$/;
/** `paymentMethod` of `create` with `paymentMethodType`: the card token. */
const TOKEN = /^[A-Za-z0-9]+$/;
/** The most digits `unit_price` and `transaction_amount` take after the point. */
const MAX_DIGITS = 2;

/**
 * Mercado Pago over its REST API through `HttpClient` of `@leyyo/http`, without the SDK: JSON
 * bodies, the access token as a bearer token, `X-Idempotency-Key` on every call that changes
 * something. `checkout` is a Checkout Pro preference (its `init_point`), `create` a payment with
 * a card token of Mercado Pago's card form; notifications are verified with `x-signature` and the
 * payment is read from the API. Opening makes no call.
 */
export class PaymentMercadopago extends PaymentBase<HttpClient, PaymentMercadopagoOptions> {
  readonly features: readonly PaymentFeature[] = [
    'create',
    'checkout',
    'get',
    'capture',
    'partial-capture',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
  ];

  /** The setup of a Mercado Pago connection; `main` without a name. */
  static create(name?: string): PaymentMercadopagoSetup {
    return new PaymentMercadopagoSetup(
      name,
      (settings, n, _library, hooks) => new PaymentMercadopago(n, settings, hooks),
      PaymentMercadopagoConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentMercadopagoOptions, PaymentMercadopagoOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('mercadopago', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentMercadopagoOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call.
   * @throws {DeveloperError} `leyyo.payment.mercadopago.missing-token`.
   */
  protected open(): Promise<HttpClient> {
    const { accessToken, baseUrl, callTimeoutMs } = this.resolved();
    if (accessToken.trim() === '') {
      throw new DeveloperError(
        'leyyo.payment.mercadopago.missing-token',
        'A Mercado Pago connection needs the access token of the application',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Mercado Pago takes the access token of the application (Your integrations > Credentials) as a bearer token.',
          fix: 'Give PAYMENT_MERCADOPAGO_ACCESS_TOKEN=APP_USR-... (or the token of a test user).',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'mercadopago',
        baseUrl: baseUrl ?? PAYMENT_MERCADOPAGO_BASE_URL,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: () => accessToken,
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /**
   * The `payment_method_id` and the card token of a `create`: `paymentMethodType` and
   * `paymentMethod`, or both in `paymentMethod` as `<payment_method_id>:<card token>`.
   */
  private _methodOf(wire: WireCreate): { readonly type: string; readonly token: string } {
    const given = wire.paymentMethod ?? '';
    if (wire.paymentMethodType !== undefined) {
      if (!METHOD_TYPE.test(wire.paymentMethodType)) {
        this.refuse('create', 'payment-method-type');
      }
      if (!TOKEN.test(given)) {
        this.refuse('create', 'payment-method');
      }
      return { type: wire.paymentMethodType, token: given };
    }
    const method = METHOD.exec(given);
    if (method?.[1] === undefined || method[2] === undefined) {
      this.refuse('create', 'payment-method');
    }
    return { type: method[1], token: method[2] };
  }

  protected override async createPayment(
    native: HttpClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    const method = this._methodOf(wire);
    const email = wire.customer?.email ?? this.refuse('create', 'customer');
    this._checkReference(wire.reference, 'create');
    const body = {
      transaction_amount: this._numberOf(wire.amount, 'create'),
      token: method.token,
      payment_method_id: method.type,
      installments: 1,
      description: wire.description,
      external_reference: wire.reference,
      metadata: wire.metadata,
      capture: wire.capture === 'automatic',
      notification_url: this.resolved().notificationUrl,
      payer: { email },
    };
    const payment = await this._send<MercadopagoPayment>(
      native,
      'post',
      'v1/payments',
      body,
      signal,
      wire,
    );
    return this._paymentOf(payment, wire.amount.currency);
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.capture === 'manual') {
      // A preference has no deferred capture.
      this.refuse('checkout', 'capture');
    }
    this._checkReference(wire.reference, 'checkout');
    const { customer, expiresAt } = wire;
    const body = {
      items: wire.items.map((i) => ({
        id: i.id,
        title: i.name,
        quantity: i.quantity,
        unit_price: this._numberOf(i.unitAmount, 'checkout'),
        currency_id: i.unitAmount.currency,
      })),
      payer: customer === undefined ? undefined : { name: customer.name, email: customer.email },
      back_urls: {
        success: wire.returnUrl,
        pending: wire.returnUrl,
        failure: wire.cancelUrl ?? wire.returnUrl,
      },
      auto_return: 'approved',
      external_reference: wire.reference,
      metadata: wire.metadata,
      notification_url: this.resolved().notificationUrl,
      ...(expiresAt === undefined
        ? {}
        : { expires: true, expiration_date_to: expiresAt.toISOString().replace('Z', '+00:00') }),
    };
    const preference = await this._send<MercadopagoPreference>(
      native,
      'post',
      'checkout/preferences',
      body,
      signal,
      wire,
    );
    const { id, init_point: url } = preference;
    if (typeof id !== 'string' || typeof url !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return { id, url, ...(expiresAt === undefined ? {} : { expiresAt }) };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._read(native, paymentId, signal));
  }

  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const body = {
      capture: true,
      transaction_amount:
        wire.amount === undefined ? undefined : this._numberOf(wire.amount, 'capture'),
    };
    const path = `v1/payments/${encodeURIComponent(wire.paymentId)}`;
    return this._paymentOf(
      await this._send<MercadopagoPayment>(native, 'put', path, body, signal, wire),
    );
  }

  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = `v1/payments/${encodeURIComponent(wire.paymentId)}`;
    const body = { status: 'cancelled' };
    return this._paymentOf(
      await this._send<MercadopagoPayment>(native, 'put', path, body, signal, wire),
    );
  }

  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const body = wire.amount === undefined ? {} : { amount: this._numberOf(wire.amount, 'refund') };
    const path = `v1/payments/${encodeURIComponent(wire.paymentId)}/refunds`;
    const refund = await this._send<MercadopagoRefund>(native, 'post', path, body, signal, wire);
    const { id, status } = refund;
    // The answer has no currency: it is the payment's, given with the amount or read.
    const currency =
      wire.amount?.currency ?? (await this._read(native, wire.paymentId, signal)).currency_id;
    const amount = this._moneyOf(refund.amount, currency);
    if (id === undefined || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: String(id),
      paymentId: refund.payment_id === undefined ? wire.paymentId : String(refund.payment_id),
      status: REFUND_STATUSES[status] ?? 'pending',
      providerStatus: status,
      amount,
    };
  }

  /**
   * Verifies `x-signature`: `ts=<ts>,v1=<hex>`, the HMAC-SHA256 of the manifest
   * `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` (a missing part left out) with the secret
   * signature. Mercado Pago signs the `data.id` of the query string (lower case when it has
   * letters): the driver takes it from `query` of the notification, and refuses a body whose
   * `data.id` is another (`data-id`); without a query it takes the body's, which carries the same
   * id. The notification says only which payment changed, so its
   * status and amount are read from the API.
   * @throws {DeveloperError} `leyyo.payment.mercadopago.missing-webhook-secret`.
   */
  protected override async verifyNotification(
    native: HttpClient,
    wire: WireNotification,
    signal: AbortSignal,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.mercadopago.missing-webhook-secret',
        'Verifying a Mercado Pago notification needs the secret signature of the webhooks',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Mercado Pago signs its webhooks with the secret signature shown under Your integrations > Webhooks.',
          fix: 'Give PAYMENT_MERCADOPAGO_WEBHOOK_SECRET, the secret signature of the application.',
        },
      );
    }
    const header = wire.headers['x-signature'] ?? this.unverified('no-signature');
    const parts = header.split(',').map((p) => p.trim().split('='));
    const ts = parts.find(([k]) => k === 'ts')?.[1];
    const v1 = parts.find(([k]) => k === 'v1')?.[1];
    if (ts === undefined || v1 === undefined) {
      this.unverified('malformed-signature');
    }
    const notification = this._parse(wire.text);
    const bodyId = notification.data?.id === undefined ? undefined : String(notification.data.id);
    const queryId = wire.query['data.id'];
    if (
      queryId !== undefined &&
      bodyId !== undefined &&
      queryId.toLowerCase() !== bodyId.toLowerCase()
    ) {
      this.unverified('data-id');
    }
    const dataId = queryId ?? bodyId;
    const requestId = wire.headers['x-request-id'];
    const manifest = [
      dataId === undefined ? '' : `id:${dataId.toLowerCase()};`,
      requestId === undefined ? '' : `request-id:${requestId};`,
      `ts:${ts};`,
    ].join('');
    const expected = webhookHmac.hmac('sha256', webhookSecret, manifest, 'hex');
    if (!webhookHmac.isEqual(expected, v1)) {
      this.unverified('signature');
    }
    const type = notification.action ?? notification.type ?? 'unknown';
    const base = {
      ...(notification.id === undefined ? {} : { id: String(notification.id) }),
      type,
      ...(notification.date_created === undefined
        ? {}
        : { occurredAt: new Date(notification.date_created) }),
    };
    if (notification.type !== 'payment' || dataId === undefined || !/^\d+$/.test(dataId)) {
      return [base];
    }
    const payment = this._paymentOf(await this._read(native, dataId, signal));
    return [
      {
        ...base,
        paymentId: payment.id,
        status: payment.status,
        amount: payment.amount,
        ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      },
    ];
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error } = (e.sensitive['body'] ?? {}) as MercadopagoError;
    return error;
  }

  protected errorClassOf(e: unknown): PaymentErrorClass | undefined {
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return PaymentTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return this.classOfNetwork(e);
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error } = (e.sensitive['body'] ?? {}) as MercadopagoError;
    if (error === 'not_found' || error === 'resource_not_found') {
      return PaymentNotFoundError;
    }
    if (error === 'unauthorized' || error === 'invalid_token') {
      return PaymentAuthenticationError;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** A `POST` or `PUT` with the idempotency key of the call. */
  private async _send<T>(
    native: HttpClient,
    method: 'post' | 'put',
    path: string,
    body: object,
    signal: AbortSignal,
    wire: { readonly idempotencyKey: string },
  ): Promise<T> {
    const options = {
      headers: { 'X-Idempotency-Key': wire.idempotencyKey },
      signal,
      retry: false as const,
    };
    const answer =
      method === 'post'
        ? await native.post<T>(path, body, options)
        : await native.put<T>(path, body, options);
    return answer.body;
  }

  private async _read(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<MercadopagoPayment> {
    const { body } = await native.get<MercadopagoPayment>(
      `v1/payments/${encodeURIComponent(paymentId)}`,
      { signal, retry: false },
    );
    return body;
  }

  /**
   * The body of a notification.
   * @throws {PaymentSignatureError} for a body that is no JSON object.
   */
  private _parse(text: string): MercadopagoNotification {
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === 'object' && parsed !== null ? parsed : this.unverified('body');
    } catch {
      return this.unverified('body');
    }
  }

  /**
   * `external_reference` takes only letters, digits, `-` and `_`.
   * @throws {PaymentInvalidError} `reference`.
   */
  private _checkReference(reference: string, op: PaymentOperation): void {
    if (!REFERENCE.test(reference)) {
      this.refuse(op, 'reference');
    }
  }

  /**
   * An amount as the JSON number of its decimal text: exact on the wire, no arithmetic.
   * @throws {PaymentInvalidError} `amount` for a currency of more than two digits.
   */
  private _numberOf(amount: WireAmount, op: PaymentOperation): number {
    if (amount.exponent > MAX_DIGITS) {
      this.refuse(op, 'amount');
    }
    return Number(amount.decimal);
  }

  /** An amount of Mercado Pago (a decimal number) in minor units; `undefined` when unreadable. */
  private _moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof value !== 'number' || typeof currency !== 'string') {
      return undefined;
    }
    const minor = paymentCurrencyTool.toMinor(String(value), currency);
    return minor === undefined ? undefined : { value: minor, currency };
  }

  /**
   * A Payment, mapped: a 3-D Secure challenge is `requires-action`, refunds of an approved
   * payment `partially-refunded`.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(payment: MercadopagoPayment, currency?: string): Payment {
    const { id, status } = payment;
    const code = payment.currency_id ?? currency;
    const amount = this._moneyOf(payment.transaction_amount, code);
    if (id === undefined || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const refunded = this._moneyOf(payment.transaction_amount_refunded ?? 0, code);
    const challenge = payment.three_ds_info?.external_resource_url;
    const mapped: PaymentStatus =
      payment.status_detail === 'pending_challenge'
        ? 'requires-action'
        : status === 'approved' && refunded !== undefined && refunded.value > 0
          ? 'partially-refunded'
          : (STATUSES[status] ?? 'pending');
    const reference = payment.external_reference;
    return {
      id: String(id),
      status: mapped,
      providerStatus: status,
      amount,
      ...(payment.captured === true && mapped !== 'authorized' ? { capturedAmount: amount } : {}),
      ...(refunded === undefined || refunded.value === 0 ? {} : { refundedAmount: refunded }),
      ...(typeof reference === 'string' && reference !== '' ? { reference } : {}),
      ...(status === 'rejected' && payment.status_detail !== undefined
        ? { failure: payment.status_detail }
        : {}),
      ...(mapped === 'requires-action' && challenge !== undefined
        ? { action: { kind: 'redirect' as const, url: challenge } }
        : {}),
    };
  }
}
