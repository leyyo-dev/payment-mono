import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentDeclinedError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentSetup,
  PaymentTimeoutError,
  PaymentUnavailableError,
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
  type WireNotification,
  type WireRefund,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
  oidcClientCredentials,
  OidcTokenRefusedError,
} from '@leyyo/http';
import {
  PAYMENT_PAYPAL_BASE_URL,
  PaymentPaypalConfig,
  type PaymentPaypalOptions,
} from './config/paypal.config.ts';

/** The setup of `PaymentPaypal`: `.configure(...)`, `.attach()`. */
export class PaymentPaypalSetup extends PaymentSetup<PaymentPaypal, PaymentPaypalOptions> {}

/** An amount of PayPal: the currency and the value as decimal text. */
interface PaypalMoney {
  readonly currency_code?: string;
  readonly value?: string;
}

/** A link of an answer of PayPal. */
interface PaypalLink {
  readonly rel?: string;
  readonly href?: string;
}

/** A capture, an authorization or a refund of an order. */
interface PaypalPart {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: PaypalMoney;
  readonly custom_id?: string;
  readonly supplementary_data?: { readonly related_ids?: { readonly order_id?: string } };
}

/** A purchase unit of an order, with what the driver reads. */
interface PaypalUnit {
  readonly custom_id?: string;
  readonly amount?: PaypalMoney;
  readonly payments?: {
    readonly captures?: readonly PaypalPart[];
    readonly authorizations?: readonly PaypalPart[];
    readonly refunds?: readonly PaypalPart[];
  };
}

/** An order of the Orders API v2. */
interface PaypalOrder {
  readonly id?: string;
  readonly intent?: string;
  readonly status?: string;
  readonly purchase_units?: readonly PaypalUnit[];
  readonly links?: readonly PaypalLink[];
}

/** An event of a webhook. */
interface PaypalEvent {
  readonly id?: string;
  readonly event_type?: string;
  readonly create_time?: string;
  readonly resource?: PaypalOrder & PaypalPart;
}

/** The body of PayPal's errors. */
interface PaypalError {
  readonly name?: string;
  readonly error?: string;
  readonly details?: readonly { readonly issue?: string }[];
}

/**
 * The currencies of PayPal's REST APIs with their digits where they differ from ISO 4217: HUF,
 * JPY and TWD take no decimals.
 */
const CURRENCIES: Readonly<Record<string, number | undefined>> = {
  AUD: undefined,
  BRL: undefined,
  CAD: undefined,
  CNY: undefined,
  CZK: undefined,
  DKK: undefined,
  EUR: undefined,
  HKD: undefined,
  HUF: 0,
  ILS: undefined,
  JPY: 0,
  MYR: undefined,
  MXN: undefined,
  TWD: 0,
  NZD: undefined,
  NOK: undefined,
  PHP: undefined,
  PLN: undefined,
  GBP: undefined,
  RUB: undefined,
  SGD: undefined,
  SEK: undefined,
  CHF: undefined,
  THB: undefined,
  USD: undefined,
};

/** The longest `note_to_payer` of a refund. */
const MAX_NOTE = 255;

/** The headers of a notification that `verify-webhook-signature` takes. */
const SIGNATURE_HEADERS = {
  auth_algo: 'paypal-auth-algo',
  cert_url: 'paypal-cert-url',
  transmission_id: 'paypal-transmission-id',
  transmission_sig: 'paypal-transmission-sig',
  transmission_time: 'paypal-transmission-time',
} as const;

/** The statuses of an order. */
const ORDER_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  CREATED: 'requires-action',
  SAVED: 'requires-action',
  PAYER_ACTION_REQUIRED: 'requires-action',
  // The buyer approved; the money is taken only when the merchant captures (or authorizes).
  APPROVED: 'authorized',
  VOIDED: 'canceled',
  COMPLETED: 'succeeded',
};

/** The statuses of an authorization that has no capture. */
const AUTHORIZATION_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  CREATED: 'authorized',
  PENDING: 'pending',
  DENIED: 'failed',
  VOIDED: 'canceled',
  EXPIRED: 'expired',
};

/** The statuses of a capture that is not completed. */
const CAPTURE_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  PENDING: 'pending',
  DECLINED: 'failed',
  FAILED: 'failed',
};

/** The statuses of a refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  PENDING: 'pending',
  COMPLETED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'canceled',
};

/** PayPal's issues (`details[].issue`) and names that say more than the status. */
const ISSUES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  INSTRUMENT_DECLINED: PaymentDeclinedError,
  TRANSACTION_REFUSED: PaymentDeclinedError,
  PAYER_CANNOT_PAY: PaymentDeclinedError,
  PAYEE_BLOCKED_TRANSACTION: PaymentDeclinedError,
  RESOURCE_NOT_FOUND: PaymentNotFoundError,
  INVALID_RESOURCE_ID: PaymentNotFoundError,
  RATE_LIMIT_REACHED: PaymentQuotaError,
  AUTHENTICATION_FAILURE: PaymentAuthenticationError,
  PERMISSION_DENIED: PaymentAuthenticationError,
  NOT_AUTHORIZED: PaymentAuthenticationError,
  invalid_client: PaymentAuthenticationError,
};

/**
 * PayPal over its Orders API v2 and Payments API v2 through `HttpClient` of `@leyyo/http`,
 * without the SDK: an OAuth token of the client-credentials grant (`oidcClientCredentials`) as a
 * bearer token, `PayPal-Request-Id` on every call that changes something,
 * `Prefer: return=representation`. A payment is an order: `checkout` creates it and answers the
 * buyer's approval page, `capture` captures (or authorizes and captures) it, `refund` refunds its
 * capture. Notifications are confirmed by PayPal's `verify-webhook-signature`. Opening makes no
 * call; the first call takes the token.
 */
export class PaymentPaypal extends PaymentBase<HttpClient, PaymentPaypalOptions> {
  readonly features: readonly PaymentFeature[] = [
    'checkout',
    'get',
    'capture',
    'partial-capture',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
  ];

  /** The setup of a PayPal connection; `main` without a name. */
  static create(name?: string): PaymentPaypalSetup {
    return new PaymentPaypalSetup(
      name,
      (settings, n, _library, hooks) => new PaymentPaypal(n, settings, hooks),
      PaymentPaypalConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentPaypalOptions, PaymentPaypalOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('paypal', name, settings, undefined, hooks);
  }

  /**
   * Creates the client and its token provider; makes no call.
   * @throws {DeveloperError} `leyyo.payment.paypal.missing-credentials`.
   */
  protected open(): Promise<HttpClient> {
    const { clientId, clientSecret, baseUrl, callTimeoutMs } = this.resolved();
    if (clientId === '' || clientSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.paypal.missing-credentials',
        'A PayPal connection needs the client id and the secret of a REST app',
        {
          connection: this.name,
          hint: 'PayPal gives an OAuth token for the client id and the secret of a REST app (client credentials).',
          fix: 'Give PAYMENT_PAYPAL_CLIENT_ID and PAYMENT_PAYPAL_CLIENT_SECRET from the app in the developer dashboard.',
        },
      );
    }
    const base = (baseUrl ?? PAYMENT_PAYPAL_BASE_URL).replace(/\/+$/, '');
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        name: 'paypal',
        baseUrl: base,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: oidcClientCredentials({
          tokenUrl: `${base}/v1/oauth2/token`,
          clientId,
          clientSecret,
        }),
        headers: { Prefer: 'return=representation' },
        // 0 leaves the time to the client's provider.
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.metadata !== undefined) {
      this.refuse('checkout', 'metadata');
    }
    if (wire.expiresAt !== undefined) {
      this.refuse('checkout', 'expires-at');
    }
    const { currency } = wire.amount;
    const item = wire.hasItems
      ? {
          items: wire.items.map((i) => ({
            name: i.name,
            quantity: String(i.quantity),
            unit_amount: this._moneyFor(i.unitAmount, 'checkout'),
            ...(i.id === undefined ? {} : { sku: i.id }),
          })),
        }
      : {};
    const total = this._moneyFor(wire.amount, 'checkout');
    const body = {
      intent: wire.capture === 'manual' ? 'AUTHORIZE' : 'CAPTURE',
      purchase_units: [
        {
          custom_id: wire.reference,
          ...(wire.description === undefined ? {} : { description: wire.description }),
          amount: wire.hasItems
            ? { ...total, breakdown: { item_total: { ...total, currency_code: currency } } }
            : total,
          ...item,
        },
      ],
      payment_source: {
        paypal: {
          ...(wire.customer?.email === undefined ? {} : { email_address: wire.customer.email }),
          experience_context: {
            return_url: wire.returnUrl,
            ...(wire.cancelUrl === undefined ? {} : { cancel_url: wire.cancelUrl }),
            ...(wire.locale === undefined ? {} : { locale: wire.locale }),
            user_action: 'PAY_NOW',
          },
        },
      },
    };
    const order = await this._post<PaypalOrder>(
      native,
      'v2/checkout/orders',
      body,
      signal,
      wire.idempotencyKey,
    );
    const url = this._linkOf(order, 'payer-action') ?? this._linkOf(order, 'approve');
    if (typeof order.id !== 'string' || url === undefined) {
      throw new PaymentProviderError({ connection: this.name, op: 'checkout' });
    }
    return { id: order.id, url, paymentId: order.id };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._order(native, paymentId, signal));
  }

  /**
   * Captures an approved order (intent `CAPTURE`, in full), or authorizes an approved order of
   * intent `AUTHORIZE` and captures its authorization, `amount` of it with `final_capture`.
   * @throws {PaymentInvalidError} `amount` for a part of an order of intent `CAPTURE`;
   * {PaymentRejectedError} for an order that has nothing to capture.
   */
  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const id = encodeURIComponent(wire.paymentId);
    let order = await this._order(native, wire.paymentId, signal);
    if (order.intent === 'CAPTURE') {
      const full = this._amountOf(order.purchase_units?.[0]?.amount);
      if (wire.amount !== undefined && wire.amount.value !== full?.value) {
        // An order of intent CAPTURE is captured in full.
        throw new PaymentInvalidError({ connection: this.name, op: 'capture', field: 'amount' });
      }
      if (order.status !== 'APPROVED') {
        this._reject('capture');
      }
      order = await this._post<PaypalOrder>(
        native,
        `v2/checkout/orders/${id}/capture`,
        {},
        signal,
        `${wire.idempotencyKey}-capture`,
      );
      return this._paymentOf(order);
    }
    if (order.status === 'APPROVED') {
      order = await this._post<PaypalOrder>(
        native,
        `v2/checkout/orders/${id}/authorize`,
        {},
        signal,
        `${wire.idempotencyKey}-authorize`,
      );
    }
    const authorization = this._partsOf(order, 'authorizations').find(
      (a) => a.status === 'CREATED' || a.status === 'PARTIALLY_CAPTURED' || a.status === 'PENDING',
    );
    if (authorization?.id === undefined) {
      this._reject('capture');
    }
    await this._post<PaypalPart>(
      native,
      `v2/payments/authorizations/${encodeURIComponent(authorization.id)}/capture`,
      {
        final_capture: true,
        ...(wire.amount === undefined ? {} : { amount: this._moneyFor(wire.amount, 'capture') }),
      },
      signal,
      `${wire.idempotencyKey}-capture`,
    );
    return this._paymentOf(await this._order(native, wire.paymentId, signal));
  }

  /**
   * Voids the authorization of an order of intent `AUTHORIZE`; an order without one cannot be
   * voided through the API (it expires).
   * @throws {PaymentRejectedError} for an order without an authorization to void.
   */
  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const order = await this._order(native, wire.paymentId, signal);
    const authorization = this._partsOf(order, 'authorizations').find(
      (a) => a.status === 'CREATED' || a.status === 'PENDING',
    );
    if (authorization?.id === undefined) {
      this._reject('cancel');
    }
    await this._post<undefined>(
      native,
      `v2/payments/authorizations/${encodeURIComponent(authorization.id)}/void`,
      undefined,
      signal,
      wire.idempotencyKey,
    );
    return this._paymentOf(await this._order(native, wire.paymentId, signal));
  }

  /**
   * Refunds the first capture of the order that has money left: all of it, or `amount`.
   * @throws {PaymentInvalidError} `reason` above 255 characters; {PaymentRejectedError} for an
   * order without such a capture.
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    if (wire.reason !== undefined && wire.reason.length > MAX_NOTE) {
      this.refuse('refund', 'reason');
    }
    const amount = wire.amount === undefined ? undefined : this._moneyFor(wire.amount, 'refund');
    const order = await this._order(native, wire.paymentId, signal);
    const capture = this._partsOf(order, 'captures').find(
      (c) => c.status === 'COMPLETED' || c.status === 'PARTIALLY_REFUNDED',
    );
    if (capture?.id === undefined) {
      this._reject('refund');
    }
    const refund = await this._post<PaypalPart>(
      native,
      `v2/payments/captures/${encodeURIComponent(capture.id)}/refund`,
      {
        ...(amount === undefined ? {} : { amount }),
        ...(wire.reason === undefined ? {} : { note_to_payer: wire.reason }),
        ...(wire.reference === undefined ? {} : { invoice_id: wire.reference }),
      },
      signal,
      wire.idempotencyKey,
    );
    const money = this._amountOf(refund.amount ?? capture.amount);
    if (typeof refund.id !== 'string' || typeof refund.status !== 'string' || money === undefined) {
      throw new PaymentProviderError({ connection: this.name, op: 'refund' });
    }
    return {
      id: refund.id,
      paymentId: wire.paymentId,
      status: REFUND_STATUSES[refund.status] ?? 'pending',
      providerStatus: refund.status,
      amount: money,
    };
  }

  /**
   * Has PayPal confirm a notification (`POST /v1/notifications/verify-webhook-signature`), with
   * its five `PAYPAL-*` headers, the webhook's id and the event exactly as it came.
   * @throws {DeveloperError} `leyyo.payment.paypal.missing-webhook-id`.
   */
  protected override async verifyNotification(
    native: HttpClient,
    wire: WireNotification,
    signal: AbortSignal,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookId } = this.resolved();
    if (webhookId === undefined || webhookId === '') {
      throw new DeveloperError(
        'leyyo.payment.paypal.missing-webhook-id',
        'Verifying a PayPal notification needs the id of the webhook',
        {
          connection: this.name,
          hint: 'PayPal signs every notification for one webhook of the app; its id is part of what is verified.',
          fix: 'Give PAYMENT_PAYPAL_WEBHOOK_ID, the id of the webhook in the app of the developer dashboard.',
        },
      );
    }
    const fields: string[] = [];
    for (const [field, header] of Object.entries(SIGNATURE_HEADERS)) {
      const value = wire.headers[header] ?? this.unverified('no-signature');
      fields.push(`${JSON.stringify(field)}:${JSON.stringify(value)}`);
    }
    let event: PaypalEvent;
    try {
      event = JSON.parse(wire.text) as PaypalEvent;
    } catch {
      return this.unverified('body');
    }
    // The event goes back as it came: a parsed and printed copy would not match the signature.
    const body = `{${fields.join(',')},"webhook_id":${JSON.stringify(webhookId)},"webhook_event":${wire.text}}`;
    const { body: answer } = await native.post<{ verification_status?: string } | undefined>(
      'v1/notifications/verify-webhook-signature',
      body,
      { headers: { 'Content-Type': 'application/json' }, signal, retry: false },
    );
    if (answer?.verification_status !== 'SUCCESS') {
      this.unverified('signature');
    }
    return [this._eventOf(event)];
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const answer = (e.sensitive['body'] ?? {}) as PaypalError;
    return (
      answer.details?.find((d) => typeof d.issue === 'string')?.issue ?? answer.name ?? answer.error
    );
  }

  protected errorClassOf(e: unknown): PaymentErrorClass | undefined {
    // The signal of the call ran out, or the client's own limit.
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return PaymentTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return PaymentUnavailableError;
    }
    if (e instanceof OidcTokenRefusedError) {
      return PaymentAuthenticationError;
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const answer = (e.sensitive['body'] ?? {}) as PaypalError;
    const names = [...(answer.details ?? []).map((d) => d.issue), answer.name, answer.error].filter(
      (n): n is string => typeof n === 'string',
    );
    const byIssue = names.map((n) => ISSUES[n]).find((c) => c !== undefined);
    if (byIssue !== undefined) {
      return byIssue;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** `GET` of an order. */
  private async _order(native: HttpClient, id: string, signal: AbortSignal): Promise<PaypalOrder> {
    const { body } = await native.get<PaypalOrder>(`v2/checkout/orders/${encodeURIComponent(id)}`, {
      signal,
      retry: false,
    });
    return body;
  }

  /** A `POST` of JSON with `PayPal-Request-Id`. */
  private async _post<T>(
    native: HttpClient,
    path: string,
    body: unknown,
    signal: AbortSignal,
    key: string,
  ): Promise<T> {
    const answer = await native.post<T>(path, body ?? {}, {
      headers: { 'PayPal-Request-Id': key },
      signal,
      retry: false,
    });
    return answer.body;
  }

  /**
   * An amount as PayPal takes it, in its digits.
   * @throws {PaymentInvalidError} `currency` for one PayPal does not take, `amount` for a fraction
   * of HUF, JPY or TWD.
   */
  private _moneyFor(
    amount: WireAmount,
    op: PaymentOperation,
  ): { currency_code: string; value: string } {
    const { currency } = amount;
    if (!(currency in CURRENCIES)) {
      this.refuse(op, 'currency');
    }
    const digits = CURRENCIES[currency] ?? amount.exponent;
    const value = paymentCurrencyTool.rescale(amount.value, amount.exponent, digits);
    if (value === undefined) {
      this.refuse(op, 'amount');
    }
    return {
      currency_code: currency,
      value: paymentCurrencyTool.toDecimal(value, currency, digits),
    };
  }

  /** An amount of PayPal in ISO 4217 minor units; `undefined` when it cannot be read. */
  private _amountOf(money: PaypalMoney | undefined): PaymentAmount | undefined {
    const currency = money?.currency_code;
    if (currency === undefined || money?.value === undefined) {
      return undefined;
    }
    const iso = paymentCurrencyTool.findExponent(currency);
    const digits = CURRENCIES[currency] ?? iso;
    const minor = paymentCurrencyTool.toMinor(money.value, currency, digits);
    const value =
      minor === undefined || digits === undefined || iso === undefined
        ? minor
        : paymentCurrencyTool.rescale(minor, digits, iso);
    return value === undefined ? undefined : { value, currency };
  }

  /** The sum of amounts of parts in one status of a set. */
  private _sumOf(parts: readonly PaypalPart[], statuses: readonly string[]): number {
    return parts
      .filter((p) => p.status !== undefined && statuses.includes(p.status))
      .reduce((sum, p) => sum + (this._amountOf(p.amount)?.value ?? 0), 0);
  }

  /** The captures, authorizations or refunds of every purchase unit. */
  private _partsOf(
    order: PaypalOrder,
    kind: 'captures' | 'authorizations' | 'refunds',
  ): readonly PaypalPart[] {
    return (order.purchase_units ?? []).flatMap((u) => u.payments?.[kind] ?? []);
  }

  private _linkOf(order: PaypalOrder, rel: string): string | undefined {
    return order.links?.find((l) => l.rel === rel)?.href;
  }

  private _reject(op: PaymentOperation): never {
    throw new PaymentRejectedError({ connection: this.name, op });
  }

  /**
   * An order, mapped: a completed one by its captures (and their refunds) or its authorization.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(order: PaypalOrder): Payment {
    const { id, status } = order;
    const unit = order.purchase_units?.[0];
    const amount = this._amountOf(unit?.amount);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, op: 'read' });
    }
    const captures = this._partsOf(order, 'captures');
    const captured = this._sumOf(captures, ['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED']);
    const refunded = this._sumOf(this._partsOf(order, 'refunds'), ['COMPLETED']);
    const mapped = this._statusOf(order, captured, refunded);
    const url = this._linkOf(order, 'payer-action') ?? this._linkOf(order, 'approve');
    const { currency } = amount;
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount,
      ...(captured === 0 ? {} : { capturedAmount: { value: captured, currency } }),
      ...(refunded === 0 ? {} : { refundedAmount: { value: refunded, currency } }),
      ...(unit?.custom_id === undefined ? {} : { reference: unit.custom_id }),
      ...(mapped === 'requires-action' && url !== undefined
        ? { action: { kind: 'redirect' as const, url } }
        : {}),
    };
  }

  /** The status of an order, from its captures and authorizations when it is completed. */
  private _statusOf(order: PaypalOrder, captured: number, refunded: number): PaymentStatus {
    const mapped = ORDER_STATUSES[order.status ?? ''] ?? 'pending';
    if (mapped !== 'succeeded') {
      return mapped;
    }
    const [capture] = this._partsOf(order, 'captures');
    if (capture === undefined) {
      const [authorization] = this._partsOf(order, 'authorizations');
      return AUTHORIZATION_STATUSES[authorization?.status ?? ''] ?? 'pending';
    }
    const failed = CAPTURE_STATUSES[capture.status ?? ''];
    if (failed !== undefined && captured === 0) {
      return failed;
    }
    if (refunded > 0) {
      return refunded >= captured ? 'refunded' : 'partially-refunded';
    }
    return 'succeeded';
  }

  /** An event of a webhook as a payment event. */
  private _eventOf(event: PaypalEvent): PaymentEvent {
    const type = event.event_type ?? 'unknown';
    const resource = event.resource ?? {};
    const time = event.create_time === undefined ? undefined : new Date(event.create_time);
    const base = {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...(time === undefined || Number.isNaN(time.getTime()) ? {} : { occurredAt: time }),
    };
    if (type.startsWith('CHECKOUT.ORDER.')) {
      const payment = this._paymentOf(resource);
      return {
        ...base,
        paymentId: payment.id,
        status: payment.status,
        amount: payment.amount,
        ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      };
    }
    const amount = this._amountOf(resource.amount);
    const orderId = resource.supplementary_data?.related_ids?.order_id;
    const statuses: Readonly<Record<string, PaymentStatus>> = {
      'PAYMENT.CAPTURE.COMPLETED': 'succeeded',
      'PAYMENT.CAPTURE.PENDING': 'pending',
      'PAYMENT.CAPTURE.DENIED': 'failed',
      'PAYMENT.CAPTURE.DECLINED': 'failed',
      'PAYMENT.AUTHORIZATION.CREATED': 'authorized',
      'PAYMENT.AUTHORIZATION.VOIDED': 'canceled',
    };
    const status = statuses[type];
    const isRefund = type === 'PAYMENT.CAPTURE.REFUNDED' || type === 'PAYMENT.CAPTURE.REVERSED';
    return {
      ...base,
      ...(orderId === undefined ? {} : { paymentId: orderId }),
      ...(isRefund && resource.id !== undefined ? { refundId: resource.id } : {}),
      ...(status === undefined ? {} : { status }),
      ...(amount === undefined ? {} : { amount }),
      ...(resource.custom_id === undefined ? {} : { reference: resource.custom_id }),
    };
  }
}
