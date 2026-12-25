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
  type PaymentDispute,
  type PaymentDisputeStatus,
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
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireCustomerSave,
  type WireDisputeAnswer,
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
  PAYMENT_SQUARE_API_VERSION,
  PAYMENT_SQUARE_BASE_URL,
  PAYMENT_SQUARE_SANDBOX_URL,
  PaymentSquareConfig,
  type PaymentSquareOptions,
} from './config/square.config.ts';

const DAY_MS = 86_400_000;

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

/** A Dispute, with what the driver reads. */
interface SquareDispute {
  readonly id?: string;
  readonly state?: string;
  readonly reason?: string;
  readonly amount_money?: SquareMoney;
  readonly due_at?: string;
  readonly disputed_payment?: { readonly payment_id?: string };
}

/** A Card on file, with what the driver reads: never more than a receipt shows. */
interface SquareCard {
  readonly id?: string;
  readonly customer_id?: string;
  readonly card_brand?: string;
  readonly last_4?: string;
  readonly exp_month?: number;
  readonly exp_year?: number;
}

/** A Customer, with what the driver reads. */
interface SquareCustomer {
  readonly id?: string;
  readonly reference_id?: string;
}

/** An event of a webhook. */
interface SquareEvent {
  readonly event_id?: string;
  readonly type?: string;
  readonly created_at?: string;
  readonly data?: {
    readonly id?: string;
    readonly object?: {
      readonly payment?: SquarePayment;
      readonly refund?: SquareRefund;
      readonly dispute?: SquareDispute;
    };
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

/**
 * The states of a Dispute (`DisputeState`). An inquiry that is closed never became a chargeback,
 * so the money stayed; an accepted dispute is lost.
 */
const DISPUTE_STATUSES: Readonly<Partial<Record<string, PaymentDisputeStatus>>> = {
  INQUIRY_EVIDENCE_REQUIRED: 'inquiry',
  INQUIRY_PROCESSING: 'under-review',
  INQUIRY_CLOSED: 'won',
  EVIDENCE_REQUIRED: 'needs-response',
  PROCESSING: 'under-review',
  WON: 'won',
  LOST: 'lost',
  ACCEPTED: 'lost',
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

/**
 * The longest idempotency key of `CreatePayment`, `UpdatePayment`, `RefundPayment`, `CreateCard`
 * and `CreateDisputeEvidenceText`.
 */
const MAX_KEY = 45;
/** The longest `evidence_text` of `CreateDisputeEvidenceText`. */
const MAX_EVIDENCE_TEXT = 500;
/** The most pages of `ListCards` (25 cards each) the driver reads for one customer. */
const MAX_CARD_PAGES = 10;
/** The start of the id of a card on file, which Square charges only with its customer. */
const CARD_ON_FILE = 'ccof:';
/** The longest `reference_id` of a payment and an order. */
const MAX_REFERENCE = 40;
/** The most entries of the `metadata` of an order. */
const MAX_ORDER_METADATA = 10;
/** A key of the `metadata` of an order. */
const ORDER_METADATA_KEY = /^[A-Za-z0-9_-]{1,60}$/;
/** A source id of the Web Payments SDK (`cnon:...`) or a card on file (`ccof:...`). */
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9:_-]*$/;
/** A card number, which must never be a source. */
const CARD_NUMBER = /^\d{12,19}$/;

/**
 * Square over its API through `HttpClient` of `@leyyo/http`, without the SDK: JSON bodies, the
 * access token as a bearer token, `Square-Version`, `idempotency_key` in the bodies. `create` is a
 * payment of a source id that the Web Payments SDK made (`cnon:...`, never a card number),
 * `checkout` a payment link of Square Checkout, `capture` completes a delayed payment, `refund`
 * refunds it. A dispute is read, accepted or contested with a text (the Disputes API); a customer
 * (the Customers API) owns the cards on file (the Cards API), and `create` charges one (`ccof:...`)
 * with its `customerId`. Notifications are verified with `x-square-hmacsha256-signature`. Opening
 * makes no call.
 */
export class PaymentSquare extends PaymentBase<HttpClient, PaymentSquareOptions> {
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
    'get-dispute',
    'answer-dispute',
    'saved-customers',
    'saved-methods',
  ];

  /** Square does not say how long it keeps a key: a day is taken. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: DAY_MS,
    refund: DAY_MS,
  };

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

  /**
   * A payment of a source id; a card on file (`ccof:...`) is charged with the `customerId` it
   * belongs to, which Square requires.
   * @throws {PaymentInvalidError} `payment-method`, `customer-id`, `metadata`, `idempotency-key`,
   * `reference`.
   */
  protected override async createPayment(
    native: HttpClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    const source = wire.paymentMethod;
    if (source === undefined || !SOURCE.test(source) || CARD_NUMBER.test(source)) {
      this.refuse('create', 'payment-method');
    }
    if (source.startsWith(CARD_ON_FILE) && wire.customerId === undefined) {
      this.refuse('create', 'customer-id');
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
      customer_id: wire.customerId,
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
      [wire.metadata !== undefined && !this._fitsOrder(wire.metadata), 'metadata'],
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
        ...(wire.metadata === undefined ? {} : { metadata: wire.metadata }),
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

  /**
   * Completes a payment made with `autocomplete=false`. A partial capture lowers the payment's
   * `amount_money` first (`UpdatePayment`, with the call's idempotency key), since `complete` takes
   * no amount; Square captures what the payment then holds.
   * @throws {PaymentInvalidError} `idempotency-key` above Square's 45 characters.
   */
  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const id = encodeURIComponent(wire.paymentId);
    if (wire.amount !== undefined) {
      this._checkKey(wire.idempotencyKey, 'capture');
      await native.put(
        `v2/payments/${id}`,
        {
          idempotency_key: wire.idempotencyKey,
          payment: {
            amount_money: { amount: wire.amount.value, currency: wire.amount.currency },
          },
        },
        { signal, retry: false },
      );
    }
    try {
      return await this._action(native, `${id}/complete`, signal);
    } catch (e) {
      const { amount } = wire;
      if (amount === undefined) {
        throw e;
      }
      // The payment stays lowered: a later capture in full would take this amount only.
      const error = this.mapError(e, 'capture');
      error.params = { ...error.params, loweredTo: amount.value };
      throw error;
    }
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
      const payment = await this.readFirst('refund', () =>
        this._read(native, wire.paymentId, signal),
      );
      const total = payment.total_money ?? payment.amount_money;
      const left = (total?.amount ?? 0) - (payment.refunded_money?.amount ?? 0);
      if (total?.currency === undefined || left <= 0) {
        const error = this.notSent(
          new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' }),
          'refund',
        );
        // A refund of Square names no key, so the one of this key cannot be looked up.
        throw total?.currency === undefined ? error : this.nothingLeft(wire, error);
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

  protected override async readDispute(
    native: HttpClient,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const { body } = await native.get<{ dispute?: SquareDispute }>(
      `v2/disputes/${encodeURIComponent(disputeId)}`,
      { signal, retry: false },
    );
    return this._disputeOf(body.dispute, 'get-dispute');
  }

  /**
   * `accept` is `AcceptDispute`, which takes no idempotency key (a dispute is accepted once).
   * `contest` uploads the evidence as one text (`CreateDisputeEvidenceText`, `GENERIC_EVIDENCE`,
   * with the call's idempotency key), then sends it to the bank (`SubmitEvidence`), after which
   * nothing can be added or removed. Both answer the dispute as it stands.
   * @throws {PaymentInvalidError} `evidence` above Square's 500 characters, `idempotency-key` above
   * its 45.
   */
  protected override async answerPaymentDispute(
    native: HttpClient,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const id = encodeURIComponent(wire.disputeId);
    if (wire.action === 'accept') {
      return this._disputeAction(native, `${id}/accept`, signal);
    }
    const evidence = wire.evidence ?? '';
    if (evidence.length > MAX_EVIDENCE_TEXT) {
      this.refuse('answer-dispute', 'evidence');
    }
    this._checkKey(wire.idempotencyKey, 'answer-dispute');
    await native.post(
      `v2/disputes/${id}/evidence-text`,
      {
        idempotency_key: wire.idempotencyKey,
        evidence_type: 'GENERIC_EVIDENCE',
        evidence_text: evidence,
      },
      { signal, retry: false },
    );
    return this._disputeAction(native, `${id}/submit-evidence`, signal);
  }

  /**
   * `CreateCustomer` with the application's id as `reference_id`, the e-mail address, the phone,
   * the address and the full name as `given_name` (a full name is not split). Square needs one of
   * the name, the e-mail address and the phone.
   * @throws {PaymentInvalidError} `customer` without any of them.
   */
  protected override async saveProviderCustomer(
    native: HttpClient,
    wire: WireCustomerSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedCustomer> {
    const { id, email, name, phone, address } = wire.customer;
    if (email === undefined && name === undefined && phone === undefined) {
      this.refuse('save-customer', 'customer');
    }
    const body = {
      idempotency_key: wire.idempotencyKey,
      reference_id: id,
      given_name: name,
      email_address: email,
      phone_number: phone,
      ...(address === undefined
        ? {}
        : {
            address: {
              address_line_1: address.line,
              locality: address.city,
              postal_code: address.postalCode,
              country: address.country,
            },
          }),
    };
    const { body: answer } = await native.post<{ customer?: SquareCustomer }>(
      'v2/customers',
      body,
      { signal, retry: false },
    );
    const customer = answer.customer;
    if (typeof customer?.id !== 'string') {
      throw this._broken('save-customer');
    }
    return {
      id: customer.id,
      ...(customer.reference_id === undefined ? {} : { reference: customer.reference_id }),
    };
  }

  /**
   * Disables the customer's cards on file first (`DeleteCustomer` leaves them as they are), then
   * deletes the profile. A call again after a failure in between goes on where it stopped.
   */
  protected override async deleteProviderCustomer(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const cards = await this.readFirst('delete-customer', () =>
      this._cardsOf(native, customerId, signal),
    );
    for (const card of cards) {
      if (typeof card.id === 'string') {
        await this._disable(native, card.id, signal);
      }
    }
    await native.delete(`v2/customers/${encodeURIComponent(customerId)}`, {
      signal,
      retry: false,
    });
  }

  /**
   * `CreateCard`: a card on file of the customer, from the token of the Web Payments SDK
   * (`cnon:...`) or the id of a payment made with the card in the last 24 hours. Square verifies
   * the card with a charge of nothing.
   * @throws {PaymentInvalidError} `payment-method` for what is no source id (a card number),
   * `idempotency-key` above Square's 45 characters.
   */
  protected override async savePaymentMethod(
    native: HttpClient,
    wire: WireMethodSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedMethod> {
    const source = wire.paymentMethod;
    if (!SOURCE.test(source) || CARD_NUMBER.test(source)) {
      this.refuse('save-method', 'payment-method');
    }
    this._checkKey(wire.idempotencyKey, 'save-method');
    const body = {
      idempotency_key: wire.idempotencyKey,
      source_id: source,
      card: { customer_id: wire.customerId },
    };
    const { body: answer } = await native.post<{ card?: SquareCard }>('v2/cards', body, {
      signal,
      retry: false,
    });
    const method = this._methodOf(answer.card);
    if (method === undefined) {
      throw this._broken('save-method');
    }
    return method;
  }

  /** `ListCards` of the customer: the enabled cards, every page (at most 250 cards). */
  protected override async listPaymentMethods(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly PaymentSavedMethod[]> {
    const cards = await this._cardsOf(native, customerId, signal);
    return cards.map((i) => this._methodOf(i)).filter((i) => i !== undefined);
  }

  /**
   * `DisableCard`: Square deletes no card on file, a disabled one can no longer be charged or
   * listed. The customer id is not needed.
   */
  protected override async deletePaymentMethod(
    native: HttpClient,
    wire: WireMethodDelete,
    signal: AbortSignal,
  ): Promise<void> {
    await this._disable(native, wire.methodId, signal);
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
   * Whether metadata fits the `metadata` of a Square order: at most 10 entries, keys of 1 to 60
   * letters, digits, `_` and `-`, values of at most 255 characters.
   */
  private _fitsOrder(metadata: Readonly<Record<string, string>>): boolean {
    const entries = Object.entries(metadata);
    return (
      entries.length <= MAX_ORDER_METADATA &&
      entries.every(([key, value]) => ORDER_METADATA_KEY.test(key) && value.length <= 255)
    );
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

  /** A broken answer of Square: without what the driver needs of it. */
  private _broken(op: PaymentOperation): PaymentProviderError {
    return new PaymentProviderError({ connection: this.name, driver: this.tech, op });
  }

  /** `POST /v2/disputes/{id}/accept` or `/submit-evidence`, answered with the dispute. */
  private async _disputeAction(
    native: HttpClient,
    path: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const { body } = await native.post<{ dispute?: SquareDispute }>(
      `v2/disputes/${path}`,
      {},
      { signal, retry: false },
    );
    return this._disputeOf(body.dispute, 'answer-dispute');
  }

  /** `GET /v2/cards?customer_id=`: the enabled cards of a customer, page by page. */
  private async _cardsOf(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly SquareCard[]> {
    const cards: SquareCard[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_CARD_PAGES; page++) {
      const { body } = await native.get<{ cards?: readonly SquareCard[]; cursor?: string }>(
        'v2/cards',
        { query: { customer_id: customerId, cursor }, signal, retry: false },
      );
      cards.push(...(body.cards ?? []));
      cursor = body.cursor === '' ? undefined : body.cursor;
      if (cursor === undefined) {
        break;
      }
    }
    return cards;
  }

  /** `POST /v2/cards/{id}/disable`; disabling a disabled card changes nothing. */
  private async _disable(native: HttpClient, cardId: string, signal: AbortSignal): Promise<void> {
    await native.post(
      `v2/cards/${encodeURIComponent(cardId)}/disable`,
      {},
      { signal, retry: false },
    );
  }

  /**
   * A Dispute, mapped; a state the driver does not know is `under-review`. `respondBy` (`due_at`)
   * is told only while the merchant may still answer.
   * @throws {PaymentProviderError} for an answer without an id or a state.
   */
  private _disputeOf(dispute: SquareDispute | undefined, op: PaymentOperation): PaymentDispute {
    const state = dispute?.state;
    if (typeof dispute?.id !== 'string' || typeof state !== 'string') {
      throw this._broken(op);
    }
    const status = DISPUTE_STATUSES[state] ?? 'under-review';
    const amount = this._moneyOf(dispute.amount_money);
    const paymentId = dispute.disputed_payment?.payment_id;
    const due = dispute.due_at === undefined ? undefined : new Date(dispute.due_at);
    const isOpen = status === 'inquiry' || status === 'needs-response';
    return {
      id: dispute.id,
      ...(paymentId === undefined ? {} : { paymentId }),
      status,
      providerStatus: state,
      ...(amount === undefined ? {} : { amount }),
      ...(dispute.reason === undefined ? {} : { reason: dispute.reason }),
      ...(isOpen && due !== undefined && !Number.isNaN(due.getTime()) ? { respondBy: due } : {}),
    };
  }

  /** A Card on file as a saved method; `undefined` without an id. */
  private _methodOf(card: SquareCard | undefined): PaymentSavedMethod | undefined {
    if (typeof card?.id !== 'string') {
      return undefined;
    }
    const { exp_month: month, exp_year: year } = card;
    return {
      id: card.id,
      ...(card.customer_id === undefined ? {} : { customerId: card.customer_id }),
      kind: 'card',
      ...(card.card_brand === undefined ? {} : { brand: card.card_brand }),
      ...(card.last_4 === undefined ? {} : { last4: card.last_4 }),
      ...(typeof month === 'number' ? { expiryMonth: month } : {}),
      ...(typeof year === 'number' ? { expiryYear: year } : {}),
    };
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

  /**
   * What an event of a dispute tells: the dispute (by the id of the event's data when it has
   * none), its state when the driver knows it, the payment and the amount; nothing of the
   * payment's status.
   */
  private _disputeEventOf(dispute: SquareDispute, event: SquareEvent): Omit<PaymentEvent, 'type'> {
    const disputeId = dispute.id ?? event.data?.id;
    const disputeStatus = dispute.state === undefined ? undefined : DISPUTE_STATUSES[dispute.state];
    const amount = this._moneyOf(dispute.amount_money);
    const paymentId = dispute.disputed_payment?.payment_id;
    return {
      ...(disputeId === undefined ? {} : { disputeId }),
      ...(disputeStatus === undefined ? {} : { disputeStatus }),
      ...(paymentId === undefined ? {} : { paymentId }),
      ...(amount === undefined ? {} : { amount }),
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
    if (object?.dispute !== undefined) {
      return { ...base, ...this._disputeEventOf(object.dispute, event) };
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
