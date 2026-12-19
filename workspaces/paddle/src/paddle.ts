import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentSetup,
  PaymentTimeoutError,
  paymentCurrencyTool,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentDisputeStatus,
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
} from '@leyyo/http';
import {
  PAYMENT_PADDLE_API_VERSION,
  PAYMENT_PADDLE_BASE_URL,
  PAYMENT_PADDLE_SANDBOX_URL,
  PaymentPaddleConfig,
  type PaymentPaddleOptions,
} from './config/paddle.config.ts';

/** The setup of `PaymentPaddle`: `.configure(...)`, `.attach()`. */
export class PaymentPaddleSetup extends PaymentSetup<PaymentPaddle, PaymentPaddleOptions> {}

/** An adjustment of Paddle, with what the driver reads. */
interface PaddleAdjustment {
  readonly id?: string;
  readonly action?: string;
  readonly status?: string;
  readonly transaction_id?: string;
  readonly currency_code?: string;
  readonly totals?: { readonly total?: string; readonly currency_code?: string };
}

/** A line of a transaction. */
interface PaddleLine {
  readonly id?: string;
  readonly totals?: { readonly total?: string };
}

/** A transaction of Paddle, with what the driver reads. */
interface PaddleTransaction {
  readonly id?: string;
  readonly status?: string;
  readonly currency_code?: string;
  readonly custom_data?: Readonly<Record<string, unknown>> | null;
  readonly checkout?: { readonly url?: string | null } | null;
  readonly details?: {
    readonly totals?: { readonly grand_total?: string; readonly total?: string };
    readonly line_items?: readonly PaddleLine[];
  };
  readonly adjustments?: readonly PaddleAdjustment[];
}

/** An answer of Paddle: the entity under `data`. */
interface PaddleAnswer<T> {
  readonly data?: T;
}

/** A notification of Paddle. */
interface PaddleNotification {
  readonly event_id?: string;
  readonly event_type?: string;
  readonly occurred_at?: string;
  readonly data?: PaddleTransaction & PaddleAdjustment;
}

/** The body of Paddle's errors. */
interface PaddleError {
  readonly error?: { readonly code?: string };
}

/** The statuses of a transaction. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  draft: 'requires-action',
  ready: 'requires-action',
  billed: 'pending',
  paid: 'succeeded',
  completed: 'succeeded',
  canceled: 'canceled',
  past_due: 'failed',
};

/**
 * The actions of an adjustment that tell a dispute, with where it stands: a chargeback warning is
 * an inquiry; a chargeback is under review, since Paddle, the merchant of record, answers the
 * bank itself; a reversed one was won.
 */
const DISPUTE_ACTIONS: Readonly<Record<string, PaymentDisputeStatus>> = {
  chargeback_warning: 'inquiry',
  chargeback_warning_reverse: 'won',
  chargeback: 'under-review',
  chargeback_reverse: 'won',
};

/** The statuses of a refund adjustment. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  pending_approval: 'pending',
  approved: 'succeeded',
  rejected: 'failed',
  reversed: 'canceled',
};

/** Paddle's error codes (`error.code`) that say more than the status. */
const CODES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  not_found: PaymentNotFoundError,
  entity_not_found: PaymentNotFoundError,
  authentication_missing: PaymentAuthenticationError,
  authentication_malformed: PaymentAuthenticationError,
  invalid_token: PaymentAuthenticationError,
  forbidden: PaymentAuthenticationError,
  too_many_requests: PaymentQuotaError,
};

/** The custom data key of the reference of an order. */
const REFERENCE_KEY = 'reference';
/** The prefix of a price of Paddle's catalog: an item with such an id is sent as `price_id`. */
const CATALOG_PRICE = 'pri_';

/** The prefix of a Paddle customer: a customer with such an id is sent as `customer_id`. */
const CUSTOMER = 'ctm_';

/** The quantity Paddle takes for a non-catalog price unless told: 1 to 100. */
const MAX_DEFAULT_QUANTITY = 100;
/** Digits only: Paddle's amounts are strings of the lowest denomination. */
const DIGITS = /^\d+$/;

/**
 * Paddle Billing (a merchant of record) over its API through `HttpClient` of `@leyyo/http`,
 * without the SDK: JSON bodies, the API key as a bearer token, one-off transactions only.
 * `checkout` is a transaction of non-catalog prices with its Paddle Checkout URL, `get` reads it,
 * `cancel` cancels one not yet paid, `refund` is a refund adjustment; notifications are verified
 * with `Paddle-Signature`. Paddle takes no idempotency key and has no deferred capture and no
 * server-side payment with a token. Opening makes no call.
 */
export class PaymentPaddle extends PaymentBase<HttpClient, PaymentPaddleOptions> {
  /** Paddle's SDKs take a `ts` at most 5 seconds from now. */
  protected override readonly defaultWebhookToleranceMs: number = 5_000;
  readonly features: readonly PaymentFeature[] = [
    'checkout',
    'get',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
  ];
  /** Paddle takes no idempotency key: a call again is a new one. */
  override readonly idempotentOperations: readonly PaymentOperation[] = [];

  /** The setup of a Paddle connection; `main` without a name. */
  static create(name?: string): PaymentPaddleSetup {
    return new PaymentPaddleSetup(
      name,
      (settings, n, _library, hooks) => new PaymentPaddle(n, settings, hooks),
      PaymentPaddleConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentPaddleOptions, PaymentPaddleOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('paddle', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentPaddleOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client for the key's environment; makes no call.
   * @throws {DeveloperError} `leyyo.payment.paddle.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { apiKey, baseUrl, apiVersion, callTimeoutMs } = this.resolved();
    if (apiKey.trim() === '') {
      throw new DeveloperError(
        'leyyo.payment.paddle.missing-key',
        'A Paddle connection needs an API key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Paddle takes an API key (pdl_sdbx_apikey_... or pdl_live_apikey_...) as a bearer token.',
          fix: 'Give PAYMENT_PADDLE_API_KEY from Paddle > Developer tools > Authentication.',
        },
      );
    }
    const isSandbox = apiKey.startsWith('pdl_sdbx_');
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'paddle',
        baseUrl: baseUrl ?? (isSandbox ? PAYMENT_PADDLE_SANDBOX_URL : PAYMENT_PADDLE_BASE_URL),
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: () => apiKey,
        headers: { 'Paddle-Version': apiVersion ?? PAYMENT_PADDLE_API_VERSION },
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
    if (wire.cancelUrl !== undefined) {
      this.refuse('checkout', 'cancel-url');
    }
    if (wire.expiresAt !== undefined) {
      this.refuse('checkout', 'expires-at');
    }
    const { checkoutUrl, taxCategory, taxMode } = this.resolved();
    const currency = wire.amount.currency;
    const customerId =
      wire.customer?.id?.startsWith(CUSTOMER) === true ? wire.customer.id : undefined;
    const body = {
      items: wire.items.map((i) =>
        i.id?.startsWith(CATALOG_PRICE) === true
          ? { quantity: i.quantity, price_id: i.id }
          : {
              quantity: i.quantity,
              price: {
                description: i.name,
                name: i.name,
                unit_price: { amount: String(i.unitAmount.value), currency_code: currency },
                tax_mode: taxMode ?? 'internal',
                ...(i.quantity > MAX_DEFAULT_QUANTITY
                  ? { quantity: { minimum: 1, maximum: i.quantity } }
                  : {}),
                product: { name: i.name, tax_category: taxCategory ?? 'standard' },
              },
            },
      ),
      ...(customerId === undefined ? {} : { customer_id: customerId }),
      currency_code: currency,
      collection_mode: 'automatic',
      custom_data: { ...wire.metadata, [REFERENCE_KEY]: wire.reference },
      ...(checkoutUrl === undefined ? {} : { checkout: { url: checkoutUrl } }),
    };
    if (wire.metadata !== undefined && REFERENCE_KEY in wire.metadata) {
      this.refuse('checkout', 'metadata');
    }
    const { body: answer } = await native.post<PaddleAnswer<PaddleTransaction>>(
      'transactions',
      body,
      { signal, retry: false },
    );
    const transaction = answer.data;
    const id = transaction?.id;
    const url = transaction?.checkout?.url;
    if (typeof id !== 'string' || typeof url !== 'string') {
      // A null URL: the account has no default payment link and none was given.
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'checkout',
        reason: 'no-checkout-url',
      });
    }
    return { id, url, paymentId: id };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._read(native, paymentId, signal));
  }

  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const { body } = await native.patch<PaddleAnswer<PaddleTransaction>>(
      `transactions/${encodeURIComponent(wire.paymentId)}`,
      { status: 'canceled' },
      { signal, retry: false },
    );
    return this._paymentOf(body.data ?? {});
  }

  /**
   * A refund adjustment: `full` without an amount; with one, `partial` items of the transaction's
   * lines, each taking what is left of the amount up to its total (read first).
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const base = {
      action: 'refund',
      transaction_id: wire.paymentId,
      // Paddle requires a reason; it is kept in its records.
      reason: wire.reason ?? wire.reference ?? 'refund',
    };
    const body =
      wire.amount === undefined
        ? { ...base, type: 'full' }
        : {
            ...base,
            type: 'partial',
            items: this._itemsOf(
              await this._read(native, wire.paymentId, signal),
              wire.amount.value,
            ),
          };
    const { body: answer } = await native.post<PaddleAnswer<PaddleAdjustment>>(
      'adjustments',
      body,
      { signal, retry: false },
    );
    const adjustment = answer.data ?? {};
    const { id, status } = adjustment;
    const amount = this._moneyOf(
      adjustment.totals?.total,
      adjustment.totals?.currency_code ?? adjustment.currency_code,
    );
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id,
      paymentId: adjustment.transaction_id ?? wire.paymentId,
      status: REFUND_STATUSES[status] ?? 'pending',
      providerStatus: status,
      amount,
    };
  }

  /**
   * Verifies `Paddle-Signature`: `ts=<seconds>;h1=<hex>[;h1=...]`, the HMAC-SHA256 of
   * `<ts>:<raw body>` with the destination's secret key; any `h1` that matches (several while a
   * secret is rotated), the timestamp within `webhookToleranceMs`.
   * @throws {DeveloperError} `leyyo.payment.paddle.missing-webhook-secret`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.paddle.missing-webhook-secret',
        'Verifying a Paddle notification needs the secret key of the notification destination',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Paddle signs every notification with the secret key of its destination (Developer tools > Notifications).',
          fix: 'Give PAYMENT_PADDLE_WEBHOOK_SECRET, the secret key of the destination.',
        },
      );
    }
    const header = wire.headers['paddle-signature'] ?? this.unverified('no-signature');
    const parts = header.split(';').map((p) => p.trim().split('='));
    const ts = parts.find(([k]) => k === 'ts')?.[1];
    const signatures = parts.filter(([k]) => k === 'h1').map(([, v]) => v);
    if (ts === undefined || signatures.length === 0) {
      this.unverified('malformed-signature');
    }
    const expected = webhookHmac.hmac(
      'sha256',
      webhookSecret,
      Buffer.concat([Buffer.from(`${ts}:`, 'utf8'), wire.bytes]),
      'hex',
    );
    if (!signatures.some((s) => webhookHmac.isEqual(expected, s))) {
      this.unverified('signature');
    }
    if (!webhookHmac.isFresh(ts, this.webhookToleranceMs)) {
      this.unverified('timestamp');
    }
    return Promise.resolve([this._eventOf(JSON.parse(wire.text) as PaddleNotification)]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error } = (e.sensitive['body'] ?? {}) as PaddleError;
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
    const { error } = (e.sensitive['body'] ?? {}) as PaddleError;
    const byCode = error?.code === undefined ? undefined : CODES[error.code];
    if (byCode !== undefined) {
      return byCode;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  private async _read(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<PaddleTransaction> {
    const { body } = await native.get<PaddleAnswer<PaddleTransaction>>(
      `transactions/${encodeURIComponent(paymentId)}`,
      { query: { include: 'adjustments' }, signal, retry: false },
    );
    return body.data ?? {};
  }

  /**
   * The items of a partial refund: each line takes what is left of `value`, up to its total.
   * @throws {PaymentInvalidError} `amount` when the lines cannot hold it.
   */
  private _itemsOf(
    transaction: PaddleTransaction,
    value: number,
  ): { item_id: string; type: string; amount?: string }[] {
    const items: { item_id: string; type: string; amount?: string }[] = [];
    let left = value;
    for (const line of transaction.details?.line_items ?? []) {
      const total = Number(line.totals?.total ?? '0');
      if (left === 0 || line.id === undefined || !(total > 0)) {
        continue;
      }
      const taken = Math.min(left, total);
      items.push(
        taken === total
          ? { item_id: line.id, type: 'full' }
          : { item_id: line.id, type: 'partial', amount: String(taken) },
      );
      left -= taken;
    }
    if (left > 0 || items.length === 0) {
      this.refuse('refund', 'amount');
    }
    return items;
  }

  /** An amount of Paddle (a string of the lowest denomination); `undefined` when unreadable. */
  private _moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof value !== 'string' || !DIGITS.test(value) || typeof currency !== 'string') {
      return undefined;
    }
    const minor = Number(value);
    return Number.isSafeInteger(minor) && paymentCurrencyTool.isKnown(currency)
      ? { value: minor, currency }
      : undefined;
  }

  /**
   * A transaction, mapped: approved refund adjustments make `partially-refunded` and `refunded`.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(transaction: PaddleTransaction): Payment {
    const { id, status } = transaction;
    const totals = transaction.details?.totals;
    const amount = this._moneyOf(totals?.grand_total ?? totals?.total, transaction.currency_code);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const refunded = (transaction.adjustments ?? [])
      .filter((a) => a.action === 'refund' && a.status === 'approved')
      .reduce((sum, a) => sum + (this._moneyOf(a.totals?.total, amount.currency)?.value ?? 0), 0);
    const base = STATUSES[status] ?? 'pending';
    const mapped: PaymentStatus =
      base === 'succeeded' && refunded > 0
        ? refunded >= amount.value
          ? 'refunded'
          : 'partially-refunded'
        : base;
    const reference = transaction.custom_data?.[REFERENCE_KEY];
    const url = transaction.checkout?.url;
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount,
      ...(base === 'succeeded' ? { capturedAmount: amount } : {}),
      ...(refunded > 0 ? { refundedAmount: { value: refunded, currency: amount.currency } } : {}),
      ...(typeof reference === 'string' ? { reference } : {}),
      ...(mapped === 'requires-action' && typeof url === 'string'
        ? { action: { kind: 'redirect' as const, url } }
        : {}),
    };
  }

  /** A notification as a payment event: a transaction or an adjustment. */
  private _eventOf(notification: PaddleNotification): PaymentEvent {
    const type = notification.event_type ?? 'unknown';
    const data = notification.data ?? {};
    const base = {
      ...(notification.event_id === undefined ? {} : { id: notification.event_id }),
      type,
      ...(notification.occurred_at === undefined
        ? {}
        : { occurredAt: new Date(notification.occurred_at) }),
    };
    if (type.startsWith('transaction.')) {
      const payment = this._paymentOf(data);
      return {
        ...base,
        paymentId: payment.id,
        status: payment.status,
        amount: payment.amount,
        ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      };
    }
    const disputeStatus = data.action === undefined ? undefined : DISPUTE_ACTIONS[data.action];
    if (
      type.startsWith('adjustment.') &&
      (data.action === 'refund' || disputeStatus !== undefined)
    ) {
      const amount = this._moneyOf(
        data.totals?.total,
        data.totals?.currency_code ?? data.currency_code,
      );
      // A chargeback adjustment is the dispute itself: Paddle has no other object for it.
      const named =
        disputeStatus === undefined ? { refundId: data.id } : { disputeId: data.id, disputeStatus };
      return {
        ...base,
        ...(data.id === undefined ? {} : named),
        ...(data.transaction_id === undefined ? {} : { paymentId: data.transaction_id }),
        ...(amount === undefined ? {} : { amount }),
      };
    }
    return base;
  }
}
