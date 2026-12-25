import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentConflictError,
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
  type PaymentSavedCustomer,
  type PaymentSavedMethod,
  type PaymentSettings,
  type PaymentStatus,
  type WireAmount,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireCustomerSave,
  type WireMethodDelete,
  type WireMethodSave,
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

const DAY_MS = 86_400_000;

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
  readonly actions?: readonly string[];
  readonly date_created?: string;
  readonly data?: { readonly id?: number | string };
}

/** What the driver reads of a chargeback (`/v1/chargebacks/{id}`): the ids of its payments. */
interface MercadopagoChargeback {
  readonly payments?: readonly (number | string)[];
}

/** The type of a notification of the topic "Chargebacks": `data.id` is the chargeback's id. */
const CHARGEBACK_TOPIC = 'topic_chargebacks_wh';
/** `data.id` written as a JSON number too long to read as one (a chargeback's 18 digits). */
const LONG_DATA_ID = /"data"\s*:\s*\{[^{}]*?"id"\s*:\s*(\d{16,})/;

/**
 * A card of a customer (`/v1/customers/{id}/cards`), with what the driver reads: never more of
 * the card than its brand, its last four digits and its expiry. Mercado Pago's examples show the
 * id and the digits as numbers in places and as strings in others.
 */
interface MercadopagoCard {
  readonly id?: number | string;
  readonly customer_id?: string;
  readonly expiration_month?: number;
  readonly expiration_year?: number;
  readonly last_four_digits?: number | string;
  readonly payment_method?: { readonly id?: string; readonly payment_type_id?: string };
}

/** The body of Mercado Pago's errors. */
interface MercadopagoError {
  readonly error?: string;
  readonly cause?: readonly { readonly code?: number | string }[] | null;
}

/** The code of a customer's error that says its e-mail address is taken (`the customer already exist`). */
const CUSTOMER_EXISTS = '101';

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
/** An identification type of Mercado Pago (`CPF`, `DNI`, `C.E`, `Otro`). */
const IDENTIFICATION_TYPE = /^[A-Za-z.]{1,20}$/;
/** The most digits `unit_price` and `transaction_amount` take after the point. */
const MAX_DIGITS = 2;

/**
 * Mercado Pago over its REST API through `HttpClient` of `@leyyo/http`, without the SDK: JSON
 * bodies, the access token as a bearer token, `X-Idempotency-Key` on every call that changes
 * something. `checkout` is a Checkout Pro preference (its `init_point`), `create` a payment with
 * a card token of Mercado Pago's card form; notifications are verified with `x-signature` and the
 * payment is read from the API. Customers and their cards (`/v1/customers`) are kept without an
 * idempotency key; a saved card is paid with a new token that the card form makes from its id and
 * the security code the customer types again. Opening makes no call.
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
    'saved-customers',
    'saved-methods',
  ];
  /**
   * Mercado Pago lists `X-Idempotency-Key` for its payments, not for its customers and cards, so
   * a saved customer and a saved method are not here.
   */
  override readonly idempotentOperations: readonly PaymentOperation[] = [
    'create',
    'checkout',
    'capture',
    'cancel',
    'refund',
  ];

  /** Mercado Pago does not say how long it keeps a key: a day is taken. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: DAY_MS,
    refund: DAY_MS,
  };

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
    const { customerId } = wire;
    // A customer kept at Mercado Pago is the payer by its id; otherwise the e-mail address is.
    const email =
      customerId === undefined
        ? (wire.customer?.email ?? this.refuse('create', 'customer'))
        : undefined;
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
      payer:
        customerId === undefined
          ? { email, identification: this._identificationOf(wire.customer?.nationalId, 'create') }
          : { type: 'customer', id: customerId },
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
      payer:
        customer === undefined
          ? undefined
          : {
              name: customer.name,
              email: customer.email,
              identification: this._identificationOf(customer.nationalId, 'checkout'),
            },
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
      wire.amount?.currency ??
      (await this.readBack('refund', () => this._read(native, wire.paymentId, signal))).currency_id;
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
   * `POST /v1/customers`: Mercado Pago keeps the e-mail address (required), the name as
   * `first_name` and, with the option `identificationType`, the national id. Its customer has no
   * field for the application's own id, so the answer has no `reference`. No idempotency key: a
   * second customer with the same address is refused (code 101, a conflict).
   * @throws {PaymentInvalidError} `customer` without an e-mail address.
   */
  protected override async saveProviderCustomer(
    native: HttpClient,
    wire: WireCustomerSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedCustomer> {
    const { email, name, nationalId } = wire.customer;
    if (email === undefined) {
      this.refuse('save-customer', 'customer');
    }
    const body = {
      email,
      first_name: name,
      identification: this._identificationOf(nationalId, 'save-customer'),
    };
    const { body: answer } = await native.post<{ id?: string }>('v1/customers', body, {
      signal,
      retry: false,
    });
    if (typeof answer.id !== 'string' || answer.id === '') {
      throw this._broken('save-customer');
    }
    return { id: answer.id };
  }

  /**
   * Deletes the customer's cards first, then the customer (`DELETE /v1/customers/{id}`, which
   * Mercado Pago's SDK has and its reference does not list; what it does to the cards is not
   * documented). A call again after a failure in between goes on where it stopped.
   */
  protected override async deleteProviderCustomer(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const path = `v1/customers/${encodeURIComponent(customerId)}`;
    const cards = await this.readFirst('delete-customer', () =>
      this._cardsOf(native, customerId, signal),
    );
    for (const card of cards) {
      if (card.id !== undefined) {
        await native.delete(`${path}/cards/${encodeURIComponent(String(card.id))}`, {
          signal,
          retry: false,
        });
      }
    }
    await native.delete(path, { signal, retry: false });
  }

  /**
   * `POST /v1/customers/{id}/cards`: a card of the customer from a card token of the card form.
   * @throws {PaymentInvalidError} `payment-method` for what is no card token (a card number with
   * spaces or dashes; `<payment_method_id>:<token>` of `create`).
   */
  protected override async savePaymentMethod(
    native: HttpClient,
    wire: WireMethodSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedMethod> {
    const customerId = wire.customerId ?? this.refuse('save-method', 'customer-id');
    if (!TOKEN.test(wire.paymentMethod) || /^[0-9]{12,19}$/.test(wire.paymentMethod)) {
      this.refuse('save-method', 'payment-method');
    }
    const { body } = await native.post<MercadopagoCard>(
      `v1/customers/${encodeURIComponent(customerId)}/cards`,
      { token: wire.paymentMethod },
      { signal, retry: false },
    );
    return this._cardOf(body, customerId) ?? this._fail('save-method');
  }

  /** `GET /v1/customers/{id}/cards`: the cards of the customer. */
  protected override async listPaymentMethods(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly PaymentSavedMethod[]> {
    const cards = await this._cardsOf(native, customerId, signal);
    return cards.map((i) => this._cardOf(i, customerId)).filter((i) => i !== undefined);
  }

  /**
   * `DELETE /v1/customers/{customer}/cards/{id}`: a card lives below its customer.
   * @throws {PaymentInvalidError} `customer-id` without the customer.
   */
  protected override async deletePaymentMethod(
    native: HttpClient,
    wire: WireMethodDelete,
    signal: AbortSignal,
  ): Promise<void> {
    const customerId = wire.customerId ?? this.refuse('delete-method', 'customer-id');
    await native.delete(
      `v1/customers/${encodeURIComponent(customerId)}/cards/${encodeURIComponent(wire.methodId)}`,
      { signal, retry: false },
    );
  }

  /**
   * Verifies `x-signature`: `ts=<ts>,v1=<hex>`, the HMAC-SHA256 of the manifest
   * `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` (a missing part left out) with the secret
   * signature. Mercado Pago signs the `data.id` of the query string (lower case when it has
   * letters): the driver takes it from `query` of the notification, and refuses a body whose
   * `data.id` is another (`data-id`); without a query it takes the body's, which carries the same
   * id. The notification says only which payment changed, so its
   * status and amount, or the payment of a chargeback, are read from the API.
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
    const bodyId = this._bodyIdOf(notification, wire.text);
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
    const base = this._baseOf(notification);
    if (notification.type === CHARGEBACK_TOPIC && dataId !== undefined) {
      return this._chargebackOf(native, base, dataId, signal);
    }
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
    const { error, cause } = (e.sensitive['body'] ?? {}) as MercadopagoError;
    if (error === 'not_found' || error === 'resource_not_found') {
      return PaymentNotFoundError;
    }
    // Only the customers API has this code; the codes of payments have four digits.
    if (cause?.some((c) => String(c.code) === CUSTOMER_EXISTS) === true) {
      return PaymentConflictError;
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

  /** `GET /v1/customers/{id}/cards`: a plain array. */
  private async _cardsOf(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly MercadopagoCard[]> {
    const { body } = await native.get(`v1/customers/${encodeURIComponent(customerId)}/cards`, {
      signal,
      retry: false,
    });
    return Array.isArray(body) ? (body as readonly MercadopagoCard[]) : [];
  }

  /**
   * A card as a saved method: its payment type (`credit_card`), its brand (`visa`), the last four
   * digits and the expiry, nothing else of the card; `undefined` without an id.
   */
  private _cardOf(card: MercadopagoCard, customerId: string): PaymentSavedMethod | undefined {
    const { id, expiration_month: month, expiration_year: year, payment_method: method } = card;
    if (id === undefined || String(id) === '') {
      return undefined;
    }
    const digits =
      typeof card.last_four_digits === 'number'
        ? String(card.last_four_digits).padStart(4, '0')
        : card.last_four_digits;
    return {
      id: String(id),
      customerId: card.customer_id ?? customerId,
      kind: method?.payment_type_id ?? 'card',
      ...(typeof method?.id === 'string' ? { brand: method.id } : {}),
      ...(typeof digits === 'string' && /^[0-9]{4}$/.test(digits) ? { last4: digits } : {}),
      ...(typeof month === 'number' ? { expiryMonth: month } : {}),
      ...(typeof year === 'number' ? { expiryYear: year } : {}),
    };
  }

  /**
   * `identification` of a payer or a customer: the national id with the type the option
   * `identificationType` names; nothing without the option (the type differs per country and
   * Mercado Pago lists it only per account) or without a national id.
   * @throws {PaymentInvalidError} `customer` for a national id while the option is no type.
   */
  private _identificationOf(
    nationalId: string | undefined,
    op: PaymentOperation,
  ): { readonly type: string; readonly number: string } | undefined {
    const { identificationType: type } = this.resolved();
    if (nationalId === undefined || type === undefined) {
      return undefined;
    }
    if (!IDENTIFICATION_TYPE.test(type)) {
      this.refuse(op, 'customer');
    }
    return { type, number: nationalId };
  }

  /** An answer of Mercado Pago the driver cannot read. */
  private _broken(op: PaymentOperation): PaymentProviderError {
    return new PaymentProviderError({ connection: this.name, driver: this.tech, op });
  }

  /**
   * @throws {PaymentProviderError} always.
   */
  private _fail(op: PaymentOperation): never {
    throw this._broken(op);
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

  /** What every event of a notification has: its id, its type and its time. */
  private _baseOf(notification: MercadopagoNotification): PaymentEvent {
    const { id, date_created: created } = notification;
    return {
      ...(id === undefined ? {} : { id: String(id) }),
      type: notification.action ?? notification.actions?.[0] ?? notification.type ?? 'unknown',
      ...(created === undefined ? {} : { occurredAt: new Date(created) }),
    };
  }

  /**
   * The events of a chargeback: the dispute and its payment, one event for each payment of a cart;
   * where it stands is not told. The body is not signed, so the payments are read from the API.
   */
  private async _chargebackOf(
    native: HttpClient,
    base: PaymentEvent,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<readonly PaymentEvent[]> {
    const { body } = await native.get<MercadopagoChargeback | undefined>(
      `v1/chargebacks/${encodeURIComponent(disputeId)}`,
      { signal, retry: false },
    );
    const payments = body?.payments ?? [];
    if (payments.length === 0) {
      return [{ ...base, disputeId }];
    }
    return payments.map((p) => ({
      ...base,
      // A receiver drops an id it saw, so the events of a cart have one each.
      ...(payments.length > 1 && base.id !== undefined ? { id: `${base.id}:${String(p)}` } : {}),
      disputeId,
      paymentId: String(p),
    }));
  }

  /**
   * `data.id` of the body as text. Mercado Pago writes the id of a chargeback as a JSON number of
   * 18 digits, more than a number of JavaScript holds, so such an id is taken from the raw text.
   */
  private _bodyIdOf(notification: MercadopagoNotification, text: string): string | undefined {
    const id = notification.data?.id;
    if (typeof id === 'number' && !Number.isSafeInteger(id)) {
      return LONG_DATA_ID.exec(text)?.[1] ?? String(id);
    }
    return id === undefined ? undefined : String(id);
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
