import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import {
  BILLING_CALL_TIMEOUT_MS,
  BillingAuthenticationError,
  BillingBase,
  BillingConflictError,
  BillingDeclinedError,
  BillingNotFoundError,
  BillingProviderError,
  BillingQuotaError,
  BillingRejectedError,
  BillingSetup,
  BillingTimeoutError,
  BillingIntervalUnitItems,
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
  type WireSubscribe,
  type WireUsage,
} from '@leyyo/billing';
import { stripeWire, type StripeFields } from '@leyyo/payment-stripe';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  BILLING_STRIPE_API_VERSION,
  BILLING_STRIPE_BASE_URL,
  BillingStripeConfig,
  type BillingStripeOptions,
} from './config/stripe.config.ts';

const DAY_MS = 86_400_000;

/** The setup of `BillingStripe`: `.configure(...)`, `.attach()`. */
export class BillingStripeSetup extends BillingSetup<BillingStripe, BillingStripeOptions> {}

/** An item of a Subscription. */
interface StripeItem {
  readonly id?: string;
  readonly quantity?: number | null;
  readonly current_period_start?: number;
  readonly current_period_end?: number;
  readonly price?: {
    readonly id?: string;
    readonly unit_amount?: number | null;
    readonly currency?: string;
    readonly recurring?: { readonly interval?: string; readonly interval_count?: number } | null;
  };
}

/** An Invoice, with what the driver reads. */
interface StripeInvoice {
  readonly id?: string;
  readonly number?: string | null;
  readonly status?: string | null;
  readonly total?: number;
  readonly currency?: string;
  readonly created?: number;
  readonly customer?: string | null;
  readonly hosted_invoice_url?: string | null;
  readonly invoice_pdf?: string | null;
  readonly status_transitions?: { readonly paid_at?: number | null } | null;
  readonly parent?: {
    readonly subscription_details?: {
      readonly subscription?: string;
      readonly metadata?: Readonly<Record<string, string>> | null;
    } | null;
  } | null;
}

/** A Subscription, with what the driver reads. */
interface StripeSubscription {
  readonly id?: string;
  readonly status?: string;
  readonly customer?: string;
  readonly items?: { readonly data?: readonly StripeItem[] };
  readonly trial_end?: number | null;
  readonly cancel_at?: number | null;
  readonly cancel_at_period_end?: boolean;
  readonly canceled_at?: number | null;
  readonly created?: number;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Expanded in the answers of the driver's calls, an id in a notification. */
  readonly latest_invoice?: StripeInvoice | string | null;
}

/** A Checkout Session or a portal session, with what the driver reads. */
interface StripeSession {
  readonly id?: string;
  readonly url?: string | null;
  readonly expires_at?: number;
}

/** A page of a list. */
interface StripeList<T> {
  readonly data?: readonly T[];
  readonly has_more?: boolean;
}

/** An Event of a webhook. */
interface StripeEvent {
  readonly id?: string;
  readonly type?: string;
  readonly created?: number;
  readonly data?: { readonly object?: unknown };
}

/** The body of Stripe's errors. */
interface StripeError {
  readonly error?: {
    readonly type?: string;
    readonly code?: string;
    readonly decline_code?: string;
  };
}

/** The statuses of a Subscription. */
const STATUSES: Readonly<Record<string, BillingStatus>> = {
  incomplete: 'incomplete',
  incomplete_expired: 'ended',
  trialing: 'trialing',
  active: 'active',
  past_due: 'past-due',
  unpaid: 'unpaid',
  paused: 'paused',
  canceled: 'canceled',
};

/** The statuses of an Invoice. */
const INVOICE_STATUSES: Readonly<Record<string, BillingInvoiceStatus>> = {
  draft: 'draft',
  open: 'open',
  paid: 'paid',
  void: 'void',
  uncollectible: 'uncollectible',
};

/** The statuses in which the customer has to pay the latest invoice. */
const UNPAID: ReadonlySet<BillingStatus> = new Set(['incomplete', 'past-due', 'unpaid']);

/** The events of a Subscription. */
const SUBSCRIPTION_EVENTS: Readonly<Partial<Record<string, BillingEventKind>>> = {
  'customer.subscription.created': 'created',
  'customer.subscription.updated': 'changed',
  'customer.subscription.paused': 'changed',
  'customer.subscription.resumed': 'changed',
  'customer.subscription.trial_will_end': 'trial-ending',
  'customer.subscription.deleted': 'canceled',
};

/** The events of an Invoice. */
const INVOICE_EVENTS: Readonly<Partial<Record<string, BillingEventKind>>> = {
  'invoice.paid': 'invoice-paid',
  'invoice.payment_failed': 'payment-failed',
};

/** `proration_behavior` of a change. */
const PRORATIONS: Readonly<Record<BillingProration, string>> = {
  now: 'always_invoice',
  'next-invoice': 'create_prorations',
  none: 'none',
};

/** Stripe's error codes (`error.code`) that say more than the status. */
const CODES: Readonly<Partial<Record<string, BillingErrorClass>>> = {
  resource_missing: BillingNotFoundError,
  lock_timeout: BillingQuotaError,
  rate_limit: BillingQuotaError,
  api_key_expired: BillingAuthenticationError,
  secret_key_required: BillingAuthenticationError,
};

/** Stripe's error types (`error.type`) that say more than the status. */
const TYPES: Readonly<Partial<Record<string, BillingErrorClass>>> = {
  card_error: BillingDeclinedError,
  idempotency_error: BillingConflictError,
};

/** The metadata key of the reference, as the payment driver writes it. */
const REFERENCE_KEY = 'reference';
/** The prefix of a promotion code; any other `coupon` is a coupon's id. */
const PROMOTION_CODE = 'promo_';
const PAGE = 100;
const MAX_PAGES = 10;
/** Every answer with a subscription carries its latest invoice, for the page to pay it. */
const EXPAND = 'latest_invoice';

/**
 * Stripe Billing over its API v1 through `HttpClient` of `@leyyo/http`, without the SDK: a form
 * body, the secret key as a bearer token, `Idempotency-Key` on the calls that carry a key and a
 * pinned `Stripe-Version`. The forms, amounts and signatures are those of `@leyyo/payment-stripe`.
 * `subscribe` is a Subscription, `checkout` a Checkout Session in the subscription mode, `portal`
 * a customer portal session. Opening makes no call.
 */
export class BillingStripe extends BillingBase<HttpClient, BillingStripeOptions> {
  readonly features: readonly BillingFeature[] = [
    'subscribe',
    'checkout',
    'get',
    'list',
    'change',
    'cancel',
    'resume',
    'pause',
    'invoices',
    'portal',
    'record-usage',
    'verify',
    'cancel-at-period-end',
    'pause-now',
    'price-ids',
    'several-items',
    'quantities',
    'metered-prices',
    'trial',
    'coupon',
    'proration',
  ];

  /** Stripe counts one identifier once within at least 24 hours. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<BillingOperation, number>>> = {
    'record-usage': DAY_MS,
  };

  /** The setup of a Stripe Billing connection; `main` without a name. */
  static create(name?: string): BillingStripeSetup {
    return new BillingStripeSetup(
      name,
      (settings, n, _library, hooks) => new BillingStripe(n, settings, hooks),
      BillingStripeConfig,
    );
  }

  protected constructor(
    name: string,
    settings: BillingSettings<BillingStripeOptions, BillingStripeOptions>,
    hooks: HookSet<BillingHook> | undefined,
  ) {
    super('stripe', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: BillingStripeOptions): readonly BillingTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call.
   * @throws {DeveloperError} `leyyo.billing.stripe.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { secretKey, apiVersion, baseUrl, callTimeoutMs } = this.resolved();
    if (!/^(sk|rk)_/.test(secretKey)) {
      throw new DeveloperError(
        'leyyo.billing.stripe.missing-key',
        'A Stripe Billing connection needs a secret or restricted key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Stripe takes the secret key (sk_...) or a restricted key (rk_...) as a bearer token; a publishable key (pk_...) belongs to the browser.',
          fix: 'Give BILLING_STRIPE_SECRET_KEY=sk_test_... (or sk_live_..., rk_...).',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? BILLING_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'stripe-billing',
        baseUrl: baseUrl ?? BILLING_STRIPE_BASE_URL,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: () => secretKey,
        headers: { 'Stripe-Version': apiVersion ?? BILLING_STRIPE_API_VERSION },
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /** `POST /v1/subscriptions`; a first payment that fails leaves it `incomplete`. */
  protected override async createSubscription(
    native: HttpClient,
    wire: WireSubscribe,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    const key = this.markOf(wire);
    const fields: StripeFields = {
      customer: wire.customerId,
      items: wire.items.map((i) => ({ price: i.priceId, quantity: i.quantity })),
      default_payment_method: wire.paymentMethod,
      trial_period_days: wire.trialDays,
      discounts: this._discountsOf(wire.coupon),
      // The key too, so a repeat finds its own subscription: Stripe forgets a key after a day.
      metadata: {
        [REFERENCE_KEY]: wire.reference,
        subscribe_key: key,
        subscribe_order: this.orderMarkOf(wire),
      },
    };
    const made = await this.sendOnce(
      wire,
      'subscribe',
      async () => {
        const { all, isComplete } = await this._subscriptionsOf(native, wire.customerId, signal);
        const answer = all.find((s) => s.metadata?.['subscribe_key'] === key);
        return {
          made: answer && {
            answer,
            orderMark: answer.metadata?.['subscribe_order'],
            items: (answer.items?.data ?? []).map((i) => this._itemOf(i)),
          },
          isComplete,
        };
      },
      () => this._change(native, 'v1/subscriptions', fields, signal, wire.idempotencyKey),
      // A 409 is a call with the key in flight.
      (e, mapped) => mapped instanceof BillingConflictError && this.statusOf(e) !== 409,
    );
    return this._subscriptionOf(made, 'subscribe');
  }

  /**
   * `POST /v1/checkout/sessions` in the subscription mode. A quantity that is missing is 1; a price
   * billed by its usage gets none, as Stripe asks for.
   * @throws {BillingInvalidError} `return-url` without one: Stripe needs a page to come back to.
   */
  protected override async createCheckout(
    native: HttpClient,
    wire: WireBillingCheckout,
    signal: AbortSignal,
  ): Promise<BillingCheckout> {
    if (wire.returnUrl === undefined) {
      this.refuse('checkout', 'return-url');
    }
    const metadata = { [REFERENCE_KEY]: wire.reference };
    const session = await this._post<StripeSession>(
      native,
      'v1/checkout/sessions',
      {
        mode: 'subscription',
        customer: wire.customerId,
        success_url: wire.returnUrl,
        cancel_url: wire.cancelUrl,
        client_reference_id: wire.reference,
        line_items: wire.items.map((i) => ({
          price: i.priceId,
          quantity: i.isMetered === true ? undefined : (i.quantity ?? 1),
        })),
        discounts: this._discountsOf(wire.coupon),
        metadata,
        subscription_data: { trial_period_days: wire.trialDays, metadata },
      },
      signal,
      wire.idempotencyKey,
    );
    const { id, url, expires_at: expiresAt } = session;
    if (typeof id !== 'string' || typeof url !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return {
      id,
      url,
      ...(typeof expiresAt === 'number' ? { expiresAt: new Date(expiresAt * 1000) } : {}),
    };
  }

  protected override async readSubscription(
    native: HttpClient,
    subscriptionId: string,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    return this._subscriptionOf(await this._read(native, subscriptionId, signal), 'get');
  }

  /** `GET /v1/subscriptions?customer=&status=all`, up to 10 pages of 100. */
  protected override async listSubscriptions(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly BillingSubscription[]> {
    const { all } = await this._subscriptionsOf(native, customerId, signal);
    return all.map((s) => this._subscriptionOf(s, 'list'));
  }

  private async _subscriptionsOf(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<{ readonly all: readonly StripeSubscription[]; readonly isComplete: boolean }> {
    const all: StripeSubscription[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { body } = await native.get<StripeList<StripeSubscription>>('v1/subscriptions', {
        query: {
          customer: customerId,
          status: 'all',
          limit: String(PAGE),
          'expand[]': `data.${EXPAND}`,
          ...(after === undefined ? {} : { starting_after: after }),
        },
        signal,
        retry: false,
      });
      const data = body.data ?? [];
      all.push(...data);
      after = data.at(-1)?.id;
      if (body.has_more !== true) {
        return { all, isComplete: true };
      }
      if (after === undefined) {
        break;
      }
    }
    return { all, isComplete: false };
  }

  /**
   * Reads the subscription, then `POST /v1/subscriptions/:id` with only the items that differ: a
   * price that stays keeps its item, a new price takes the item of one that goes (so Stripe
   * prorates a swap), what is left is added or deleted. Nothing to change makes no second call.
   */
  protected override async changeSubscription(
    native: HttpClient,
    wire: WireChange,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    const current = await this.readFirst('change', () =>
      this._read(native, wire.subscriptionId, signal),
    );
    const items = this._itemChanges(current.items?.data ?? [], wire.items);
    if (items.length === 0) {
      return this.readFirst('change', () =>
        Promise.resolve(this._subscriptionOf(current, 'change')),
      );
    }
    return this._subscriptionOf(
      await this._change(
        native,
        this._pathOf(wire.subscriptionId),
        { items, proration_behavior: PRORATIONS[wire.proration ?? 'next-invoice'] },
        signal,
        wire.idempotencyKey,
      ),
      'change',
    );
  }

  /** `now` deletes it (Stripe credits nothing); `period-end` sets `cancel_at_period_end`. */
  protected override async cancelSubscription(
    native: HttpClient,
    wire: WireStop,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    const path = this._pathOf(wire.subscriptionId);
    if (wire.at === 'period-end') {
      return this._subscriptionOf(
        await this._change(native, path, { cancel_at_period_end: true }, signal),
        'cancel',
      );
    }
    const { body } = await native.delete<StripeSubscription>(path, { signal, retry: false });
    return this._subscriptionOf(body, 'cancel');
  }

  /** `POST /v1/subscriptions/:id/pause`; the unused time becomes a pending invoice item. */
  protected override async pauseSubscription(
    native: HttpClient,
    wire: WireStop,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    return this._subscriptionOf(
      await this._change(
        native,
        `${this._pathOf(wire.subscriptionId)}/pause`,
        { type: 'subscription' },
        signal,
      ),
      'pause',
    );
  }

  /**
   * Reads the subscription: a paused one is resumed (its invoice is paid at once, and it stays
   * `paused` when that fails), a cancel at the end of the period is taken back, any other that
   * goes on is answered as it is.
   * @throws {BillingRejectedError} for one that is over (its status as the `reason`), or with a
   * cancel at a date set outside this driver (`cancel-at`).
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
    const path = this._pathOf(wire.subscriptionId);
    if (['canceled', 'ended'].includes(subscription.status)) {
      this._reject('resume', subscription.providerStatus);
    }
    if (subscription.status === 'paused') {
      return this._subscriptionOf(
        await this._change(
          native,
          `${path}/resume`,
          { payment_behavior: 'resume_on_payment_success' },
          signal,
          wire.idempotencyKey,
        ),
        'resume',
      );
    }
    if (current.cancel_at_period_end === true) {
      return this._subscriptionOf(
        await this._change(
          native,
          path,
          { cancel_at_period_end: false },
          signal,
          wire.idempotencyKey,
        ),
        'resume',
      );
    }
    if (typeof current.cancel_at === 'number') {
      this._reject('resume', 'cancel-at');
    }
    return subscription;
  }

  /** `GET /v1/invoices?subscription=`, newest first. */
  protected override async listInvoices(
    native: HttpClient,
    wire: WireInvoices,
    signal: AbortSignal,
  ): Promise<readonly BillingInvoice[]> {
    const { body } = await native.get<StripeList<StripeInvoice>>('v1/invoices', {
      query: { subscription: wire.subscriptionId, limit: String(wire.limit) },
      signal,
      retry: false,
    });
    return (body.data ?? []).map((i) => this._invoiceOf(i, 'invoices'));
  }

  /**
   * `POST /v1/billing/meter_events`, the key as the `identifier` of the event too: Stripe counts
   * one identifier once within at least 24 hours. The meter keeps the customer and the value under
   * its default names (`stripe_customer_id`, `value`).
   */
  protected override async sendUsage(
    native: HttpClient,
    wire: WireUsage,
    signal: AbortSignal,
  ): Promise<void> {
    await this._post<unknown>(
      native,
      'v1/billing/meter_events',
      {
        event_name: wire.meter,
        payload: { stripe_customer_id: wire.customerId, value: wire.value },
        identifier: wire.idempotencyKey,
        timestamp: wire.usedAt === undefined ? undefined : Math.floor(wire.usedAt.getTime() / 1000),
      },
      signal,
      wire.idempotencyKey,
    );
  }

  /** `POST /v1/billing_portal/sessions`. */
  protected override async createPortal(
    native: HttpClient,
    wire: WirePortal,
    signal: AbortSignal,
  ): Promise<BillingPortal> {
    const { url } = await this._post<StripeSession>(
      native,
      'v1/billing_portal/sessions',
      { customer: wire.customerId, return_url: wire.returnUrl },
      signal,
    );
    if (typeof url !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op: 'portal' });
    }
    return { url };
  }

  /**
   * Verifies `Stripe-Signature` (`stripeWire`) within `webhookToleranceMs`.
   * @throws {DeveloperError} `leyyo.billing.stripe.missing-webhook-secret`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireBillingNotification,
  ): Promise<readonly BillingEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.billing.stripe.missing-webhook-secret',
        'Verifying a Stripe notification needs the signing secret of the webhook endpoint',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Stripe signs every webhook with the secret of its endpoint (whsec_...); an endpoint for billing has a secret of its own.',
          fix: 'Give BILLING_STRIPE_WEBHOOK_SECRET=whsec_... from the endpoint in the Dashboard (or `stripe listen`).',
        },
      );
    }
    const problem = stripeWire.signatureProblem(
      wire.headers['stripe-signature'],
      wire.bytes,
      webhookSecret,
      this.webhookToleranceMs,
    );
    if (problem !== undefined) {
      this.unverified(problem);
    }
    let event: StripeEvent;
    try {
      event = JSON.parse(wire.text) as StripeEvent;
    } catch {
      return this.unverified('body');
    }
    return Promise.resolve([this._eventOf(event)]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error } = (e.sensitive['body'] ?? {}) as StripeError;
    return error?.decline_code ?? error?.code;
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
    const { error } = (e.sensitive['body'] ?? {}) as StripeError;
    const byCode = error?.code === undefined ? undefined : CODES[error.code];
    const byType = error?.type === undefined ? undefined : TYPES[error.type];
    if (byCode !== undefined || byType !== undefined) {
      return byCode ?? byType;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** @throws {BillingRejectedError} with the `reason`. */
  private _reject(op: BillingOperation, reason: string): never {
    throw new BillingRejectedError({ connection: this.name, driver: this.tech, op, reason });
  }

  private _pathOf(subscriptionId: string): string {
    return `v1/subscriptions/${encodeURIComponent(subscriptionId)}`;
  }

  private async _read(
    native: HttpClient,
    subscriptionId: string,
    signal: AbortSignal,
  ): Promise<StripeSubscription> {
    const { body } = await native.get<StripeSubscription>(this._pathOf(subscriptionId), {
      query: { 'expand[]': EXPAND },
      signal,
      retry: false,
    });
    return body;
  }

  /** A `POST` that answers a subscription, with its latest invoice. */
  private _change(
    native: HttpClient,
    path: string,
    fields: StripeFields,
    signal: AbortSignal,
    idempotencyKey?: string,
  ): Promise<StripeSubscription> {
    return this._post(native, path, { ...fields, expand: [EXPAND] }, signal, idempotencyKey);
  }

  private async _post<T>(
    native: HttpClient,
    path: string,
    fields: StripeFields,
    signal: AbortSignal,
    idempotencyKey?: string,
  ): Promise<T> {
    const { body } = await native.post<T>(path, stripeWire.encode(fields), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey }),
      },
      signal,
      retry: false,
    });
    return body;
  }

  /** `discounts` of one coupon or promotion code. */
  private _discountsOf(coupon: string | undefined): readonly StripeFields[] | undefined {
    if (coupon === undefined) {
      return undefined;
    }
    return [coupon.startsWith(PROMOTION_CODE) ? { promotion_code: coupon } : { coupon }];
  }

  /** The `items` of an update: only what differs from the items the subscription has. */
  private _itemChanges(
    current: readonly StripeItem[],
    wanted: readonly WireBillingItem[],
  ): readonly StripeFields[] {
    const old = [...current];
    const changes: StripeFields[] = [];
    const added: WireBillingItem[] = [];
    for (const item of wanted) {
      const at = old.findIndex((o) => o.price?.id === item.priceId);
      if (at === -1) {
        added.push(item);
        continue;
      }
      const [kept] = old.splice(at, 1);
      if (item.quantity !== undefined && item.quantity !== kept?.quantity) {
        changes.push({ id: kept?.id, quantity: item.quantity });
      }
    }
    for (const item of added) {
      changes.push({ id: old.shift()?.id, price: item.priceId, quantity: item.quantity });
    }
    return [...changes, ...old.map((o) => ({ id: o.id, deleted: true }))];
  }

  /**
   * A subscription, mapped; a status the driver does not know is `incomplete`, which gives no
   * access.
   * @throws {BillingProviderError} for an answer without an id or a status.
   */
  private _subscriptionOf(
    subscription: StripeSubscription,
    op: BillingOperation,
  ): BillingSubscription {
    const { id, status: providerStatus } = subscription;
    if (typeof id !== 'string' || typeof providerStatus !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op });
    }
    const status = STATUSES[providerStatus] ?? 'incomplete';
    const items = subscription.items?.data ?? [];
    // Items may have periods of their own: the one that ends first says when the next bill comes.
    const first = items
      .filter((i) => typeof i.current_period_end === 'number')
      .sort((a, b) => (a.current_period_end ?? 0) - (b.current_period_end ?? 0))[0];
    const latest = subscription.latest_invoice;
    const paymentUrl =
      UNPAID.has(status) && typeof latest === 'object' ? latest?.hosted_invoice_url : undefined;
    const isOver = status === 'canceled' || status === 'ended';
    const endsAt =
      subscription.cancel_at ??
      (subscription.cancel_at_period_end === true ? first?.current_period_end : undefined);
    const reference = subscription.metadata?.[REFERENCE_KEY];
    return {
      id,
      ...(typeof subscription.customer === 'string' ? { customerId: subscription.customer } : {}),
      status,
      providerStatus,
      items: items.map((i) => this._itemOf(i)),
      ...this._date('currentPeriodStart', first?.current_period_start),
      ...this._date('currentPeriodEnd', first?.current_period_end),
      ...this._date('trialEndsAt', subscription.trial_end),
      ...this._date('endsAt', isOver ? undefined : endsAt),
      ...this._date('canceledAt', subscription.canceled_at),
      ...this._date('createdAt', subscription.created),
      ...(reference === undefined ? {} : { reference }),
      ...(typeof paymentUrl === 'string' ? { paymentUrl } : {}),
    };
  }

  private _itemOf(item: StripeItem): BillingItem {
    const { price, quantity } = item;
    const unitAmount = stripeWire.moneyOf(price?.unit_amount, price?.currency);
    const unit = price?.recurring?.interval;
    return {
      ...(price?.id === undefined ? {} : { priceId: price.id }),
      ...(typeof quantity === 'number' ? { quantity } : {}),
      ...(unitAmount === undefined ? {} : { unitAmount }),
      ...((BillingIntervalUnitItems as readonly unknown[]).includes(unit)
        ? {
            interval: {
              unit: unit as BillingIntervalUnit,
              count: price?.recurring?.interval_count ?? 1,
            },
          }
        : {}),
    };
  }

  /**
   * An invoice, mapped.
   * @throws {BillingProviderError} for an answer without an id.
   */
  private _invoiceOf(invoice: StripeInvoice, op: BillingOperation): BillingInvoice {
    const { id } = invoice;
    if (typeof id !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op });
    }
    const providerStatus = invoice.status ?? 'draft';
    const amount = stripeWire.moneyOf(invoice.total, invoice.currency);
    const subscriptionId = invoice.parent?.subscription_details?.subscription;
    return {
      id,
      ...(typeof invoice.number === 'string' ? { number: invoice.number } : {}),
      ...(subscriptionId === undefined ? {} : { subscriptionId }),
      status: INVOICE_STATUSES[providerStatus] ?? 'open',
      providerStatus,
      ...(amount === undefined ? {} : { amount }),
      ...this._date('createdAt', invoice.created),
      ...this._date('paidAt', invoice.status_transitions?.paid_at),
      ...(typeof invoice.hosted_invoice_url === 'string'
        ? { url: invoice.hosted_invoice_url }
        : {}),
      ...(typeof invoice.invoice_pdf === 'string' ? { pdfUrl: invoice.invoice_pdf } : {}),
    };
  }

  /** An event: of a subscription, of an invoice of one; any other keeps its type only. */
  private _eventOf(event: StripeEvent): BillingEvent {
    const type = event.type ?? 'unknown';
    const base = {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...this._date('occurredAt', event.created),
    };
    const ofSubscription = SUBSCRIPTION_EVENTS[type];
    if (ofSubscription !== undefined) {
      const subscription = this._subscriptionOf(event.data?.object ?? {}, 'verify');
      const { id, customerId, status, reference } = subscription;
      return {
        ...base,
        kind: ofSubscription,
        subscriptionId: id,
        ...(customerId === undefined ? {} : { customerId }),
        status,
        subscription,
        ...(reference === undefined ? {} : { reference }),
      };
    }
    const ofInvoice = INVOICE_EVENTS[type];
    const object = (event.data?.object ?? {}) as StripeInvoice;
    const details = object.parent?.subscription_details;
    if (ofInvoice === undefined || typeof details?.subscription !== 'string') {
      return base;
    }
    const { id, amount } = this._invoiceOf(object, 'verify');
    const reference = details.metadata?.[REFERENCE_KEY];
    return {
      ...base,
      kind: ofInvoice,
      subscriptionId: details.subscription,
      ...(typeof object.customer === 'string' ? { customerId: object.customer } : {}),
      invoiceId: id,
      ...(amount === undefined ? {} : { amount }),
      ...(reference === undefined ? {} : { reference }),
    };
  }

  /** `{ [key]: Date }` of the seconds of Stripe; nothing when there are none. */
  private _date<K extends string>(
    key: K,
    seconds: number | null | undefined,
  ): Partial<Record<K, Date>> {
    return typeof seconds === 'number'
      ? ({ [key]: new Date(seconds * 1000) } as Partial<Record<K, Date>>)
      : {};
  }
}
