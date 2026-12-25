import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentConflictError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentSetup,
  PaymentTimeoutError,
  paymentCurrencyTool,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentDispute,
  type PaymentDisputeStatus,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentRefund,
  type PaymentRefundStatus,
  type PaymentSettings,
  type PaymentStatus,
  type WireCapture,
  type WireCheckout,
  type WireDisputeAnswer,
  type WireNotification,
  type WireRefund,
  type PaymentOperation,
  type PaymentTransport,
  type PaymentKeyLookup,
  type PaymentMade,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  PAYMENT_RAZORPAY_BASE_URL,
  PaymentRazorpayConfig,
  type PaymentRazorpayOptions,
} from './config/razorpay.config.ts';

/** The setup of `PaymentRazorpay`: `.configure(...)`, `.attach()`. */
export class PaymentRazorpaySetup extends PaymentSetup<PaymentRazorpay, PaymentRazorpayOptions> {}

/** A Payment of Razorpay, with what the driver reads. */
interface RazorpayPayment {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly amount_refunded?: number;
  readonly refund_status?: string | null;
  readonly captured?: boolean;
  readonly error_code?: string | null;
  readonly error_reason?: string | null;
  readonly notes?: Readonly<Record<string, string>> | readonly unknown[];
}

/** A Payment Link, with what the driver reads. */
interface RazorpayLink {
  readonly id?: string;
  readonly short_url?: string;
  readonly expire_by?: number;
  readonly reference_id?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly status?: string;
}

/** A Refund, with what the driver reads. */
interface RazorpayRefund {
  readonly id?: string;
  readonly payment_id?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly currency?: string;
  /** An empty list when there are none. */
  readonly notes?: Readonly<Record<string, unknown>> | readonly unknown[];
}

/** A Dispute, with what the driver reads. */
interface RazorpayDispute {
  readonly id?: string;
  readonly payment_id?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly reason_code?: string;
  readonly respond_by?: number | null;
  readonly status?: string;
  readonly phase?: string;
}

/** An event of a webhook: the entities it carries under `payload`. */
interface RazorpayEvent {
  readonly event?: string;
  readonly created_at?: number;
  readonly payload?: {
    readonly payment?: { readonly entity?: RazorpayPayment };
    readonly refund?: { readonly entity?: RazorpayRefund };
    readonly payment_link?: { readonly entity?: RazorpayLink };
    readonly dispute?: { readonly entity?: RazorpayDispute };
  };
}

/** The body of Razorpay's errors. */
interface RazorpayError {
  readonly error?: { readonly code?: string; readonly description?: string };
}

/** The statuses of a Payment. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  created: 'requires-action',
  authorized: 'authorized',
  captured: 'succeeded',
  refunded: 'refunded',
  failed: 'failed',
};

/** The statuses of a Refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  pending: 'pending',
  processed: 'succeeded',
  failed: 'failed',
};

/** The statuses of a Payment Link that a notification tells. */
const LINK_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  paid: 'succeeded',
  expired: 'expired',
  cancelled: 'canceled',
};

/**
 * The statuses of a Dispute. `open` waits for the merchant (an inquiry in the `retrieval` phase,
 * see `RETRIEVAL`); `closed` ended without the money taken back (the transaction's details were
 * given, or the customer was refunded before), so it is `won`.
 */
const DISPUTE_STATUSES: Readonly<Record<string, PaymentDisputeStatus>> = {
  open: 'needs-response',
  under_review: 'under-review',
  won: 'won',
  lost: 'lost',
  closed: 'won',
};

/** The phase of a Dispute in which the bank only asks about the transaction. */
const RETRIEVAL = 'retrieval';

/** The note key of the reference of an order. */
const REFERENCE_KEY = 'reference';
/** The largest page of Razorpay, and how many a lookup reads. */
const LIST_PAGE = 100;
const MAX_LIST_PAGES = 20;

/** The most notes Razorpay keeps, and the longest value. */
const MAX_NOTES = 15;
const MAX_NOTE = 256;
/** The longest `reference_id` of a Payment Link. */
const MAX_REFERENCE = 40;
/** How far ahead `expire_by` may be: 15 minutes to 6 months (taken as 180 days). */
const MIN_EXPIRY_MS = 15 * 60 * 1000;
const MAX_EXPIRY_MS = 180 * 24 * 60 * 60 * 1000;
/** `X-Refund-Idempotency`: at least 10 letters, digits, `-` and `_`. */
const REFUND_KEY = /^[A-Za-z0-9_-]{10,}$/;
/** `contact` of a customer: 8 to 14 characters with the country code. */
const CONTACT = /^\+?\d{7,13}$/;

/**
 * Razorpay over its API v1 through `HttpClient` of `@leyyo/http`, without the SDK: JSON bodies,
 * Basic authentication of the Key ID and the Key Secret. `checkout` is a Payment Link (its
 * `short_url`), `get`, `capture` and `refund` work on Payments; notifications are verified with
 * `X-Razorpay-Signature`. Razorpay has no server-side payment with a token (its Orders need its
 * own checkout script in the browser) and no void of an authorized payment, so `create` and
 * `cancel` are not features. A Dispute is read and accepted; contesting one needs an uploaded
 * document, so `contest` is refused. Opening makes no call.
 */
export class PaymentRazorpay extends PaymentBase<HttpClient, PaymentRazorpayOptions> {
  readonly features: readonly PaymentFeature[] = [
    'checkout',
    'get',
    'capture',
    'refund',
    'partial-refund',
    'verify',
    'get-dispute',
    'answer-dispute',
  ];
  /**
   * Razorpay takes a key for refunds only (`X-Refund-Idempotency`); the calls of a Dispute have
   * none.
   */
  override readonly idempotentOperations: readonly PaymentOperation[] = ['refund'];

  /** The setup of a Razorpay connection; `main` without a name. */
  static create(name?: string): PaymentRazorpaySetup {
    return new PaymentRazorpaySetup(
      name,
      (settings, n, _library, hooks) => new PaymentRazorpay(n, settings, hooks),
      PaymentRazorpayConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentRazorpayOptions, PaymentRazorpayOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('razorpay', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentRazorpayOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call.
   * @throws {DeveloperError} `leyyo.payment.razorpay.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { keyId, keySecret, baseUrl, callTimeoutMs } = this.resolved();
    if (!keyId.startsWith('rzp_') || keySecret === '') {
      throw new DeveloperError(
        'leyyo.payment.razorpay.missing-key',
        'A Razorpay connection needs the Key ID and the Key Secret of an API key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Razorpay takes Basic authentication of the Key ID (rzp_test_... or rzp_live_...) and its Key Secret.',
          fix: 'Give PAYMENT_RAZORPAY_KEY_ID=rzp_test_... and PAYMENT_RAZORPAY_KEY_SECRET from the Dashboard.',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'razorpay',
        baseUrl: baseUrl ?? PAYMENT_RAZORPAY_BASE_URL,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        basicAuth: { user: keyId, password: keySecret },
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
    this._checkCheckout(wire);
    const { customer } = wire;
    const body = {
      amount: wire.amount.value,
      currency: wire.amount.currency,
      description: wire.description,
      reference_id: wire.reference,
      customer:
        customer === undefined
          ? undefined
          : { name: customer.name, email: customer.email, contact: customer.phone },
      // The application tells the customer; Razorpay sends nothing.
      notify: { sms: false, email: false },
      callback_url: wire.returnUrl,
      callback_method: 'get',
      expire_by:
        wire.expiresAt === undefined ? undefined : Math.floor(wire.expiresAt.getTime() / 1000),
      notes: this._notesOf(wire.metadata, wire.reference),
    };
    const { body: link } = await native.post<RazorpayLink>('v1/payment_links', body, {
      signal,
      retry: false,
    });
    const { id, short_url: url } = link;
    if (typeof id !== 'string' || typeof url !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return {
      id,
      url,
      ...(typeof link.expire_by === 'number' ? { expiresAt: new Date(link.expire_by * 1000) } : {}),
    };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._read(native, paymentId, signal));
  }

  /** Captures all of an authorized payment: Razorpay wants its amount and currency, read first. */
  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const read = await this.readFirst('capture', () => this._read(native, wire.paymentId, signal));
    const { body } = await native.post<RazorpayPayment>(
      `v1/payments/${encodeURIComponent(wire.paymentId)}/capture`,
      { amount: read.amount, currency: read.currency },
      { signal, retry: false },
    );
    return this._paymentOf(body);
  }

  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    if (!REFUND_KEY.test(wire.idempotencyKey)) {
      this.refuse('refund', 'idempotency-key');
    }
    const key = this.markOf(wire);
    const body = {
      amount: wire.amount?.value,
      receipt: wire.reference,
      // The key too, so a repeat finds its own refund.
      notes: {
        ...(wire.reason === undefined ? {} : { reason: wire.reason.slice(0, MAX_NOTE) }),
        refund_key: key,
      },
    };
    const path = `v1/payments/${encodeURIComponent(wire.paymentId)}/refund`;
    const refund = await this.sendOnce(
      wire,
      'refund',
      () => this._madeOf(native, `${path}s`, key, signal),
      async () => {
        const answer = await native.post<RazorpayRefund>(path, body, {
          headers: { 'X-Refund-Idempotency': wire.idempotencyKey },
          signal,
          retry: false,
        });
        return answer.body;
      },
      // No code names a key it knows with another body, only the text of its `400`.
      (e) => /idempoten/i.test(this._descriptionOf(e)),
    );
    const { id, status } = refund;
    const amount = this._moneyOf(refund.amount, refund.currency);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id,
      paymentId: refund.payment_id ?? wire.paymentId,
      status: REFUND_STATUSES[status] ?? 'pending',
      providerStatus: status,
      amount,
    };
  }

  /** The refund of a payment whose notes have the mark, page after page. */
  private async _madeOf(
    native: HttpClient,
    path: string,
    key: string,
    signal: AbortSignal,
  ): Promise<PaymentKeyLookup<PaymentMade<RazorpayRefund>>> {
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { body } = await native.get<{ items?: readonly RazorpayRefund[] }>(path, {
        query: { count: LIST_PAGE, skip: page * LIST_PAGE },
        signal,
        retry: false,
      });
      const items = body.items ?? [];
      const answer = items.find(
        (r) => r.status !== 'failed' && r.notes !== undefined && this._noteOf(r.notes) === key,
      );
      if (answer !== undefined) {
        return {
          made: { answer, amount: this._moneyOf(answer.amount, answer.currency) },
          isComplete: true,
        };
      }
      if (items.length < LIST_PAGE) {
        return { isComplete: true };
      }
    }
    return { isComplete: false };
  }

  /** The key in the notes of a refund. */
  private _noteOf(notes: object): unknown {
    return (notes as Readonly<Record<string, unknown>>)['refund_key'];
  }

  protected override async readDispute(
    native: HttpClient,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const { body } = await native.get<RazorpayDispute>(
      `v1/disputes/${encodeURIComponent(disputeId)}`,
      { signal, retry: false },
    );
    return this._disputeOf(body, 'get-dispute');
  }

  /**
   * `accept` is `POST /v1/disputes/{id}/accept` without a body (Razorpay refuses one), answered
   * with the Dispute, `lost`. It has no idempotency key: a call again is refused by Razorpay, as
   * a `lost` Dispute takes no action.
   * @throws {PaymentInvalidError} `action` for `contest`: Razorpay submits a contest
   * (`PATCH /v1/disputes/{id}/contest`) only with at least one document uploaded through its
   * Documents API, never with the text (`summary`) alone.
   */
  protected override async answerPaymentDispute(
    native: HttpClient,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    if (wire.action !== 'accept') {
      this.refuse('answer-dispute', 'action');
    }
    const { body } = await native.post<RazorpayDispute>(
      `v1/disputes/${encodeURIComponent(wire.disputeId)}/accept`,
      undefined,
      { signal, retry: false },
    );
    return this._disputeOf(body, 'answer-dispute');
  }

  /**
   * Verifies `X-Razorpay-Signature`: the hex HMAC-SHA256 of the raw body with the webhook's
   * secret. Razorpay signs no timestamp; `x-razorpay-event-id` is the event's id.
   * @throws {DeveloperError} `leyyo.payment.razorpay.missing-webhook-secret`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.razorpay.missing-webhook-secret',
        'Verifying a Razorpay notification needs the secret of the webhook',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Razorpay signs every webhook with the secret given when the webhook was set up in the Dashboard.',
          fix: 'Give PAYMENT_RAZORPAY_WEBHOOK_SECRET, the secret of the webhook in the Dashboard.',
        },
      );
    }
    const given = wire.headers['x-razorpay-signature'] ?? this.unverified('no-signature');
    const expected = webhookHmac.hmac('sha256', webhookSecret, wire.bytes, 'hex');
    if (!webhookHmac.isEqual(expected, given)) {
      this.unverified('signature');
    }
    const event = JSON.parse(wire.text) as RazorpayEvent;
    return Promise.resolve([this._eventOf(event, wire.headers['x-razorpay-event-id'])]);
  }

  private _descriptionOf(e: unknown): string {
    const body =
      e instanceof BaseError ? (e.sensitive['body'] as RazorpayError | undefined) : undefined;
    return body?.error?.description ?? '';
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error } = (e.sensitive['body'] ?? {}) as RazorpayError;
    return error?.code;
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
    const { error } = (e.sensitive['body'] ?? {}) as RazorpayError;
    const status = e.params['status'];
    if (/does not exist|not found/i.test(error?.description ?? '')) {
      return PaymentNotFoundError;
    }
    if (status === 401) {
      return PaymentAuthenticationError;
    }
    if (status === 409) {
      return PaymentConflictError;
    }
    if (status === 429) {
      return PaymentQuotaError;
    }
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * What a Payment Link cannot take, refused before the call.
   * @throws {PaymentInvalidError} with the `field`.
   */
  private _checkCheckout(wire: WireCheckout): void {
    if (wire.cancelUrl !== undefined) {
      this.refuse('checkout', 'cancel-url');
    }
    if (wire.capture === 'manual') {
      // A Payment Link captures what it takes.
      this.refuse('checkout', 'capture');
    }
    if (wire.reference.length > MAX_REFERENCE) {
      this.refuse('checkout', 'reference');
    }
    const phone = wire.customer?.phone;
    if (phone !== undefined && !CONTACT.test(phone)) {
      this.refuse('checkout', 'customer');
    }
    if (wire.expiresAt !== undefined) {
      const ahead = wire.expiresAt.getTime() - Date.now();
      if (ahead < MIN_EXPIRY_MS || ahead > MAX_EXPIRY_MS) {
        this.refuse('checkout', 'expires-at');
      }
    }
  }

  /**
   * The notes: the metadata and the reference of the order.
   * @throws {PaymentInvalidError} `metadata` when it holds `reference`, has no room for it, or a
   * value longer than 256 characters.
   */
  private _notesOf(
    metadata: Readonly<Record<string, string>> | undefined,
    reference: string,
  ): Readonly<Record<string, string>> {
    const given = metadata ?? {};
    const values = Object.values(given);
    if (
      REFERENCE_KEY in given ||
      values.length >= MAX_NOTES ||
      values.some((v) => v.length > MAX_NOTE)
    ) {
      this.refuse('checkout', 'metadata');
    }
    return { ...given, [REFERENCE_KEY]: reference };
  }

  private async _read(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<RazorpayPayment> {
    const { body } = await native.get<RazorpayPayment>(
      `v1/payments/${encodeURIComponent(paymentId)}`,
      { signal, retry: false },
    );
    return body;
  }

  /** An amount of Razorpay (minor units and an ISO code); `undefined` when it cannot be read. */
  private _moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined {
    return typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      typeof currency === 'string' &&
      paymentCurrencyTool.isKnown(currency)
      ? { value, currency }
      : undefined;
  }

  /** The reference of an order in the notes of its Payment (an empty list without notes). */
  private _referenceOf(payment: RazorpayPayment | undefined): string | undefined {
    const notes = payment?.notes;
    return notes === undefined || Array.isArray(notes)
      ? undefined
      : (notes as Readonly<Record<string, string>>)[REFERENCE_KEY];
  }

  /**
   * A Payment, mapped: `captured` with refunds is `partially-refunded` or `refunded`.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(payment: RazorpayPayment): Payment {
    const { id, status } = payment;
    const amount = this._moneyOf(payment.amount, payment.currency);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const refunded = payment.amount_refunded ?? 0;
    const mapped: PaymentStatus =
      status === 'captured' && refunded > 0
        ? refunded >= amount.value
          ? 'refunded'
          : 'partially-refunded'
        : (STATUSES[status] ?? 'pending');
    const reference = this._referenceOf(payment);
    const failure = payment.error_reason ?? payment.error_code;
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount,
      ...(payment.captured === true ? { capturedAmount: amount } : {}),
      ...(refunded > 0 ? { refundedAmount: { value: refunded, currency: amount.currency } } : {}),
      ...(reference === undefined ? {} : { reference }),
      ...(status === 'failed' && typeof failure === 'string' ? { failure } : {}),
    };
  }

  /**
   * Where a Dispute stands: its status, an `open` one of the `retrieval` phase as `inquiry`; a
   * status the driver does not know is `under-review`.
   */
  private _disputeStatusOf(dispute: RazorpayDispute): PaymentDisputeStatus {
    const mapped = DISPUTE_STATUSES[dispute.status ?? ''] ?? 'under-review';
    return mapped === 'needs-response' && dispute.phase === RETRIEVAL ? 'inquiry' : mapped;
  }

  /**
   * A Dispute, mapped: Razorpay's reason code, and the time to answer by while it is open.
   * @throws {PaymentProviderError} for an answer without an id or a status.
   */
  private _disputeOf(dispute: RazorpayDispute, op: PaymentOperation): PaymentDispute {
    const { id, status, payment_id: paymentId, reason_code: reason, respond_by: due } = dispute;
    if (typeof id !== 'string' || typeof status !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    const mapped = this._disputeStatusOf(dispute);
    const amount = this._moneyOf(dispute.amount, dispute.currency);
    const isOpen = mapped === 'needs-response' || mapped === 'inquiry';
    return {
      id,
      ...(typeof paymentId === 'string' ? { paymentId } : {}),
      status: mapped,
      providerStatus: status,
      ...(amount === undefined ? {} : { amount }),
      ...(typeof reason === 'string' ? { reason } : {}),
      ...(isOpen && typeof due === 'number' && due > 0 ? { respondBy: new Date(due * 1000) } : {}),
    };
  }

  /**
   * An event of a Dispute (`payment.dispute.*`): the Dispute, where it stands, its payment and
   * the disputed amount; never the status of the payment the event carries beside it.
   */
  private _disputeEventOf(
    type: string,
    dispute: RazorpayDispute,
    event: RazorpayEvent,
    id: string | undefined,
  ): PaymentEvent {
    const payment = event.payload?.payment?.entity;
    const paymentId = dispute.payment_id ?? payment?.id;
    const amount = this._moneyOf(dispute.amount, dispute.currency);
    const reference = this._referenceOf(payment);
    return {
      ...(id === undefined ? {} : { id }),
      type,
      ...(event.created_at === undefined ? {} : { occurredAt: new Date(event.created_at * 1000) }),
      ...(paymentId === undefined ? {} : { paymentId }),
      ...(dispute.id === undefined ? {} : { disputeId: dispute.id }),
      ...(dispute.status === undefined ? {} : { disputeStatus: this._disputeStatusOf(dispute) }),
      ...(amount === undefined ? {} : { amount }),
      ...(reference === undefined ? {} : { reference }),
    };
  }

  /** An event of a webhook: its payment, refund, Payment Link or Dispute. */
  private _eventOf(event: RazorpayEvent, id: string | undefined): PaymentEvent {
    const type = event.event ?? 'unknown';
    const dispute = event.payload?.dispute?.entity;
    if (dispute !== undefined) {
      return this._disputeEventOf(type, dispute, event, id);
    }
    const payment = event.payload?.payment?.entity;
    const refund = event.payload?.refund?.entity;
    const link = event.payload?.payment_link?.entity;
    const mapped = payment === undefined ? undefined : this._paymentOf(payment);
    const linkStatus = link?.status === undefined ? undefined : LINK_STATUSES[link.status];
    const refundAmount =
      refund === undefined ? undefined : this._moneyOf(refund.amount, refund.currency);
    const linkAmount = link === undefined ? undefined : this._moneyOf(link.amount, link.currency);
    const amount = refundAmount ?? mapped?.amount ?? linkAmount;
    const reference = link?.reference_id ?? mapped?.reference;
    const status = mapped?.status ?? linkStatus;
    return {
      ...(id === undefined ? {} : { id }),
      type,
      ...(event.created_at === undefined ? {} : { occurredAt: new Date(event.created_at * 1000) }),
      ...(mapped === undefined ? {} : { paymentId: mapped.id }),
      ...(refund?.id === undefined ? {} : { refundId: refund.id }),
      ...(link?.id === undefined ? {} : { checkoutId: link.id }),
      ...(status === undefined ? {} : { status }),
      ...(amount === undefined ? {} : { amount }),
      ...(reference === undefined ? {} : { reference }),
    };
  }
}
