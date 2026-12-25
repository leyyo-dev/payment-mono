import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import {
  BILLING_CALL_TIMEOUT_MS,
  BillingAuthenticationError,
  BillingBase,
  BillingIntervalUnitItems,
  BillingNotFoundError,
  BillingProviderError,
  BillingQuotaError,
  BillingRejectedError,
  BillingSetup,
  BillingTimeoutError,
  type BillingCheckout,
  type BillingErrorClass,
  type BillingEvent,
  type BillingEventKind,
  type BillingFeature,
  type BillingHook,
  type BillingIntervalUnit,
  type BillingInvoice,
  type BillingInvoiceStatus,
  type BillingItem,
  type BillingMoment,
  type BillingOperation,
  type BillingPortal,
  type BillingProration,
  type BillingSettings,
  type BillingStatus,
  type BillingSubscription,
  type BillingTransport,
  type WireBillingCheckout,
  type WireBillingItem,
  type WireBillingNotification,
  type WireChange,
  type WireInvoices,
  type WirePortal,
  type WireResume,
  type WireStop,
} from '@leyyo/billing';
import { paddleWire } from '@leyyo/payment-paddle';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  BILLING_PADDLE_API_VERSION,
  BILLING_PADDLE_BASE_URL,
  BILLING_PADDLE_SANDBOX_URL,
  BillingPaddleConfig,
  type BillingPaddleOptions,
} from './config/paddle.config.ts';

/** The setup of `BillingPaddle`: `.configure(...)`, `.attach()`. */
export class BillingPaddleSetup extends BillingSetup<BillingPaddle, BillingPaddleOptions> {}

/** A period of Paddle. */
interface PaddlePeriod {
  readonly starts_at?: string;
  readonly ends_at?: string;
}

/** An item of a subscription. */
interface PaddleItem {
  readonly quantity?: number;
  readonly trial_dates?: PaddlePeriod | null;
  readonly price?: {
    readonly id?: string;
    readonly unit_price?: { readonly amount?: string; readonly currency_code?: string };
    readonly billing_cycle?: { readonly interval?: string; readonly frequency?: number } | null;
  };
}

/** A subscription of Paddle, with what the driver reads. */
interface PaddleSubscription {
  readonly id?: string;
  readonly status?: string;
  readonly customer_id?: string;
  readonly items?: readonly PaddleItem[];
  readonly current_billing_period?: PaddlePeriod | null;
  readonly scheduled_change?: {
    readonly action?: string;
    readonly effective_at?: string;
  } | null;
  /** Only in the answers of the API, never in a notification. */
  readonly management_urls?: { readonly update_payment_method?: string | null } | null;
  readonly custom_data?: Readonly<Record<string, unknown>> | null;
  readonly canceled_at?: string | null;
  readonly created_at?: string;
}

/** A transaction of Paddle: the invoice of a period, with what the driver reads. */
interface PaddleTransaction {
  readonly id?: string;
  readonly status?: string;
  readonly subscription_id?: string | null;
  readonly customer_id?: string | null;
  readonly invoice_number?: string | null;
  readonly currency_code?: string;
  readonly created_at?: string;
  readonly custom_data?: Readonly<Record<string, unknown>> | null;
  readonly checkout?: { readonly url?: string | null } | null;
  readonly details?: {
    readonly totals?: { readonly grand_total?: string; readonly total?: string };
  };
}

/** A portal session of Paddle. */
interface PaddlePortal {
  readonly urls?: { readonly general?: { readonly overview?: string } };
}

/** An answer of Paddle: the entity under `data`. */
interface PaddleAnswer<T> {
  readonly data?: T;
  readonly meta?: { readonly pagination?: { readonly has_more?: boolean } };
}

/** A notification of Paddle. */
interface PaddleNotification {
  readonly event_id?: string;
  readonly event_type?: string;
  readonly occurred_at?: string;
  readonly data?: unknown;
}

/** The body of Paddle's errors. */
interface PaddleError {
  readonly error?: { readonly code?: string };
}

/** The statuses of a subscription. */
const STATUSES: Readonly<Record<string, BillingStatus>> = {
  trialing: 'trialing',
  active: 'active',
  past_due: 'past-due',
  paused: 'paused',
  canceled: 'canceled',
};

/** The statuses of a transaction. */
const INVOICE_STATUSES: Readonly<Record<string, BillingInvoiceStatus>> = {
  draft: 'draft',
  ready: 'open',
  billed: 'open',
  paid: 'paid',
  completed: 'paid',
  past_due: 'failed',
  canceled: 'void',
};

/** The events of a subscription that say more than that it changed. */
const SUBSCRIPTION_EVENTS: Readonly<Partial<Record<string, BillingEventKind>>> = {
  'subscription.created': 'created',
  'subscription.imported': 'created',
  'subscription.canceled': 'canceled',
};

/**
 * The events of a transaction. `transaction.paid` is left out: `transaction.completed` follows it
 * for the same payment.
 */
const INVOICE_EVENTS: Readonly<Partial<Record<string, BillingEventKind>>> = {
  'transaction.completed': 'invoice-paid',
  'transaction.payment_failed': 'payment-failed',
};

/** `proration_billing_mode` of a change. */
const PRORATIONS: Readonly<Record<BillingProration, string>> = {
  now: 'prorated_immediately',
  'next-invoice': 'prorated_next_billing_period',
  none: 'do_not_bill',
};

/** `effective_from` of a cancel or a pause. */
const EFFECTIVE: Readonly<Record<BillingMoment, string>> = {
  now: 'immediately',
  'period-end': 'next_billing_period',
};

/** Paddle's error codes (`error.code`) that say more than the status. */
const CODES: Readonly<Partial<Record<string, BillingErrorClass>>> = {
  not_found: BillingNotFoundError,
  entity_not_found: BillingNotFoundError,
  authentication_missing: BillingAuthenticationError,
  authentication_malformed: BillingAuthenticationError,
  invalid_token: BillingAuthenticationError,
  forbidden: BillingAuthenticationError,
  too_many_requests: BillingQuotaError,
};

/** The custom data key of the reference, as the payment driver writes it. */
const REFERENCE_KEY = 'reference';
const PAGE = 200;
const MAX_PAGES = 5;
/** The largest page of transactions Paddle gives. */
const INVOICE_PAGE = 30;

/**
 * Paddle Billing (a merchant of record) over its API through `HttpClient` of `@leyyo/http`,
 * without the SDK: JSON bodies, the API key as a bearer token. Paddle has no call that makes a
 * subscription: the customer subscribes on a Paddle Checkout (`checkout`, a transaction of
 * recurring prices), and its trial belongs to the price. Its invoices are the transactions of the
 * subscription. The amounts and signatures are those of `@leyyo/payment-paddle`. Paddle takes no
 * idempotency key. Opening makes no call.
 */
export class BillingPaddle extends BillingBase<HttpClient, BillingPaddleOptions> {
  /** Paddle's SDKs take a `ts` at most 5 seconds from now. */
  protected override readonly defaultWebhookToleranceMs: number = 5_000;
  readonly features: readonly BillingFeature[] = [
    'checkout',
    'get',
    'list',
    'change',
    'cancel',
    'resume',
    'pause',
    'invoices',
    'portal',
    'verify',
    'cancel-at-period-end',
    'pause-now',
    'pause-at-period-end',
    'price-ids',
    'several-items',
    'quantities',
    'coupon',
    'proration',
  ];
  /** Paddle takes no idempotency key: a call again is a new one. */
  override readonly idempotentOperations: readonly BillingOperation[] = [];

  /** The setup of a Paddle Billing connection; `main` without a name. */
  static create(name?: string): BillingPaddleSetup {
    return new BillingPaddleSetup(
      name,
      (settings, n, _library, hooks) => new BillingPaddle(n, settings, hooks),
      BillingPaddleConfig,
    );
  }

  protected constructor(
    name: string,
    settings: BillingSettings<BillingPaddleOptions, BillingPaddleOptions>,
    hooks: HookSet<BillingHook> | undefined,
  ) {
    super('paddle', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: BillingPaddleOptions): readonly BillingTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client for the key's environment; makes no call.
   * @throws {DeveloperError} `leyyo.billing.paddle.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { apiKey, baseUrl, apiVersion, callTimeoutMs } = this.resolved();
    if (apiKey.trim() === '') {
      throw new DeveloperError(
        'leyyo.billing.paddle.missing-key',
        'A Paddle Billing connection needs an API key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Paddle takes an API key (pdl_sdbx_apikey_... or pdl_live_apikey_...) as a bearer token.',
          fix: 'Give BILLING_PADDLE_API_KEY from Paddle > Developer tools > Authentication.',
        },
      );
    }
    const isSandbox = apiKey.startsWith('pdl_sdbx_');
    const timeoutMs = callTimeoutMs ?? BILLING_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'paddle-billing',
        baseUrl: baseUrl ?? (isSandbox ? BILLING_PADDLE_SANDBOX_URL : BILLING_PADDLE_BASE_URL),
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: () => apiKey,
        headers: { 'Paddle-Version': apiVersion ?? BILLING_PADDLE_API_VERSION },
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /**
   * `POST /transactions` of the prices, with its Paddle Checkout URL: the subscription is made when
   * the customer pays. A quantity that is missing is 1.
   * @throws {BillingInvalidError} `return-url`, `cancel-url`: Paddle.js of the page sets them;
   * {BillingProviderError} `no-checkout-url` for an account without a default payment link.
   */
  protected override async createCheckout(
    native: HttpClient,
    wire: WireBillingCheckout,
    signal: AbortSignal,
  ): Promise<BillingCheckout> {
    if (wire.returnUrl !== undefined) {
      this.refuse('checkout', 'return-url');
    }
    if (wire.cancelUrl !== undefined) {
      this.refuse('checkout', 'cancel-url');
    }
    const { checkoutUrl } = this.resolved();
    const { body } = await native.post<PaddleAnswer<PaddleTransaction>>(
      'transactions',
      {
        items: wire.items.map((i) => ({ price_id: i.priceId, quantity: i.quantity ?? 1 })),
        ...(wire.customerId === undefined ? {} : { customer_id: wire.customerId }),
        ...(wire.coupon === undefined ? {} : { discount_id: wire.coupon }),
        collection_mode: 'automatic',
        custom_data: { [REFERENCE_KEY]: wire.reference },
        ...(checkoutUrl === undefined ? {} : { checkout: { url: checkoutUrl } }),
      },
      { signal, retry: false },
    );
    const id = body.data?.id;
    const url = body.data?.checkout?.url;
    if (typeof id !== 'string' || typeof url !== 'string') {
      throw new BillingProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'checkout',
        reason: 'no-checkout-url',
      });
    }
    return { id, url };
  }

  protected override async readSubscription(
    native: HttpClient,
    subscriptionId: string,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    return this._subscriptionOf(await this._read(native, subscriptionId, signal), 'get');
  }

  /** `GET /subscriptions?customer_id=`, up to 5 pages of 200. */
  protected override async listSubscriptions(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly BillingSubscription[]> {
    const all = await this._pages<PaddleSubscription>(
      native,
      'subscriptions',
      { customer_id: customerId },
      PAGE,
      PAGE * MAX_PAGES,
      signal,
    );
    return all.map((s) => this._subscriptionOf(s, 'list'));
  }

  /**
   * `PATCH /subscriptions/:id` with the whole list of items. A quantity that is missing is read
   * from the subscription first. A change whose payment fails is not made (`prevent_change`).
   */
  protected override async changeSubscription(
    native: HttpClient,
    wire: WireChange,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    const kept = wire.items.every((i) => i.quantity !== undefined)
      ? []
      : ((await this.readFirst('change', () => this._read(native, wire.subscriptionId, signal)))
          .items ?? []);
    const { body } = await native.patch<PaddleAnswer<PaddleSubscription>>(
      this._pathOf(wire.subscriptionId),
      {
        items: wire.items.map((i) => ({
          price_id: i.priceId,
          quantity: this._quantityOf(i, kept),
        })),
        proration_billing_mode: PRORATIONS[wire.proration ?? 'next-invoice'],
        on_payment_failure: 'prevent_change',
      },
      { signal, retry: false },
    );
    return this._subscriptionOf(body.data, 'change');
  }

  protected override cancelSubscription(
    native: HttpClient,
    wire: WireStop,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    return this._act(native, wire.subscriptionId, 'cancel', EFFECTIVE[wire.at], signal);
  }

  protected override pauseSubscription(
    native: HttpClient,
    wire: WireStop,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    return this._act(native, wire.subscriptionId, 'pause', EFFECTIVE[wire.at], signal);
  }

  /**
   * Reads the subscription: a paused one is resumed at once, a scheduled cancel or pause is taken
   * back (`scheduled_change: null`), any other that goes on is answered as it is.
   * @throws {BillingRejectedError} for a canceled one.
   */
  protected override async resumeSubscription(
    native: HttpClient,
    wire: WireResume,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    const { current, subscription } = await this.readFirst('resume', async () => {
      const read = await this._read(native, wire.subscriptionId, signal);
      return { current: read, subscription: this._subscriptionOf(read, 'resume') };
    });
    if (subscription.status === 'canceled') {
      this._reject('resume', subscription.providerStatus);
    }
    if (subscription.status === 'paused') {
      return this._act(native, wire.subscriptionId, 'resume', 'immediately', signal);
    }
    if (!['cancel', 'pause'].includes(current.scheduled_change?.action ?? '')) {
      return subscription;
    }
    const { body } = await native.patch<PaddleAnswer<PaddleSubscription>>(
      this._pathOf(wire.subscriptionId),
      { scheduled_change: null },
      { signal, retry: false },
    );
    return this._subscriptionOf(body.data, 'resume');
  }

  /** `GET /transactions?subscription_id=`, newest first, in pages of 30. */
  protected override async listInvoices(
    native: HttpClient,
    wire: WireInvoices,
    signal: AbortSignal,
  ): Promise<readonly BillingInvoice[]> {
    const all = await this._pages<PaddleTransaction>(
      native,
      'transactions',
      { subscription_id: wire.subscriptionId },
      INVOICE_PAGE,
      wire.limit,
      signal,
    );
    return all.map((t) => this._invoiceOf(t, 'invoices'));
  }

  /**
   * `POST /customers/:id/portal-sessions`: the overview page.
   * @throws {BillingInvalidError} `return-url`: the portal has none.
   */
  protected override async createPortal(
    native: HttpClient,
    wire: WirePortal,
    signal: AbortSignal,
  ): Promise<BillingPortal> {
    if (wire.returnUrl !== undefined) {
      this.refuse('portal', 'return-url');
    }
    const { body } = await native.post<PaddleAnswer<PaddlePortal>>(
      `customers/${encodeURIComponent(wire.customerId)}/portal-sessions`,
      {},
      { signal, retry: false },
    );
    const url = body.data?.urls?.general?.overview;
    if (typeof url !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op: 'portal' });
    }
    return { url };
  }

  /**
   * Verifies `Paddle-Signature` (`paddleWire`) within `webhookToleranceMs`.
   * @throws {DeveloperError} `leyyo.billing.paddle.missing-webhook-secret`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireBillingNotification,
  ): Promise<readonly BillingEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.billing.paddle.missing-webhook-secret',
        'Verifying a Paddle notification needs the secret key of the notification destination',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Paddle signs every notification with the secret key of its destination (Developer tools > Notifications).',
          fix: 'Give BILLING_PADDLE_WEBHOOK_SECRET, the secret key of the destination.',
        },
      );
    }
    const problem = paddleWire.signatureProblem(
      wire.headers['paddle-signature'],
      wire.bytes,
      webhookSecret,
      this.webhookToleranceMs,
    );
    if (problem !== undefined) {
      this.unverified(problem);
    }
    let notification: PaddleNotification;
    try {
      notification = JSON.parse(wire.text) as PaddleNotification;
    } catch {
      return this.unverified('body');
    }
    return Promise.resolve([this._eventOf(notification)]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    return ((e.sensitive['body'] ?? {}) as PaddleError).error?.code;
  }

  protected errorClassOf(e: unknown): BillingErrorClass | undefined {
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return BillingTimeoutError;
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

  /** @throws {BillingRejectedError} with the `reason`. */
  private _reject(op: BillingOperation, reason: string): never {
    throw new BillingRejectedError({ connection: this.name, driver: this.tech, op, reason });
  }

  private _pathOf(subscriptionId: string): string {
    return `subscriptions/${encodeURIComponent(subscriptionId)}`;
  }

  /** The quantity of an item: the given one, else the one its price has, else 1. */
  private _quantityOf(item: WireBillingItem, kept: readonly PaddleItem[]): number {
    return item.quantity ?? kept.find((k) => k.price?.id === item.priceId)?.quantity ?? 1;
  }

  private async _read(
    native: HttpClient,
    subscriptionId: string,
    signal: AbortSignal,
  ): Promise<PaddleSubscription> {
    const { body } = await native.get<PaddleAnswer<PaddleSubscription>>(
      this._pathOf(subscriptionId),
      { signal, retry: false },
    );
    return body.data ?? {};
  }

  /** Up to `max` entities of a list, `perPage` at a time, each page after the last id. */
  private async _pages<T extends { readonly id?: string }>(
    native: HttpClient,
    path: string,
    query: Readonly<Record<string, string>>,
    perPage: number,
    max: number,
    signal: AbortSignal,
  ): Promise<readonly T[]> {
    const all: T[] = [];
    let after: string | undefined;
    while (all.length < max) {
      const { body } = await native.get<PaddleAnswer<readonly T[]>>(path, {
        query: {
          ...query,
          per_page: String(Math.min(perPage, max - all.length)),
          ...(after === undefined ? {} : { after }),
        },
        signal,
        retry: false,
      });
      const data = body.data ?? [];
      all.push(...data);
      after = data.at(-1)?.id;
      if (body.meta?.pagination?.has_more !== true || after === undefined) {
        break;
      }
    }
    return all.slice(0, max);
  }

  /** `POST /subscriptions/:id/(cancel|pause|resume)`. */
  private async _act(
    native: HttpClient,
    subscriptionId: string,
    action: 'cancel' | 'pause' | 'resume',
    effectiveFrom: string,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    const { body } = await native.post<PaddleAnswer<PaddleSubscription>>(
      `${this._pathOf(subscriptionId)}/${action}`,
      { effective_from: effectiveFrom },
      { signal, retry: false },
    );
    return this._subscriptionOf(body.data, action);
  }

  /**
   * A subscription, mapped; a status the driver does not know is `incomplete`, which gives no
   * access.
   * @throws {BillingProviderError} for an answer without an id or a status.
   */
  private _subscriptionOf(
    subscription: PaddleSubscription | undefined,
    op: BillingOperation,
  ): BillingSubscription {
    const id = subscription?.id;
    const providerStatus = subscription?.status;
    if (typeof id !== 'string' || typeof providerStatus !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op });
    }
    const status = STATUSES[providerStatus] ?? 'incomplete';
    const items = subscription?.items ?? [];
    const period = subscription?.current_billing_period;
    const change = subscription?.scheduled_change;
    const trial = items.find((i) => typeof i.trial_dates?.ends_at === 'string')?.trial_dates;
    const reference = subscription?.custom_data?.[REFERENCE_KEY];
    const paymentUrl =
      status === 'past-due' ? subscription?.management_urls?.update_payment_method : undefined;
    return {
      id,
      ...(typeof subscription?.customer_id === 'string'
        ? { customerId: subscription.customer_id }
        : {}),
      status,
      providerStatus,
      items: items.map((i) => this._itemOf(i)),
      ...this._date('currentPeriodStart', period?.starts_at),
      ...this._date('currentPeriodEnd', period?.ends_at),
      ...this._date('trialEndsAt', trial?.ends_at),
      ...this._date('endsAt', change?.action === 'cancel' ? change.effective_at : undefined),
      ...this._date('canceledAt', subscription?.canceled_at),
      ...this._date('createdAt', subscription?.created_at),
      ...(typeof reference === 'string' ? { reference } : {}),
      ...(typeof paymentUrl === 'string' ? { paymentUrl } : {}),
    };
  }

  private _itemOf(item: PaddleItem): BillingItem {
    const { price, quantity } = item;
    const unitAmount = paddleWire.moneyOf(
      price?.unit_price?.amount,
      price?.unit_price?.currency_code,
    );
    const unit = price?.billing_cycle?.interval;
    return {
      ...(price?.id === undefined ? {} : { priceId: price.id }),
      ...(quantity === undefined ? {} : { quantity }),
      ...(unitAmount === undefined ? {} : { unitAmount }),
      ...((BillingIntervalUnitItems as readonly unknown[]).includes(unit)
        ? {
            interval: {
              unit: unit as BillingIntervalUnit,
              count: price?.billing_cycle?.frequency ?? 1,
            },
          }
        : {}),
    };
  }

  /**
   * A transaction, mapped into an invoice.
   * @throws {BillingProviderError} for an answer without an id or a status.
   */
  private _invoiceOf(transaction: PaddleTransaction, op: BillingOperation): BillingInvoice {
    const { id, status: providerStatus } = transaction;
    if (typeof id !== 'string' || typeof providerStatus !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op });
    }
    const totals = transaction.details?.totals;
    const amount = paddleWire.moneyOf(
      totals?.grand_total ?? totals?.total,
      transaction.currency_code,
    );
    const status = INVOICE_STATUSES[providerStatus] ?? 'open';
    const url = ['open', 'failed'].includes(status) ? transaction.checkout?.url : undefined;
    return {
      id,
      ...(typeof transaction.invoice_number === 'string'
        ? { number: transaction.invoice_number }
        : {}),
      ...(typeof transaction.subscription_id === 'string'
        ? { subscriptionId: transaction.subscription_id }
        : {}),
      status,
      providerStatus,
      ...(amount === undefined ? {} : { amount }),
      ...this._date('createdAt', transaction.created_at),
      ...(typeof url === 'string' ? { url } : {}),
    };
  }

  /** An event: of a subscription, of a transaction of one; any other keeps its type only. */
  private _eventOf(notification: PaddleNotification): BillingEvent {
    const type = notification.event_type ?? 'unknown';
    const base = {
      ...(notification.event_id === undefined ? {} : { id: notification.event_id }),
      type,
      ...this._date('occurredAt', notification.occurred_at),
    };
    if (type.startsWith('subscription.')) {
      const subscription = this._subscriptionOf(
        notification.data as PaddleSubscription | undefined,
        'verify',
      );
      const { id, customerId, status, reference } = subscription;
      return {
        ...base,
        kind: SUBSCRIPTION_EVENTS[type] ?? 'changed',
        subscriptionId: id,
        ...(customerId === undefined ? {} : { customerId }),
        status,
        subscription,
        ...(reference === undefined ? {} : { reference }),
      };
    }
    const kind = INVOICE_EVENTS[type];
    const transaction = (notification.data ?? {}) as PaddleTransaction;
    if (kind === undefined || typeof transaction.subscription_id !== 'string') {
      return base;
    }
    const { id, amount } = this._invoiceOf(transaction, 'verify');
    const reference = transaction.custom_data?.[REFERENCE_KEY];
    return {
      ...base,
      kind,
      subscriptionId: transaction.subscription_id,
      ...(typeof transaction.customer_id === 'string'
        ? { customerId: transaction.customer_id }
        : {}),
      invoiceId: id,
      ...(amount === undefined ? {} : { amount }),
      ...(typeof reference === 'string' ? { reference } : {}),
    };
  }

  /** `{ [key]: Date }` of a time of Paddle (RFC 3339); nothing when there is none. */
  private _date<K extends string>(
    key: K,
    time: string | null | undefined,
  ): Partial<Record<K, Date>> {
    return typeof time === 'string' ? ({ [key]: new Date(time) } as Partial<Record<K, Date>>) : {};
  }
}
