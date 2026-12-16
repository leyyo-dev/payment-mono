import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentBase,
  PaymentConflictError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentSetup,
  PaymentTimeoutError,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentRefund,
  type PaymentSettings,
  type PaymentStatus,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireNotification,
  type WireOrder,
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
  PaymentCheckoutcomConfig,
  type PaymentCheckoutcomOptions,
} from './config/checkoutcom.config.ts';

/** The setup of `PaymentCheckoutcom`: `.configure(...)`, `.attach()`. */
export class PaymentCheckoutcomSetup extends PaymentSetup<
  PaymentCheckoutcom,
  PaymentCheckoutcomOptions
> {}

/** A payment of the Payments API, with what the driver reads. */
interface CkoPayment {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly reference?: string;
  readonly response_code?: string;
  readonly balances?: {
    readonly total_captured?: number;
    readonly total_refunded?: number;
    readonly available_to_refund?: number;
  };
  readonly _links?: { readonly redirect?: { readonly href?: string } };
}

/** The answer of `POST /hosted-payments`. */
interface CkoPage {
  readonly id?: string;
  readonly _links?: { readonly redirect?: { readonly href?: string } };
}

/** The answer of a capture, a void or a refund (`202 Accepted`). */
interface CkoAction {
  readonly action_id?: string;
  readonly reference?: string;
}

/** An event of a webhook. */
interface CkoEvent {
  readonly id?: string;
  readonly type?: string;
  readonly created_on?: string;
  readonly data?: {
    readonly id?: string;
    readonly action_id?: string;
    readonly amount?: number;
    readonly currency?: string;
    readonly reference?: string;
  };
}

/** The body of Checkout.com's errors. */
interface CkoError {
  readonly error_type?: string;
  readonly error_codes?: readonly string[];
}

/** The statuses of a payment. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  Pending: 'pending',
  'Retry Scheduled': 'pending',
  Authorized: 'authorized',
  'Card Verified': 'succeeded',
  'Partially Captured': 'succeeded',
  Captured: 'succeeded',
  Paid: 'succeeded',
  'Partially Refunded': 'partially-refunded',
  Refunded: 'refunded',
  Voided: 'canceled',
  Canceled: 'canceled',
  Declined: 'failed',
  Expired: 'expired',
};

/** The statuses that the type of a webhook tells. */
const EVENT_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  payment_pending: 'pending',
  payment_approved: 'authorized',
  payment_captured: 'succeeded',
  payment_paid: 'succeeded',
  payment_declined: 'failed',
  payment_voided: 'canceled',
  payment_canceled: 'canceled',
  payment_expired: 'expired',
};

/** Checkout.com's error codes (`error_codes`) that say more than the status. */
const CODES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  payment_not_found: PaymentNotFoundError,
  idempotency_key_reused: PaymentConflictError,
};

/** A token of Frames or Flow (`tok_...`) or a stored source (`src_...`). */
const SOURCE = /^(tok|src)_[A-Za-z0-9]+$/;

/**
 * A secret key of the previous platform (ABC): `sk_test_` or `sk_` and a UUID, as Checkout.com's
 * SDK tells them apart (`PREVIOUS_SECRET_KEY_REGEX`).
 */
const PREVIOUS_KEY = /^sk_(test_)?\w{8}-\w{4}-\w{4}-\w{4}-\w{12}$/;

/**
 * Checkout.com over its Unified Payments API through `HttpClient` of `@leyyo/http`, without the
 * SDK: JSON bodies, the secret key as a bearer token, `Cko-Idempotency-Key` on every call that
 * changes something. `create` is a payment with a token of Frames or Flow (`tok_...`) or a stored
 * source (`src_...`), `checkout` a Hosted Payments Page; capture, void and refund are actions that
 * Checkout.com answers with `202 Accepted`. Notifications are verified with `Cko-Signature`.
 * Opening makes no call.
 */
export class PaymentCheckoutcom extends PaymentBase<HttpClient, PaymentCheckoutcomOptions> {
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

  /** The setup of a Checkout.com connection; `main` without a name. */
  static create(name?: string): PaymentCheckoutcomSetup {
    return new PaymentCheckoutcomSetup(
      name,
      (settings, n, _library, hooks) => new PaymentCheckoutcom(n, settings, hooks),
      PaymentCheckoutcomConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentCheckoutcomOptions, PaymentCheckoutcomOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('checkoutcom', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentCheckoutcomOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call. The host is the sandbox's for a `sk_sbox_` or `sk_test_`
   * key. A key of the previous platform goes without `Bearer`, through the client's request
   * signer, which writes `Authorization` as it is.
   * @throws {DeveloperError} `leyyo.payment.checkoutcom.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { secretKey, prefix, baseUrl, callTimeoutMs, platform } = this.resolved();
    if (!secretKey.startsWith('sk_')) {
      throw new DeveloperError(
        'leyyo.payment.checkoutcom.missing-key',
        'A Checkout.com connection needs a secret key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Checkout.com takes the secret key (sk_sbox_... in the sandbox, sk_... in production) as a bearer token; a public key (pk_...) belongs to the browser.',
          fix: 'Give PAYMENT_CHECKOUTCOM_SECRET_KEY=sk_sbox_... from the Dashboard (Developers, Keys).',
        },
      );
    }
    const isSandbox = secretKey.startsWith('sk_sbox_') || secretKey.startsWith('sk_test_');
    const host = isSandbox ? 'api.sandbox.checkout.com' : 'api.checkout.com';
    const isPrevious =
      (platform ?? (PREVIOUS_KEY.test(secretKey) ? 'previous' : 'nas')) === 'previous';
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'checkoutcom',
        baseUrl: baseUrl ?? `https://${prefix === undefined ? '' : `${prefix}.`}${host}`,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        ...(isPrevious
          ? { signer: () => ({ Authorization: secretKey }) }
          : { tokenProvider: () => secretKey }),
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
    if (source === undefined || !SOURCE.test(source)) {
      this.refuse('create', 'payment-method');
    }
    const body = {
      source: source.startsWith('tok_')
        ? { type: 'token', token: source }
        : { type: 'id', id: source },
      ...this._orderOf(wire),
      capture: wire.capture === 'automatic',
      success_url: wire.returnUrl,
      failure_url: wire.cancelUrl ?? wire.returnUrl,
      // 3-D Secure is the issuer's and Checkout.com's business; the redirect comes back in _links.
      '3ds': { enabled: true },
    };
    const payment = await this._post<CkoPayment>(native, 'payments', body, signal, wire);
    return this._paymentOf(payment);
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.expiresAt !== undefined) {
      this.refuse('checkout', 'expires-at');
    }
    const country = wire.customer?.address?.country;
    if (country === undefined) {
      // The page needs the billing country.
      this.refuse('checkout', 'customer');
    }
    const body = {
      ...this._orderOf(wire),
      billing: { address: { country } },
      products: wire.items.map((i) => ({
        name: i.name,
        quantity: i.quantity,
        price: i.unitAmount.value,
      })),
      capture: wire.capture === 'automatic',
      locale: wire.locale,
      success_url: wire.returnUrl,
      failure_url: wire.cancelUrl ?? wire.returnUrl,
      cancel_url: wire.cancelUrl ?? wire.returnUrl,
    };
    const page = await this._post<CkoPage>(native, 'hosted-payments', body, signal, wire);
    const url = page._links?.redirect?.href;
    if (typeof page.id !== 'string' || typeof url !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return { id: page.id, url };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._read(native, paymentId, signal));
  }

  /** A capture is answered `202`; the payment is read after it. */
  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = `payments/${encodeURIComponent(wire.paymentId)}/captures`;
    await this._post<CkoAction>(native, path, { amount: wire.amount?.value }, signal, wire);
    return this._paymentOf(await this._read(native, wire.paymentId, signal));
  }

  /** A void is answered `202`; the payment is read after it. */
  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = `payments/${encodeURIComponent(wire.paymentId)}/voids`;
    await this._post<CkoAction>(native, path, {}, signal, wire);
    return this._paymentOf(await this._read(native, wire.paymentId, signal));
  }

  /**
   * A refund of `amount`, or of what is left to refund (read first, so the answer has its amount);
   * answered `202`, so it is `pending` until the `payment_refunded` notification.
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    let amount: PaymentAmount | undefined = wire.amount;
    if (amount === undefined) {
      const payment = await this._read(native, wire.paymentId, signal);
      const left = payment.balances?.available_to_refund;
      const currency = payment.currency;
      if (typeof left !== 'number' || typeof currency !== 'string' || left <= 0) {
        throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
      }
      amount = { value: left, currency };
    }
    const path = `payments/${encodeURIComponent(wire.paymentId)}/refunds`;
    const body = { amount: amount.value, reference: wire.reference };
    const action = await this._post<CkoAction>(native, path, body, signal, wire);
    if (typeof action.action_id !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: action.action_id,
      paymentId: wire.paymentId,
      status: 'pending',
      providerStatus: 'accepted',
      amount: { value: amount.value, currency: amount.currency },
    };
  }

  /**
   * Verifies `Cko-Signature`: the HMAC-SHA256 of the raw body with the webhook's signature key, as
   * hex. Checkout.com signs no timestamp, so there is no replay window to check.
   * @throws {DeveloperError} `leyyo.payment.checkoutcom.missing-webhook-secret`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.checkoutcom.missing-webhook-secret',
        'Verifying a Checkout.com notification needs the signature key of the webhook',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Checkout.com signs every webhook with the key of its webhook (Cko-Signature); without it nothing can be verified.',
          fix: 'Give PAYMENT_CHECKOUTCOM_WEBHOOK_SECRET with the signature key of the webhook in the Dashboard.',
        },
      );
    }
    const given = wire.headers['cko-signature'] ?? this.unverified('no-signature');
    const expected = webhookHmac.hmac('sha256', webhookSecret, wire.bytes, 'hex');
    if (!webhookHmac.isEqual(expected, given.toLowerCase())) {
      this.unverified('signature');
    }
    return Promise.resolve([this._eventOf(JSON.parse(wire.text) as CkoEvent)]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error_codes: codes } = (e.sensitive['body'] ?? {}) as CkoError;
    return codes?.[0];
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
    const { error_codes: codes } = (e.sensitive['body'] ?? {}) as CkoError;
    const byCode = codes?.map((c) => CODES[c]).find((c) => c !== undefined);
    if (byCode !== undefined) {
      return byCode;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** The fields of a payment and of a page that an order fills. */
  private _orderOf(wire: WireOrder): Readonly<Record<string, unknown>> {
    const { processingChannelId } = this.resolved();
    const { customer } = wire;
    return {
      amount: wire.amount.value,
      currency: wire.amount.currency,
      reference: wire.reference,
      description: wire.description,
      processing_channel_id: processingChannelId,
      metadata: wire.metadata,
      ...(customer?.email === undefined && customer?.name === undefined
        ? {}
        : { customer: { email: customer.email, name: customer.name } }),
    };
  }

  /** `GET /payments/{id}`. */
  private async _read(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<CkoPayment> {
    const { body } = await native.get<CkoPayment>(`payments/${encodeURIComponent(paymentId)}`, {
      signal,
      retry: false,
    });
    return body;
  }

  /** A `POST` of JSON with the idempotency key of the call. */
  private async _post<T>(
    native: HttpClient,
    path: string,
    body: unknown,
    signal: AbortSignal,
    wire: { readonly idempotencyKey: string },
  ): Promise<T> {
    const answer = await native.post<T>(path, body, {
      headers: { 'Cko-Idempotency-Key': wire.idempotencyKey },
      signal,
      retry: false,
    });
    return answer.body;
  }

  /**
   * A payment, mapped: a `Pending` one with a redirect waits for the customer (3-D Secure).
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(payment: CkoPayment): Payment {
    const { id, status, amount, currency } = payment;
    if (
      typeof id !== 'string' ||
      typeof status !== 'string' ||
      typeof amount !== 'number' ||
      typeof currency !== 'string'
    ) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const redirect = payment._links?.redirect?.href;
    const mapped =
      status === 'Pending' && redirect !== undefined
        ? 'requires-action'
        : (STATUSES[status] ?? 'pending');
    const captured = payment.balances?.total_captured;
    const refunded = payment.balances?.total_refunded;
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount: { value: amount, currency },
      ...(captured === undefined || captured === 0
        ? {}
        : { capturedAmount: { value: captured, currency } }),
      ...(refunded === undefined || refunded === 0
        ? {}
        : { refundedAmount: { value: refunded, currency } }),
      ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      ...(mapped === 'failed' && payment.response_code !== undefined
        ? { failure: payment.response_code }
        : {}),
      ...(mapped === 'requires-action' && redirect !== undefined
        ? { action: { kind: 'redirect' as const, url: redirect } }
        : {}),
    };
  }

  /** An event of a webhook as a payment event. */
  private _eventOf(event: CkoEvent): PaymentEvent {
    const type = event.type ?? 'unknown';
    const { data } = event;
    const status = EVENT_STATUSES[type];
    const isRefund = type === 'payment_refunded' || type === 'payment_refund_pending';
    return {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...(data?.id === undefined ? {} : { paymentId: data.id }),
      ...(isRefund && data?.action_id !== undefined ? { refundId: data.action_id } : {}),
      ...(status === undefined ? {} : { status }),
      ...(typeof data?.amount === 'number' && typeof data.currency === 'string'
        ? { amount: { value: data.amount, currency: data.currency } }
        : {}),
      ...(data?.reference === undefined ? {} : { reference: data.reference }),
      ...(event.created_on === undefined ? {} : { occurredAt: new Date(event.created_on) }),
    };
  }
}
