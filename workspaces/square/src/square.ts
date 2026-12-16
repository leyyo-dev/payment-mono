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
  PaymentSetup,
  PaymentTimeoutError,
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
  PAYMENT_SQUARE_API_VERSION,
  PAYMENT_SQUARE_BASE_URL,
  PAYMENT_SQUARE_SANDBOX_URL,
  PaymentSquareConfig,
  type PaymentSquareOptions,
} from './config/square.config.ts';

/** The setup of `PaymentSquare`: `.configure(...)`, `.attach()`. */
export class PaymentSquareSetup extends PaymentSetup<PaymentSquare, PaymentSquareOptions> {}

/** Money of Square: the amount in the smallest unit and the currency. */
interface SquareMoney {
  readonly amount?: number;
  readonly currency?: string;
}

/** A Payment, with what the driver reads. */
interface SquarePayment {
  readonly id?: string;
  readonly status?: string;
  readonly amount_money?: SquareMoney;
  readonly total_money?: SquareMoney;
  readonly refunded_money?: SquareMoney;
  readonly reference_id?: string;
  readonly card_details?: { readonly errors?: readonly { readonly code?: string }[] };
}

/** A PaymentRefund, with what the driver reads. */
interface SquareRefund {
  readonly id?: string;
  readonly status?: string;
  readonly amount_money?: SquareMoney;
  readonly payment_id?: string;
}

/** An event of a webhook. */
interface SquareEvent {
  readonly event_id?: string;
  readonly type?: string;
  readonly created_at?: string;
  readonly data?: {
    readonly id?: string;
    readonly object?: { readonly payment?: SquarePayment; readonly refund?: SquareRefund };
  };
}

/** The body of Square's errors. */
interface SquareErrors {
  readonly errors?: readonly { readonly category?: string; readonly code?: string }[];
}

/** The statuses of a Payment. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  APPROVED: 'authorized',
  PENDING: 'pending',
  COMPLETED: 'succeeded',
  CANCELED: 'canceled',
  FAILED: 'failed',
};

/** The statuses of a PaymentRefund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  PENDING: 'pending',
  COMPLETED: 'succeeded',
  REJECTED: 'failed',
  FAILED: 'failed',
};

/** Square's error codes (`errors[].code`) that say more than the status. */
const CODES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  NOT_FOUND: PaymentNotFoundError,
  IDEMPOTENCY_KEY_REUSED: PaymentConflictError,
  RATE_LIMITED: PaymentQuotaError,
  UNAUTHORIZED: PaymentAuthenticationError,
  ACCESS_TOKEN_EXPIRED: PaymentAuthenticationError,
  ACCESS_TOKEN_REVOKED: PaymentAuthenticationError,
  FORBIDDEN: PaymentAuthenticationError,
  INSUFFICIENT_SCOPES: PaymentAuthenticationError,
};

/** Square's error categories that say more than the status. */
const CATEGORIES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  AUTHENTICATION_ERROR: PaymentAuthenticationError,
  RATE_LIMIT_ERROR: PaymentQuotaError,
  PAYMENT_METHOD_ERROR: PaymentDeclinedError,
};

/** The longest idempotency key of `CreatePayment` and `RefundPayment`. */
const MAX_KEY = 45;
/** The longest `reference_id` of a payment and an order. */
const MAX_REFERENCE = 40;
/** A source id of the Web Payments SDK (`cnon:...`) or a card on file (`ccof:...`). */
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9:_-]*$/;
/** A card number, which must never be a source. */
const CARD_NUMBER = /^\d{12,19}$/;

/**
 * Square over its API through `HttpClient` of `@leyyo/http`, without the SDK: JSON bodies, the
 * access token as a bearer token, `Square-Version`, `idempotency_key` in the bodies. `create` is a
 * payment of a source id that the Web Payments SDK made (`cnon:...`, never a card number),
 * `checkout` a payment link of Square Checkout, `capture` completes a delayed payment, `refund`
 * refunds it. Notifications are verified with `x-square-hmacsha256-signature`. Opening makes no
 * call.
 */
export class PaymentSquare extends PaymentBase<HttpClient, PaymentSquareOptions> {
  readonly features: readonly PaymentFeature[] = [
    'create',
    'checkout',
    'get',
    'capture',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
  ];

  /** The setup of a Square connection; `main` without a name. */
  static create(name?: string): PaymentSquareSetup {
    return new PaymentSquareSetup(
      name,
      (settings, n, _library, hooks) => new PaymentSquare(n, settings, hooks),
      PaymentSquareConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentSquareOptions, PaymentSquareOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('square', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentSquareOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call.
   * @throws {DeveloperError} `leyyo.payment.square.missing-token`.
   */
  protected open(): Promise<HttpClient> {
    const { accessToken, locationId, isSandbox, apiVersion, baseUrl, callTimeoutMs } =
      this.resolved();
    if (accessToken === '' || locationId === '') {
      throw new DeveloperError(
        'leyyo.payment.square.missing-token',
        'A Square connection needs an access token and a location',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Square takes the access token as a bearer token; payments and payment links belong to a location.',
          fix: 'Give PAYMENT_SQUARE_ACCESS_TOKEN and PAYMENT_SQUARE_LOCATION_ID from the Developer Console.',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'square',
        baseUrl:
          baseUrl ?? (isSandbox === true ? PAYMENT_SQUARE_SANDBOX_URL : PAYMENT_SQUARE_BASE_URL),
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: () => accessToken,
        headers: { 'Square-Version': apiVersion ?? PAYMENT_SQUARE_API_VERSION },
        // 0 leaves the time to the client's provider.
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  protected override async createPayment(
    native: HttpClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    const source = wire.paymentMethod;
    if (source === undefined || !SOURCE.test(source) || CARD_NUMBER.test(source)) {
      this.refuse('create', 'payment-method');
    }
    if (wire.metadata !== undefined) {
      this.refuse('create', 'metadata');
    }
    this._checkKey(wire.idempotencyKey, 'create');
    this._checkReference(wire.reference, 'create');
    const body = {
      idempotency_key: wire.idempotencyKey,
      source_id: source,
      amount_money: { amount: wire.amount.value, currency: wire.amount.currency },
      autocomplete: wire.capture === 'automatic',
      location_id: this.resolved().locationId,
      reference_id: wire.reference,
      note: wire.description,
      buyer_email_address: wire.customer?.email,
    };
    const { body: answer } = await native.post<{ payment?: SquarePayment }>('v2/payments', body, {
      signal,
      retry: false,
    });
    return this._paymentOf(answer.payment);
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    const fields: readonly [boolean, string][] = [
      [wire.capture === 'manual', 'capture'],
      [wire.metadata !== undefined, 'metadata'],
      [wire.cancelUrl !== undefined, 'cancel-url'],
      [wire.expiresAt !== undefined, 'expires-at'],
      [wire.locale !== undefined, 'locale'],
    ];
    for (const [isGiven, field] of fields) {
      if (isGiven) {
        this.refuse('checkout', field);
      }
    }
    this._checkReference(wire.reference, 'checkout');
    const { locationId } = this.resolved();
    const { currency } = wire.amount;
    const body = {
      idempotency_key: wire.idempotencyKey,
      order: {
        location_id: locationId,
        reference_id: wire.reference,
        line_items: wire.items.map((i) => ({
          name: i.name,
          quantity: String(i.quantity),
          base_price_money: { amount: i.unitAmount.value, currency },
        })),
      },
      checkout_options: { redirect_url: wire.returnUrl },
      ...(wire.customer?.email === undefined
        ? {}
        : { pre_populated_data: { buyer_email: wire.customer.email } }),
      payment_note: wire.description,
    };
    const { body: answer } = await native.post<{
      payment_link?: { id?: string; url?: string; long_url?: string };
    }>('v2/online-checkout/payment-links', body, { signal, retry: false });
    const link = answer.payment_link;
    const url = link?.url ?? link?.long_url;
    if (typeof link?.id !== 'string' || typeof url !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return { id: link.id, url };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._read(native, paymentId, signal));
  }

  /** Completes a payment made with `autocomplete=false`; Square captures it in full. */
  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._action(native, `${encodeURIComponent(wire.paymentId)}/complete`, signal);
  }

  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._action(native, `${encodeURIComponent(wire.paymentId)}/cancel`, signal);
  }

  /**
   * A refund of `amount`, or of what is left of the payment (read first: Square needs the amount).
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    this._checkKey(wire.idempotencyKey, 'refund');
    let amount: PaymentAmount | undefined = wire.amount;
    if (amount === undefined) {
      const payment = await this._read(native, wire.paymentId, signal);
      const total = payment.total_money ?? payment.amount_money;
      const left = (total?.amount ?? 0) - (payment.refunded_money?.amount ?? 0);
      if (total?.currency === undefined || left <= 0) {
        throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
      }
      amount = { value: left, currency: total.currency };
    }
    const body = {
      idempotency_key: wire.idempotencyKey,
      payment_id: wire.paymentId,
      amount_money: { amount: amount.value, currency: amount.currency },
      reason: wire.reason,
    };
    const { body: answer } = await native.post<{ refund?: SquareRefund }>('v2/refunds', body, {
      signal,
      retry: false,
    });
    const refund = answer.refund;
    const money = this._moneyOf(refund?.amount_money);
    if (
      typeof refund?.id !== 'string' ||
      typeof refund.status !== 'string' ||
      money === undefined
    ) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: refund.id,
      paymentId: refund.payment_id ?? wire.paymentId,
      status: REFUND_STATUSES[refund.status] ?? 'pending',
      providerStatus: refund.status,
      amount: money,
    };
  }

  /**
   * Verifies `x-square-hmacsha256-signature`: the HMAC-SHA256 of the subscription's notification
   * URL followed by the raw body, with its signature key, as base64. Square signs no timestamp.
   * @throws {DeveloperError} `leyyo.payment.square.missing-webhook-secret`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookSecret, webhookUrl } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '' || webhookUrl === undefined) {
      throw new DeveloperError(
        'leyyo.payment.square.missing-webhook-secret',
        'Verifying a Square notification needs the signature key and the notification URL',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Square signs the notification URL and the body with the signature key of the subscription.',
          fix: 'Give PAYMENT_SQUARE_WEBHOOK_SECRET and PAYMENT_SQUARE_WEBHOOK_URL (exactly as registered) from the Developer Console.',
        },
      );
    }
    const given = wire.headers['x-square-hmacsha256-signature'] ?? this.unverified('no-signature');
    const signed = Buffer.concat([Buffer.from(webhookUrl, 'utf8'), wire.bytes]);
    const expected = webhookHmac.hmac('sha256', webhookSecret, signed, 'base64');
    if (!webhookHmac.isEqual(expected, given)) {
      this.unverified('signature');
    }
    return Promise.resolve([this._eventOf(JSON.parse(wire.text) as SquareEvent)]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { errors } = (e.sensitive['body'] ?? {}) as SquareErrors;
    return errors?.[0]?.code;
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
    const { errors } = (e.sensitive['body'] ?? {}) as SquareErrors;
    const [first] = errors ?? [];
    const byCode = first?.code === undefined ? undefined : CODES[first.code];
    const byCategory = first?.category === undefined ? undefined : CATEGORIES[first.category];
    if (byCode !== undefined || byCategory !== undefined) {
      return byCode ?? byCategory;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * @throws {PaymentInvalidError} `idempotency-key` above Square's 45 characters.
   */
  private _checkKey(key: string, op: PaymentOperation): void {
    if (key.length > MAX_KEY) {
      this.refuse(op, 'idempotency-key');
    }
  }

  /**
   * @throws {PaymentInvalidError} `reference` above Square's 40 characters.
   */
  private _checkReference(reference: string, op: PaymentOperation): void {
    if (reference.length > MAX_REFERENCE) {
      this.refuse(op, 'reference');
    }
  }

  /** `GET /v2/payments/{id}`. */
  private async _read(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<SquarePayment> {
    const { body } = await native.get<{ payment?: SquarePayment }>(
      `v2/payments/${encodeURIComponent(paymentId)}`,
      { signal, retry: false },
    );
    return body.payment ?? {};
  }

  /** `POST /v2/payments/{id}/complete` or `/cancel`, answered with the payment. */
  private async _action(native: HttpClient, path: string, signal: AbortSignal): Promise<Payment> {
    const { body } = await native.post<{ payment?: SquarePayment }>(
      `v2/payments/${path}`,
      {},
      { signal, retry: false },
    );
    return this._paymentOf(body.payment);
  }

  /** Money of Square; `undefined` when it cannot be read. */
  private _moneyOf(money: SquareMoney | undefined): PaymentAmount | undefined {
    return typeof money?.amount === 'number' && typeof money.currency === 'string'
      ? { value: money.amount, currency: money.currency }
      : undefined;
  }

  /**
   * A Payment, mapped: a completed one with refunded money is `partially-refunded` or `refunded`.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(payment: SquarePayment | undefined): Payment {
    const amount = this._moneyOf(payment?.amount_money);
    const status = payment?.status;
    if (typeof payment?.id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const total = this._moneyOf(payment.total_money) ?? amount;
    const refunded = this._moneyOf(payment.refunded_money);
    let mapped = STATUSES[status] ?? 'pending';
    if (mapped === 'succeeded' && refunded !== undefined && refunded.value > 0) {
      mapped = refunded.value >= total.value ? 'refunded' : 'partially-refunded';
    }
    const failure = payment.card_details?.errors?.[0]?.code;
    return {
      id: payment.id,
      status: mapped,
      providerStatus: status,
      amount,
      ...(status === 'COMPLETED' ? { capturedAmount: total } : {}),
      ...(refunded === undefined || refunded.value === 0 ? {} : { refundedAmount: refunded }),
      ...(payment.reference_id === undefined ? {} : { reference: payment.reference_id }),
      ...(mapped === 'failed' && failure !== undefined ? { failure } : {}),
    };
  }

  /** An event of a webhook as a payment event. */
  private _eventOf(event: SquareEvent): PaymentEvent {
    const type = event.type ?? 'unknown';
    const object = event.data?.object;
    const base = {
      ...(event.event_id === undefined ? {} : { id: event.event_id }),
      type,
      ...(event.created_at === undefined ? {} : { occurredAt: new Date(event.created_at) }),
    };
    if (object?.payment !== undefined) {
      const payment = this._paymentOf(object.payment);
      return {
        ...base,
        paymentId: payment.id,
        status: payment.status,
        amount: payment.amount,
        ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      };
    }
    if (object?.refund !== undefined) {
      const { refund } = object;
      const amount = this._moneyOf(refund.amount_money);
      return {
        ...base,
        ...(refund.id === undefined ? {} : { refundId: refund.id }),
        ...(refund.payment_id === undefined ? {} : { paymentId: refund.payment_id }),
        ...(amount === undefined ? {} : { amount }),
      };
    }
    return base;
  }
}
